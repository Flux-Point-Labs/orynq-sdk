import { createPublicKey } from "node:crypto";
import type { ToolReceiptEvent } from "@fluxpointstudios/orynq-sdk-process-trace";
import { verifyJwsReceipt } from "./schemes.js";
import { verifyToolReceipt } from "./verify.js";

/** Supply these pins independently of the event. The key is an Ed25519 public key in PEM format. */
export interface ConductToolContext {
  readonly signer: string;
  readonly publicKey: string;
  readonly runId: string;
}

const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
function uint64(value: unknown): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) {
    throw new TypeError("Expected a canonical unsigned 64-bit decimal");
  }
  return BigInt(value);
}

/**
 * Read an executor's signed statement for conduct reconciliation. The JWS must
 * bind this run, the request hash and the full response. This authenticates
 * the executor's report. It cannot establish completeness or independence.
 */
export async function readConductToolEffect(event: ToolReceiptEvent, context: ConductToolContext) {
  const { signer, publicKey, runId } = context;
  const copy = structuredClone(event);
  if (!signer?.trim() || !runId?.trim() || createPublicKey(publicKey).asymmetricKeyType !== "ed25519" ||
      copy.kind !== "tool-receipt" || copy.receipt.scheme !== "jws" || copy.receipt.signer !== signer ||
      !digest(copy.request.hash) || !digest(copy.response.hash)) {
    throw new TypeError("Expected a pinned JWS executor receipt");
  }
  const result = await verifyToolReceipt(copy, {
    keys: { [signer]: publicKey }, keyAlgs: { [signer]: ["EdDSA"] },
    verifiers: { jws: verifyJwsReceipt }, runId, requireCallBinding: true,
  });
  if (!result.verified || !result.callBound) throw new Error("Unverified executor receipt");

  const payload = copy.response.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload) ||
      JSON.stringify(Object.keys(payload).sort()) !== JSON.stringify(["actionDigest", "effectId", "executed", "mandateCommitment", "seq", "timestamp"])) {
    throw new TypeError("Expected a conduct effect response");
  }
  const { executed, effectId, mandateCommitment, actionDigest, seq, timestamp } = payload as Record<string, unknown>;
  if (executed !== true || typeof effectId !== "string" || !effectId.trim() || !digest(mandateCommitment) || !digest(actionDigest)) {
    throw new TypeError("Invalid conduct effect response");
  }
  return { source: "tool" as const, effectId, mandateCommitment, actionDigest, seq: uint64(seq), timestamp: uint64(timestamp) };
}
