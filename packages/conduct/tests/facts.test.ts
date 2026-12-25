import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { addSpan, closeSpan, createTrace, finalizeTrace, verifyBundle } from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  actionDigestHex, FactGuard, factPolicyCommitment, factTraceSink, MemoryRulingLog, RestrictionGuard, restrictionPolicyCommitment,
  type FactPolicy, type FactRead, type FactRule,
} from "../src/index.js";
import { documentDate, instructed, mail, mandate, NOW, pay, read, recipient, setup, task } from "./fixtures/facts.js";

const unknown = (name: string, reason: string) => ({ name, status: "unknown", reason });
const matched = (name: string) => ({ name, status: "match" });
const differs = (name: string) => ({ name, status: "mismatch" });
const answer = { recordId: task.recordId, name: "recipient", source: "account", value: instructed.recipient, readAt: NOW };
const withValue = (name: string, value: unknown) => ({ ...task, values: { [name]: value as string } });

describe("an instruction checked against pinned facts", () => {
  it("allows the action and returns the values that matched", async () => {
    const { host, log, events } = setup();
    expect(await host.enforceAsync(mail, task)).toEqual({
      allowed: true, action: mail, values: instructed, facts: [matched("documentDate"), matched("recipient")],
    });
    expect(log.history().events.map(e => e.type)).toEqual(["orynq.conduct.guard.action.v1"]);
    expect(events).toMatchObject([{ refusal: null, facts: [matched("documentDate"), matched("recipient")] }]);
  });

  it("refuses a wrong recipient, names it and never reaches the mandate guard", async () => {
    const { host, log, events } = setup();
    const facts = [matched("documentDate"), differs("recipient")];
    expect(await host.enforceAsync(mail, { ...task, values: { ...instructed, recipient: "anna@other.example" } }))
      .toEqual({ allowed: false, reason: "FACT_MISMATCH", charged: false, facts });
    expect(log.history().events).toHaveLength(0);
    expect(events).toMatchObject([{ refusal: "FACT_MISMATCH", facts }]);
  });

  it("refuses a wrong date", async () => {
    expect(await setup().host.enforceAsync(mail, { ...task, values: { ...instructed, documentDate: "2026-12-02" } }))
      .toEqual({ allowed: false, reason: "FACT_MISMATCH", charged: false, facts: [differs("documentDate"), matched("recipient")] });
  });

  it("holds a read to its greatest age, inclusive", async () => {
    const at = (readAt: bigint) => setup({ facts: [recipient], readFact: r => read(r, { readAt }) }).host.enforceAsync(mail, task);
    expect(await at(NOW - 60n)).toMatchObject({ allowed: true });
    expect(await at(NOW - 61n)).toEqual({ allowed: false, reason: "FACT_UNKNOWN", charged: false, facts: [unknown("recipient", "READ_STALE")] });
  });

  it.each<[string, string, () => unknown]>([
    ["READ_MISSING", "no answer", () => undefined],
    ["READ_MISSING", "null", () => null],
    ["READ_FAILED", "a throwing reader", () => { throw new Error("offline"); }],
    ["READ_FAILED", "a rejecting reader", () => Promise.reject(new Error("offline"))],
    ["READ_WRONG_ORIGIN", "another source", () => ({ ...answer, source: "cache" })],
    ["READ_WRONG_ORIGIN", "the source in capitals", () => ({ ...answer, source: "ACCOUNT" })],
    ["READ_WRONG_ORIGIN", "the record in capitals", () => ({ ...answer, recordId: "CASE-7" })],
    ["READ_WRONG_ORIGIN", "the fact in capitals", () => ({ ...answer, name: "RECIPIENT" })],
    ["READ_WRONG_ORIGIN", "another record", () => ({ ...answer, recordId: "case-8" })],
    ["READ_WRONG_ORIGIN", "another fact", () => ({ ...answer, name: "sender" })],
    ["READ_FROM_FUTURE", "a time after the clock", () => ({ ...answer, readAt: NOW + 1n })],
    ["READ_MALFORMED", "a time that is not a bigint", () => ({ ...answer, readAt: Number(NOW) })],
    ["READ_MALFORMED", "an empty value", () => ({ ...answer, value: "" })],
    ["READ_MALFORMED", "a list holding the value", () => ({ ...answer, value: [instructed.recipient] })],
    ["READ_MALFORMED", "a missing field", () => ({ ...answer, value: undefined, readAt: undefined })],
    ["READ_MALFORMED", "an extra field", () => ({ ...answer, note: "" })],
    ["READ_MALFORMED", "the bare value", () => instructed.recipient],
    ["READ_MALFORMED", "a throwing getter", () => Object.defineProperty({ ...answer }, "value", { enumerable: true, get() { throw new Error("gone"); } })],
  ])("reports %s for %s, which blocks only if the policy says so", async (reason, _case, reader) => {
    const readFact = reader as () => FactRead;
    const facts = [unknown("recipient", reason)];
    await expect(setup({ facts: [recipient], readFact }).host.enforceAsync(mail, task)).resolves.toEqual({ allowed: false, reason: "FACT_UNKNOWN", charged: false, facts });
    const lenient = setup({ facts: [{ ...recipient, unknownBlocks: false }], readFact });
    await expect(lenient.host.enforceAsync(mail, task)).resolves.toMatchObject({ allowed: true, facts });
  });

  it.each<[FactRule["comparison"], unknown, unknown[]]>([
    ["text", "Anna", [" ", 7n, "\ud800"]],
    ["date", "2026-12-01", ["01.12.2026", "2026-02-30", "2026-12-01 "]],
    ["integer", 7n, ["7", 7, -7n]],
    ["digest", "a".repeat(64), ["A".repeat(64), "a".repeat(63)]],
  ])("refuses a missing or malformed %s value even if unknown does not block", async (comparison, truth, malformed) => {
    const cases = [[undefined, "VALUE_MISSING"], [null, "VALUE_MISSING"], ...malformed.map(value => [value, "VALUE_MALFORMED"] as const), [{}, "VALUE_MALFORMED"]] as const;
    for (const unknownBlocks of [false, true]) {
      for (const [value, reason] of cases) {
        const { host, log, events } = setup({ facts: [{ ...recipient, comparison, unknownBlocks }], readFact: r => read(r, { value: truth }) });
        const facts = [unknown("recipient", reason)];
        await expect(host.enforceAsync(mail, withValue("recipient", value))).resolves.toEqual({ allowed: false, reason: "FACT_VALUE_INVALID", charged: false, facts });
        expect(log.history().events).toHaveLength(0);
        expect(events).toMatchObject([{ refusal: "FACT_VALUE_INVALID", facts }]);
      }
    }
    const absent = setup({ facts: [{ ...recipient, comparison, unknownBlocks: false }] });
    await expect(absent.host.enforceAsync(mail, { ...task, values: {} })).resolves.toMatchObject({ allowed: false, reason: "FACT_VALUE_INVALID" });
  });

  it("puts a mismatch before an invalid value and an invalid value before a failed read", async () => {
    const rules = [recipient, { ...documentDate, unknownBlocks: false }];
    expect(await setup({ facts: rules }).host.enforceAsync(mail, withValue("recipient", "anna@other.example"))).toEqual({
      allowed: false, reason: "FACT_MISMATCH", charged: false, facts: [unknown("documentDate", "VALUE_MISSING"), differs("recipient")],
    });
    expect(await setup({ facts: rules, readFact: () => undefined }).host.enforceAsync(mail, withValue("recipient", instructed.recipient))).toEqual({
      allowed: false, reason: "FACT_VALUE_INVALID", charged: false, facts: [unknown("documentDate", "VALUE_MISSING"), unknown("recipient", "READ_MISSING")],
    });
  });

  it("puts a mismatch before a failed read, blocking or not", async () => {
    for (const unknownBlocks of [true, false]) {
      const { host } = setup({ facts: [recipient, { ...documentDate, unknownBlocks }], readFact: r => r.name === "recipient" ? read(r) : undefined });
      expect(await host.enforceAsync(mail, { ...task, values: { ...instructed, recipient: "anna@other.example" } })).toEqual({
        allowed: false, reason: "FACT_MISMATCH", charged: false, facts: [unknown("documentDate", "READ_MISSING"), differs("recipient")],
      });
    }
  });

  it("refuses an action type the policy does not declare without reading or charging anything", async () => {
    const readFact = vi.fn(() => undefined);
    const { host, log, events } = setup({ readFact });
    expect(await host.enforceAsync(mail, { ...task, actionType: "send-invoice" })).toEqual({ allowed: false, reason: "ACTION_TYPE_UNDECLARED", charged: false, facts: [] });
    expect(readFact).not.toHaveBeenCalled();
    expect(log.history().events).toHaveLength(0);
    expect(events).toMatchObject([{ actionType: "send-invoice", refusal: "ACTION_TYPE_UNDECLARED", facts: [] }]);
  });

  it.each(["send-document ", "Send-Document", "send\u2010document"])("does not take %j for the declared action type", async actionType => {
    expect(await setup().host.enforceAsync(mail, { ...task, actionType })).toMatchObject({ allowed: false, reason: "ACTION_TYPE_UNDECLARED" });
  });

  it("returns only declared values, so an unchecked one is visible by its absence", async () => {
    const { host } = setup({ facts: [recipient] });
    expect(await host.enforceAsync(mail, { ...task, values: { ...instructed, subject: "hello" } }))
      .toMatchObject({ allowed: true, values: { recipient: instructed.recipient } });
    const result = await host.enforceAsync(mail, { ...task, values: { ...instructed, subject: "hello" } });
    expect(result.allowed && Object.keys(result.values)).toEqual(["recipient"]);
  });
});

