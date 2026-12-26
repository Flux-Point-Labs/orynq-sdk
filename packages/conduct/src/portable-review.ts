import { createHash, createHmac } from "node:crypto";
import { hexToBytes } from "./bytes.js";
import { requirePrimeOrderPoint, signsDigest } from "./checkpoint.js";
import { readDigest } from "./restriction-model.js";
import { snapshotBytes, snapshotList, snapshotRecord } from "./snapshot.js";

const roles = ["issuer", "dispatcher", "observer"] as const;
const omissions = ["source", "identities", "attachments", "prompts", "provider-records"] as const;

export type ReviewRole = typeof roles[number];
export interface ReviewStatement {
  readonly version: 1;
  readonly edition: number;
  readonly previousRef: string | null;
  readonly scopeRef: string;
  readonly policyRef: string;
  readonly sourceRef: string;
  readonly permission: "permitted" | "denied" | "held" | "unknown";
  readonly dispatch: "none" | "attempted" | "accepted" | "unknown";
  readonly observation: "matched" | "mismatch" | "incomplete";
  /** Fraction of the independently defined roster accounted for, separate from a destination inventory. */
  readonly rosterCoverage: "partial" | "complete" | "unknown";
  readonly certification: "pending" | "certified" | "unknown" | "not-requested";
  readonly omissions: readonly (typeof omissions[number])[];
}

export interface ReviewProof {
  readonly role: ReviewRole;
  readonly signedAt: number;
  readonly signature: string;
}

export interface PortableReview {
  readonly statement: ReviewStatement;
  readonly proofs: readonly ReviewProof[];
}

export interface ReviewKey {
  readonly role: ReviewRole;
  readonly publicKey: string;
  readonly notBefore: number;
  readonly notAfter: number;
  readonly revokedAt: number | null;
  /** Independent evidence of this signature's time, in Unix seconds. */
  readonly witnessedAt: number;
}

export interface ReviewTrust {
  readonly currentRef: string;
  readonly scopeRef: string;
  readonly policyRef: string;
  readonly prior?: { readonly edition: number; readonly ref: string };
  readonly keys: readonly ReviewKey[];
}

export interface ReviewSource {
  readonly key: Uint8Array;
  readonly bytes: Uint8Array;
}

export type ReviewVerdict =
  | { readonly verified: false }
  | { readonly verified: true; readonly statement: ReviewStatement;
      readonly source: "matched" | "mismatch" | "private-source-required" };

const invalid = "invalid portable review";

function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new TypeError(invalid);
  return value;
}

function choice<const T extends readonly string[]>(value: unknown, allowed: T): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) throw new TypeError(invalid);
  return value;
}

function readStatement(value: unknown): ReviewStatement {
  const s = snapshotRecord(value, ["version", "edition", "previousRef", "scopeRef", "policyRef", "sourceRef",
    "permission", "dispatch", "observation", "rosterCoverage", "certification", "omissions"], invalid);
  const edition = number(s.edition);
  if (s.version !== 1 || edition < 1 || (edition === 1) !== (s.previousRef === null)) throw new TypeError(invalid);
  const omitted = snapshotList(s.omissions, invalid, omissions.length).map(item => choice(item, omissions));
  if (new Set(omitted).size !== omitted.length || !omitted.includes("source") || !omitted.includes("identities")) {
    throw new TypeError(invalid);
  }
  return Object.freeze({
    version: 1, edition, previousRef: s.previousRef === null ? null : readDigest(s.previousRef, invalid),
    scopeRef: readDigest(s.scopeRef, invalid), policyRef: readDigest(s.policyRef, invalid), sourceRef: readDigest(s.sourceRef, invalid),
    permission: choice(s.permission, ["permitted", "denied", "held", "unknown"]),
    dispatch: choice(s.dispatch, ["none", "attempted", "accepted", "unknown"]),
    observation: choice(s.observation, ["matched", "mismatch", "incomplete"]),
    rosterCoverage: choice(s.rosterCoverage, ["partial", "complete", "unknown"]),
    certification: choice(s.certification, ["pending", "certified", "unknown", "not-requested"]),
    omissions: Object.freeze(omitted.sort()),
  });
}

