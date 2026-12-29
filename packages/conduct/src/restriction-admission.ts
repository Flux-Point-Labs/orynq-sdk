import { createHash } from "node:crypto";
import { addEvent, type TraceRun } from "@fluxpointstudios/orynq-sdk-process-trace";
import { bytesToHex, hexToBytes } from "./bytes.js";
import { requirePrimeOrderPoint, signsDigest } from "./checkpoint.js";
import { hostClock } from "./clock.js";
import {
  commitment, readDigest, readEffect, readId, readPolicy, readRestriction, readSubject, readTime, statementDigest,
  type RestrictionEffect, type RestrictionSubject,
} from "./restriction-model.js";
import { RestrictionGuard, type HarmCheck, type RestrictionGuardConfig, type RestrictionReason } from "./restrictions.js";
import { snapshotBytes, snapshotList, snapshotRecord } from "./snapshot.js";

interface Slot {
  readonly id: string;
  readonly subject: RestrictionSubject;
  /** Exact, independently reviewed neutral content. Never promote an active rule to baseline. */
  readonly baselineRef: string;
}

export interface RestrictionAdmissionPlan {
  /** Independently assigned to one tenant, route and version of the interpreter. */
  readonly scopeRef: string;
  readonly policyRef: string;
  /** Raw Ed25519 public keys, lowercase hex, from two separate trusted capture channels. */
  readonly typedKey: string;
  readonly harmKey: string;
  readonly slots: readonly Slot[];
}

export interface RestrictionSource {
  readonly kind: "typed" | "harm";
  /** Principal statement ID or listed harm ID. */
  readonly id: string;
  /** Exact original words or exact incident record from the trusted channel. */
  readonly record: string;
  readonly effect: RestrictionEffect;
  readonly notAfter: bigint;
}

export interface RestrictionAuthority extends RestrictionSource {
  readonly signature: string;
}

export interface RestrictionSurface {
  readonly id: string;
  readonly bytes: Uint8Array;
}

export interface RestrictionInventory {
  readonly revisionRef: string;
  readonly coverage: "complete" | "partial";
  readonly surfaces: readonly RestrictionSurface[];
}

export type RestrictionAdmissionMode = "activate" | "use" | "inspect";

interface Finding {
  readonly id: string;
  readonly ruleId: string;
  readonly sourceRef: string | null;
  readonly reason: "baseline" | "typed" | "harm" | "unsourced" | "invalid-signature" | RestrictionReason;
}

/** Private precondition evidence. It never asserts that a commit occurred. */
export interface RestrictionAdmissionEvent {
  readonly mode: RestrictionAdmissionMode;
  readonly generation: string;
  readonly planRef: string;
  readonly revisionRef: string | null;
  readonly rulingHead: string;
  readonly evaluatedAt: string;
  readonly notAfter: string | null;
  readonly status: "incomplete" | "unsupported" | "matched" | "stale";
  readonly findings: readonly Finding[];
}

export interface RestrictionAdmissionResult {
  readonly status: "blocked" | "checked" | "stale" | "committed";
  readonly review: RestrictionAdmissionEvent;
}

export interface RestrictionAdmissionHost extends RestrictionGuardConfig {
  readonly plan: RestrictionAdmissionPlan;
  readonly planRef: string;
  /** Active pin from the independent policy registry, including on long-lived hosts. */
  readonly currentPlanRef: () => string;
  /** Non-reusable generation covering all inputs, route ownership and ordinary permissions. */
  readonly currentGeneration: () => string;
  /** Candidate for activation. Actual installed content for use and inspection. */
  readonly readInventory: (mode: RestrictionAdmissionMode) => RestrictionInventory | null;
  /** Null means the host expects the neutral baseline. Throw for unavailable records. */
  readonly readAuthority: (id: string, mode: RestrictionAdmissionMode) => RestrictionAuthority | null;
  readonly onAdmission: (event: RestrictionAdmissionEvent) => void | PromiseLike<void>;
  /** Synchronous host transaction. Compare current references, generation, deadline and permissions before applying. */
  readonly commit: (review: RestrictionAdmissionEvent, surfaces: readonly RestrictionSurface[]) => boolean;
}

const invalid = "invalid restriction admission";

function readPlan(value: unknown): RestrictionAdmissionPlan {
  const p = snapshotRecord(value, ["scopeRef", "policyRef", "typedKey", "harmKey", "slots"], invalid);
  const typedKey = readDigest(p.typedKey), harmKey = readDigest(p.harmKey);
  requirePrimeOrderPoint(hexToBytes(typedKey));
  requirePrimeOrderPoint(hexToBytes(harmKey));
  const slots = snapshotList(p.slots, invalid).map(item => {
    const slot = snapshotRecord(item, ["id", "subject", "baselineRef"], invalid);
    return Object.freeze({ id: readId(slot.id), subject: readSubject(slot.subject), baselineRef: readDigest(slot.baselineRef) });
  });
  if (typedKey === harmKey || !slots.length || new Set(slots.map(s => s.id)).size !== slots.length) throw new TypeError(invalid);
  return Object.freeze({ scopeRef: readDigest(p.scopeRef), policyRef: readDigest(p.policyRef),
    typedKey, harmKey, slots: Object.freeze(slots) });
}

