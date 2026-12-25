import { createHmac } from "node:crypto";
import { addEvent, type TraceRun } from "@fluxpointstudios/orynq-sdk-process-trace";
import { actionDigestHex, type GuardAction } from "./actions.js";
import { hostClock } from "./clock.js";
import { factPolicyCommitment, readFactPolicy, readFactValue, type FactPolicy, type FactRule, type FactValue } from "./fact-model.js";
import type { MandateGuard } from "./guard.js";
import { commitment, readId, readTime } from "./restriction-model.js";
import { snapshotBytes, snapshotRecord } from "./snapshot.js";
import type { DenialReason } from "./verdict.js";

export type FactUnknownReason =
  | "VALUE_MISSING" | "VALUE_MALFORMED" | "READ_MISSING" | "READ_FAILED" | "READ_MALFORMED"
  | "READ_WRONG_ORIGIN" | "READ_FROM_FUTURE" | "READ_STALE";

export type FactFinding = { readonly name: string } & (
  | { readonly status: "match" | "mismatch" }
  | { readonly status: "unknown"; readonly reason: FactUnknownReason }
);

export type FactRefusal = "FACT_MISMATCH" | "FACT_VALUE_INVALID" | "FACT_UNKNOWN" | "ACTION_TYPE_UNDECLARED" | "MANDATE_EXPIRED";

/** Supplied by the host. Only `values` may repeat what the agent was told. */
export interface FactTask {
  readonly actionType: string;
  /** The business record the action is about, from the host's own ledger. Readers find every source by it. */
  readonly recordId: string;
  readonly values: Readonly<Record<string, FactValue>>;
}

/** Leaves the instructed value out: a reader that saw it could answer with it. */
export interface FactRequest {
  readonly recordId: string;
  readonly name: string;
  readonly source: string;
}

/** Identifies what was read. A cached answer must keep the identity and the time of the original read. */
export interface FactRead extends FactRequest {
  readonly value: FactValue;
  /** Host clock in Unix seconds, taken before the source was asked. */
  readonly readAt: bigint;
}

/** Digests are keyed with the host's `digestKey`, since a date or a name can be guessed from a plain one. */
export interface FactEvent {
  readonly mandateCommitment: string;
  readonly policyRef: string;
  readonly actionType: string;
  readonly actionMac: string;
  readonly recordMac: string;
  readonly evaluatedAt: string;
  /** Null if neither a fact nor the end of the mandate stands in the way. The mandate guard records its own decision. */
  readonly refusal: FactRefusal | null;
  readonly facts: readonly (FactFinding & {
    readonly valueMac: string | null; readonly readMac: string | null; readonly readAt: string | null;
  })[];
}

export interface FactGuardConfig {
  readonly guard: MandateGuard;
  readonly policy: FactPolicy;
  /** From the principal's authenticated channel, independent of the policy's own source. */
  readonly policyRef: string;
  /** Reads the named source itself, never the instruction. Nothing or an exception leaves the fact unknown. */
  readonly readFact: (request: FactRequest) => FactRead | null | undefined | PromiseLike<FactRead | null | undefined>;
  /** 32 secret bytes. */
  readonly digestKey: Uint8Array;
  /** Persist the private event before resolving. */
  readonly onEvent: (event: FactEvent) => void | PromiseLike<void>;
  /** A live clock. With a sample taken before the call no read would ever grow old. */
  readonly now?: () => bigint;
}

export type FactEnforcement = { readonly facts: readonly FactFinding[] } & (
  /** Dispatch exactly this action with exactly these values. */
  | { readonly allowed: true; readonly action: GuardAction; readonly values: Readonly<Record<string, FactValue>> }
  | {
      readonly allowed: false;
      readonly reason: FactRefusal | DenialReason;
      /** True if the mandate guard had already reserved this payment's budget. Another call reserves it again. */
      readonly charged: boolean;
    }
);

