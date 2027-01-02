import { ed25519 } from "@noble/curves/ed25519.js";
import { expect, it } from "vitest";
import {
  buildAllowlistRoot, bytesToHex, MandateGuard, MemoryGuardLog, payerEffectInvoice, readPayerEffect, reconcileConductEffects, type ConductEffect, type GuardEvent,
} from "../src/index.js";
import { mandate, NOW } from "./fixtures/k1/mandate.mjs";

const key = (i: number) => bytesToHex(ed25519.getPublicKey(new Uint8Array(32).fill(i)));
const actors = { operatorKey: key(1), observerKey: key(2), windowSeconds: 3600n };
const log = new MemoryGuardLog();
const destinations = ["api.example.com"];
const guard = new MandateGuard({
  mandate: { ...mandate(), egressPolicy: { mode: 1n, allowlistRoot: buildAllowlistRoot(destinations) } },
  counterpartyAllowlist: ["supplier"], egressAllowlist: destinations, history: "fresh", now: () => NOW + 1n, onEvent: log.append.bind(log),
});
guard.enforce({ kind: "egress", destination: destinations[0]!, timestamp: NOW });
guard.enforce({ kind: "egress", destination: "other.example.com", timestamp: NOW });
const [approved, denied] = log.history().events;
const effect: ConductEffect = { source: "tool", mandateCommitment: approved!.mandateCommitment, seq: 0n,
  actionDigest: approved!.actionDigest, timestamp: NOW + 1n, effectId: "tool-1" };
const match = (...effects: ConductEffect[]) => reconcileConductEffects(actors, log.history().events, effects);

it("reports missing, extra and duplicate effects as single-operator observations", () => {
  expect(match(effect)).toEqual({ assurance: "single-operator", observations: [] });
  expect(match().observations).toEqual([{ kind: "approval-without-effect", window: NOW / 3600n, approval: approved }]);
  expect(match(effect, effect).observations[0]?.kind).toBe("duplicate-effect");
  expect(match(effect, { ...effect, effectId: "tool-2" }).observations[0]?.kind).toBe("effect-without-approval");
  expect(match(effect, { ...effect, seq: denied!.seq, effectId: "tool-2" }).observations[0]?.kind).toBe("effect-without-approval");
});
it("matches the mandate, sequence, action and window together", () => {
  for (const change of [{ seq: 5n }, { actionDigest: "11".repeat(32) }, { mandateCommitment: "33".repeat(32) }, { timestamp: NOW }, { timestamp: NOW + 3600n }]) {
    expect(match({ ...effect, ...change }).observations.map(o => o.kind).sort()).toEqual(["approval-without-effect", "effect-without-approval"]);
  }
});
it("requires distinct operator and observer keys without inferring independent operation", () => {
  for (const observerKey of [actors.operatorKey, "00".repeat(32), ""]) {
    expect(() => reconcileConductEffects({ ...actors, observerKey }, [], [])).toThrow(/observer/);
  }
});

const settlement = { amountUnits: "10000000", asset: "lovelace", payTo: "supplier" };
const iso = (time: bigint) => new Date(Number(time) * 1000).toISOString();
const missing = ["effect-without-approval", "approval-without-effect"];

function paymentCase(eventVersion: 1 | 2) {
  const history = new MemoryGuardLog();
  const payments = new MandateGuard({ eventVersion, mandate: mandate(), counterpartyAllowlist: ["supplier"],
    history: "fresh", now: () => NOW + 2n, onEvent: history.append.bind(history) });
  const payment = { kind: "payment", amount: 10_000_000n, asset: "lovelace", counterparty: "supplier", timestamp: NOW } as const;
  payments.enforce(payment);
  payments.enforce(payment);
  const events = history.history().events;
  const approval = events[0]!;
  const status = { status: "confirmed" as const, invoiceId: payerEffectInvoice(approval), txHash: "ab".repeat(32),
    settledAt: iso(NOW + 3n), settlement: { ...settlement } };
  const kinds = (...effects: ConductEffect[]) => reconcileConductEffects(actors, events, effects).observations.map(o => o.kind);
  return { approval, deniedPayment: events[1]!, status, kinds };
}