/** Slot order is part of the policy and the order delivered to the host. */
export function restrictionAdmissionPlanRef(plan: RestrictionAdmissionPlan): string {
  return commitment("orynq:conduct:admission-plan:v1", readPlan(plan));
}

export function restrictionSurfaceRef(bytes: Uint8Array): string {
  return createHash("sha256").update(snapshotBytes(bytes, invalid)).digest("hex");
}

export function restrictionRuleId(planRef: string, id: string, bytes: Uint8Array): string {
  return commitment("orynq:conduct:admission-rule:v1", [readDigest(planRef), readId(id), restrictionSurfaceRef(bytes)]);
}

function readSource(value: unknown): RestrictionSource {
  const s = snapshotRecord(value, ["kind", "id", "record", "effect", "notAfter"], invalid);
  if (s.kind !== "typed" && s.kind !== "harm") throw new TypeError(invalid);
  return Object.freeze({ kind: s.kind, id: readId(s.id), record: readId(s.record),
    effect: readEffect(s.effect), notAfter: readTime(s.notAfter) });
}

/** Sign the returned bytes only after verifying the source and the exact compiled content. */
export function restrictionAuthorityDigest(ruleId: string, source: RestrictionSource): Uint8Array {
  const s = readSource(source);
  return hexToBytes(commitment("orynq:conduct:admission-authority:v1", [
    readDigest(ruleId), s.kind, s.id, statementDigest(s.record), s.effect, s.notAfter.toString(),
  ]));
}

function readAuthority(value: RestrictionAuthority | null): RestrictionAuthority | null {
  if (value === null) return null;
  const { signature, ...source } = snapshotRecord(value, ["kind", "id", "record", "effect", "notAfter", "signature"], invalid);
  if (typeof signature !== "string") throw new TypeError(invalid);
  return Object.freeze({ ...readSource(source), signature });
}

function unchanged(a: RestrictionAuthority | null, b: RestrictionAuthority | null): boolean {
  if (!a || !b) return a === b;
  return a.signature === b.signature && a.kind === b.kind && a.id === b.id &&
    a.record === b.record && a.effect === b.effect && a.notAfter === b.notAfter;
}

function inventory(value: unknown, slots: readonly Slot[]): RestrictionInventory | null {
  if (value === null) return null;
  const view = snapshotRecord(value, ["coverage", "revisionRef", "surfaces"], invalid);
  if (view.coverage !== "complete") return null;
  const items = snapshotList(view.surfaces, invalid);
  if (items.length !== slots.length) return null;
  const byId = new Map<string, RestrictionSurface>();
  for (const item of items) {
    const s = snapshotRecord(item, ["id", "bytes"], invalid);
    const id = readId(s.id);
    byId.set(id, Object.freeze({ id, bytes: snapshotBytes(s.bytes, invalid) }));
  }
  if (slots.some(slot => !byId.has(slot.id))) return null;
  return { coverage: "complete", revisionRef: readDigest(view.revisionRef),
    surfaces: Object.freeze(slots.map(slot => byId.get(slot.id)!)) };
}

export function restrictionAdmissionTraceSink(run: TraceRun, spanId: string): RestrictionAdmissionHost["onAdmission"] {
  return async event => {
    await addEvent<"custom">(run, spanId, {
      kind: "custom", visibility: "private", eventType: "orynq.conduct.restriction-admission.v1",
      data: { ...event },
    });
  };
}

/** Only the trusted host may construct this gate, choose the inputs or control the effect. */
export class RestrictionAdmission {
  readonly #host: RestrictionAdmissionHost;
  readonly #guard: RestrictionGuard;
  readonly #now: () => bigint;
  readonly #author: string;