function readBundle(value: unknown): PortableReview {
  const bundle = snapshotRecord(value, ["statement", "proofs"], invalid);
  const statement = readStatement(bundle.statement);
  const proofs = snapshotList(bundle.proofs, invalid, roles.length).map(item => {
    const p = snapshotRecord(item, ["role", "signedAt", "signature"], invalid);
    if (typeof p.signature !== "string" || !/^[a-f0-9]{128}$/.test(p.signature)) throw new TypeError(invalid);
    return Object.freeze({ role: choice(p.role, roles), signedAt: number(p.signedAt), signature: p.signature });
  });
  if (new Set(proofs.map(p => p.role)).size !== roles.length) throw new TypeError(invalid);
  return { statement, proofs };
}

/** Serialize only the public schema. Authenticity is a separate check against independent trust. */
export function exportPortableReview(value: unknown): string {
  return JSON.stringify(readBundle(value));
}

/** Use a fresh, private 32-byte random key for each private source. Keep it with the original bytes. */
export function reviewSourceRef(value: ReviewSource): string {
  const s = snapshotRecord(value, ["key", "bytes"], invalid);
  const key = snapshotBytes(s.key, invalid);
  if (key.length !== 32) throw new TypeError(invalid);
  return createHmac("sha256", key).update("orynq:conduct:review-source:v1\0").update(snapshotBytes(s.bytes, invalid)).digest("hex");
}

export function portableReviewRef(statement: ReviewStatement): string {
  const s = readStatement(statement);
  const fields = [s.version, s.edition, s.previousRef, s.scopeRef, s.policyRef, s.sourceRef,
    s.permission, s.dispatch, s.observation, s.rosterCoverage, s.certification, s.omissions];
  return createHash("sha256").update(JSON.stringify(["orynq:conduct:review:v1", fields])).digest("hex");
}

function digest(ref: string, role: ReviewRole, at: number): Uint8Array {
  return createHash("sha256").update(JSON.stringify(["orynq:conduct:review-signature:v1", ref, role, at])).digest();
}

/** Each role signs the complete statement, under that role and its own event time. */
export function portableReviewDigest(statement: ReviewStatement, role: ReviewRole, signedAt: number): Uint8Array {
  return digest(portableReviewRef(statement), choice(role, roles), number(signedAt));
}

function checkTrust(input: ReviewTrust, review: PortableReview): void {
  const t = snapshotRecord(input, ["currentRef", "scopeRef", "policyRef", "keys"], invalid, ["prior"]);
  const s = review.statement;
  const ref = portableReviewRef(s);
  if (t.currentRef !== ref || t.scopeRef !== s.scopeRef || t.policyRef !== s.policyRef) throw new TypeError(invalid);
  if (s.edition > 1) {
    const prior = snapshotRecord(t.prior, ["edition", "ref"], invalid);
    if (prior.edition !== s.edition - 1 || prior.ref !== s.previousRef) throw new TypeError(invalid);
  } else if (t.prior !== undefined) throw new TypeError(invalid);

  const keys = snapshotList(t.keys, invalid, roles.length).map(item =>
    snapshotRecord(item, ["role", "publicKey", "notBefore", "notAfter", "revokedAt", "witnessedAt"], invalid));
  if (new Set(keys.map(k => k.publicKey)).size !== roles.length) throw new TypeError(invalid);
  for (const { role, signedAt, signature } of review.proofs) {
    const key = keys.find(k => k.role === role);
    if (!key || signedAt !== number(key.witnessedAt) ||
        signedAt < number(key.notBefore) || signedAt >= number(key.notAfter) ||
        (key.revokedAt !== null && signedAt >= number(key.revokedAt))) throw new TypeError(invalid);
    const publicKey = readDigest(key.publicKey, invalid);
    requirePrimeOrderPoint(hexToBytes(publicKey));
    if (!signsDigest(digest(ref, role, signedAt), new Set([publicKey]), publicKey, signature)) throw new TypeError(invalid);
  }
}

/** Verify attribution and the pinned edition. Signed outcomes remain claims by the named authorities. */
export function verifyPortableReview(value: unknown, trust: ReviewTrust, source?: ReviewSource): ReviewVerdict {
  try {
    const review = readBundle(value);
    checkTrust(trust, review);
    const { statement } = review;
    const comparison = source === undefined ? "private-source-required"
      : reviewSourceRef(source) === statement.sourceRef ? "matched" : "mismatch";
    return Object.freeze({ verified: true, statement, source: comparison });
  } catch {
    return Object.freeze({ verified: false });
  }
}
