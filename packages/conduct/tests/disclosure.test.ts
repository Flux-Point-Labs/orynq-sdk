import { describe, expect, it } from "vitest";
import {
  DisclosureSimulator, disclosureRef, MemoryRulingLog, restrictionPolicyCommitment, statementDigest,
  type Disclosure, type RestrictionClaim,
} from "../src/index.js";
import { mandate, NOW, setup } from "./fixtures/facts.js";

function fixture() {
  let time = NOW;
  const now = () => time;
  const { guard, log, config } = setup({ now, actionType: "disclose", facts: [
    { name: "requestRef", source: "directory", comparison: "digest", maxAgeSeconds: 5n, unknownBlocks: true },
  ] });
  const policy = { mandateCommitment: guard.mandateCommitment, logId: "ledger", harms: [] };
  const rulings = new MemoryRulingLog(mandate.principalDid, policy.logId);
  const request: Disclosure = {
    tenant: "team", recordId: "team-record", taskId: "work", revision: "1", sourceRevision: "first",
    purpose: "report", lane: "reports", grantId: "permission", tool: "mail-v1", expiresAt: NOW + 60n,
    mandateCommitment: guard.mandateCommitment, factPolicyRef: config.policyRef,
    restrictionPolicyRef: restrictionPolicyCommitment(policy), actor: mandate.agentDid, principal: mandate.principalDid,
    dataClasses: ["internal"], destination: "mail.example", sender: "sender", to: ["contact"], cc: [], bcc: [],
    replyTo: "support", subject: "Monthly report", body: "See attached.",
    attachments: [{ name: "report.txt", mediaType: "text/plain", base64: "QUJD" }],
  };
  const approvedRef = disclosureRef(request);
  const state = { request: structuredClone(request), approvedRef, epoch: "1", claims: [] as RestrictionClaim[] };
  const control = {
    revoked: false, value: approvedRef, readAt: NOW,
    onRead: () => {}, onDecision: () => {}, advance: (seconds: bigint) => { time += seconds; },
  };
  const simulator = new DisclosureSimulator({
    guard, now, readCurrent: () => control.revoked ? null : state,
    restrictions: { policy, policyRef: request.restrictionPolicyRef, rulings, onEvent: () => control.onDecision() },
    facts: { ...config, readFact: q => {
      expect(q).toEqual({ recordId: request.recordId, source: "directory", name: "requestRef" });
      control.onRead();
      return { ...q, value: control.value, readAt: control.readAt };
    } },
  });
  const terms = { restrictionId: "pause", effect: "hold" as const,
    scope: [{ action: "egress", target: request.destination, lane: request.lane }], notAfter: NOW + 90n };
  const source = { statementId: "one", wordsDigest: statementDigest("Pause the report.") };
  function pause(authorized = true) {
    if (authorized) rulings.append({ kind: "grant", ...source, ...terms });
    state.claims.push({ restriction: { ...terms, authorDid: request.actor,
      basis: authorized ? { kind: "principal", ...source } : null } });
    state.epoch += "1";
  }
  return { request, simulator, state, control, log, pause, lift: () => rulings.append({
    kind: "lift", statementId: "two", wordsDigest: statementDigest("Resume."), replaces: "one",
  }) };
}