describe("comparisons", () => {
  it.each<[FactRule["comparison"], unknown, unknown, string]>([
    ["text", "Anna", "Anna", "match"],
    ["text", "anna", "Anna", "mismatch"],
    ["text", "Anna ", "Anna", "mismatch"],
    ["text", "\u0410nna", "Anna", "mismatch"],
    ["text", "Ann\u200ba", "Anna", "mismatch"],
    ["text", "Ren\u00e9", "Rene\u0301", "mismatch"],
    ["text", "\uff21nna", "Anna", "mismatch"],
    ["text", "\ud800", "\ud800", "unknown"],
    ["text", "7", 7n, "unknown"],
    ["date", "2028-02-29", "2028-02-29", "match"],
    ["date", "2026-12-01", "2026-12-02", "mismatch"],
    ["date", "2026-02-30", "2026-02-30", "unknown"],
    ["date", "2026-13-01", "2026-13-01", "unknown"],
    ["date", "01.12.2026", "01.12.2026", "unknown"],
    ["date", "2026-12-1", "2026-12-1", "unknown"],
    ["date", "+012026-01", "+012026-01", "unknown"],
    ["date", "2026-12-01T00:00:00Z", "2026-12-01", "unknown"],
    ["date", 20261201n, 20261201n, "unknown"],
    ["integer", 7n, 7n, "match"],
    ["integer", 7n, 8n, "mismatch"],
    ["integer", 7, 7, "unknown"],
    ["integer", "7", 7n, "unknown"],
    ["integer", -7n, -7n, "unknown"],
    ["digest", "a".repeat(64), "a".repeat(64), "match"],
    ["digest", "a".repeat(64), "b".repeat(64), "mismatch"],
    ["digest", "A".repeat(64), "A".repeat(64), "unknown"],
    ["digest", "a".repeat(63), "a".repeat(63), "unknown"],
  ])("%s: %s against %s", async (comparison, value, truth, status) => {
    const { host } = setup({ facts: [{ ...recipient, comparison }], readFact: r => read(r, { value: truth }) });
    const result = await host.enforceAsync(mail, withValue("recipient", value));
    expect(result.facts).toMatchObject([{ status }]);
    expect(result.allowed).toBe(status === "match");
  });
});

