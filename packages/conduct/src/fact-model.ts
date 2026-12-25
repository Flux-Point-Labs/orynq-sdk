import { commitment, readDigest, readId, readTime } from "./restriction-model.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";

export type FactValue = string | bigint;

/**
 * Both sides must have the comparison's form and be identical, code unit for code unit. `text` is any nonblank string,
 * `date` a calendar date YYYY-MM-DD, `integer` a uint64 bigint, `digest` a lowercase SHA-256 hex string.
 */
export type FactComparison = "text" | "date" | "integer" | "digest";

export interface FactRule {
  /** Names a value of the task, or a field of the mandate action such as `amount`. */
  readonly name: string;
  readonly source: string;
  readonly comparison: FactComparison;
  readonly maxAgeSeconds: bigint;
  /** False lets the action pass when the source gives no usable read. A mismatch or an invalid value always refuses. */
  readonly unknownBlocks: boolean;
}

export interface FactActionPolicy {
  readonly actionType: string;
  readonly facts: readonly FactRule[];
}

/** Independently approved for one mandate, named by the commitment its guard reports. */
export interface FactPolicy {
  readonly mandateCommitment: string;
  readonly actions: readonly FactActionPolicy[];
}

const invalid = "invalid fact policy";

function readDate(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !new Date(`${value}T00:00:00Z`).toISOString().startsWith(value)) throw new TypeError("invalid date");
  return value;
}

const FORMS = new Map<unknown, (value: unknown) => FactValue>([
  ["text", value => readId(value)], ["date", readDate], ["integer", value => readTime(value)], ["digest", value => readDigest(value)],
]);

/** The value unchanged if it has the comparison's form. Throws otherwise. */
export function readFactValue(comparison: FactComparison, value: unknown): FactValue {
  return FORMS.get(comparison)!(value);
}

function readRule(value: unknown): FactRule {
  const row = snapshotRecord(value, ["name", "source", "comparison", "maxAgeSeconds", "unknownBlocks"], invalid);
  if (!FORMS.has(row.comparison) || typeof row.unknownBlocks !== "boolean") throw new TypeError(invalid);
  return Object.freeze({ name: readId(row.name, invalid), source: readId(row.source, invalid), comparison: row.comparison as FactComparison,
    maxAgeSeconds: readTime(row.maxAgeSeconds, invalid), unknownBlocks: row.unknownBlocks });
}

/** A nonempty list with distinct names, in ascending order of name. */
function readNamed<T>(source: unknown, read: (item: unknown) => T, nameOf: (item: T) => string): readonly T[] {
  const rows = snapshotList(source, invalid).map(read);
  const named = new Map(rows.map(row => [nameOf(row), row]));
  if (!rows.length || named.size !== rows.length) throw new TypeError(invalid);
  return Object.freeze([...named.keys()].sort().map(name => named.get(name)!));
}

export function readFactPolicy(value: unknown): FactPolicy {
  const row = snapshotRecord(value, ["mandateCommitment", "actions"], invalid);
  return Object.freeze({
    mandateCommitment: readDigest(row.mandateCommitment, invalid),
    actions: readNamed(row.actions, (item): FactActionPolicy => {
      const { actionType, facts } = snapshotRecord(item, ["actionType", "facts"], invalid);
      return Object.freeze({ actionType: readId(actionType, invalid), facts: readNamed(facts, readRule, rule => rule.name) });
    }, action => action.actionType),
  });
}

export function factPolicyCommitment(policy: FactPolicy): string {
  const { mandateCommitment, actions } = readFactPolicy(policy);
  return commitment("orynq:conduct:fact-policy:v1", { mandateCommitment, actions: actions.map(({ actionType, facts }) => ({
    actionType, facts: facts.map(rule => ({ ...rule, maxAgeSeconds: rule.maxAgeSeconds.toString() })),
  })) });
}