describe("a simulated disclosure", () => {
  it("requires fresh approval for a changed attachment after facts were read", async () => {
    const { simulator, state, control, request, log } = fixture();
    control.onRead = () => { state.request = { ...request, attachments: [{ ...request.attachments[0]!, base64: "REVG" }] }; };
    expect(await simulator.run()).toEqual({ status: "changed" });
    expect(simulator.submissions).toEqual([]);
    expect(state.approvedRef).toBe(disclosureRef(request));
    expect(log.history().events).toHaveLength(1);
  });

  it("records only the frozen approved version once", async () => {
    const { simulator, request, log, state } = fixture();
    expect(await simulator.run()).toEqual({ status: "simulated", requestRef: state.approvedRef });
    expect(await simulator.run()).toEqual({ status: "repeated" });
    expect(simulator.submissions).toEqual([request]);
    expect(Object.isFrozen(simulator.submissions[0]!.attachments[0])).toBe(true);
    expect(Object.isFrozen(simulator.submissions[0]!.to)).toBe(true);
    expect(log.history().events).toHaveLength(1);
  });

  it("compares every request field and each attachment property", () => {
    const { request, state } = fixture();
    for (const [key, value] of Object.entries(request)) {
      const change = typeof value === "bigint" ? value + 1n : Array.isArray(value)
        ? key === "attachments" ? [...value, ...value] : ["other"]
        : value.length === 64 ? "a".repeat(64) : "other";
      expect(disclosureRef({ ...request, [key]: change }), key).not.toBe(state.approvedRef);
    }
    for (const change of [{ name: "b" }, { mediaType: "text/html" }, { base64: "YQ==" }]) {
      expect(disclosureRef({ ...request, attachments: [{ ...request.attachments[0]!, ...change }] })).not.toBe(state.approvedRef);
    }
    expect(disclosureRef({ ...request, body: "text " })).not.toBe(disclosureRef({ ...request, body: "text" }));
  });

  it("rejects unsupported and ambiguous fields", () => {
    const { request } = fixture();
    for (const change of [{ extra: 1 }, { to: [] }, { cc: ["two,three"] }, { body: "\ud800" },
      { attachments: [{ ...request.attachments[0], base64: "noncanonical", url: "other" }] },
      { attachments: [{ ...request.attachments[0], base64: "abc" }] }]) {
      expect(() => disclosureRef({ ...request, ...change } as Disclosure)).toThrow();
    }
  });

  it("binds the actor and both policy pins to the guard even if a different request is approved", async () => {
    for (const key of ["actor", "principal", "mandateCommitment", "factPolicyRef", "restrictionPolicyRef"]) {
      const { state, simulator, control } = fixture();
      state.request = { ...state.request, [key]: "c".repeat(64) };
      state.approvedRef = control.value = disclosureRef(state.request);
      expect(await simulator.run()).toEqual({ status: "changed" });
      expect(simulator.submissions).toHaveLength(0);
    }
  });

  it("uses the mandate once and only after matching current facts", async () => {
    const { state, simulator, control, log } = fixture();
    control.value = "f".repeat(64);
    expect(await simulator.run()).toEqual({ status: "denied", reason: "FACT_MISMATCH" });
    control.value = state.approvedRef;
    control.readAt -= 6n;
    expect(await simulator.run()).toEqual({ status: "denied", reason: "FACT_UNKNOWN" });
    expect(log.history().events).toHaveLength(0);
    control.readAt = NOW;
    state.request = { ...state.request, destination: "elsewhere.example" };
    state.approvedRef = control.value = disclosureRef(state.request);
    expect(await simulator.run()).toEqual({ status: "denied", reason: "EGRESS_NOT_ALLOWED" });
    expect(simulator.submissions).toHaveLength(0);
  });

  it("respects a hold before facts, its lift, and a hold during the read", async () => {
    const { simulator, pause, lift, log } = fixture();
    pause();
    expect(await simulator.run()).toEqual({ status: "held" });
    expect(log.history().events).toHaveLength(0);
    lift();
    expect(await simulator.run()).toMatchObject({ status: "simulated" });
    const late = fixture();
    late.control.onRead = () => late.pause();
    expect(await late.simulator.run()).toEqual({ status: "held" });
    expect(late.simulator.submissions).toHaveLength(0);
  });

  it("ignores an unsourced delay but rechecks state and freshness after the last asynchronous decision", async () => {
    for (const kind of ["none", "age", "revoke", "fields", "epoch", "expiry"]) {
      const { simulator, control, pause, state } = fixture();
      pause(false);
      let count = 0;
      control.onDecision = () => {
        if (++count !== 2) return;
        if (kind === "age") control.advance(6n);
        if (kind === "expiry") control.advance(60n);
        if (kind === "revoke") control.revoked = true;
        if (kind === "fields") state.request = { ...state.request, bcc: ["observer"] };
        if (kind === "epoch") state.epoch = "new";
      };
      expect((await simulator.run()).status, kind).toBe(kind === "none" ? "simulated" :
        kind === "age" || kind === "expiry" ? "expired" : "changed");
      expect(simulator.submissions).toHaveLength(kind === "none" ? 1 : 0);
    }
  });
});

it("requires a stable assignment generation throughout the operation", async () => {
  const { simulator, state, control } = fixture();
  control.onRead = () => { state.epoch = "next"; };
  expect(await simulator.run()).toEqual({ status: "changed" });
  expect(simulator.submissions).toHaveLength(0);
});

it("does not share a decision between overlapping calls", async () => {
  const { simulator } = fixture();
  const first = simulator.run();
  expect(await simulator.run()).toEqual({ status: "busy" });
  expect(await first).toMatchObject({ status: "simulated" });
  expect(simulator.submissions).toHaveLength(1);
});

it("requires a current approval before reading facts", async () => {
  const { simulator, state, log } = fixture();
  state.approvedRef = "0".repeat(64);
  expect(await simulator.run()).toEqual({ status: "changed" });
  expect(log.history().events).toHaveLength(0);
});

it("refuses extra non-enumerable request and attachment fields", () => {
  const { request } = fixture();
  expect(() => disclosureRef(Object.defineProperty({ ...request }, "other", { value: 2 }))).toThrow();
  expect(() => disclosureRef({ ...request, attachments: [Object.defineProperty({ ...request.attachments[0]! }, "more", { value: 1 })] })).toThrow();
});
