import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { bytesToHex, hexToBytes } from "./bytes.js";
import { requirePrimeOrderPoint, signsDigest } from "./checkpoint.js";
import { decodeMandate, encodeMandate } from "./codec.js";
import { mandateCommitment } from "./commitment.js";
import { mandateCommitmentV2, type MandateV2 } from "./mandate-v2.js";
import { snapshotBytes, snapshotRecord } from "./snapshot.js";
import type { MandateV1 } from "./types.js";

export interface MandateIssuance {
  readonly publicKey: string;
  readonly signature: string;
}

function issuanceDigest(source: MandateV1 | MandateV2, key: Uint8Array): Uint8Array {
  const { counterpartyAllowlistRootV2, egressAllowlistRootV2, ...copy } = source as MandateV2;
  const v1 = decodeMandate(encodeMandate(copy));
  // Multibase base58btc, unsigned varint ed25519-pub (0xed), raw public key.
  const did = "did:key:z" + base58.encode(Uint8Array.of(0xed, 0x01, ...key));
  if (v1.principalDid !== did) throw new TypeError("Expected the principal's Ed25519 key");
  const commitment = counterpartyAllowlistRootV2 !== undefined || egressAllowlistRootV2 !== undefined
    ? mandateCommitmentV2({ ...v1, counterpartyAllowlistRootV2, egressAllowlistRootV2 })
    : mandateCommitment(v1);
  return createHash("sha256").update("orynq:conduct:issuance:v1|").update(commitment).digest();
}

/** Sign C or C2 using the principal's 32-byte Ed25519 seed. */
export function signMandateIssuance(mandate: MandateV1 | MandateV2, seed: Uint8Array): MandateIssuance {
  const secret = snapshotBytes(seed, "Invalid principal seed");
  try {
    const key = ed25519.getPublicKey(secret);
    const signature = ed25519.sign(issuanceDigest(mandate, key), secret);
    return { publicKey: bytesToHex(key), signature: bytesToHex(signature) };
  } finally {
    secret.fill(0);
  }
}

/** Require an exact did:key match and the checkpoint verifier's strict Ed25519 rules. */
export function verifyMandateIssuance(mandate: MandateV1 | MandateV2, issuance: unknown): boolean {
  try {
    const { publicKey, signature } = snapshotRecord(issuance, ["publicKey", "signature"], "Invalid issuance");
    if (typeof publicKey !== "string" || !/^[0-9a-f]{64}$/.test(publicKey) || typeof signature !== "string") return false;
    const key = hexToBytes(publicKey);
    requirePrimeOrderPoint(key);
    return signsDigest(issuanceDigest(mandate, key), new Set([publicKey]), publicKey, signature);
  } catch {
    return false;
  }
}
