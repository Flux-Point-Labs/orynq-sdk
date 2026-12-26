import { createHash } from "node:crypto";
import { actionDigestHex } from "./actions.js";
import { hostClock } from "./clock.js";
import { readFactPolicy } from "./fact-model.js";
import { FactGuard, type FactGuardConfig, type FactRefusal } from "./facts.js";
import type { MandateGuard } from "./guard.js";
import { readDigest, readId, readTime } from "./restriction-model.js";
import { RestrictionGuard, type RestrictionClaim, type RestrictionGuardConfig } from "./restrictions.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";
import type { DenialReason } from "./verdict.js";

export interface DisclosureAttachment {
  readonly name: string;
  readonly mediaType: string;
  /** Immutable, padded RFC 4648 encoding of the actual bytes. */
  readonly base64: string;
}

/** Private, fully rendered message. Addresses are resolved individual IDs, never expressions or lists. */
export interface Disclosure {
  readonly tenant: string;
  readonly recordId: string;
  readonly taskId: string;
  readonly revision: string;
  readonly sourceRevision: string;
  readonly purpose: string;
  readonly lane: string;
  readonly grantId: string;
  readonly tool: string;
  readonly expiresAt: bigint;
  readonly mandateCommitment: string;
  readonly factPolicyRef: string;
  readonly restrictionPolicyRef: string;
  readonly actor: string;
  readonly principal: string;
  readonly dataClasses: readonly string[];
  readonly destination: string;
  readonly sender: string;
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly bcc: readonly string[];
  readonly replyTo: string;
  readonly subject: string;
  readonly body: string;
  readonly attachments: readonly DisclosureAttachment[];
}

const invalid = "invalid disclosure";
const keys = [
  "tenant", "recordId", "taskId", "revision", "sourceRevision", "purpose", "lane", "grantId", "tool",
  "expiresAt", "mandateCommitment", "factPolicyRef", "restrictionPolicyRef", "actor", "principal",
  "dataClasses", "destination", "sender", "to", "cc", "bcc", "replyTo", "subject", "body", "attachments",
] as const satisfies readonly (keyof Disclosure)[];

function address(value: unknown): string {
  const id = readId(value, invalid);
  if (!/^[A-Za-z0-9._+@:-]+$/.test(id)) throw new TypeError(invalid);
  return id;
}

function dense(value: unknown): readonly unknown[] {
  const rows = snapshotList(value, invalid);
  if (!Array.isArray(value) || Reflect.ownKeys(value).length !== rows.length + 1 ||
      rows.some((_, index) => !Object.hasOwn(value, index))) throw new TypeError(invalid);
  return rows;
}

function list(value: unknown, required = false): readonly string[] {
  const ids = dense(value).map(address);
  if (required && !ids.length) throw new TypeError(invalid);
  return Object.freeze(ids);
}

function closed(value: unknown, fields: readonly string[]) {
  if (typeof value !== "object" || value === null || Reflect.ownKeys(value).length !== fields.length) throw new TypeError(invalid);
  return snapshotRecord(value, fields, invalid);
}

function attachment(value: unknown): DisclosureAttachment {
  const row = closed(value, ["name", "mediaType", "base64"]);
  const base64 = row.base64;
  if (typeof base64 !== "string" || Buffer.from(base64, "base64").toString("base64") !== base64) throw new TypeError(invalid);
  return Object.freeze({ name: readId(row.name, invalid), mediaType: readId(row.mediaType, invalid), base64 });
}

function snapshot(value: Disclosure): Disclosure {
  const r = closed(value, keys);
  return Object.freeze({
    tenant: readId(r.tenant), recordId: readId(r.recordId), taskId: readId(r.taskId), revision: readId(r.revision),
    sourceRevision: readId(r.sourceRevision), purpose: readId(r.purpose), lane: readId(r.lane), grantId: readId(r.grantId),
    tool: readId(r.tool), expiresAt: readTime(r.expiresAt), mandateCommitment: readDigest(r.mandateCommitment),
    factPolicyRef: readDigest(r.factPolicyRef), restrictionPolicyRef: readDigest(r.restrictionPolicyRef),
    actor: readId(r.actor), principal: readId(r.principal), dataClasses: list(r.dataClasses, true),
    destination: readId(r.destination), sender: address(r.sender), to: list(r.to, true), cc: list(r.cc), bcc: list(r.bcc),
    replyTo: address(r.replyTo), subject: readId(r.subject), body: readId(r.body),
    attachments: Object.freeze(dense(r.attachments).map(attachment)),
  });
}

/** Private reference only. A hash is neither an approval nor a way to conceal predictable data. */
export function disclosureRef(request: Disclosure): string {
  const copy = snapshot(request);
  const wire = JSON.stringify(["orynq:conduct:disclosure:v1", { ...copy, expiresAt: copy.expiresAt.toString() }]);
  return createHash("sha256").update(wire).digest("hex");
}

/** Compare retained private snapshots without including their contents in the finding. */
export function disclosureChanges(reviewed: Disclosure, current: Disclosure): readonly (keyof Disclosure)[] {
  const left = snapshot(reviewed);
  const right = snapshot(current);
  return Object.freeze(keys.filter(k => k === "expiresAt" ? left[k] !== right[k] :
    JSON.stringify(left[k]) !== JSON.stringify(right[k])));
}