/** Use a regular trace separate from the mandate guard's replay stream. */
export function factTraceSink(run: TraceRun, spanId: string): FactGuardConfig["onEvent"] {
  return async event => {
    await addEvent<"custom">(run, spanId, {
      kind: "custom", eventType: "orynq.conduct.facts.v1", visibility: "private", data: { ...event },
    });
  };
}

const invalid = "invalid fact task";
interface Gap { readonly gap: FactUnknownReason }
interface Given { readonly value: FactValue }
interface Answer extends Given { readonly readAt: bigint; readonly arrivedAt: bigint }
interface Check { readonly rule: FactRule; readonly given: Given | Gap; readonly answer: Answer | Gap }
interface Outcome { readonly facts: readonly FactFinding[]; readonly refusal: FactRefusal | null }

function takeValue({ name, comparison }: FactRule, action: object, values: object): Given | Gap {
  const holders = [action, values].filter(holder => Object.hasOwn(holder, name)) as Record<string, unknown>[];
  if (holders.length > 1) throw new TypeError("a fact value is already a field of the action");
  const value = holders[0]?.[name];
  if (value == null) return { gap: "VALUE_MISSING" };
  try {
    return { value: readFactValue(comparison, value) };
  } catch {
    return { gap: "VALUE_MALFORMED" };
  }
}

function judge({ rule: { name, maxAgeSeconds }, given, answer }: Check, now: bigint): FactFinding {
  const unknown = (reason: FactUnknownReason): FactFinding => Object.freeze({ name, status: "unknown", reason });
  if ("gap" in given) return unknown(given.gap);
  if ("gap" in answer) return unknown(answer.gap);
  const status = given.value === answer.value ? "match" : "mismatch";
  // Only a match can grow old. A difference that a fresh read showed stands, however long the other sources take.
  const at = status === "match" ? now : answer.arrivedAt;
  return at - answer.readAt > maxAgeSeconds ? unknown("READ_STALE") : Object.freeze({ name, status });
}

/** Facts can only stop an action. The mandate guard exclusively decides permission. */
export class FactGuard {
  private readonly config: FactGuardConfig;
  private readonly rules: ReadonlyMap<string, readonly FactRule[]>;
  private readonly clock: () => bigint;
  private readonly notAfter: bigint;

  constructor(config: FactGuardConfig) {
    const copy = { ...config };
    const policy = readFactPolicy(copy.policy);
    if (policy.mandateCommitment !== copy.guard.mandateCommitment ||
        factPolicyCommitment(policy) !== copy.policyRef) throw new Error("fact policy does not match its pin or mandate");
    if (typeof copy.readFact !== "function" || typeof copy.onEvent !== "function") throw new TypeError("fact reader and event sink required");
    const digestKey = snapshotBytes(copy.digestKey, "digest key must be 32 bytes");
    if (digestKey.length !== 32) throw new TypeError("digest key must be 32 bytes");
    this.config = Object.freeze({ ...copy, policy, digestKey });
    this.rules = new Map(policy.actions.map(({ actionType, facts }) => [actionType, facts]));
    this.clock = hostClock(this.config);
    this.notAfter = copy.guard.mandate.validityWindow.notAfter;
  }

  private mac(domain: string, payload: unknown): string {
    return createHmac("sha256", this.config.digestKey).update(commitment(domain, payload)).digest("hex");
  }

  private async ask({ name, source, comparison }: FactRule, recordId: string): Promise<Answer | Gap> {
    let read: unknown;
    try {
      const answer: unknown = this.config.readFact(Object.freeze({ recordId, name, source }));
      // Reading `then` can send a request, so it is read once. An await reads it again on anything but a plain promise.
      const then = (answer as PromiseLike<unknown> | null | undefined)?.then;
      // An await lets the other readers run first, and one that blocks the process would age a direct answer.
      read = typeof then !== "function" ? answer
        : await (Object.getPrototypeOf(answer) === Promise.prototype ? answer
          : { then: (...settle: unknown[]): unknown => Reflect.apply(then, answer, settle) });
    } catch {
      return { gap: "READ_FAILED" };
    }
    if (read == null) return { gap: "READ_MISSING" };
    const arrivedAt = this.clock();
    try {
      const row = snapshotRecord(read, ["recordId", "name", "source", "value", "readAt"], invalid);
      if (row.recordId !== recordId || row.name !== name || row.source !== source) return { gap: "READ_WRONG_ORIGIN" };
      const readAt = readTime(row.readAt);
      if (readAt > arrivedAt) return { gap: "READ_FROM_FUTURE" };
      return { value: readFactValue(comparison, row.value), readAt, arrivedAt };
    } catch {
      return { gap: "READ_MALFORMED" };
    }
  }

