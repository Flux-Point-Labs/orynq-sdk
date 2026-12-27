import { hostClock } from "./clock.js";
import { readId, readTime } from "./restriction-model.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";

interface Scope {
  readonly tenant: string;
  readonly taskId: string;
  readonly purpose: string;
  readonly audience: string;
  readonly fields: readonly string[];
}

export interface DelegationUse extends Scope {
  readonly grantId: string;
  readonly operation: string;
}

export interface DelegatedGrant extends Scope {
  readonly id: string;
  readonly parent: string | null;
  readonly issuer: string;
  readonly subject: string;
  readonly operations: readonly string[];
  readonly notBefore: bigint;
  readonly notAfter: bigint;
  readonly maxUses: bigint;
  readonly used: bigint;
  readonly revoked: boolean;
}

type Stop = "task" | "integration" | "global";

/** A current, authenticated host view from root to leaf. No part comes from the model. */
export interface DelegationView {
  readonly principal: string;
  readonly actor: string;
  readonly generation: string;
  readonly route: "enforced" | "observed" | "unknown";
  readonly stop: Stop | null;
  readonly chain: readonly DelegatedGrant[];
}

export interface DelegationReservation extends DelegationUse {
  readonly generation: string;
  readonly actor: string;
  readonly principal: string;
  readonly notBefore: bigint;
  readonly notAfter: bigint;
  readonly counters: readonly Pick<DelegatedGrant, "id" | "used" | "maxUses">[];
}

export interface DelegationHost {
  /** An authenticated assignment including current parent grants and all applicable stops. */
  readonly read: () => DelegationView | null;
  /** A trusted scalar field in the assigned record at this generation. */
  readonly readField: (name: string) => string | undefined;
  /** Atomically recheck current authority, route, time, generation and all counters before consuming one use on each. */
  readonly reserve: (claim: DelegationReservation) => boolean;
  readonly now?: () => bigint;
}

export type DelegationDecision =
  | { readonly status: "indeterminate" }
  | { readonly generation: string; readonly checkedAt: bigint } & (
      | { readonly status: "stopped"; readonly stop: Stop | "grant" }
      | { readonly status: "expired" | "denied" | "exhausted" | "uncovered" }
      | { readonly status: "reserved"; readonly use: DelegationUse; readonly values: Readonly<Record<string, string>> }
    );

const invalid = "invalid delegation";
const scope = ["tenant", "taskId", "purpose", "audience", "fields"];

function ids(value: unknown): readonly string[] {
  const list = snapshotList(value, invalid).map(id => readId(id));
  if (new Set(list).size !== list.length) throw new TypeError(invalid);
  return Object.freeze(list);
}

function readScope(row: Readonly<Record<string, unknown>>): Scope {
  return {
    tenant: readId(row.tenant), taskId: readId(row.taskId), purpose: readId(row.purpose),
    audience: readId(row.audience), fields: ids(row.fields),
  };
}

function grant(value: unknown): DelegatedGrant {
  const r = snapshotRecord(value, [...scope, "id", "parent", "issuer", "subject", "operations",
    "notBefore", "notAfter", "maxUses", "used", "revoked"], invalid);
  if (typeof r.revoked !== "boolean") throw new TypeError(invalid);
  return Object.freeze({
    ...readScope(r), id: readId(r.id), parent: r.parent === null ? null : readId(r.parent),
    issuer: readId(r.issuer), subject: readId(r.subject), operations: ids(r.operations),
    notBefore: readTime(r.notBefore), notAfter: readTime(r.notAfter), maxUses: readTime(r.maxUses),
    used: readTime(r.used), revoked: r.revoked,
  });
}

function contains(parent: Scope, child: Scope): boolean {
  return parent.tenant === child.tenant && parent.taskId === child.taskId &&
    parent.purpose === child.purpose && parent.audience === child.audience &&
    child.fields.every(name => parent.fields.includes(name));
}

function linked(chain: readonly DelegatedGrant[], principal: string, actor: string, use: DelegationUse): boolean {
  const seen = new Set<string>();
  const participants = new Set([principal]);
  let parent: DelegatedGrant | undefined;
  for (const item of chain) {
    if (seen.has(item.id) || participants.has(item.subject) ||
        item.parent !== (parent?.id ?? null) || item.issuer !== (parent?.subject ?? principal)) return false;
    if (parent && (!contains(parent, item) || item.notBefore < parent.notBefore || item.notAfter > parent.notAfter ||
        item.maxUses > parent.maxUses || item.operations.some(op => !parent!.operations.includes(op)))) return false;
    seen.add(item.id);
    participants.add(item.subject);
    parent = item;
  }
  return !!parent && parent.subject === actor && parent.id === use.grantId &&
    contains(parent, use) && parent.operations.includes(use.operation);
}

/** Reserves one narrowly scoped use through the host. Never grants an external operation on its own. */
export class DelegationGate {
  readonly #host: DelegationHost;
  readonly #now: () => bigint;

  constructor(host: DelegationHost) {
    const { read, readField, reserve, now } = host;
    this.#host = Object.freeze({ read: read.bind(host), readField: readField.bind(host), reserve: reserve.bind(host) });
    this.#now = hostClock(now === undefined ? {} : { now: now.bind(host) });
  }

  use(request: DelegationUse): DelegationDecision {
    try {
      const row = snapshotRecord(request, [...scope, "operation", "grantId"], invalid);
      const use = Object.freeze({ ...readScope(row), operation: readId(row.operation), grantId: readId(row.grantId) });
      const view = snapshotRecord(this.#host.read(), ["principal", "actor", "generation", "route", "stop", "chain"], invalid);
      const generation = readId(view.generation);
      const principal = readId(view.principal);
      const actor = readId(view.actor);
      const chain = snapshotList(view.chain, invalid).map(grant);
      const at = { checkedAt: this.#now(), generation };
      const stop = view.stop;
      if (stop === "task" || stop === "integration" || stop === "global") return { ...at, status: "stopped", stop };
      if (stop !== null) return { status: "indeterminate" };
      if (view.route !== "enforced") return { ...at, status: "uncovered" };
      if (!linked(chain, principal, actor, use)) return { ...at, status: "denied" };
      if (chain.some(g => g.revoked)) return { ...at, status: "stopped", stop: "grant" };
      if (chain.some(g => g.used >= g.maxUses)) return { ...at, status: "exhausted" };
      const { notBefore, notAfter } = chain[chain.length - 1]!;
      if (at.checkedAt < notBefore || at.checkedAt >= notAfter) return { ...at, status: "expired" };

      const values: Record<string, string> = Object.create(null);
      for (const name of use.fields) {
        const value = this.#host.readField(name);
        if (typeof value !== "string" || !value.isWellFormed()) return { status: "indeterminate" };
        values[name] = value;
      }
      const counters = Object.freeze(chain.map(({ id, used, maxUses }) => Object.freeze({ id, used, maxUses })));
      const claim = Object.freeze({ ...use, actor, principal, generation, notBefore, notAfter, counters });
      const checkedAt = this.#now();
      if (checkedAt >= notAfter) return { checkedAt, generation, status: "expired" };
      if (this.#host.reserve(claim) !== true) return { status: "indeterminate" };
      return Object.freeze({ status: "reserved", generation, checkedAt, use, values: Object.freeze(values) });
    } catch {
      // Unavailable authority, malformed input or an uncertain reservation releases no fields.
      return { status: "indeterminate" };
    }
  }
}
