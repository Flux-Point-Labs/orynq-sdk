import { createHash } from "node:crypto";
import { hostClock } from "./clock.js";
import { covers, readDigest, readId, readPolicy, readSubject, readTime } from "./restriction-model.js";
import type { Restriction } from "./restriction-model.js";
import {
  readClaim, RestrictionGuard, type RestrictionClaim, type RestrictionGuardConfig, type RestrictionReason, type RestrictionWork,
} from "./restrictions.js";
import { readRulings } from "./rulings.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";

export interface Obligation extends RestrictionWork {
  /** An opaque ID unique in the host's tenant and workflow. */
  readonly id: string;
  readonly revision: string;
  readonly owner: string;
  readonly due: bigint;
  readonly outcome: string;
}

export interface ObligationPlan {
  readonly policyRef: string;
  readonly items: readonly Obligation[];
}

export interface ObligationEvidence {
  readonly obligationRef: string;
  readonly activity: "silent" | "started" | "confirmed";
  /** Only a separately verified result at the required stage can be confirmed. */
  readonly outcomeRef: string | null;
  readonly claims: readonly RestrictionClaim[];
}

export interface ObligationHost extends RestrictionGuardConfig {
  /** Distinguish a known silent worker from an unavailable ledger (null). */
  readonly readEvidence: (item: Obligation) => ObligationEvidence | null;
  /** Changes on every revision of the assignment, evidence or safety information. */
  readonly currentGeneration: (item: Obligation) => string;
}

interface Hold {
  readonly restrictionId: string;
  readonly source: string;
  readonly notAfter: bigint;
}

export interface ObligationFinding {
  readonly generation: string | null;
  readonly rulingHead: string | null;
  readonly id: string;
  readonly owner: string;
  readonly due: bigint;
  readonly overdue: boolean;
  readonly obligationRef: string;
  readonly outcomeRef: string | null;
  readonly status: "indeterminate" | "confirmed" | "held" | "missing" | "pending" | "unconfirmed";
  readonly holds: readonly Hold[];
  readonly ignored: readonly RestrictionReason[];
}

const invalid = "invalid obligation";

