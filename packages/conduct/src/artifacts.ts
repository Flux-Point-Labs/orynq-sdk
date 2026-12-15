import { canonicalize, sha256StringHex } from "@fluxpointstudios/orynq-sdk-core/utils";
import { addEvent, type TraceRun } from "@fluxpointstudios/orynq-sdk-process-trace";
import { snapshotList, snapshotRecord } from "./snapshot.js";

/** An identity with an optional independently expected content version. */
export interface ArtifactRequirement {
  readonly idDigest: string;
  readonly contentDigest: string | null;
}

export interface ObservedArtifact {
  readonly idDigest: string;
  readonly contentDigest: string;
}

export interface ArtifactPlan {
  /** Unique to this obligation and revision, even when the files are identical. */
  readonly scopeDigest: string;
  /** Null means there is no independent inventory. A known inventory must be nonempty. */
  readonly expected: readonly ArtifactRequirement[] | null;
}

export interface ArtifactObservation {
  readonly scopeDigest: string;
  readonly coverage: "complete" | "partial" | "unobserved";
  readonly items: readonly ObservedArtifact[];
}

export interface ArtifactReconciliation {
  readonly planRef: string;
  readonly decisionRef: string;
  readonly status: "matched" | "mismatch" | "incomplete";
  /** Private identity digests in ascending order. Null means the comparison is unavailable. */
  readonly missing: readonly string[] | null;
  readonly unexpected: readonly string[] | null;
  readonly changed: readonly string[] | null;
  readonly unpinned: readonly string[] | null;
}

const INVALID = "Invalid artifact evidence";
const LIMIT = 10_000;
type Entry = readonly [string, string | null];

function digest(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError(INVALID);
  return value;
}

// The same sorted, detached entries feed both the comparison and the references.
function entries(source: unknown, allowUnpinned: boolean): Entry[] {
  const ids = new Set<string>();
  const rows = snapshotList(source, INVALID, LIMIT).map((item): Entry => {
    const row = snapshotRecord(item, ["idDigest", "contentDigest"], INVALID);
    const id = digest(row.idDigest);
    if (ids.has(id)) throw new TypeError(INVALID);
    ids.add(id);
    return [id, allowUnpinned && row.contentDigest === null ? null : digest(row.contentDigest)];
  });
  return rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function readPlan(source: ArtifactPlan) {
  const p = snapshotRecord(source, ["scopeDigest", "expected"], INVALID);
  const expected = p.expected === null ? null : entries(p.expected, true);
  if (expected?.length === 0) throw new TypeError(INVALID);
  return { scope: digest(p.scopeDigest), expected };
}

async function reference(fields: unknown[]): Promise<string> {
  return "sha256:" + await sha256StringHex(canonicalize(fields, { removeNulls: false }));
}

function planReference({ scope, expected }: ReturnType<typeof readPlan>): Promise<string> {
  return reference(["orynq:conduct:artifact-plan:v1", scope, expected]);
}

/** Pin this reference independently before collecting observations. */
export async function artifactPlanRef(plan: ArtifactPlan): Promise<string> {
  return planReference(readPlan(plan));
}

/** Compare caller-supplied evidence. No authorization, issuance or external action is implied. */
export async function reconcileArtifacts(
  plan: ArtifactPlan,
  observation: ArtifactObservation,
  pinnedPlanRef: string,
): Promise<ArtifactReconciliation> {
  const snapshot = readPlan(plan);
  const { expected, scope } = snapshot;
  const o = snapshotRecord(observation, ["scopeDigest", "coverage", "items"], INVALID);
  const coverage = o.coverage;
  if (scope !== o.scopeDigest || (coverage !== "complete" && coverage !== "partial" && coverage !== "unobserved")) {
    throw new TypeError(INVALID);
  }
  const items = entries(o.items, false);
  if (coverage === "unobserved" && items.length !== 0) throw new TypeError(INVALID);
  const planRef = await planReference(snapshot);
  if (planRef !== pinnedPlanRef) throw new Error("Artifact plan reference mismatch");

  const required = new Map(expected);
  const seen = new Map(items);
  const comparable = expected !== null && coverage !== "unobserved";
  const missing = expected && coverage === "complete"
    ? Object.freeze(expected.filter(([id]) => !seen.has(id)).map(([id]) => id)) : null;
  const unexpected = comparable
    ? Object.freeze(items.filter(([id]) => !required.has(id)).map(([id]) => id)) : null;
  const changed = comparable
    ? Object.freeze(items.filter(([id, version]) => {
        const wanted = required.get(id);
        return wanted !== undefined && wanted !== null && wanted !== version;
      }).map(([id]) => id)) : null;
  const unpinned = expected
    ? Object.freeze(expected.filter(([, version]) => version === null).map(([id]) => id)) : null;

  // A positive discrepancy survives partial coverage. Silence alone never establishes a missing item.
  const status = missing?.length || unexpected?.length || changed?.length ? "mismatch"
    : missing === null || unpinned?.length ? "incomplete" : "matched";
  const decisionRef = await reference(["orynq:conduct:artifact-result:v1", planRef, coverage, items, status]);
  return Object.freeze({ planRef, decisionRef, status, missing, unexpected, changed, unpinned });
}

/** Record just the commitments and verdict in a regular process trace. Keep item-level findings local. */
export async function recordArtifactReconciliation(
  run: TraceRun,
  spanId: string,
  plan: ArtifactPlan,
  observation: ArtifactObservation,
  pinnedPlanRef: string,
): Promise<ArtifactReconciliation> {
  const result = await reconcileArtifacts(plan, observation, pinnedPlanRef);
  const { planRef, decisionRef, status } = result;
  await addEvent<"custom">(run, spanId, {
    kind: "custom", eventType: "orynq.conduct.artifacts.v1", visibility: "private",
    data: { planRef, decisionRef, status },
  });
  return result;
}
