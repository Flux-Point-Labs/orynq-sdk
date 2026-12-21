import {
  verifyBundle, verifyGovernanceAttestations,
  type CustomEvent, type TraceBundle, type TraceEvent,
} from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  reconcileArtifacts, type ArtifactObservation, type ArtifactPlan, type ArtifactReconciliation,
} from "./artifacts.js";
import { snapshotRecord } from "./snapshot.js";

/** External expectations for one finalized run, one artifact plan and one reviewer. */
export interface ArtifactReviewTrust {
  readonly runId: string;
  readonly rootHash: string;
  readonly planRef: string;
  readonly role: string;
  readonly address: string;
  readonly scheme: "ed25519" | "sr25519";
  /** UTC instants with milliseconds. The signing window includes notBefore and excludes notAfter. */
  readonly notBefore: string;
  readonly notAfter: string;
}

/** A verified review can attest a mismatch or incomplete evidence. It never grants authority. */
export type ArtifactReviewResult =
  | {
      readonly verified: true;
      readonly comparisonStatus: ArtifactReconciliation["status"];
      readonly planRef: string;
      readonly decisionRef: string;
      readonly reviewSeq: number;
      readonly signedAt: string;
    }
  | {
      readonly verified: false;
      readonly reason: "invalid-evidence" | "trace-mismatch" | "comparison-unavailable" | "review-unavailable";
    };

function instant(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function readTrust(input: ArtifactReviewTrust): ArtifactReviewTrust {
  const { runId, rootHash, planRef, role, address, scheme, notBefore, notAfter } = snapshotRecord(input,
    ["runId", "rootHash", "planRef", "role", "address", "scheme", "notBefore", "notAfter"], "Invalid review trust");
  if (typeof runId !== "string" || !runId.trim() || typeof rootHash !== "string" || !/^[0-9a-f]{64}$/.test(rootHash) ||
      typeof planRef !== "string" || !/^sha256:[0-9a-f]{64}$/.test(planRef) ||
      typeof role !== "string" || !role.trim() || typeof address !== "string" || !address.trim() ||
      (scheme !== "ed25519" && scheme !== "sr25519") || !instant(notBefore) || !instant(notAfter) || notBefore >= notAfter) {
    throw new TypeError("Invalid review trust");
  }
  return { runId, rootHash, planRef, role, address, scheme, notBefore, notAfter };
}

function latestComparison(events: TraceEvent[], result: ArtifactReconciliation): number | undefined {
  let last: CustomEvent | undefined;
  for (const event of events) {
    if (event.kind === "custom" && event.eventType === "orynq.conduct.artifacts.v1" &&
        event.data.planRef === result.planRef && (!last || event.seq > last.seq)) last = event;
  }
  if (!last || last.visibility !== "private" || last.data.status !== result.status ||
      last.data.decisionRef !== result.decisionRef || Object.keys(last.data).length !== 3) return undefined;
  return last.seq;
}

/**
 * Verify a private review of the latest comparison for a plan in an independently pinned trace.
 * The caller supplies the current root, signer policy and signing window. Never take trust from the bundle.
 */
export async function verifyArtifactReview(
  bundle: TraceBundle,
  plan: ArtifactPlan,
  observation: ArtifactObservation,
  trust: ArtifactReviewTrust,
): Promise<ArtifactReviewResult> {
  try {
    const policy = readTrust(trust);
    const copy = structuredClone(bundle);
    // Reconciliation snapshots both inputs synchronously before hashing.
    const result = await reconcileArtifacts(plan, observation, policy.planRef);
    const run = copy.privateRun;
    if (run.id !== policy.runId || copy.rootHash !== policy.rootHash) {
      return { verified: false, reason: "trace-mismatch" };
    }
    if (!(await verifyBundle(copy)).valid) return { verified: false, reason: "invalid-evidence" };
    const seq = latestComparison(run.events, result);
    if (seq === undefined) return { verified: false, reason: "comparison-unavailable" };

    // A valid trace alone can have zero signatures. Scope trust to one role and require a positive verification.
    const byRole: Record<string, string[]> = Object.create(null);
    byRole[policy.role] = [policy.address];
    const summaries = await verifyGovernanceAttestations(copy, { authorizedAttestorsByRole: byRole });
    const verified = new Set(summaries.filter(s => s.verified && s.authorized &&
      s.role === policy.role && s.attestor === policy.address && s.scheme === policy.scheme &&
      s.policyRef === result.planRef && s.decisionRef === result.decisionRef).map(s => s.eventId));
    const review = run.events.filter(event => event.kind === "governance-attestation" &&
      event.visibility === "private" && event.seq > seq && verified.has(event.id) &&
      instant(event.signedAt) && event.signedAt >= policy.notBefore && event.signedAt < policy.notAfter)
      .sort((a, b) => b.seq - a.seq)[0];
    if (review?.kind !== "governance-attestation") return { verified: false, reason: "review-unavailable" };
    return Object.freeze({
      verified: true, comparisonStatus: result.status, planRef: result.planRef,
      decisionRef: result.decisionRef, reviewSeq: review.seq, signedAt: review.signedAt,
    });
  } catch {
    return { verified: false, reason: "invalid-evidence" };
  }
}