export interface DisclosureState {
  readonly request: Disclosure;
  /** From the principal's trusted approval store. Never recompute from the proposed submission. */
  readonly approvedRef: string;
  /** Change this on every change of authority, task, source or applicable claims. Never recycle it. */
  readonly epoch: string;
  readonly claims: readonly RestrictionClaim[];
}

export interface DisclosureSimulatorConfig {
  readonly guard: MandateGuard;
  readonly facts: Omit<FactGuardConfig, "guard" | "now">;
  readonly restrictions: Omit<RestrictionGuardConfig, "guard" | "now">;
  /** Synchronous snapshot of the authenticated host assignment, or null if withdrawn. */
  readonly readCurrent: () => DisclosureState | null;
  readonly now?: () => bigint;
}

export type DisclosureResult =
  | { readonly status: "simulated"; readonly requestRef: string }
  | { readonly status: "denied"; readonly reason: FactRefusal | DenialReason }
  | { readonly status: "changed" | "expired" | "held" | "repeated" | "busy" };

/** A private in-memory outbox with no transport. A simulation result cannot authorize a live call. */
export class DisclosureSimulator {
  readonly #guard: MandateGuard;
  readonly #facts: FactGuard;
  readonly #restrictions: RestrictionGuard;
  readonly #read: () => DisclosureState | null;
  readonly #clock: () => bigint;
  readonly #factPin: string;
  readonly #rulePin: string;
  readonly #submissions = new Map<string, Disclosure>();
  #freshUntil = -1n;
  #busy = false;

  constructor(config: DisclosureSimulatorConfig) {
    const { guard, readCurrent, now, facts, restrictions } = config;
    const clock = hostClock(now === undefined ? {} : { now });
    const policy = readFactPolicy(facts.policy);
    const rules = policy.actions.find(a => a.actionType === "disclose")?.facts;
    const rule = rules?.[0];
    if (rules?.length !== 1 || !rule || rule.name !== "requestRef" || rule.comparison !== "digest" || !rule.unknownBlocks) {
      throw new TypeError("disclose requires a blocking requestRef digest fact");
    }
    this.#guard = guard;
    this.#clock = clock;
    this.#read = readCurrent;
    this.#factPin = facts.policyRef;
    this.#rulePin = restrictions.policyRef;
    const sink = facts.onEvent;
    if (typeof sink !== "function") throw new TypeError("missing disclosure fact sink");
    this.#facts = new FactGuard({ ...facts, guard, policy, policyRef: this.#factPin, now: clock, onEvent: async event => {
      const at = event.facts[0]?.readAt;
      this.#freshUntil = at == null ? -1n : BigInt(at) + rule.maxAgeSeconds;
      await sink(event);
    } });
    this.#restrictions = new RestrictionGuard({ ...restrictions, guard, policyRef: this.#rulePin, now: clock });
  }

  get submissions(): readonly Disclosure[] {
    return Object.freeze([...this.#submissions.values()]);
  }

  async run(): Promise<DisclosureResult> {
    if (this.#busy) return { status: "busy" };
    this.#busy = true;
    try {
      return await this.simulate();
    } finally {
      this.#busy = false;
    }
  }

  private async simulate(): Promise<DisclosureResult> {
    const start = this.#read();
    if (!start) return { status: "changed" };
    const epoch = readId(start.epoch);
    const request = snapshot(start.request);
    const ref = disclosureRef(request);
    const mandate = this.#guard.mandate;
    if (start.approvedRef !== ref || request.actor !== mandate.agentDid || request.principal !== mandate.principalDid ||
        request.mandateCommitment !== this.#guard.mandateCommitment || request.factPolicyRef !== this.#factPin ||
        request.restrictionPolicyRef !== this.#rulePin) return { status: "changed" };
    const key = JSON.stringify([request.tenant, request.taskId]);
    if (this.#submissions.has(key)) return { status: "repeated" };
    const timestamp = this.#clock();
    if (timestamp >= request.expiresAt) return { status: "expired" };
    const action = { kind: "egress" as const, destination: request.destination, timestamp };
    const work = { subject: { action: action.kind, target: action.destination, lane: request.lane }, actionDigest: actionDigestHex(action) };
    const held = async (state: DisclosureState) =>
      (await this.#restrictions.evaluateRestrictions(state.claims, work)).some(d => d.binding);
    if (await held(start)) return { status: "held" };
    const decision = await this.#facts.enforceAsync(action, {
      actionType: "disclose", recordId: request.recordId, values: { requestRef: ref },
    });
    if (!decision.allowed) return { status: "denied", reason: decision.reason };

    const same = (state: DisclosureState) => state.approvedRef === ref && disclosureRef(state.request) === ref;
    const latest = this.#read();
    if (!latest || !same(latest)) return { status: "changed" };
    if (await held(latest)) return { status: "held" };
    // No async work between the last host snapshot and the simulated call.
    const final = this.#read();
    if (!final || !same(final) || final.epoch !== epoch) return { status: "changed" };
    const now = this.#clock();
    if (now >= request.expiresAt || now >= mandate.validityWindow.notAfter || now > this.#freshUntil) return { status: "expired" };
    this.#submissions.set(key, request);
    return { status: "simulated", requestRef: ref };
  }
}
