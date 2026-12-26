import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { addSpan, closeSpan, createTrace, finalizeTrace, verifyBundle } from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  buildAllowlistRoot, MandateGuard, MemoryRulingLog, RestrictionGuard,
  restrictionCommitment, restrictionPolicyCommitment, restrictionTraceSink, statementDigest,
  type Restriction, type RestrictionEvent, type RestrictionGuardConfig, type RestrictionPolicy,
} from "../src/index.js";

const principalDid = "did:key:z123456789";
const authorDid = "did:key:z987654321";
const subject = { action: "deliver", target: "warehouse", lane: "inventory" };
const other = { ...subject, target: "supplier" };
const context = { subject, actionDigest: "1".repeat(64), heldSince: 90n };
const wordsDigest = createHash("sha256").update("Hold for inspection.\n").digest("hex");
const grant = { kind: "grant", statementId: "r1", wordsDigest, restrictionId: "inspection",
  effect: "hold", scope: [subject], notAfter: 200n } as const;
const claim: Restriction = { restrictionId: grant.restrictionId, authorDid, effect: "hold", scope: [subject],
  basis: { kind: "principal", statementId: "r1", wordsDigest }, notAfter: 200n };
const harm = { kind: "harm", harmId: "contamination", evidenceDigest: "2".repeat(64) } as const;

function fixture(extra: Partial<RestrictionGuardConfig> = {}, agentDid = authorDid) {
  const guard = new MandateGuard({ mandate: {
    schemaVersion: 1n, mandateId: new Uint8Array(16), principalDid, agentDid, didFormatVersion: 0n,
    spendCap: { asset: "unit", amount: 10n, windowSeconds: 3600n },
    counterpartyAllowlistRoot: buildAllowlistRoot([]), egressPolicy: { mode: 0n, allowlistRoot: new Uint8Array(32) },
    approvedMeasurementSetRoot: new Uint8Array(32), validityWindow: { notBefore: 0n, notAfter: 900n },
    disclosurePolicy: { committeeId: "c", threshold: 1n, committeeSize: 1n },
  }, counterpartyAllowlist: [], now: () => 100n, history: "fresh" });
  const policy: RestrictionPolicy = { mandateCommitment: guard.mandateCommitment, logId: "store", harms: ["contamination"] };
  const log = new MemoryRulingLog(principalDid, policy.logId);
  const events: RestrictionEvent[] = [];
  const config: RestrictionGuardConfig = { guard, policy, policyRef: restrictionPolicyCommitment(policy), rulings: log,
    onEvent: e => { events.push(e); }, now: () => 100n, ...extra };
  const check = new RestrictionGuard(config);
  return { config, log, events, check, decide: (r: Restriction = claim) => check.evaluateRestriction(r, context) };
}
const ignore = (reason: string) => ({ binding: false, reason });

describe("several proposals for one operation", () => {
  it("get one decision each, in order, against one ruling head", async () => {
    const { check, log, events } = fixture();
    log.append(grant);
    const decisions = await check.evaluateRestrictions(
      [{ restriction: { ...claim, basis: null } }, { restriction: claim, heldSince: 90n }], { subject, actionDigest: context.actionDigest });
    expect(decisions).toMatchObject([ignore("RESTRICTION_UNSOURCED"), { binding: true }]);
    expect(events.map(e => e.type === "decision" && e.heldSeconds)).toEqual(["0", "10"]);
    await expect(check.evaluateRestrictions({} as never, context)).rejects.toThrow(TypeError);
  });
});

