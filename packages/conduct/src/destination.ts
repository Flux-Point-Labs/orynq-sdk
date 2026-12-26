import { createHash } from "node:crypto";
import { readId, readDigest, readTime } from "./restriction-model.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";

interface Window {
  readonly tenant: string;
  readonly destination: string;
  /** One observation type per inventory, such as a saved copy or a filing. */
  readonly stage: string;
  readonly from: bigint;
  readonly until: bigint;
}

interface Projection {
  readonly subject: string;
  readonly revision: string;
  /** Digest of the stage-specific normalized projection, computed independently on each side. */
  readonly requestRef: string;
  readonly fields: readonly string[];
}

export interface ExpectedEffect extends Projection {
  readonly operationId: string;
  readonly expectedExternalId?: string;
  readonly submittedAt: bigint;
  readonly acknowledgment: "attempting" | "unknown" | "accepted";
}

export interface DestinationPlan extends Window {
  /** Null means unknown. An empty list means the dispatcher attests no submissions in this scope. */
  readonly expected: readonly ExpectedEffect[] | null;
}

export interface ObservedEffect extends Projection {
  readonly operationId: string | null;
  readonly externalId: string;
  readonly observedAt: bigint;
}

export interface DestinationInventory extends Window {
  readonly reader: string;
  readonly provenance: "same-operator" | "separate-reader" | "provider-signed";
  /** Exclusive end of observed coverage. */
  readonly through: bigint;
  readonly position: string;
  readonly paginationComplete: boolean;
  readonly errors: readonly string[];
  readonly exclusions: readonly string[];
  readonly items: readonly ObservedEffect[];
}

export interface EffectComparison {
  readonly externalId: string;
  readonly status: "matched" | "changed" | "unconfirmed";
  readonly fields: readonly string[];
  readonly differences: readonly string[];
}

export interface EffectFinding {
  readonly comparisons: readonly EffectComparison[];
  readonly operationId: string;
  readonly acknowledgment: ExpectedEffect["acknowledgment"];
  readonly externalIds: readonly string[];
  readonly status: "matched" | "unconfirmed" | "missing" | "duplicate" | "changed";
}

export interface DestinationReport extends Omit<DestinationInventory, "items"> {
  readonly coverage: "complete" | "partial";
  readonly status: "matched" | "mismatch" | "incomplete";
  readonly planRef: string;
  readonly decisionRef: string;
  readonly rows: readonly EffectFinding[];
  readonly unlinked: readonly string[] | null;
}

const invalid = "invalid destination evidence";
const windowKeys = ["tenant", "destination", "stage", "from", "until"];
const projected = ["subject", "revision", "requestRef", "fields", "operationId"];
type Row = Readonly<Record<string, unknown>>;

function windowOf(r: Row): Window {
  const from = readTime(r.from);
  const until = readTime(r.until);
  if (until <= from) throw new TypeError(invalid);
  return { tenant: readId(r.tenant), destination: readId(r.destination), stage: readId(r.stage), from, until };
}

function labels(value: unknown) {
  return Object.freeze(snapshotList(value, invalid).map(v => readId(v)).sort());
}

function projection(r: Row): Projection {
  const fields = labels(r.fields);
  if (new Set(fields).size !== fields.length) throw new TypeError(invalid);
  return { subject: readId(r.subject), revision: readId(r.revision), requestRef: readDigest(r.requestRef), fields };
}

