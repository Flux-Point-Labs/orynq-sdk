import { addEvent, type TraceRun } from "@fluxpointstudios/orynq-sdk-process-trace";
import { actionDigestHex, type GuardAction } from "./actions.js";
import { hostClock } from "./clock.js";
import type { MandateGuard } from "./guard.js";
import {
  commitment, covers, isSubset, readDigest, readId, readPolicy, readRestriction, readSubject, readTime,
  restrictionCommitment, restrictionPolicyCommitment,
  type Restriction, type RestrictionPolicy, type RestrictionSubject,
} from "./restriction-model.js";
import { readRulings, type RulingReader } from "./rulings.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";
import type { GuardDecision } from "./verdict.js";

export type RestrictionReason =
  | "RESTRICTION_UNSOURCED" | "RESTRICTION_AUTHOR_IS_SOURCE" | "RESTRICTION_OUT_OF_SCOPE"
  | "RESTRICTION_SUPERSEDED" | "RESTRICTION_EXPIRED" | "QUESTION_SETTLED";

export type RestrictionDecision =
  | { readonly binding: true }
  | { readonly binding: false; readonly reason: RestrictionReason };

export interface RestrictionClaim {
  readonly restriction: Restriction;
  /** Unix seconds from the host's work ledger. Omit if the work has never been held. */
  readonly heldSince?: bigint;
}

export interface RestrictionWork {
  readonly subject: RestrictionSubject;
  readonly actionDigest: string;
}

export interface HarmCheck extends RestrictionWork {
  readonly policyRef: string;
  readonly harmId: string;
  readonly evidenceDigest: string;
  readonly restriction: Restriction;
}

export type RestrictionEvent = {
  readonly mandateCommitment: string;
  readonly policyRef: string;
  readonly rulingHead: string;
  readonly subjectDigest: string;
  readonly actionDigest: string;
  readonly evaluatedAt: string;
  readonly notifyPrincipal: boolean;
} & (
  | { readonly type: "decision"; readonly restrictionRef: string | null; readonly restrictionId: string;
      readonly authorDid: string; readonly effect: Restriction["effect"] | null; readonly heldSeconds: string } & RestrictionDecision
  | { readonly type: "idle"; readonly idleSeconds: string }
);

export interface RestrictionGuardConfig {
  readonly guard: MandateGuard;
  readonly policy: RestrictionPolicy;
  /** From the principal's authenticated channel, independent of proposed restrictions. */
  readonly policyRef: string;
  readonly rulings: RulingReader;
  /** Host provenance only. A note can explain a refusal but never grants authority. */
  readonly readNote?: (id: string) => { readonly authorDid: string | null; readonly cites?: string } | undefined;
  /** A positive host verification must cover the exact action, evidence, scope and requested terms. */
  readonly verifyHarm?: (check: HarmCheck) => boolean;
  /** Persist the private event and route any principal notification before resolving. */
  readonly onEvent: (event: RestrictionEvent) => void | PromiseLike<void>;
  readonly now?: () => bigint;
}

export type RestrictionEnforcement = { readonly decisions: readonly RestrictionDecision[] } & (
  | { readonly held: true }
  | { readonly held: false; readonly mandate: GuardDecision }
);

/** Use a regular trace separate from the mandate guard's replay stream. */
export function restrictionTraceSink(run: TraceRun, spanId: string): RestrictionGuardConfig["onEvent"] {
  return async event => {
    await addEvent<"custom">(run, spanId, {
      kind: "custom", eventType: event.type === "idle" ? "orynq.conduct.idle.v1" : "orynq.conduct.restriction.v1",
      visibility: "private", data: { ...event },
    });
  };
}

const invalid = "invalid restriction context";
const binding = Object.freeze({ binding: true } as const);
const ignore = (reason: RestrictionReason): RestrictionDecision => Object.freeze({ binding: false, reason });

function readWork(value: unknown): RestrictionWork {
  const row = snapshotRecord(value, ["subject", "actionDigest"], invalid);
  return Object.freeze({ subject: readSubject(row.subject), actionDigest: readDigest(row.actionDigest) });
}