it.each([1, 2] as const)("matches the settled output to the exact v%i payment", version => {
  const { status, kinds, deniedPayment } = paymentCase(version);
  const paid = readPayerEffect(status);
  expect(kinds(paid)).toEqual([]);
  expect(kinds(readPayerEffect({ ...status, status: "consumed" }))).toEqual([]);
  expect(kinds(paid, readPayerEffect({ ...status, txHash: "0x" + status.txHash.toUpperCase() }))).toEqual(["duplicate-effect"]);
  for (const change of [{ amountUnits: "1" }, { amountUnits: "10000001" }, { asset: "other" }, { payTo: "different" }]) {
    const other = readPayerEffect({ ...status, settlement: { ...settlement, ...change } });
    expect(kinds(other)).toEqual(missing);
    expect(kinds(other, readPayerEffect({ ...status, txHash: "ba".repeat(32) }))).toEqual(["effect-without-approval"]);
  }
  expect(kinds(readPayerEffect({ ...status, settledAt: iso(NOW + 1n) }))).toEqual(missing);
  expect(kinds(readPayerEffect({ ...status, settledAt: iso(NOW + 3600n) }))).toEqual(missing);
  expect(() => payerEffectInvoice(deniedPayment)).toThrow();
  expect(() => payerEffectInvoice(approved!)).toThrow();
});

it("retains unknown invoices as independent observations", () => {
  const { status, kinds } = paymentCase(1);
  const other = readPayerEffect({ ...status, invoiceId: "other" });
  expect(reconcileConductEffects(actors, [], [other]).observations).toEqual([
    { kind: "effect-without-approval", window: NOW / 3600n, effect: other },
  ]);
  expect(kinds(other)).toEqual(missing);
});

it("requires an exact, positive uint64 amount, asset and payee from the settlement source", () => {
  const { status, kinds } = paymentCase(1);
  for (const change of [{ status: "submitted" }, { error: "failed" }, { txHash: "" }, { settledAt: "2026-02-31T12:00:00Z" },
    { settlement: undefined }, { settlement: null },
    ...["0", "-1", "001", "1.0", "1e7", "18446744073709551616", 10000000, undefined].map(amountUnits =>
      ({ settlement: { ...settlement, amountUnits } })),
    { settlement: { ...settlement, asset: "" } }, { settlement: { ...settlement, payTo: "" } }]) {
    expect(() => readPayerEffect({ ...status, ...change } as never)).toThrow();
  }
  expect(() => kinds({ source: "payer", effectId: status.txHash, invoiceId: status.invoiceId, timestamp: NOW + 4n } as ConductEffect)).toThrow();
});

it("keeps payment and tool evidence separate and binds the invoice to its mandate, sequence and action", () => {
  const { approval, status, kinds } = paymentCase(1);
  const purportedTool = { ...effect, mandateCommitment: approval.mandateCommitment, seq: approval.seq,
    actionDigest: approval.actionDigest, timestamp: NOW + 3n };
  expect(kinds(purportedTool)).toEqual(missing);
  for (const other of [{ ...approval, seq: 2n }, { ...approval, mandateCommitment: "33".repeat(32) },
    paymentCase(2).approval] satisfies GuardEvent[]) {
    expect(kinds(readPayerEffect({ ...status, invoiceId: payerEffectInvoice(other) }))).toEqual(missing);
  }
});

it("snapshots actual payer fields before treating the receipt as evidence", () => {
  const { status, kinds } = paymentCase(2);
  status.settlement.payTo = "different";
  const observed = readPayerEffect(status);
  status.settlement.payTo = "supplier";
  expect(kinds(observed)).toEqual(missing);
});
