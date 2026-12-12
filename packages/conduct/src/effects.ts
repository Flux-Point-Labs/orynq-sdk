import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { PaymentStatus } from "@fluxpointstudios/orynq-sdk-core";
import { hexToBytes } from "./bytes.js";
import { snapshotGuardEvent, type GuardEvent } from "./events.js";

/** The receipt reader authenticates the executor and supplies its effect time in epoch seconds. */
export interface ConductEffect {
  readonly source: "tool" | "payer";
  readonly effectId: string;
  readonly mandateCommitment: string;
  readonly seq: bigint;
  readonly actionDigest: string;
  readonly timestamp: bigint;
}

export type EffectObservation =
  | { kind: "approval-without-effect"; window: bigint; approval: GuardEvent }
  | { kind: "effect-without-approval" | "duplicate-effect"; window: bigint; effect: ConductEffect };

const hash = (s: string) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const uint64 = (v: bigint) => typeof v === "bigint" && v >= 0n && v < 1n << 64n;

function checkKey(key: string, role: string) {
  try {
    if (hash(key)) {
      const point = ed25519.Point.fromHex(hexToBytes(key), false);
      if (!point.isSmallOrder() && point.isTorsionFree()) return;
    }
  } catch { /* Report the role only. */ }
  throw new TypeError(`Invalid ${role} key`);
}

type Reference = Pick<ConductEffect, "mandateCommitment" | "seq" | "actionDigest">;
const reference = (r: Reference) => `${r.mandateCommitment}:${r.seq}:${r.actionDigest}`;

/** Invoice ID the trusted payer assigns to this specific approved action. */
export function payerEffectInvoice(event: GuardEvent): string {
  const approval = snapshotGuardEvent(event);
  if ("reason" in approval || approval.actionKind !== "payment") throw new Error("Expected an approved payment");
  return createHash("sha256").update("orynq:conduct:payer-effect:v1|").update(reference(approval)).digest("hex");
}

/** Read a PaymentStatus from a trusted verification endpoint. Does not verify chain finality. */
export function readPayerEffect(event: GuardEvent, status: PaymentStatus): ConductEffect {
  const approval = snapshotGuardEvent(event);
  const { invoiceId, status: state, txHash, settledAt } = status;
  if (invoiceId !== payerEffectInvoice(approval) || (state !== "confirmed" && state !== "consumed")
    || typeof txHash !== "string" || !/^(?:0x)?[0-9a-fA-F]{64}$/.test(txHash)
    || typeof settledAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(settledAt)) {
    throw new Error("Expected a settled payer receipt for the approval");
  }
  const time = new Date(settledAt);
  if (!(time.getTime() >= 0) || time.toISOString().slice(0, 19) !== settledAt.slice(0, 19)) throw new Error("Invalid settlement time");
  const { mandateCommitment, seq, actionDigest } = approval;
  return { source: "payer", effectId: txHash.toLowerCase().replace(/^0x/, ""), mandateCommitment, seq, actionDigest, timestamp: BigInt(Math.floor(time.getTime() / 1000)) };
}

/** Compare authenticated inputs in epoch-aligned windows. Distinct keys cannot establish separate operators. */
export function reconcileConductEffects(
  { operatorKey, observerKey, windowSeconds }: { operatorKey: string; observerKey: string; windowSeconds: bigint },
  events: readonly GuardEvent[], effects: readonly ConductEffect[],
): { assurance: "single-operator"; observations: EffectObservation[] } {
  checkKey(operatorKey, "operator");
  checkKey(observerKey, "observer");
  if (operatorKey === observerKey) throw new Error("The observer must use a distinct key");
  if (!uint64(windowSeconds) || !windowSeconds) throw new RangeError("Invalid window size");
  const pending = new Map<string, GuardEvent>();
  const positions = new Set<string>();
  const observations: EffectObservation[] = [];
  const match = (r: Reference, window: bigint) => `${window}:${reference(r)}`;
  for (const source of events) {
    const event = snapshotGuardEvent(source);
    const position = `${event.mandateCommitment}:${event.seq}`;
    if (positions.has(position)) throw new Error("Duplicate guard position");
    positions.add(position);
    if (!("reason" in event)) pending.set(match(event, event.timestamp / windowSeconds), event);
  }
  const seen = new Set<string>();
  for (const input of effects) {
    const effect = { ...input };
    if (!hash(effect.mandateCommitment) || !hash(effect.actionDigest) || !uint64(effect.seq) || !uint64(effect.timestamp)
      || !["payer", "tool"].includes(effect.source) || typeof effect.effectId !== "string" || !effect.effectId.trim()) {
      throw new Error("Invalid effect");
    }
    const window = effect.timestamp / windowSeconds;
    const id = `${effect.source}:${effect.effectId}`;
    if (seen.has(id)) observations.push({ kind: "duplicate-effect", window, effect });
    else if (!pending.delete(match(effect, window))) observations.push({ kind: "effect-without-approval", window, effect });
    seen.add(id);
  }
  for (const approval of pending.values()) observations.push({ kind: "approval-without-effect", window: approval.timestamp / windowSeconds, approval });
  return { assurance: "single-operator", observations };
}