  /** Reads and compares every declared fact, then asks the mandate guard. Dispatch at once if allowed. */
  async enforceAsync(action: GuardAction, task: FactTask): Promise<FactEnforcement> {
    const copy = Object.freeze({ ...action });
    const actionMac = this.mac("orynq:conduct:fact-action:v1", actionDigestHex(copy));
    const { values, ...ids } = snapshotRecord(task, ["actionType", "recordId", "values"], invalid);
    const actionType = readId(ids.actionType, invalid);
    const recordId = readId(ids.recordId, invalid);
    const recordMac = this.mac("orynq:conduct:fact-record:v1", recordId);
    const { guard, policy: { mandateCommitment }, policyRef, onEvent } = this.config;

    const rules = this.rules.get(actionType);
    // A reader is host code that can change the task, so no reader runs before every value is taken.
    const taken = (rules ?? []).map(rule => ({ rule, given: takeValue(rule, copy, values as object) }));
    const checks = await Promise.all(taken.map(async (item): Promise<Check> => ({ ...item, answer: await this.ask(item.rule, recordId) })));

    // A write can outlast a read, so the findings are recorded again until the clock after the last write confirms them.
    const settle = async (last?: Outcome): Promise<Outcome> => {
      const now = this.clock();
      const facts = Object.freeze(checks.map(check => judge(check, now)));
      const refusal = !rules ? "ACTION_TYPE_UNDECLARED"
        : facts.some(fact => fact.status === "mismatch") ? "FACT_MISMATCH"
        : checks.some(({ given }) => "gap" in given) ? "FACT_VALUE_INVALID"
        : facts.some((fact, i) => fact.status === "unknown" && rules[i]!.unknownBlocks) ? "FACT_UNKNOWN"
        : now >= this.notAfter ? "MANDATE_EXPIRED" : null;
      if (last && !refusal && facts.every((fact, i) => fact.status === last.facts[i]!.status)) return last;
      await onEvent(Object.freeze({
        mandateCommitment, policyRef, actionType, actionMac, recordMac, evaluatedAt: now.toString(), refusal,
        facts: Object.freeze(checks.map(({ rule, given, answer }, i) => {
          const macOf = (side: Given | Gap) => "gap" in side ? null
            : this.mac("orynq:conduct:fact-value:v1", [rule.name, rule.comparison, side.value.toString()]);
          return Object.freeze({ ...facts[i]!, valueMac: macOf(given), readMac: macOf(answer),
            readAt: "gap" in answer ? null : answer.readAt.toString() });
        })),
      }));
      return refusal ? { facts, refusal } : settle({ facts, refusal });
    };

    const refuse = (reason: FactRefusal | DenialReason, { facts }: Outcome, charged = false): FactEnforcement =>
      Object.freeze({ allowed: false, reason, charged, facts });

    const checked = await settle();
    if (checked.refusal) return refuse(checked.refusal, checked);
    const mandate = await guard.enforceAsync(copy);
    if (!mandate.allowed) return refuse(mandate.reason, checked);
    const last = await settle(checked);
    if (last.refusal) return refuse(last.refusal, last, copy.kind === "payment");
    return Object.freeze({ allowed: true, action: copy, facts: last.facts,
      values: Object.freeze(Object.fromEntries(checks.map(({ rule, given }) => [rule.name, (given as Given).value]))) });
  }
}
