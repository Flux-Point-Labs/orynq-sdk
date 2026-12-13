import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519";
import { base58 } from "@scure/base";
import { expect, it } from "vitest";
import { bytesToHex, decodeMandate, hexToBytes, issueMandateV2, mandateCommitment, mandateCommitmentV2, signMandateIssuance, verifyMandateIssuance } from "../src/index.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/mandate-v2-vectors.json", import.meta.url), "utf8")).cases[0];
const seed = new Uint8Array(32).fill(34);
const publicKey = ed25519.getPublicKey(seed);
const did = (key: Uint8Array, codec = 0xed) => "did:key:z" + base58.encode(Uint8Array.of(codec, 1, ...key));
const mandate = { ...decodeMandate(hexToBytes(fixture.cborHex)), principalDid: did(publicKey) };
const v2 = issueMandateV2(mandate, fixture);

it("authenticates the principal over the domain and C or C2", () => {
  for (const [m, commitment] of [[mandate, mandateCommitment(mandate)], [v2, mandateCommitmentV2(v2)]] as const) {
    const issued = signMandateIssuance(m, seed);
    const digest = createHash("sha256").update("orynq:conduct:issuance:v1|").update(commitment).digest();
    expect(issued).toEqual({ publicKey: bytesToHex(publicKey), signature: bytesToHex(ed25519.sign(digest, seed)) });
    expect(verifyMandateIssuance(m, issued)).toBe(true);
    expect(verifyMandateIssuance(m, undefined)).toBe(false);
    expect(verifyMandateIssuance({ ...m, mandateId: new Uint8Array(16) }, issued)).toBe(false);
    expect(verifyMandateIssuance(m, { ...issued, signature: bytesToHex(ed25519.sign(commitment, seed)) })).toBe(false);
  }
  expect(verifyMandateIssuance(v2, signMandateIssuance(mandate, seed))).toBe(false);
  expect(verifyMandateIssuance({ ...v2, counterpartyAllowlistRootV2: seed }, signMandateIssuance(v2, seed))).toBe(false);
});

it("requires the named Ed25519 key and multicodec", () => {
  for (const principalDid of [did(ed25519.getPublicKey(new Uint8Array(32))), did(publicKey, 0xec), did(new Uint8Array(32))]) {
    const m = { ...mandate, principalDid };
    const digest = createHash("sha256").update("orynq:conduct:issuance:v1|").update(mandateCommitment(m)).digest();
    expect(verifyMandateIssuance(m, { publicKey: bytesToHex(publicKey), signature: bytesToHex(ed25519.sign(digest, seed)) })).toBe(false);
    expect(() => signMandateIssuance(m, seed)).toThrow();
  }
  expect(verifyMandateIssuance({ ...mandate, principalDid: did(new Uint8Array(32)) }, { publicKey: "00".repeat(32), signature: "00".repeat(64) })).toBe(false);
});

it("reads both v2 roots even when they are not enumerable", () => {
  const hidden = Object.defineProperties({ ...mandate }, {
    counterpartyAllowlistRootV2: { value: v2.counterpartyAllowlistRootV2 },
    egressAllowlistRootV2: { value: v2.egressAllowlistRootV2 },
  });
  expect(verifyMandateIssuance(hidden, signMandateIssuance(mandate, seed))).toBe(false);
  expect(verifyMandateIssuance(hidden, signMandateIssuance(v2, seed))).toBe(true);
});