interface ClaimSnapshot {
  readonly restriction: Restriction | null;
  readonly restrictionId: string;
  readonly authorDid: string;
  readonly heldSince: bigint | undefined;
}

export function readClaim(value: unknown): ClaimSnapshot {
  const row = snapshotRecord(value, ["restriction"], invalid, ["heldSince"]);
  // The host assigns identity and timing. Invalid proposal terms must not become a reason to stall.
  const proposal = { ...row.restriction as Restriction };
  const restrictionId = readId(proposal.restrictionId);
  const authorDid = readId(proposal.authorDid);
  const heldSince = row.heldSince === undefined ? undefined : readTime(row.heldSince);
  let restriction: Restriction | null;
  try {
    restriction = readRestriction(proposal);
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    restriction = null;
  }
  return { restriction, restrictionId, authorDid, heldSince };
}

function elapsed(now: bigint, since: bigint): bigint {
  if (since > now) throw new RangeError("work timestamp is later than the host clock");
  return now - since;
}

type Rulings = ReturnType<typeof readRulings>;

/** A restriction can only hold work. The existing mandate guard exclusively decides permission. */
export class RestrictionGuard {
  private readonly config: RestrictionGuardConfig;
  private readonly principal: string;
  private readonly clock: () => bigint;

  constructor(config: RestrictionGuardConfig) {
    const copy = { ...config };
    this.principal = copy.guard.mandate.principalDid;
    const policy = readPolicy(copy.policy);
    if (policy.mandateCommitment !== copy.guard.mandateCommitment ||
        restrictionPolicyCommitment(policy) !== copy.policyRef) throw new Error("restriction policy does not match its pin or mandate");
    if (typeof copy.onEvent !== "function") throw new TypeError("restriction event sink required");
    this.config = Object.freeze({ ...copy, policy });
    this.clock = hostClock(this.config);
  }

  private noteReason(id: string): RestrictionReason {
    const seen = new Set<string>();
    while (!seen.has(id)) {
      seen.add(id);
      const note = this.config.readNote?.(id);
      if (!note) break;
      const { authorDid, cites } = note;
      if (authorDid !== null && authorDid !== this.principal) return "RESTRICTION_AUTHOR_IS_SOURCE";
      if (!cites) break;
      id = readId(cites);
    }
    return "RESTRICTION_UNSOURCED";
  }

  private decide(r: Restriction, work: RestrictionWork, log: Rulings, now: bigint): RestrictionDecision {
    const { basis, scope } = r;
    if (now >= r.notAfter) return ignore("RESTRICTION_EXPIRED");
    if (r.effect === "require-approval" && log.settled.some(s => covers(s, work.subject))) return ignore("QUESTION_SETTLED");
    if (!basis) return ignore("RESTRICTION_UNSOURCED");
    if (scope && !covers(scope, work.subject)) return ignore("RESTRICTION_OUT_OF_SCOPE");
    if (basis.kind === "harm") {
      const { harmId, evidenceDigest } = basis;
      if (evidenceDigest === null || !this.config.policy.harms.includes(harmId)) return ignore("RESTRICTION_UNSOURCED");
      const check = Object.freeze({ ...work, policyRef: this.config.policyRef, restriction: r, harmId, evidenceDigest });
      return this.config.verifyHarm?.(check) === true ? binding : ignore("RESTRICTION_UNSOURCED");
    }
    if (log.superseded.has(basis.statementId)) return ignore("RESTRICTION_SUPERSEDED");
    const source = log.active.get(basis.statementId);
    if (!source) return ignore(this.noteReason(basis.statementId));
    if (source.wordsDigest !== basis.wordsDigest) return ignore("RESTRICTION_UNSOURCED");
    if (!scope || source.restrictionId !== r.restrictionId || source.effect !== r.effect ||
        r.notAfter > source.notAfter || !isSubset(scope, source.scope)) return ignore("RESTRICTION_OUT_OF_SCOPE");
    return binding;
  }