function itemOf(value: unknown): Obligation {
  const r = snapshotRecord(value, ["id", "revision", "owner", "due", "outcome", "subject", "actionDigest"], invalid);
  return Object.freeze({
    id: readId(r.id), revision: readId(r.revision), owner: readId(r.owner), due: readTime(r.due),
    outcome: readId(r.outcome), subject: readSubject(r.subject), actionDigest: readDigest(r.actionDigest),
  });
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function obligationRef(item: Obligation): string {
  const copy = itemOf(item);
  return digest(["orynq:conduct:obligation:v1", { ...copy, due: copy.due.toString() }]);
}

function planOf(plan: ObligationPlan) {
  const row = snapshotRecord(plan, ["policyRef", "items"], invalid);
  const items = snapshotList(row.items, invalid, 10000).map(itemOf);
  if (!items.length || new Set(items.map(item => item.id)).size !== items.length) throw new TypeError(invalid);
  const policyRef = readDigest(row.policyRef);
  const ref = digest(["orynq:conduct:obligations:v1", policyRef, items.map(obligationRef)]);
  return { items, policyRef, ref };
}

export function obligationPlanRef(plan: ObligationPlan): string {
  return planOf(plan).ref;
}

function sourceOf(r: Restriction): string {
  if (!r.basis) throw new TypeError(invalid);
  return r.basis.kind === "principal" ? r.basis.statementId : r.basis.harmId;
}

/** A read-only assessment. It cannot move a deadline, authorize an operation or restart a worker. */
export class ObligationMonitor {
  readonly #guard: RestrictionGuard;
  readonly #principal: string;
  readonly #logId: string;
  readonly #policyRef: string;
  readonly #rulings: ObligationHost["rulings"];
  readonly #read: ObligationHost["readEvidence"];
  readonly #generation: ObligationHost["currentGeneration"];
  readonly #now: () => bigint;

  constructor(host: ObligationHost) {
    const { guard, policyRef, rulings, readEvidence, currentGeneration, now, onEvent, verifyHarm, readNote } = host;
    const policy = readPolicy(host.policy);
    this.#principal = guard.mandate.principalDid;
    this.#logId = policy.logId;
    this.#policyRef = policyRef;
    this.#rulings = rulings;
    this.#read = readEvidence.bind(host);
    this.#generation = currentGeneration.bind(host);
    this.#now = hostClock(now ? { now: now.bind(host) } : {});
    this.#guard = new RestrictionGuard({
      guard, policy, policyRef, rulings, now: this.#now, onEvent: onEvent.bind(host),
      ...(readNote && { readNote: readNote.bind(host) }),
      verifyHarm: check => {
        if (!verifyHarm) throw new Error("harm check unavailable");
        const answer = verifyHarm.call(host, check);
        if (typeof answer !== "boolean") throw new Error("unknown harm decision");
        return answer;
      },
    });
  }

  async inspect(plan: ObligationPlan, trustedPlanRef: string): Promise<readonly ObligationFinding[]> {
    const { ref, items, policyRef } = planOf(plan);
    if (ref !== trustedPlanRef || policyRef !== this.#policyRef) throw new Error("obligation plan or policy changed");
    const findings: ObligationFinding[] = [];
    for (const item of items) findings.push(await this.assess(item));
    return Object.freeze(findings);
  }

  // A failed activity read or evidence sink does not erase an independent principal ruling.
  private fallback(item: Obligation): Pick<ObligationFinding, "holds" | "rulingHead"> {
    try {
      const history = readRulings(this.#rulings, this.#principal, this.#logId);
      const now = this.#now();
      const settled = history.settled.some(s => covers(s, item.subject));
      const holds: Hold[] = [];
      for (const grant of history.active.values()) {
        if (now >= grant.notAfter || !covers(grant.scope, item.subject) ||
            (settled && grant.effect === "require-approval")) continue;
        holds.push(Object.freeze({ restrictionId: grant.restrictionId, source: grant.statementId, notAfter: grant.notAfter }));
      }
      return { rulingHead: history.head, holds: Object.freeze(holds) };
    } catch {
      return { rulingHead: null, holds: Object.freeze([]) };
    }
  }

  private async assess(item: Obligation): Promise<ObligationFinding> {
    const ref = obligationRef(item);
    const identity = { id: item.id, due: item.due, owner: item.owner, obligationRef: ref };
    const overdue = () => this.#now() >= item.due;
    try {
      const generation = readId(this.#generation(item));
      const raw = snapshotRecord(this.#read(item), ["obligationRef", "activity", "outcomeRef", "claims"], invalid);
      const { activity } = raw;
      if (raw.obligationRef !== ref || (activity !== "silent" && activity !== "started" && activity !== "confirmed") ||
          (activity === "confirmed") !== (raw.outcomeRef !== null)) throw new TypeError(invalid);
      const outcomeRef = raw.outcomeRef === null ? null : readDigest(raw.outcomeRef);
      const history = readRulings(this.#rulings, this.#principal, this.#logId);
      // Reconstruct principal holds even if the worker never started or supplied no proposals.
      const claims: RestrictionClaim[] = [];
      for (const grant of history.active.values()) {
        if (!covers(grant.scope, item.subject)) continue;
        const { restrictionId, effect, scope, notAfter, statementId, wordsDigest } = grant;
        claims.push({ restriction: { restrictionId, effect, scope, notAfter, authorDid: this.#principal,
          basis: { kind: "principal", statementId, wordsDigest } } });
      }
      const ignored: RestrictionReason[] = [];
      for (const entry of snapshotList(raw.claims, invalid)) {
        const { restriction, heldSince } = readClaim(entry);
        if (!restriction) { ignored.push("RESTRICTION_UNSOURCED"); continue; }
        claims.push({ restriction, ...(heldSince !== undefined && { heldSince }) });
      }
      const decisions = await this.#guard.evaluateRestrictions(claims, { subject: item.subject, actionDigest: item.actionDigest });
      if (this.#generation(item) !== generation || this.#rulings.currentHead() !== history.head) throw new Error("stale assessment");
      const holds = new Map<string, Hold>();
      for (const [index, decision] of decisions.entries()) {
        if (!decision.binding) { ignored.push(decision.reason); continue; }
        const r = claims[index]!.restriction;
        const hold = Object.freeze({ restrictionId: r.restrictionId, source: sourceOf(r), notAfter: r.notAfter });
        holds.set(JSON.stringify([hold.restrictionId, hold.source, hold.notAfter.toString()]), hold);
      }
      const late = activity !== "confirmed" && overdue();
      const status = activity === "confirmed" ? "confirmed" : holds.size ? "held" : activity === "started" ? "unconfirmed"
        : late ? "missing" : "pending";
      return Object.freeze({ ...identity, generation, rulingHead: history.head, status, overdue: late, outcomeRef,
        holds: Object.freeze([...holds.values()]), ignored: Object.freeze(ignored) });
    } catch {
      return Object.freeze({ ...identity, generation: null, ...this.fallback(item), status: "indeterminate", overdue: overdue(),
        outcomeRef: null, ignored: Object.freeze([]) });
    }
  }
}