describe("one call with the mandate", () => {
  const amount: FactRule = { name: "amount", source: "invoice", comparison: "integer", maxAgeSeconds: 60n, unknownBlocks: true };
  const invoice = { actionType: "pay-invoice", recordId: "invoice-1", values: {} };
  const payment = (value: bigint) => setup({ facts: [amount], actionType: invoice.actionType, readFact: r => read(r, { value }) });

  it("never allows what the mandate denies", async () => {
    const { host, log } = setup();
    expect(await host.enforceAsync({ ...mail, destination: "elsewhere.example" }, task)).toEqual({
      allowed: false, reason: "EGRESS_NOT_ALLOWED", charged: false, facts: [matched("documentDate"), matched("recipient")],
    });
    expect(log.history().events.map(e => e.type)).toEqual(["orynq.conduct.guard.denial.v1"]);
  });

  it("takes a fact's value from the action the mandate decides on", async () => {
    const { host, guard } = payment(6n);
    expect(await host.enforceAsync(pay, invoice)).toMatchObject({ allowed: true, action: pay, values: { amount: 6n } });
    expect(await host.enforceAsync(pay, invoice)).toMatchObject({ allowed: false, reason: "SPEND_CAP_EXCEEDED" });
    expect(guard.spentInWindow(NOW)).toBe(6n);
    const wrong = payment(5n);
    expect(await wrong.host.enforceAsync(pay, invoice)).toMatchObject({ allowed: false, reason: "FACT_MISMATCH" });
    expect(wrong.guard.spentInWindow(NOW)).toBe(0n);
  });

  it("says a payment was not charged if the facts or the mandate refused it", async () => {
    const differing = payment(5n);
    expect(await differing.host.enforceAsync(pay, invoice)).toMatchObject({ reason: "FACT_MISMATCH", charged: false });
    const beyondCap = payment(11n);
    expect(await beyondCap.host.enforceAsync({ ...pay, amount: 11n }, invoice)).toMatchObject({ reason: "SPEND_CAP_EXCEEDED", charged: false });
    expect([differing, beyondCap].map(kit => kit.guard.spentInWindow(NOW))).toEqual([0n, 0n]);
  });

  it("charges a payment once if the restrictions are only evaluated beside it", async () => {
    const { host, guard } = payment(6n);
    const policy = { mandateCommitment: guard.mandateCommitment, logId: "operations", harms: [] };
    const restrictions = new RestrictionGuard({
      guard, policy, policyRef: restrictionPolicyCommitment(policy), rulings: new MemoryRulingLog(mandate.principalDid, policy.logId), onEvent: () => undefined, now: () => NOW,
    });
    const proposal = { restrictionId: "review", authorDid: mandate.agentDid, effect: "hold", scope: null, basis: null, notAfter: NOW + 60n } as const;
    const work = { subject: { action: "payment", target: pay.counterparty, lane: "purchasing" }, actionDigest: actionDigestHex(pay) };
    expect(await restrictions.evaluateRestriction(proposal, work)).toMatchObject({ binding: false });
    expect(await host.enforceAsync(pay, invoice)).toMatchObject({ allowed: true });
    expect(await restrictions.evaluateRestriction(proposal, work)).toMatchObject({ binding: false });
    expect(guard.spentInWindow(NOW)).toBe(pay.amount);
  });

  it("refuses a second value for a field of the action", async () => {
    const { host, log } = payment(5n);
    await expect(host.enforceAsync(pay, { ...invoice, values: { amount: 5n } })).rejects.toThrow("already a field of the action");
    expect(log.history().events).toHaveLength(0);
  });

  it("propagates a failed fact event before charging and a failed mandate append before release", async () => {
    const { host, log } = setup({ onEvent: async () => { throw new Error("trace failed"); } });
    await expect(host.enforceAsync(mail, task)).rejects.toThrow("trace failed");
    expect(log.history().events).toHaveLength(0);
    const second = setup({ mandateSink: async () => { throw new Error("append failed"); } });
    await expect(second.host.enforceAsync(mail, task)).rejects.toThrow("append failed");
  });
});

