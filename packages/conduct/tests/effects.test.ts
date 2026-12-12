import { ed25519 } from "@noble/curves/ed25519.js";
import { expect, it } from "vitest";
import {
  bytesToHex, MandateGuard, MemoryGuardLog, payerEffectInvoice, readPayerEffect, reconcileConductEffects, type ConductEffect,
} from "../src/index.js";
import { mandate, NOW } from "./fixtures/k1/mandate.mjs";

const key = (i: number) => bytesToHex(ed25519.getPublicKey(new Uint8Array(32).fill(i)));
const actors = { operatorKey: key(1), observerKey: key(2), windowSeconds: 3600n };
const log = new MemoryGuardLog();
const guard = new MandateGuard({ mandate: mandate(), counterpartyAllowlist: ["supplier"], history: "fresh", now: () => NOW, onEvent: log.append.bind(log) });
const payment = { kind: "payment", amount: 10_000_000n, asset: "lovelace", counterparty: "supplier", timestamp: NOW } as const;
guard.enforce(payment);
guard.enforce(payment);
const [approved, denied] = log.history().events;
const effect: ConductEffect = { source: "tool", mandateCommitment: approved!.mandateCommitment, seq: 0n,
  actionDigest: approved!.actionDigest, timestamp: NOW, effectId: "tool-1" };
const match = (...effects: ConductEffect[]) => reconcileConductEffects(actors, log.history().events, effects);

it("reports missing, extra and duplicate effects as single-operator observations", () => {
  expect(match(effect)).toEqual({ assurance: "single-operator", observations: [] });
  expect(match().observations).toEqual([{ kind: "approval-without-effect", window: NOW / 3600n, approval: approved }]);
  expect(match(effect, effect).observations[0]?.kind).toBe("duplicate-effect");
  expect(match(effect, { ...effect, effectId: "tool-2" }).observations[0]?.kind).toBe("effect-without-approval");
  expect(match(effect, { ...effect, seq: denied!.seq, effectId: "tool-2" }).observations[0]?.kind).toBe("effect-without-approval");
});
it("matches the mandate, sequence, action and window together", () => {
  for (const change of [{ seq: 5n }, { actionDigest: "11".repeat(32) }, { mandateCommitment: "33".repeat(32) }, { timestamp: NOW + 3600n }]) {
    expect(match({ ...effect, ...change }).observations.map(o => o.kind).sort()).toEqual(["approval-without-effect", "effect-without-approval"]);
  }
});
it("requires distinct operator and observer keys without inferring independent operation", () => {
  for (const observerKey of [actors.operatorKey, "00".repeat(32), ""]) {
    expect(() => reconcileConductEffects({ ...actors, observerKey }, [], [])).toThrow(/observer/);
  }
});
it("binds a settled payer invoice and uses the settlement window", () => {
  const status = { status: "confirmed", invoiceId: payerEffectInvoice(approved!), txHash: "ab".repeat(32),
    settledAt: new Date(Number(NOW) * 1000).toISOString() } as const;
  expect(match(readPayerEffect(status)).observations).toHaveLength(0);
  expect(() => readPayerEffect({ ...status, status: "submitted" })).toThrow();
  const other = readPayerEffect({ ...status, invoiceId: "other" });
  expect(reconcileConductEffects(actors, [], [other]).observations).toEqual([
    { kind: "effect-without-approval", window: NOW / 3600n, effect: other },
  ]);
  expect(match(other).observations.map(o => o.kind)).toEqual(["effect-without-approval", "approval-without-effect"]);
  expect(() => payerEffectInvoice(denied!)).toThrow();
});