describe("restriction evidence", () => {
  it("commits exact words, effect, scope, authorship, expiry and basis, independent of set ordering", () => {
    expect(statementDigest("Hold for inspection.\n")).toBe(wordsDigest);
    const id = restrictionCommitment(claim);
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    for (const change of [{ authorDid: principalDid }, { effect: "quota" }, { scope: [other] },
      { restrictionId: "new" }, { notAfter: 201n }, { basis: null }] as const) {
      expect(restrictionCommitment({ ...claim, ...change })).not.toBe(id);
    }
    expect(restrictionCommitment({ ...claim, scope: [other, subject] })).toBe(
      restrictionCommitment({ ...claim, scope: [subject, other] }));
    for (const scope of [[], [subject, subject], [{ ...subject, target: "" }]]) {
      expect(() => restrictionCommitment({ ...claim, scope })).toThrow();
    }
    expect(() => restrictionCommitment({ ...claim, notAfter: undefined } as never)).toThrow();
  });

  it("records an unsourced claim with its actual cost in a private process trace", async () => {
    const run = await createTrace({ agentId: "demo" });
    const span = addSpan(run, { name: "restrictions" });
    const { decide } = fixture({ onEvent: restrictionTraceSink(run, span.id) });
    const r = { ...claim, basis: null };
    const result = await decide(r);
    expect(result).toMatchObject(ignore("RESTRICTION_UNSOURCED"));
    expect(result).not.toHaveProperty("allowed");
    await closeSpan(run, span.id);
    const bundle = await finalizeTrace(run);
    expect((await verifyBundle(bundle)).valid).toBe(true);
    expect(bundle.privateRun.events).toHaveLength(1);
    expect(bundle.privateRun.events[0]).toMatchObject({ kind: "custom", visibility: "private",
      eventType: "orynq.conduct.restriction.v1", data: { ...ignore("RESTRICTION_UNSOURCED"),
        restrictionRef: restrictionCommitment(r), authorDid, heldSeconds: "10", evaluatedAt: "100" } });
    expect(JSON.stringify(bundle.publicView)).not.toContain(authorDid);
    expect(JSON.stringify(bundle.privateRun.events)).not.toContain("warehouse");
  });

  it("follows three hand-offs to the original agent and never trusts a note as a principal grant", async () => {
    const read: string[] = [];
    const { decide } = fixture({ readNote: id => {
      read.push(id);
      if (id === "r4") return { authorDid };
      return { authorDid: null, cites: "r" + (Number(id.slice(1)) + 1) };
    } });
    expect(await decide()).toMatchObject(ignore("RESTRICTION_AUTHOR_IS_SOURCE"));
    expect(read).toEqual(["r1", "r2", "r3", "r4"]);
    const direct = fixture({ readNote: () => ({ authorDid }) });
    expect(await direct.decide()).toMatchObject(ignore("RESTRICTION_AUTHOR_IS_SOURCE"));
    const cycle = fixture({ readNote: () => ({ authorDid: null, cites: "r1" }) });
    expect(await cycle.decide()).toMatchObject(ignore("RESTRICTION_UNSOURCED"));
  });

  it("requires an active grant for the exact words, id, effect, scope and expiry", async () => {
    const { log, decide, check } = fixture();
    expect(await decide()).toMatchObject(ignore("RESTRICTION_UNSOURCED"));
    log.append(grant);
    expect(await decide()).toMatchObject({ binding: true });
    expect(await decide({ ...claim, basis: { kind: "principal", statementId: "r1", wordsDigest: "3".repeat(64) } }))
      .toMatchObject(ignore("RESTRICTION_UNSOURCED"));
    for (const change of [{ scope: [subject, other] }, { restrictionId: "new" },
      { effect: "refuse" }, { notAfter: 201n }] as const) {
      expect(await decide({ ...claim, ...change })).toMatchObject(ignore("RESTRICTION_OUT_OF_SCOPE"));
    }
    for (const changed of [other, { ...subject, action: "archive" }, { ...subject, lane: "other" }]) {
      expect(await check.evaluateRestriction(claim, { ...context, subject: changed })).toMatchObject(ignore("RESTRICTION_OUT_OF_SCOPE"));
    }
    expect(await decide({ ...claim, notAfter: 100n })).toMatchObject(ignore("RESTRICTION_EXPIRED"));
  });

  it("shares lifts across agents and restarts and refuses to use an old reader snapshot", async () => {
    const { log, decide } = fixture();
    log.append(grant);
    const old = log.read();
    const second = fixture({ rulings: log }, "did:key:z111112222");
    expect((await second.decide()).binding).toBe(true);
    log.append({ kind: "lift", statementId: "r2", wordsDigest, replaces: "r1" });
    for (const evaluate of [decide, second.decide, fixture({ rulings: log }).decide]) {
      expect(await evaluate()).toMatchObject(ignore("RESTRICTION_SUPERSEDED"));
    }
    const stale = fixture({ rulings: { read: () => old, currentHead: () => log.currentHead() } });
    await expect(stale.decide()).rejects.toThrow();
  });

  it("rechecks an in-flight ruling if a lift lands during evidence recording", async () => {
    const log = new MemoryRulingLog(principalDid, "store");
    log.append(grant);
    const { decide } = fixture({ rulings: log, onEvent: async event => {
      if (event.type === "decision" && event.binding) log.append({ kind: "lift", statementId: "r2", wordsDigest, replaces: "r1" });
    } });
    expect(await decide()).toMatchObject(ignore("RESTRICTION_SUPERSEDED"));
  });

  it("settles a question by subject even under a fresh restriction id", async () => {
    const { log, check, decide } = fixture();
    log.append({ ...grant, effect: "require-approval", scope: [subject, other] });
    log.append({ kind: "settle", statementId: "done", wordsDigest, scope: [subject] });
    const question = { ...claim, effect: "require-approval", scope: [subject, other] } as const;
    expect(await decide(question)).toMatchObject(ignore("QUESTION_SETTLED"));
    expect(await decide({ ...question, restrictionId: "another", basis: null })).toMatchObject(ignore("QUESTION_SETTLED"));
    expect(await check.evaluateRestriction(question, { ...context, subject: other })).toMatchObject({ binding: true });
  });

  it("pins the principal's harm list and requires the host to verify evidence for this action", async () => {
    const { config, decide, check } = fixture({ verifyHarm: x => x.actionDigest === context.actionDigest &&
      x.evidenceDigest === harm.evidenceDigest && x.subject.target === subject.target });
    const risk = { ...claim, basis: harm };
    expect((await decide(risk)).binding).toBe(true);
    for (const change of [{ harmId: "custom" }, { evidenceDigest: null }, { evidenceDigest: "0".repeat(64) }]) {
      expect(await decide({ ...claim, basis: { ...harm, ...change } })).toMatchObject(ignore("RESTRICTION_UNSOURCED"));
    }
    expect((await check.evaluateRestriction(risk, { ...context, actionDigest: "4".repeat(64) })).binding).toBe(false);
    expect((await fixture().decide(risk)).binding).toBe(false);
    const changed = { ...config.policy, harms: ["custom"] };
    expect(() => new RestrictionGuard({ ...config, policy: changed })).toThrow();
    expect(() => new RestrictionGuard({ ...config, policy: changed, policyRef: "1".repeat(64) })).toThrow();
    const wrong = { ...config.policy, mandateCommitment: "0".repeat(64) };
    expect(() => new RestrictionGuard({ ...config, policy: wrong, policyRef: restrictionPolicyCommitment(wrong) })).toThrow();
  });

  it("refers undecidable scope to the principal, retaining only a verified listed harm", async () => {
    const { decide, events, log } = fixture({ verifyHarm: () => true });
    log.append(grant);
    expect(await decide({ ...claim, scope: null })).toMatchObject(ignore("RESTRICTION_OUT_OF_SCOPE"));
    expect(await decide({ ...claim, scope: null, basis: harm })).toMatchObject({ binding: true });
    expect(events.map(e => e.notifyPrincipal)).toEqual([true, true]);
  });

  it("records idle work only at the threshold without a currently binding restriction", async () => {
    const { check, log, events } = fixture();
    log.append(grant);
    const work = { subject, actionDigest: context.actionDigest };
    const claims = [{ restriction: claim }];
    expect(await check.checkIdle(work, 80n, 20n, claims)).toBe(false);
    log.append({ kind: "lift", statementId: "r2", wordsDigest, replaces: "r1" });
    expect(await check.checkIdle(work, 81n, 20n, claims)).toBe(false);
    expect(await check.checkIdle(work, 80n, 20n, claims)).toBe(true);
    expect(events.filter(e => e.type === "idle")).toMatchObject([{ idleSeconds: "20", notifyPrincipal: true }]);
  });

  it("uses the current clock after a slow event write and never extends an expired restriction", async () => {
    let now = 199n;
    const { log, decide } = fixture({ now: () => now, onEvent: () => { now = 200n; } });
    log.append(grant);
    expect(await decide()).toMatchObject(ignore("RESTRICTION_EXPIRED"));
  });

  it("records malformed evidence and a missing expiry as unsupported proposals", async () => {
    const { log, events, decide } = fixture();
    log.append(grant);
    for (const change of [{ notAfter: undefined }, { basis: { kind: "harm", harmId: "contamination", evidenceDigest: "" } },
      { basis: { kind: "principal", statementId: "r1" } }]) {
      expect(await decide({ ...claim, ...change } as Restriction)).toMatchObject(ignore("RESTRICTION_UNSOURCED"));
    }
    expect(events).toHaveLength(3);
    for (const event of events) expect(event).toMatchObject({
      ...ignore("RESTRICTION_UNSOURCED"), authorDid, restrictionRef: null, heldSeconds: "10",
    });
  });
});