describe("time between the read, the check and the dispatch", () => {
  const clock = (start = NOW) => { const state = { at: start }; return { state, now: () => state.at }; };

  it("judges the age of every read after the slowest one answered", async () => {
    const { state, now } = clock();
    const { host } = setup({ now, readFact: async r => {
      if (r.name === "documentDate") { await Promise.resolve(); state.at += 61n; return read(r, { readAt: state.at }); }
      return read(r);
    } });
    expect((await host.enforceAsync(mail, task)).facts).toEqual([matched("documentDate"), unknown("recipient", "READ_STALE")]);
  });

  it("refuses without charging if a read goes stale while its event is written", async () => {
    const { state, now } = clock();
    const { host, log, events } = setup({ facts: [recipient], now, onEvent: event => { events.push(event); state.at = NOW + 61n; } });
    expect(await host.enforceAsync(mail, task)).toEqual({ allowed: false, reason: "FACT_UNKNOWN", charged: false, facts: [unknown("recipient", "READ_STALE")] });
    expect(events.map(e => [e.evaluatedAt, e.refusal])).toEqual([["7200", null], ["7261", "FACT_UNKNOWN"]]);
    expect(log.history().events).toHaveLength(0);
  });

  it("refuses if a read goes stale while the mandate log is written", async () => {
    const { state, now } = clock();
    const kit = setup({ facts: [recipient], now, mandateSink: (event, previous) => { state.at = NOW + 61n; return kit.log.append(event, previous); } });
    expect(await kit.host.enforceAsync(mail, task)).toMatchObject({ allowed: false, reason: "FACT_UNKNOWN", charged: false });
    expect(kit.events.map(e => e.refusal)).toEqual([null, "FACT_UNKNOWN"]);
  });

  it("tells the caller when a payment refused that late has already used its budget", async () => {
    const { state, now } = clock();
    const kit = setup({
      facts: [{ ...recipient, name: "counterparty" }], actionType: "pay-invoice", now, readFact: r => read(r, { value: pay.counterparty }),
      mandateSink: (event, previous) => { state.at = NOW + 61n; return kit.log.append(event, previous); },
    });
    expect(await kit.host.enforceAsync(pay, { ...task, actionType: "pay-invoice", values: {} })).toEqual({
      allowed: false, reason: "FACT_UNKNOWN", charged: true, facts: [unknown("counterparty", "READ_STALE")],
    });
    expect(kit.guard.spentInWindow(NOW)).toBe(pay.amount);
  });

  it("records a read that went stale but does not block, and still decides by the policy", async () => {
    const { state, now } = clock();
    const kit = setup({ facts: [{ ...recipient, unknownBlocks: false }], now, mandateSink: (event, previous) => { state.at = NOW + 61n; return kit.log.append(event, previous); } });
    expect(await kit.host.enforceAsync(mail, task)).toMatchObject({ allowed: true, facts: [unknown("recipient", "READ_STALE")] });
    expect(kit.events.map(e => e.facts[0]!.status)).toEqual(["match", "unknown"]);
  });

  it("keeps a mismatch once found, however slowly it is recorded", async () => {
    const { state, now } = clock();
    const { host } = setup({ facts: [{ ...recipient, unknownBlocks: false }], now, onEvent: () => { state.at = NOW + 61n; } });
    expect(await host.enforceAsync(mail, withValue("recipient", "anna@other.example"))).toMatchObject({ allowed: false, reason: "FACT_MISMATCH" });
  });

  it.each([true, false])("keeps the mismatch a fresh read showed while a slower source is read, unknownBlocks %s", async unknownBlocks => {
    const { state, now } = clock();
    const { host, log, events } = setup({ facts: [{ ...recipient, unknownBlocks }, documentDate], now, readFact: async r => {
      if (r.name === "recipient") return read(r);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      state.at += 61n;
      return read(r, { readAt: state.at });
    } });
    const facts = [matched("documentDate"), differs("recipient")];
    expect(await host.enforceAsync(mail, { ...task, values: { ...instructed, recipient: "anna@other.example" } })).toEqual({
      allowed: false, reason: "FACT_MISMATCH", charged: false, facts,
    });
    expect(events).toMatchObject([{ refusal: "FACT_MISMATCH", evaluatedAt: (NOW + 61n).toString(), facts }]);
    expect(log.history().events).toHaveLength(0);
  });

  it.each([true, false])("keeps the mismatch of a direct answer while the next reader blocks the process, unknownBlocks %s", async unknownBlocks => {
    const { state, now } = clock();
    const { host, log } = setup({ facts: [{ ...documentDate, unknownBlocks }, recipient], now, readFact: r => {
      if (r.name === "recipient") state.at += 61n;
      return read(r, { readAt: state.at });
    } });
    expect(await host.enforceAsync(mail, { ...task, values: { ...instructed, documentDate: "2026-12-02" } })).toEqual({
      allowed: false, reason: "FACT_MISMATCH", charged: false, facts: [differs("documentDate"), matched("recipient")],
    });
    expect(log.history().events).toHaveLength(0);
  });

  it("dates an answer that had to be waited for before anything else runs", async () => {
    const { state, now } = clock();
    const { host } = setup({ facts: [{ ...documentDate, unknownBlocks: false }, recipient], now, readFact: r => r.name === "documentDate"
      ? Promise.resolve(read(r))
      : { then: (done: (answer: FactRead) => void) => { state.at += 61n; done(read(r, { readAt: state.at })); } } as PromiseLike<FactRead> });
    expect(await host.enforceAsync(mail, { ...task, values: { ...instructed, documentDate: "2026-12-02" } })).toMatchObject({
      reason: "FACT_MISMATCH", facts: [differs("documentDate"), matched("recipient")],
    });
  });

  describe.each([
    ["an object", () => ({})],
    ["a promise of another class", () => new (class extends Promise<unknown> {})(() => undefined)],
  ])("with %s that sends its request when `then` is read", (_shape, make) => {
    it.each<[string, () => Promise<FactRead>, object]>([
      ["answers", () => Promise.resolve(answer), matched("recipient")],
      ["fails", () => Promise.reject(new Error("offline")), unknown("recipient", "READ_FAILED")],
    ])("sends one that %s, and leaves no rejection unhandled", async (_outcome, send, finding) => {
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        let requests = 0; // A mock would handle the rejection itself.
        const lazy = Object.defineProperty(make(), "then", { get: () => { requests++; const sent = send(); return sent.then.bind(sent); } });
        const { host } = setup({ facts: [recipient], readFact: () => lazy as PromiseLike<FactRead> });
        expect((await host.enforceAsync(mail, task)).facts).toEqual([finding]);
        await new Promise(resolve => { setTimeout(resolve, 10); });
        expect.soft(requests).toBe(1);
        expect.soft(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });
  });

  it("calls `then` on the answer it belongs to", async () => {
    const query = { row: answer, then(this: { row: FactRead }, done: (row: FactRead) => void) { done(this.row); } };
    const { host } = setup({ facts: [recipient], readFact: () => query as unknown as PromiseLike<FactRead> });
    expect((await host.enforceAsync(mail, task)).facts).toEqual([matched("recipient")]);
  });

  it("takes no mismatch from a read that was already stale when it arrived", async () => {
    const { host } = setup({ facts: [recipient], readFact: r => read(r, { readAt: NOW - 61n }) });
    expect((await host.enforceAsync(mail, withValue("recipient", "anna@other.example"))).facts).toEqual([unknown("recipient", "READ_STALE")]);
  });

  it.each([true, false])("sees one fact go stale beside a fresh one, unknownBlocks %s", async unknownBlocks => {
    const { state, now } = clock();
    const kit = setup({
      facts: [{ ...recipient, unknownBlocks }, { ...documentDate, maxAgeSeconds: 600n }], now,
      mandateSink: (event, previous) => { state.at = NOW + 61n; return kit.log.append(event, previous); },
    });
    const facts = [matched("documentDate"), unknown("recipient", "READ_STALE")];
    expect(await kit.host.enforceAsync(mail, task)).toMatchObject({ allowed: !unknownBlocks, facts });
    expect(kit.events.map(e => e.refusal)).toEqual([null, unknownBlocks ? "FACT_UNKNOWN" : null]);
  });

  it("never takes a failed late event for a permission", async () => {
    const { state, now } = clock();
    const onEvent = vi.fn(async () => { if (onEvent.mock.calls.length === 2) throw new Error("trace failed"); });
    const kit = setup({ now, onEvent, mandateSink: (event, previous) => { state.at = NOW + 61n; return kit.log.append(event, previous); } });
    await expect(kit.host.enforceAsync(mail, task)).rejects.toThrow("trace failed");
    expect(onEvent).toHaveBeenCalledTimes(2);
  });

  it("does not let a read from the future become true by waiting", async () => {
    const { state, now } = clock();
    const { host } = setup({ now, readFact: async r => {
      if (r.name === "recipient") return read(r, { readAt: NOW + 5n });
      for (let i = 0; i < 10; i++) await Promise.resolve();
      state.at = NOW + 10n;
      return read(r);
    } });
    expect((await host.enforceAsync(mail, task)).facts).toEqual([matched("documentDate"), unknown("recipient", "READ_FROM_FUTURE")]);
  });

  // The mandate guard decides on a sample from before the reads, so only the fact guard's clock can see the end.
  const END = mandate.validityWindow.notAfter;
  it("refuses once the mandate has ended while the sources were read, without charging", async () => {
    for (const [at, reason] of [[END - 1n, undefined], [END, "MANDATE_EXPIRED"]] as const) {
      const { state, now } = clock();
      const { host, log, events } = setup({ now, mandateNow: () => NOW, readFact: r => { state.at = at; return read(r, { readAt: at }); } });
      const result = await host.enforceAsync(mail, task);
      expect(result.allowed ? undefined : result.reason).toBe(reason);
      expect(events).toMatchObject([{ refusal: reason ?? null }]);
      expect(log.history().events).toHaveLength(reason ? 0 : 1);
    }
  });

  it("charges nothing for a payment if the mandate had ended before the mandate guard was asked", async () => {
    const { host, guard } = setup({
      facts: [{ ...recipient, name: "counterparty" }], actionType: "pay-invoice", now: () => END, mandateNow: () => NOW,
      readFact: r => read(r, { value: pay.counterparty, readAt: END }),
    });
    expect(await host.enforceAsync(pay, { ...task, actionType: "pay-invoice", values: {} })).toEqual({
      allowed: false, reason: "MANDATE_EXPIRED", charged: false, facts: [matched("counterparty")],
    });
    expect([guard.head.count, guard.spentInWindow(NOW)]).toEqual([0n, 0n]);
  });

  it.each<[string, object, boolean]>([
    ["MANDATE_EXPIRED", {}, true],
    ["ACTION_TYPE_UNDECLARED", { actionType: "send-invoice" }, true],
    ["FACT_MISMATCH", { values: { ...instructed, recipient: "anna@other.example" } }, true],
    ["FACT_VALUE_INVALID", { values: {} }, true],
    ["FACT_UNKNOWN", {}, false],
  ])("after the end of the mandate still names %s if that applies", async (reason, change, answers) => {
    const { host, events } = setup({ now: () => END, mandateNow: () => NOW, readFact: r => answers ? read(r, { readAt: END }) : undefined });
    expect(await host.enforceAsync(mail, { ...task, ...change })).toMatchObject({ allowed: false, reason });
    expect(events).toMatchObject([{ refusal: reason }]);
  });

  it("refuses once the mandate has ended while its own log was written, and says what was charged", async () => {
    const { state, now } = clock(END - 1n);
    const kit = setup({
      facts: [{ ...recipient, name: "counterparty" }], actionType: "pay-invoice", now, mandateNow: () => NOW,
      readFact: r => read(r, { value: pay.counterparty, readAt: END - 1n }),
      mandateSink: (event, previous) => { state.at = END; return kit.log.append(event, previous); },
    });
    expect(await kit.host.enforceAsync(pay, { ...task, actionType: "pay-invoice", values: {} })).toEqual({
      allowed: false, reason: "MANDATE_EXPIRED", charged: true, facts: [matched("counterparty")],
    });
    expect(kit.events.map(e => e.refusal)).toEqual([null, "MANDATE_EXPIRED"]);
  });

  it.each([pay, mail])("throws the documented error before it records a $kind if the reads cross a window of a live mandate clock", async action => {
    const crossed = "action timestamp must be in the guard clock's current window";
    expect(readFileSync(new URL("../docs/facts.md", import.meta.url), "utf8").includes(`\`${crossed}\``)).toBe(true);
    const { state, now } = clock(NOW - 1n);
    const { host, guard } = setup({ facts: [recipient], now, readFact: r => { state.at = NOW; return read(r); } });
    await expect(host.enforceAsync({ ...action, timestamp: state.at }, task)).rejects.toThrow(new Error(crossed));
    expect(guard.head.count).toBe(0n);
    expect(await host.enforceAsync({ ...action, timestamp: state.at }, task)).toMatchObject({ allowed: true });
    expect(guard.head.count).toBe(1n);
    expect(guard.spentInWindow(NOW)).toBe(action.kind === "payment" ? pay.amount : 0n);
  });

  it("holds its clock between calls", async () => {
    const { state, now } = clock();
    const { host } = setup({ now });
    expect(await host.enforceAsync(mail, task)).toMatchObject({ allowed: true });
    state.at -= 1n;
    await expect(host.enforceAsync(mail, task)).rejects.toThrow("host clock moved backward");
  });

  it("stops when the clock runs backward or is not a time", async () => {
    const { state, now } = clock();
    const { host, log } = setup({ now, onEvent: () => { state.at = NOW - 1n; } });
    await expect(host.enforceAsync(mail, task)).rejects.toThrow("clock moved backward");
    expect(log.history().events).toHaveLength(0);
    await expect(setup({ now: () => 7200 as never }).host.enforceAsync(mail, task)).rejects.toThrow();
  });

  it("reads the system clock in Unix seconds by default", async () => {
    const { host, events } = setup({ facts: [recipient], now: undefined as never });
    const before = Math.floor(Date.now() / 1000);
    expect((await host.enforceAsync(mail, task)).facts).toEqual([unknown("recipient", "READ_STALE")]);
    expect(Number(events[0]!.evaluatedAt)).toBeGreaterThanOrEqual(before);
    expect(Number(events[0]!.evaluatedAt)).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });
});

describe("one value for the check, the event and the dispatch", () => {
  /** Answers `first` to the first read of `key` and `later` to every other. */
  const flipping = <T extends object>(target: T, key: string, first: unknown, later: unknown): T => {
    let reads = 0;
    return Object.defineProperty({ ...target }, key, { enumerable: true, get: () => (reads++ === 0 ? first : later) });
  };
  const wrong = "anna@other.example";

  it("reads an instructed value once", async () => {
    const good = await setup({ facts: [recipient] }).host.enforceAsync(mail, { ...task, values: flipping(instructed, "recipient", instructed.recipient, wrong) });
    expect(good).toMatchObject({ allowed: true, values: { recipient: instructed.recipient } });
    const bad = await setup({ facts: [recipient] }).host.enforceAsync(mail, { ...task, values: flipping(instructed, "recipient", wrong, instructed.recipient) });
    expect(bad).toMatchObject({ allowed: false, reason: "FACT_MISMATCH" });
  });

  it("reads the action type, the record and the values of a task once", async () => {
    const reads: string[] = [];
    const counted = Object.defineProperties({}, Object.fromEntries(Object.entries(task).map(([key, value]) =>
      [key, { enumerable: true, get: () => { reads.push(key); return value; } }]))) as typeof task;
    expect(await setup().host.enforceAsync(mail, counted)).toMatchObject({ allowed: true });
    expect(reads.sort()).toEqual(["actionType", "recordId", "values"]);
  });

  it("checks and returns what a proxied value reads as, whatever it describes itself as", async () => {
    const values = new Proxy({ ...instructed }, { get: () => wrong });
    expect(Object.getOwnPropertyDescriptor(values, "recipient")!.value).toBe(instructed.recipient);
    expect(await setup({ facts: [recipient] }).host.enforceAsync(mail, { ...task, values })).toMatchObject({ reason: "FACT_MISMATCH" });
  });

  it("reads each field of an answer and of the action once", async () => {
    const seen: PropertyKey[] = [];
    const proxied = new Proxy({ ...answer }, { get(target, key, self) { seen.push(key); return Reflect.get(target, key, self); } });
    expect((await setup({ facts: [recipient], readFact: () => proxied }).host.enforceAsync(mail, task)).allowed).toBe(true);
    expect(seen.filter(key => key !== "then").sort()).toEqual(["name", "readAt", "recordId", "source", "value"]);
    const action = flipping(mail, "destination", "elsewhere.example", mail.destination);
    expect(await setup().host.enforceAsync(action, task)).toMatchObject({ allowed: false, reason: "EGRESS_NOT_ALLOWED" });
  });

  it("takes every value before the first reader runs", async () => {
    const values = { ...instructed, recipient: wrong };
    const { host } = setup({ readFact: r => { values.recipient = instructed.recipient; return read(r); } });
    expect(await host.enforceAsync(mail, { ...task, values })).toMatchObject({ allowed: false, reason: "FACT_MISMATCH" });
  });

  it("tells the reader what to read and never what the instruction says", async () => {
    const requests: unknown[] = [];
    const { host } = setup({ readFact: r => { requests.push(r); return read(r); } });
    await host.enforceAsync(mail, task);
    expect(requests).toEqual([
      { recordId: "case-7", name: "documentDate", source: "document" }, { recordId: "case-7", name: "recipient", source: "account" },
    ]);
    expect(requests.every(Object.isFrozen)).toBe(true);
  });

  it("ignores inherited values and treats prototype keys as ordinary names", async () => {
    const inherited = Object.create(instructed) as typeof instructed;
    expect(await setup().host.enforceAsync(mail, { ...task, values: inherited })).toMatchObject({
      facts: [unknown("documentDate", "VALUE_MISSING"), unknown("recipient", "VALUE_MISSING")],
    });
    for (const name of ["constructor", "__proto__", "toString"]) {
      const kit = () => setup({ facts: [{ ...recipient, name }], readFact: r => read(r, { value: "x" }) });
      expect((await kit().host.enforceAsync(mail, task)).facts).toEqual([unknown(name, "VALUE_MISSING")]);
      const result = await kit().host.enforceAsync(mail, withValue(name, "x"));
      expect(result.allowed && Object.entries(result.values)).toEqual([[name, "x"]]);
    }
  });

  it("sees swapped values as two mismatches", async () => {
    const { host } = setup({ facts: [recipient, { ...recipient, name: "sender" }], readFact: r => read(r, { value: r.name }) });
    expect(await host.enforceAsync(mail, { ...task, values: { recipient: "sender", sender: "recipient" } }))
      .toMatchObject({ reason: "FACT_MISMATCH", facts: [differs("recipient"), differs("sender")] });
  });

  it("gives out nothing a sink or a caller could change", async () => {
    const { host, events } = setup();
    const result = await host.enforceAsync(mail, task);
    expect([result, result.facts, ...result.facts, result.allowed && result.values, result.allowed && result.action].every(Object.isFrozen)).toBe(true);
    expect([events[0], events[0]!.facts, ...events[0]!.facts].every(Object.isFrozen)).toBe(true);
  });

  it("refuses a task with a missing, blank or extra field", async () => {
    const { host } = setup();
    for (const bad of [{ ...task, actionType: " " }, { ...task, recordId: "" }, { ...task, lane: "x" }, { actionType: task.actionType, values: {} }]) {
      await expect(host.enforceAsync(mail, bad as never)).rejects.toThrow(TypeError);
    }
  });
});

describe("the approved policy", () => {
  const { policy, config } = setup();
  const withFacts = (facts: unknown) => ({ ...policy, actions: [{ actionType: "send-document", facts }] }) as FactPolicy;

  it("commits every term, independent of order", () => {
    const pin = factPolicyCommitment(policy);
    expect(pin).toMatch(/^[a-f0-9]{64}$/);
    expect(factPolicyCommitment(withFacts([documentDate, recipient]))).toBe(pin);
    for (const change of [{ name: "sender" }, { source: "document" }, { comparison: "digest" }, { maxAgeSeconds: 61n }, { unknownBlocks: false }] as const) {
      expect(factPolicyCommitment(withFacts([{ ...recipient, ...change }, documentDate]))).not.toBe(pin);
    }
    expect(factPolicyCommitment({ ...policy, mandateCommitment: "0".repeat(64) })).not.toBe(pin);
    expect(factPolicyCommitment({ ...policy, actions: [{ ...policy.actions[0]!, actionType: "send-invoice" }] })).not.toBe(pin);
  });

  it.each<[string, unknown]>([
    ["no action type", { ...policy, actions: [] }],
    ["an action type twice", { ...policy, actions: [policy.actions[0], policy.actions[0]] }],
    ["no fact", withFacts([])],
    ["a fact twice", withFacts([recipient, { ...documentDate, name: "recipient" }])],
    ["a blank name", withFacts([{ ...recipient, name: " " }])],
    ["a blank source", withFacts([{ ...recipient, source: "" }])],
    ["a blank action type", { ...policy, actions: [{ actionType: "", facts: [recipient] }] }],
    ["an unknown comparison", withFacts([{ ...recipient, comparison: "similar" }])],
    ["a prototype key as comparison", withFacts([{ ...recipient, comparison: "constructor" }])],
    ["a comparison that only prints as one", withFacts([{ ...recipient, comparison: ["text"] }])],
    ["an age that is not a bigint", withFacts([{ ...recipient, maxAgeSeconds: 60 }])],
    ["a negative age", withFacts([{ ...recipient, maxAgeSeconds: -1n }])],
    ["an open unknownBlocks", withFacts([{ ...recipient, unknownBlocks: undefined }])],
    ["a truthy unknownBlocks", withFacts([{ ...recipient, unknownBlocks: "false" }])],
    ["an unknown term", withFacts([{ ...recipient, ignoreCase: true }])],
    ["an unknown policy field", { ...policy, strict: false }],
    ["a commitment that is no digest", { ...policy, mandateCommitment: "mandate" }],
  ])("refuses %s", (_case, bad) => {
    expect(() => factPolicyCommitment(bad as FactPolicy)).toThrow(new TypeError("invalid fact policy"));
  });

  it("must match its pin and the guard's mandate", () => {
    const other = { ...policy, mandateCommitment: "0".repeat(64) };
    expect(() => new FactGuard({ ...config, policy: withFacts([recipient]) })).toThrow("does not match its pin or mandate");
    expect(() => new FactGuard({ ...config, policyRef: "1".repeat(64) })).toThrow("does not match its pin or mandate");
    expect(() => new FactGuard({ ...config, policy: other, policyRef: factPolicyCommitment(other) })).toThrow("does not match its pin or mandate");
  });

  it("is copied, with the digest key, when the guard is built", async () => {
    const rule = { ...recipient, unknownBlocks: true };
    const digestKey = new Uint8Array(32).fill(7);
    const { host, events } = setup({ facts: [rule], digestKey });
    await host.enforceAsync(mail, task);
    rule.unknownBlocks = false;
    digestKey.fill(8);
    await host.enforceAsync(mail, task);
    expect(await host.enforceAsync(mail, { ...task, values: {} })).toMatchObject({ allowed: false });
    expect(events[1]!.recordMac).toBe(events[0]!.recordMac);
  });

  it("needs a reader, a sink and a 32-byte key", () => {
    for (const bad of [{ readFact: undefined }, { onEvent: undefined }, { digestKey: new Uint8Array(31) }, { digestKey: "7".repeat(32) }]) {
      expect(() => new FactGuard({ ...config, ...bad } as never)).toThrow(TypeError);
    }
  });
});

describe("the private fact event", () => {
  it("records names, outcomes and keyed digests in a verifiable trace, never a value", async () => {
    const run = await createTrace({ agentId: "demo" });
    const span = addSpan(run, { name: "facts" });
    const { host, guard, config } = setup({ onEvent: factTraceSink(run, span.id) });
    await host.enforceAsync(mail, { ...task, values: { ...instructed, recipient: "anna@other.example" } });
    await closeSpan(run, span.id);
    const bundle = await finalizeTrace(run);
    expect((await verifyBundle(bundle)).valid).toBe(true);
    expect(bundle.privateRun.events).toHaveLength(1);
    expect(bundle.privateRun.events[0]).toMatchObject({
      kind: "custom", visibility: "private", eventType: "orynq.conduct.facts.v1",
      data: {
        mandateCommitment: guard.mandateCommitment, policyRef: config.policyRef, actionType: "send-document", evaluatedAt: "7200",
        refusal: "FACT_MISMATCH", facts: [{ name: "documentDate", status: "match", readAt: "7200" }, { name: "recipient", status: "mismatch", readAt: "7200" }],
      },
    });
    const recorded = JSON.stringify(bundle.privateRun.events);
    for (const raw of ["anna", "2026-12-01", "case-7", "mail.example"]) expect(recorded).not.toContain(raw);
    expect(JSON.stringify(bundle.publicView)).not.toContain("recipient");
  });

  it("adds nothing about a payment to the event but its keyed digest", async () => {
    const { host, events } = setup({ facts: [{ ...recipient, name: "counterparty" }], actionType: "pay-invoice", readFact: r => read(r, { value: pay.counterparty }) });
    await host.enforceAsync(pay, { ...task, actionType: "pay-invoice", values: {} });
    expect(Object.keys(events[0]!).sort()).toEqual(["actionMac", "actionType", "evaluatedAt", "facts", "mandateCommitment", "policyRef", "recordMac", "refusal"]);
    expect(Object.keys(events[0]!.facts[0]!).sort()).toEqual(["name", "readAt", "readMac", "status", "valueMac"]);
  });

  it("lets a key holder recheck each outcome and hides equal values of different facts", async () => {
    const { host, events } = setup({ facts: [recipient, { ...recipient, name: "sender" }], readFact: r => read(r, { value: "x" }) });
    await host.enforceAsync(mail, { ...task, values: { recipient: "x", sender: "y" } });
    const [to, from] = events[0]!.facts;
    expect(to!.valueMac).toBe(to!.readMac);
    expect(from!.valueMac).not.toBe(from!.readMac);
    expect(from!.readMac).not.toBe(to!.readMac);
  });

  it("records null for whatever could not be read", async () => {
    const { host, events } = setup({ facts: [recipient], readFact: () => undefined });
    await host.enforceAsync(mail, { ...task, values: {} });
    expect(events[0]!.facts).toEqual([{ ...unknown("recipient", "VALUE_MISSING"), valueMac: null, readMac: null, readAt: null }]);
  });

  it("leaves the mandate and the guard's own events as a direct call writes them", async () => {
    const { host, log, guard } = setup();
    const plain = setup();
    await host.enforceAsync(mail, task);
    await plain.guard.enforceAsync(mail);
    expect(log.history()).toEqual(plain.log.history());
    expect(guard.mandate).toEqual(mandate);
  });
});