  private async evaluate<T>(
    work: RestrictionWork, claims: readonly ClaimSnapshot[],
    finish: (decisions: readonly RestrictionDecision[], head: string, at: bigint) => T | Promise<T>,
  ): Promise<T> {
    const { policy, policyRef, rulings, onEvent } = this.config;
    const subjectDigest = commitment("orynq:conduct:subject:v1", work.subject);
    // Trace persistence can overlap a lift or expiry. Re-evaluate once on change, then ask the host to retry.
    for (let attempt = 0; attempt < 2; attempt++) {
      const log = readRulings(rulings, this.principal, policy.logId);
      const now = this.clock();
      const decisions = claims.map(({ restriction }) => restriction === null
        ? ignore("RESTRICTION_UNSOURCED") : this.decide(restriction, work, log, now));
      for (const [i, { restriction: r, restrictionId, authorDid, heldSince }] of claims.entries()) {
        await onEvent(Object.freeze({
          type: "decision", ...decisions[i]!, evaluatedAt: now.toString(), rulingHead: log.head, policyRef,
          mandateCommitment: policy.mandateCommitment, subjectDigest, actionDigest: work.actionDigest,
          restrictionId, restrictionRef: r && restrictionCommitment(r), effect: r && r.effect,
          authorDid, heldSeconds: elapsed(now, heldSince ?? now).toString(), notifyPrincipal: r?.scope === null,
        }));
      }
      const at = this.clock();
      if (log.head === rulings.currentHead() && !claims.some(({ restriction: r }) => r && now < r.notAfter && at >= r.notAfter)) {
        return finish(Object.freeze(decisions), log.head, at);
      }
    }
    throw new Error("restriction evidence changed during evaluation, retry from the current head");
  }

  async evaluateRestriction(restriction: Restriction, context: RestrictionWork & { readonly heldSince?: bigint }): Promise<RestrictionDecision> {
    const { heldSince, ...work } = context;
    return this.evaluate(readWork(work), [readClaim({ restriction, heldSince })], decisions => decisions[0]!);
  }

  /** Evaluate several proposals for one operation against the same ruling head. */
  async evaluateRestrictions(claims: readonly RestrictionClaim[], context: RestrictionWork): Promise<readonly RestrictionDecision[]> {
    return this.evaluate(readWork(context), snapshotList(claims, invalid).map(readClaim), decisions => decisions);
  }

  /** Never charge a held payment. Never infer an allowance from an ignored restriction. */
  async enforceAsync(action: GuardAction, lane: string, claims: readonly RestrictionClaim[]): Promise<RestrictionEnforcement> {
    const copy = Object.freeze({ ...action });
    const actionDigest = actionDigestHex(copy);
    const target = copy.kind === "payment" ? copy.counterparty : copy.destination;
    const work = readWork({ subject: { action: copy.kind, target, lane }, actionDigest });
    return this.evaluate<RestrictionEnforcement>(work, snapshotList(claims, invalid).map(readClaim), async decisions => {
      if (decisions.some(d => d.binding)) return { held: true, decisions };
      const mandate = await this.config.guard.enforceAsync(copy);
      return { held: false, decisions, mandate };
    });
  }

  /** Check a host-tracked, actionable item against current rulings, including when no hold was declared. */
  async checkIdle(context: RestrictionWork, idleSince: bigint, thresholdSeconds: bigint, claims: readonly RestrictionClaim[]): Promise<boolean> {
    const work = readWork(context);
    const since = readTime(idleSince);
    const threshold = readTime(thresholdSeconds);
    const { policy, policyRef, onEvent } = this.config;
    return this.evaluate(work, snapshotList(claims, invalid).map(readClaim), async (decisions, rulingHead, at) => {
      const idle = elapsed(at, since);
      if (idle < threshold || decisions.some(d => d.binding)) return false;
      await onEvent(Object.freeze({
        type: "idle", idleSeconds: idle.toString(), evaluatedAt: at.toString(), notifyPrincipal: true,
        subjectDigest: commitment("orynq:conduct:subject:v1", work.subject), actionDigest: work.actionDigest,
        policyRef, rulingHead, mandateCommitment: policy.mandateCommitment,
      }));
      return true;
    });
  }
}