function unique<T>(rows: T[], key: (row: T) => string): T[] {
  if (new Set(rows.map(key)).size !== rows.length) throw new TypeError(invalid);
  return rows.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

function readPlan(value: DestinationPlan): DestinationPlan {
  const r = snapshotRecord(value, [...windowKeys, "expected"], invalid);
  const scope = windowOf(r);
  const expected = r.expected === null ? null : unique(snapshotList(r.expected, invalid, 10000).map((v): ExpectedEffect => {
    const row = snapshotRecord(v, [...projected, "submittedAt", "acknowledgment"], invalid, ["expectedExternalId"]);
    const submittedAt = readTime(row.submittedAt);
    const acknowledgment = row.acknowledgment;
    const projectedFields = projection(row);
    if (!projectedFields.fields.length || submittedAt >= scope.until ||
        (acknowledgment !== "attempting" && acknowledgment !== "unknown" && acknowledgment !== "accepted")) {
      throw new TypeError(invalid);
    }
    return { ...projectedFields, operationId: readId(row.operationId), submittedAt, acknowledgment,
      ...(Object.hasOwn(row, "expectedExternalId") ? { expectedExternalId: readId(row.expectedExternalId) } : {}) };
  }), e => e.operationId);
  return { ...scope, expected };
}

function readInventory(value: DestinationInventory, p: DestinationPlan): DestinationInventory {
  const r = snapshotRecord(value, [...windowKeys, "reader", "provenance", "through", "position", "paginationComplete",
    "errors", "exclusions", "items"], invalid);
  const scope = windowOf(r);
  const { provenance, paginationComplete } = r;
  const through = readTime(r.through);
  if (scope.tenant !== p.tenant || scope.destination !== p.destination || scope.stage !== p.stage ||
      scope.from !== p.from || scope.until !== p.until || through < p.from || typeof paginationComplete !== "boolean" ||
      (provenance !== "same-operator" && provenance !== "separate-reader" && provenance !== "provider-signed")) {
    throw new TypeError(invalid);
  }
  const items = unique(snapshotList(r.items, invalid, 10000).map((v): ObservedEffect => {
    const row = snapshotRecord(v, [...projected, "externalId", "observedAt"], invalid);
    const observedAt = readTime(row.observedAt);
    if (observedAt < p.from || observedAt >= p.until || observedAt >= through) throw new TypeError(invalid);
    return { ...projection(row), operationId: row.operationId === null ? null : readId(row.operationId),
      externalId: readId(row.externalId), observedAt };
  }), item => item.externalId);
  return { ...scope, reader: readId(r.reader), provenance, through, position: readId(r.position),
    paginationComplete, errors: labels(r.errors), exclusions: labels(r.exclusions), items };
}

function digest(domain: string, value: unknown): string {
  const wire = JSON.stringify([domain, value], (_, v) => typeof v === "bigint" ? v.toString() : v);
  return createHash("sha256").update(wire).digest("hex");
}

const pin = (p: DestinationPlan) => digest("orynq:conduct:destination-plan:v1", p);

export function destinationPlanRef(plan: DestinationPlan): string {
  return pin(readPlan(plan));
}

function compare(expected: ExpectedEffect, seen: ObservedEffect): EffectComparison {
  const differences: string[] = [];
  if (expected.expectedExternalId !== undefined && seen.externalId !== expected.expectedExternalId) differences.push("externalId");
  if (seen.observedAt < expected.submittedAt) differences.push("observedAt");
  if (seen.subject !== expected.subject) differences.push("subject");
  if (seen.revision !== expected.revision) differences.push("revision");
  const comparable = JSON.stringify(seen.fields) === JSON.stringify(expected.fields);
  if (comparable && seen.requestRef !== expected.requestRef) differences.push("requestRef");
  const status = differences.length ? "changed" : comparable ? "matched" : "unconfirmed";
  if (!comparable) differences.push("fields");
  return Object.freeze({ externalId: seen.externalId, status, fields: seen.fields, differences: Object.freeze(differences) });
}

/** Independently obtain and authenticate the reader and plan pin. This function makes no provider calls. */
export function reconcileDestination(
  plan: DestinationPlan, inventory: DestinationInventory, pinnedPlanRef: string,
): DestinationReport {
  const p = readPlan(plan);
  const planRef = pin(p);
  if (pinnedPlanRef !== planRef) throw new Error("destination plan reference mismatch");
  const { items, ...scope } = readInventory(inventory, p);
  const complete = scope.paginationComplete && scope.through >= p.until && !scope.errors.length && !scope.exclusions.length;
  const linked = new Map<string, ObservedEffect[]>();
  for (const expected of p.expected ?? []) linked.set(expected.operationId, []);
  const extra: string[] = [];
  for (const item of items) {
    const list = item.operationId === null ? undefined : linked.get(item.operationId);
    if (list) list.push(item);
    else extra.push(item.externalId);
  }
  const rows = Object.freeze((p.expected ?? []).map(expected => {
    const records = linked.get(expected.operationId)!;
    const comparisons = Object.freeze(records.map(record => compare(expected, record)));
    const status: EffectFinding["status"] = records.length > 1 ? "duplicate"
      : comparisons[0]?.status ?? (complete ? "missing" : "unconfirmed");
    return Object.freeze({ operationId: expected.operationId, acknowledgment: expected.acknowledgment,
      externalIds: Object.freeze(records.map(r => r.externalId)), comparisons, status });
  }));
  const unlinked = p.expected === null ? null : Object.freeze(extra);
  const status = unlinked?.length || rows.some(r => r.status === "changed" || r.status === "duplicate" || r.status === "missing")
    ? "mismatch" : !complete || !p.expected || rows.some(r => r.status === "unconfirmed") ? "incomplete" : "matched";
  const decisionRef = digest("orynq:conduct:destination-result:v1", [planRef, scope, items, rows, status, unlinked]);
  return Object.freeze({ ...scope, coverage: complete ? "complete" : "partial", status, planRef, decisionRef, rows, unlinked });
}
