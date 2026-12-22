import { describe, expect, it, vi } from "vitest";
import {
  buildAllowlistRoot, MandateGuard, MemoryGuardLog, MemoryRulingLog, RestrictionGuard,
  restrictionPolicyCommitment, type GuardEventSink, type MandateV1, type Restriction,
} from "../src/index.js";

const pay = { kind: "payment", asset: "unit", amount: 6n, counterparty: "supplier", timestamp: 7200n } as const;
const scope = [{ action: "payment", target: "supplier", lane: "orders" }];
const mandate: MandateV1 = {
  schemaVersion: 1n, mandateId: new Uint8Array(16), principalDid: "did:key:z123456789", agentDid: "did:key:z987654321",
  didFormatVersion: 0n, spendCap: { asset: "unit", amount: 10n, windowSeconds: 3600n },
  counterpartyAllowlistRoot: buildAllowlistRoot(["supplier"]), egressPolicy: { mode: 0n, allowlistRoot: new Uint8Array(32) },
  approvedMeasurementSetRoot: new Uint8Array(32), validityWindow: { notBefore: 0n, notAfter: 7300n },
  disclosurePolicy: { committeeId: "c", threshold: 1n, committeeSize: 1n },
};
const terms = { restrictionId: "review", effect: "hold", scope, notAfter: 7250n } as const;
const source = { statementId: "decision", wordsDigest: "a".repeat(64) };
const claimed: Restriction = { ...terms, authorDid: mandate.agentDid, basis: null };
const signedOff: Restriction = { ...claimed, basis: { kind: "principal", ...source } };

function setup(now = () => 7200n, trace: () => Promise<void> = async () => {}, sink?: GuardEventSink) {
  const log = new MemoryGuardLog();
  const guard = new MandateGuard({
    mandate, counterpartyAllowlist: ["supplier"], history: "fresh", now,
    onEvent: sink ?? ((event, previous) => log.append(event, previous)),
  });
  const policy = { mandateCommitment: guard.mandateCommitment, logId: "demo", harms: [] };
  const rulings = new MemoryRulingLog(mandate.principalDid, policy.logId);
  rulings.append({ kind: "grant", ...terms, ...source });
  const onEvent = vi.fn(trace);
  const host = new RestrictionGuard({ guard, policy, policyRef: restrictionPolicyCommitment(policy), rulings, onEvent, now });
  return { log, guard, host, onEvent };
}

describe("mandate enforcement with restrictions", () => {
  it("still enforces the spend cap after ignoring an unsupported hold", async () => {
    const { host, log, onEvent, guard } = setup();
    const claims = [{ restriction: claimed }];
    const first = await host.enforceAsync(pay, "orders", claims);
    expect(first).toMatchObject({
      held: false, decisions: [{ binding: false, reason: "RESTRICTION_UNSOURCED" }], mandate: { allowed: true },
    });
    expect(first.decisions[0]).not.toHaveProperty("allowed");
    expect(await host.enforceAsync(pay, "orders", claims)).toMatchObject({
      held: false, mandate: { allowed: false, reason: "SPEND_CAP_EXCEEDED" },
    });
    expect(guard.spentInWindow(pay.timestamp)).toBe(6n);
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(log.history().events.map(e => e.type)).toEqual(["orynq.conduct.guard.action.v1", "orynq.conduct.guard.denial.v1"]);
  });

  it("preserves egress denial with no claims and with an unsupported hold", async () => {
    const { host, log } = setup();
    const egress = { kind: "egress", timestamp: pay.timestamp, destination: "remote" } as const;
    const restriction = { ...claimed, scope: [{ action: egress.kind, target: egress.destination, lane: "orders" }] };
    for (const claims of [[], [{ restriction }]]) {
      expect(await host.enforceAsync(egress, "orders", claims)).toMatchObject({
        held: false, mandate: { allowed: false, reason: "EGRESS_DENIED" },
      });
    }
    expect(log.history().events).toHaveLength(2);
  });

  it("records all claims and leaves the budget untouched if any restriction binds", async () => {
    const { host, guard, log, onEvent } = setup();
    const result = await host.enforceAsync(pay, "orders", [{ restriction: claimed }, { restriction: signedOff }]);
    expect(result).toMatchObject({ held: true, decisions: [{ binding: false }, { binding: true }] });
    expect(result).not.toHaveProperty("mandate");
    expect(result).not.toHaveProperty("allowed");
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(guard.spentInWindow(pay.timestamp)).toBe(0n);
    expect(log.history().events).toHaveLength(0);
  });

  it("derives scope from the host lane and actual target before applying the mandate", async () => {
    const { host } = setup();
    const claims = [{ restriction: signedOff }];
    expect(await host.enforceAsync(pay, "another", claims)).toMatchObject({
      held: false, decisions: [{ binding: false, reason: "RESTRICTION_OUT_OF_SCOPE" }], mandate: { allowed: true },
    });
    expect(await host.enforceAsync({ ...pay, counterparty: "another" }, "orders", claims)).toMatchObject({
      held: false, decisions: [{ binding: false, reason: "RESTRICTION_OUT_OF_SCOPE" }],
      mandate: { allowed: false, reason: "COUNTERPARTY_NOT_ALLOWED" },
    });
  });

  it("enforces the action snapshotted before the trace was awaited", async () => {
    const action = { ...pay, counterparty: "another" };
    const { host, log } = setup(undefined, async () => { action.counterparty = "supplier"; });
    expect(await host.enforceAsync(action, "orders", [{ restriction: claimed }])).toMatchObject({
      held: false, mandate: { allowed: false, reason: "COUNTERPARTY_NOT_ALLOWED" },
    });
    expect(log.history().events[0]?.action).toMatchObject({ counterparty: "another" });
  });

  it("uses the mandate clock at enforcement even if the action was prepared earlier", async () => {
    const { host } = setup(() => 7300n);
    expect(await host.enforceAsync(pay, "orders", [])).toMatchObject({
      held: false, mandate: { allowed: false, reason: "MANDATE_EXPIRED" },
    });
  });

  it("propagates a failed restriction trace before charging, and a failed mandate append before release", async () => {
    const { host, log } = setup(undefined, async () => { throw new Error("trace failed"); });
    await expect(host.enforceAsync(pay, "orders", [{ restriction: claimed }])).rejects.toThrow("trace failed");
    expect(log.history().events).toHaveLength(0);
    const second = setup(undefined, undefined, async () => { throw new Error("append failed"); });
    await expect(second.host.enforceAsync(pay, "orders", [])).rejects.toThrow("append failed");
  });
});
