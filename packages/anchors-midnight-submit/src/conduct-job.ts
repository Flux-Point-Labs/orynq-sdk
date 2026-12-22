import { nodeRefusal } from "./broadcast.js";
import type { ReplayOutcomeV2 } from "@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay";
import type { RecoveredReceipt } from "./receipt-recovery.js";

// Only the public outcome crosses the durable queue boundary. Do not persist witnesses or diagnostics.
type Summary<T> = T extends ReplayOutcomeV2 ? Omit<T, "call" | "opening" | "detail"> : never;
export type ConductOutcome = Summary<ReplayOutcomeV2>;
export type ConductProof =
  | { outcome: Extract<ConductOutcome, { kind: "proved" | "deny" }>; bytes: Uint8Array; txHash: string; ttl: Date; payer?: string }
  | { outcome: Extract<ConductOutcome, { kind: "unavailable" | "unprovable" }> };

export interface ConductStatus {
  id: string;
  state: "pending" | "proving" | "proven" | "submitting" | "verified" | "failed-retriable" | "failed-terminal";
  failure?: "refused" | "attempts-exhausted";
  /** Coarse stage only. Raw dependency errors and authorization data stay private. */
  reason?: "node-identity" | "proof" | "journal" | "authorization" | "validation" | "broadcast" | "receipt";
  attempts: number;
  nextAttempt: number;
  outcome?: ConductOutcome;
  txHash?: string;
  receipt?: RecoveredReceipt;
}

export class ConductRefusal extends Error {}

export function summarize(outcome: ConductOutcome): ConductOutcome {
  switch (outcome.kind) {
    case "proved": return { kind: "proved" };
    case "deny": if ([1, 2, 3, 4, 6].includes(outcome.code)) return { kind: "deny", code: outcome.code }; break;
    case "unprovable": if (outcome.code === 5 || outcome.code === 7) return { kind: "unprovable", reason: "non-membership", code: outcome.code }; break;
    case "unavailable": if (["chain-time", "no-compiled-class", "refused"].includes(outcome.reason)) return { kind: "unavailable", reason: outcome.reason };
  }
  throw new ConductRefusal("Invalid replay outcome");
}

export function failJob(job: ConductStatus, error: unknown, now: number, dispatched: boolean, waits: number): void {
  const assertion = (job.reason === "proof" || job.reason === "broadcast") &&
    (nodeRefusal(error)?.data === "Custom error: 115" || (error instanceof Error && /Failed direct assertion|Custom(?: error)?[: (]+115\b/i.test(error.message)));
  const rejected = error instanceof ConductRefusal || assertion;
  if (rejected || (!dispatched && job.attempts >= 6 && job.reason === "proof")) {
    job.state = "failed-terminal";
    job.failure = rejected ? "refused" : "attempts-exhausted";
    return;
  }
  job.state = "failed-retriable";
  job.nextAttempt = now + Math.min(8000, 1000 * 2 ** (waits - 1));
}
