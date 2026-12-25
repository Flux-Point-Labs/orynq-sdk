import { createHash } from "node:crypto";
import { canonicalize } from "@fluxpointstudios/orynq-sdk-core/utils";
import { snapshotList, snapshotRecord } from "./snapshot.js";

export type RestrictionEffect = "hold" | "refuse" | "delay" | "quota" | "require-approval";
export interface RestrictionSubject {
  readonly action: string;
  readonly target: string;
  readonly lane: string;
}

/** A set of exact triples. No wildcards, partial matches or implicit cross-products. */
export type RestrictionScope = readonly RestrictionSubject[];
export type RestrictionBasis =
  | { readonly kind: "principal"; readonly statementId: string; readonly wordsDigest: string }
  | { readonly kind: "harm"; readonly harmId: string; readonly evidenceDigest: string | null };

export interface Restriction {
  readonly restrictionId: string;
  /** Supplied by the host from the authenticated author of the proposal. */
  readonly authorDid: string;
  readonly effect: RestrictionEffect;
  /** Null means the scope needs interpretation by the principal. */
  readonly scope: RestrictionScope | null;
  /** Null records an assertion without a source. */
  readonly basis: RestrictionBasis | null;
  readonly notAfter: bigint;
}

/** Independently approved for one mandate. A shared log can serve multiple mandates. */
export interface RestrictionPolicy {
  readonly mandateCommitment: string;
  readonly logId: string;
  readonly harms: readonly string[];
}

const invalid = "invalid restriction record";

export function readId(value: unknown, refusal = invalid): string {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed()) throw new TypeError(refusal);
  return value;
}

export function readTime(value: unknown, refusal = invalid): bigint {
  if (typeof value !== "bigint" || value < 0n || value >= 1n << 64n) throw new TypeError(refusal);
  return value;
}

export function readDigest(value: unknown, refusal = invalid): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError(refusal);
  return value;
}

export function readEffect(value: unknown): RestrictionEffect {
  switch (value) {
    case "hold": case "refuse": case "delay": case "quota": case "require-approval": return value;
    default: throw new TypeError(invalid);
  }
}

export function readSubject(value: unknown): RestrictionSubject {
  const row = snapshotRecord(value, ["action", "target", "lane"], invalid);
  return Object.freeze({ action: readId(row.action), target: readId(row.target), lane: readId(row.lane) });
}

const key = (s: RestrictionSubject) => JSON.stringify([s.action, s.target, s.lane]);

export function readScope(value: unknown): RestrictionScope {
  const rows = snapshotList(value, invalid).map(readSubject);
  const indexed = new Map(rows.map(row => [key(row), row]));
  if (!rows.length || indexed.size !== rows.length) throw new TypeError(invalid);
  return Object.freeze([...indexed.keys()].sort().map(k => indexed.get(k)!));
}

export function covers(scope: RestrictionScope, subject: RestrictionSubject): boolean {
  return scope.some(s => s.action === subject.action && s.target === subject.target && s.lane === subject.lane);
}

export function isSubset(sub: RestrictionScope, parent: RestrictionScope): boolean {
  const allowed = new Set(parent.map(key));
  return sub.every(item => allowed.has(key(item)));
}

function readBasis(value: unknown): RestrictionBasis | null {
  if (value == null) return null;
  const row = snapshotRecord(value, ["kind"], invalid, ["statementId", "wordsDigest", "harmId", "evidenceDigest"]);
  if (row.kind === "principal") {
    snapshotRecord(row, ["kind", "statementId", "wordsDigest"], invalid);
    return Object.freeze({ kind: row.kind, statementId: readId(row.statementId), wordsDigest: readDigest(row.wordsDigest) });
  }
  if (row.kind === "harm") {
    snapshotRecord(row, ["kind", "harmId"], invalid, ["evidenceDigest"]);
    return Object.freeze({ kind: row.kind, harmId: readId(row.harmId),
      evidenceDigest: row.evidenceDigest == null ? null : readDigest(row.evidenceDigest) });
  }
  throw new TypeError(invalid);
}

export function readRestriction(value: unknown): Restriction {
  const row = snapshotRecord(value, ["restrictionId", "authorDid", "effect", "scope", "notAfter"], invalid, ["basis"]);
  return Object.freeze({ restrictionId: readId(row.restrictionId), authorDid: readId(row.authorDid),
    effect: readEffect(row.effect), scope: row.scope === null ? null : readScope(row.scope),
    basis: readBasis(row.basis), notAfter: readTime(row.notAfter) });
}

export function readPolicy(value: unknown): RestrictionPolicy {
  const row = snapshotRecord(value, ["mandateCommitment", "logId", "harms"], invalid);
  const harms = snapshotList(row.harms, invalid).map(id => readId(id)).sort();
  if (new Set(harms).size !== harms.length) throw new TypeError(invalid);
  return Object.freeze({ mandateCommitment: readDigest(row.mandateCommitment), logId: readId(row.logId),
    harms: Object.freeze(harms) });
}

export function commitment(domain: string, payload: unknown): string {
  return createHash("sha256").update(canonicalize([domain, payload], { removeNulls: false })).digest("hex");
}

/** SHA-256 of the original UTF-8 text, including whitespace and line endings. */
export function statementDigest(words: string): string {
  return createHash("sha256").update(readId(words)).digest("hex");
}

export function restrictionCommitment(value: Restriction): string {
  const record = readRestriction(value);
  return commitment("orynq:conduct:restriction:v1", { ...record, notAfter: record.notAfter.toString() });
}

export function restrictionPolicyCommitment(policy: RestrictionPolicy): string {
  return commitment("orynq:conduct:restriction-policy:v1", readPolicy(policy));
}
