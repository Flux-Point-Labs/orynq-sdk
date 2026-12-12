import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { expect, it } from "vitest";
import {
  bytesToHex, CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, conductCheckpointBodyDigest,
  measurementDigest, verifyConductMeasurement, type ConductCheckpointV1,
} from "../src/index.js";

const seed = new Uint8Array(32).fill(9);
const key = bytesToHex(ed25519.getPublicKey(seed));
function signed(provider: "dev" | "tdx" | "sev-snp", bytes: Uint8Array) {
  const body: ConductCheckpointV1 = {
    network: "preprod", contractAddress: "11".repeat(32), provider, guardRunId: "measurement",
    mandateCommitment: "22".repeat(32), height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR,
    end: { traceRoot: "44".repeat(32), nextGuardSequence: 1n, nextTraceSequence: 1n, windowIndex: 0n, spent: 5n, lastTimestamp: 2n, lastGuardClock: 2n },
    verifierKeysDigest: "55".repeat(32), measurementDigest: measurementDigest(provider, bytes),
  };
  const signature = bytesToHex(ed25519.sign(conductCheckpointBodyDigest(body), seed));
  return { body, signature };
}
it.each(["tdx", "sev-snp", "dev"] as const)("binds a full %s measurement and its provider to the operator signature", provider => {
  const bytes = new Uint8Array(48).fill(7);
  const { body, signature } = signed(provider, bytes);
  expect(body.measurementDigest).toBe(createHash("sha256").update("orynq:conduct:measurement:v1|").update(provider)
    .update(Uint8Array.of(48)).update(bytes).digest("hex"));
  expect(verifyConductMeasurement(body, bytes, key, signature)).toBe(provider === "dev" ? "dev" : "unverified");
  expect(verifyConductMeasurement(body, bytes, key, "")).toBe("invalid");
  const other = provider === "dev" ? "tdx" : "dev";
  expect(verifyConductMeasurement({ ...body, provider: other, measurementDigest: measurementDigest(other, bytes) }, bytes, key, signature)).toBe("invalid");
  bytes[47] = 0;
  expect(verifyConductMeasurement(body, bytes, key, signature)).toBe("invalid");
});
it("accepts 1 through 64 bytes without truncation", () => {
  for (const n of [0, 65]) expect(() => measurementDigest("dev", new Uint8Array(n))).toThrow(RangeError);
  for (const n of [1, 64]) expect(measurementDigest("tdx", new Uint8Array(n))).toHaveLength(64);
  expect(measurementDigest("tdx", new Uint8Array(32))).not.toBe(measurementDigest("tdx", new Uint8Array(33)));
  expect(() => measurementDigest("unknown" as "dev", new Uint8Array(1))).toThrow();
});
