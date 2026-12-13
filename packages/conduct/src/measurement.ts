import { createHash } from "node:crypto";
import { conductOperatorSigned, snapshotConductCheckpoint, type ConductCheckpoint } from "./checkpoint.js";
import { snapshotBytes } from "./snapshot.js";

// Matches attestor's TeeType plus the explicitly development-only provider.
const providers = ["dev", "tdx", "sev-snp", "sgx", "nitro", "gpu-cc"] as const;
export type MeasurementProvider = (typeof providers)[number];
export type MeasurementStatus = "invalid" | "dev" | "unverified";

/** SHA-256 of the domain, canonical ASCII provider kind, unsigned byte length and raw measurement. */
export function measurementDigest(provider: MeasurementProvider, measurement: Uint8Array): string {
  if (!providers.includes(provider)) throw new TypeError("Unknown measurement provider");
  const bytes = snapshotBytes(measurement, "Expected measurement bytes");
  if (bytes.length < 1 || bytes.length > 64) throw new RangeError("Measurement must contain 1 to 64 bytes");
  return createHash("sha256").update("orynq:conduct:measurement:v1|").update(provider)
    .update(Uint8Array.of(bytes.length)).update(bytes).digest("hex");
}

/**
 * Check the opening and the operator-signed provider label. Pin the operator key independently.
 * No registered attestor can currently establish hardware provenance. Only a future registered
 * verifier binding the same measurement and operator key may extend this result to hardware-verified.
 */
export function verifyConductMeasurement(
  checkpoint: ConductCheckpoint, measurement: Uint8Array, operatorPublicKey: string, operatorSignature: string,
): MeasurementStatus {
  try {
    const body = snapshotConductCheckpoint(checkpoint);
    const provider = body.provider as MeasurementProvider;
    if (body.measurementDigest !== measurementDigest(provider, measurement)) return "invalid";
    if (!conductOperatorSigned(body, operatorPublicKey, operatorSignature)) return "invalid";
    return provider === "dev" ? "dev" : "unverified";
  } catch {
    return "invalid";
  }
}
