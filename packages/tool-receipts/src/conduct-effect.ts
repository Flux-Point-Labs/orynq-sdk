import { createPublicKey } from "node:crypto";
import type { ToolReceiptEvent } from "@fluxpointstudios/orynq-sdk-process-trace";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hashToolPayload } from "./record.js";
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

function primeOrder(bytes: Uint8Array): boolean {
  const point = ed25519.Point.fromHex(bytes, false);
  return !point.isSmallOrder() && point.isTorsionFree();
}

function requireExecutorKey(pem: string): void {
  try {
    if (typeof pem === "string") {
      const key = createPublicKey(pem);
      const canonical = key.export({ type: "spki", format: "pem" }).toString();
      const supplied = pem.replaceAll("\r\n", "\n");
      if (key.asymmetricKeyType === "ed25519" && (supplied === canonical || supplied === canonical.slice(0, -1))) {
        // An Ed25519 SubjectPublicKeyInfo ends in the 32-byte compressed point.
        const spki = key.export({ type: "spki", format: "der" });
        if (primeOrder(spki.subarray(-32))) return;
      }
    }
  } catch { /* Never include supplied key material in diagnostics. */ }
  throw new TypeError("Invalid executor key");
}

function checkEnvelope(receipt: ToolReceiptEvent["receipt"], signer: string): boolean {
  const { signedPayload, signature } = receipt;
  if (typeof signedPayload !== "string" || typeof signature !== "string") return false;
  const parts = signedPayload.split(".");
  if (parts.length !== 2 && (parts.length !== 3 || parts[2] !== signature)) return false;
  const [header, body] = parts;
  if (!header || !body || ![header, body, signature].every(s => Buffer.from(s, "base64url").toString("base64url") === s)) return false;
  const bytes = Buffer.from(signature, "base64url");
  try {
    const protectedHeader = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(header, "base64url")));
    return protectedHeader.kid === signer && bytes.length === 64 && primeOrder(bytes.subarray(0, 32));
  } catch { return false; }
}

/**
 * Read an executor's signed statement for conduct reconciliation. The JWS must
 * bind this run, the request hash and the full response. This authenticates
 * the executor's report. It cannot establish completeness or independence.
 */
export async function readConductToolEffect(event: ToolReceiptEvent, context: ConductToolContext) {
  const { signer, publicKey, runId } = context;
  const copy = structuredClone(event);
  requireExecutorKey(publicKey);
  if (typeof signer !== "string" || !signer.trim() || typeof runId !== "string" || !runId.trim() ||
      copy.kind !== "tool-receipt" || copy.receipt.scheme !== "jws" || copy.receipt.signer !== signer ||
      !digest(copy.request.hash) || !digest(copy.response.hash) || !checkEnvelope(copy.receipt, signer)) {
    throw new TypeError("Expected a pinned JWS executor receipt");
  }
  const result = await verifyToolReceipt(copy, {
    keys: { [signer]: publicKey }, keyAlgs: { [signer]: ["EdDSA"] },
    verifiers: { jws: verifyJwsReceipt }, runId, requireCallBinding: true,
  });
  if (!result.verified || !result.callBound) throw new Error("Unverified executor receipt");

  if ("payload" in copy.request && await hashToolPayload(copy.request.payload) !== copy.request.hash) {
    throw new Error("Invalid executor request payload");
  }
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