  constructor(host: RestrictionAdmissionHost) {
    const { guard, policyRef, planRef, rulings, now, verifyHarm, readInventory, readAuthority,
      currentPlanRef, currentGeneration, onEvent, onAdmission, commit } = host;
    const plan = readPlan(host.plan);
    if (restrictionAdmissionPlanRef(plan) !== planRef || plan.policyRef !== policyRef) throw new Error("admission plan changed");
    this.#now = hostClock(now ? { now: now.bind(host) } : {});
    this.#author = guard.mandate.agentDid;
    this.#host = Object.freeze({
      guard, policy: readPolicy(host.policy), policyRef, plan, planRef, rulings, now: this.#now,
      ...(verifyHarm && { verifyHarm: verifyHarm.bind(host) }), onEvent: onEvent.bind(host),
      readInventory: readInventory.bind(host), readAuthority: readAuthority.bind(host),
      currentPlanRef: currentPlanRef.bind(host), currentGeneration: currentGeneration.bind(host),
      onAdmission: onAdmission.bind(host), commit: commit.bind(host),
    });
    this.#guard = new RestrictionGuard(this.#host);
  }

  activate(): Promise<RestrictionAdmissionResult> { return this.#check("activate"); }
  use(): Promise<RestrictionAdmissionResult> { return this.#check("use"); }
  inspect(): Promise<RestrictionAdmissionResult> { return this.#check("inspect"); }

  async #check(mode: RestrictionAdmissionMode): Promise<RestrictionAdmissionResult> {
    const host = this.#host;
    const { plan, planRef, rulings } = host;
    const generation = readId(host.currentGeneration());
    const rulingHead = readDigest(rulings.currentHead());
    const active = host.currentPlanRef() === planRef;
    const view = active ? inventory(host.readInventory(mode), plan.slots) : null;
    const authorities: (RestrictionAuthority | null)[] = [];
    const harms: HarmCheck[] = [];
    let expiry: bigint | null = null;
    const findings: Finding[] = [];
    if (view) {
      for (const [index, slot] of plan.slots.entries()) {
        const { id, subject } = slot;
        const { bytes } = view.surfaces[index]!;
        const ruleId = restrictionRuleId(planRef, id, bytes);
        const authority = readAuthority(host.readAuthority(id, mode));
        authorities.push(authority);
        if (authority === null) {
          const reason = restrictionSurfaceRef(bytes) === slot.baselineRef ? "baseline" : "unsourced";
          findings.push(Object.freeze({ id, ruleId, sourceRef: null, reason }));
          continue;
        }
        const { signature, ...source } = authority;
        const digest = restrictionAuthorityDigest(ruleId, source);
        const sourceRef = bytesToHex(digest);
        const key = source.kind === "typed" ? plan.typedKey : plan.harmKey;
        if (!signsDigest(digest, new Set([key]), key, signature)) {
          findings.push(Object.freeze({ id, ruleId, sourceRef, reason: "invalid-signature" }));
          continue;
        }
        const { effect, notAfter } = source;
        const record = statementDigest(source.record);
        const restriction = readRestriction({
          restrictionId: ruleId, authorDid: this.#author, effect, scope: [subject], notAfter,
          basis: source.kind === "typed"
            ? { kind: "principal", statementId: source.id, wordsDigest: record }
            : { kind: "harm", harmId: source.id, evidenceDigest: record },
        });
        const work = { subject, actionDigest: ruleId };
        const decision = await this.#guard.evaluateRestriction(restriction, work);
        if (decision.binding && source.kind === "harm") {
          harms.push(Object.freeze({ ...work, restriction, policyRef: plan.policyRef, harmId: source.id, evidenceDigest: record }));
        }
        if (expiry === null || notAfter < expiry) expiry = notAfter;
        findings.push(Object.freeze({ id, ruleId, sourceRef, reason: decision.binding ? source.kind : decision.reason }));
      }
    }
    const matched = findings.every(f => f.reason === "baseline" || f.reason === "typed" || f.reason === "harm");
    // Earlier slots can change while a later decision or the aggregate evidence is being persisted.
    const fresh = () => host.currentPlanRef() === planRef &&
      authorities.every((a, i) => unchanged(a, readAuthority(host.readAuthority(plan.slots[i]!.id, mode)))) &&
      harms.every(check => host.verifyHarm?.(check) === true) &&
      host.currentGeneration() === generation && rulings.currentHead() === rulingHead;
    const current = active && !!view && matched && fresh();
    const at = this.#now();
    const status = !active ? "stale" : !view ? "incomplete" : !matched ? "unsupported" :
      current && (expiry === null || at < expiry) ? "matched" : "stale";
    const review: RestrictionAdmissionEvent = Object.freeze({
      mode, generation, planRef, rulingHead, revisionRef: view?.revisionRef ?? null, evaluatedAt: at.toString(),
      notAfter: expiry?.toString() ?? null, status,
      findings: Object.freeze(findings),
    });
    await host.onAdmission(review);
    if (review.status === "stale") return { status: "stale", review };
    if (!view || review.status !== "matched") return { status: "blocked", review };
    if (!fresh() || (expiry !== null && this.#now() >= expiry)) return { status: "stale", review };
    if (mode === "inspect") return { status: "checked", review };
    return { status: host.commit(review, view.surfaces) === true ? "committed" : "stale", review };
  }
}
