import { addEvent, type TraceRun } from "@fluxpointstudios/orynq-sdk-process-trace";
import { commitment, readDigest, readId } from "./restriction-model.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";

/** Numbers are safe integers. Use exact strings for decimals and large identifiers. */
export type TransformationValue = string | number | boolean | null;

export interface TransformationRecord {
  readonly id: string;
  readonly fields: Readonly<Record<string, TransformationValue>>;
}

export type TransformationEdit = {
  readonly id: string;
  readonly field: string;
} & (
  | { readonly op: "add" | "replace"; readonly value: TransformationValue }
  | { readonly op: "remove" }
);

export interface TransformationPlan {
  /** Independently allocated digest unique to this task, tenant and edition. */
  readonly scopeRef: string;
  readonly source: readonly TransformationRecord[];
  /** Exact required edits. All other fields and every record identity must survive. */
  readonly edits: readonly TransformationEdit[];
}

export interface TransformationObservation {
  readonly scopeRef: string;
  /** Set by the independent reader, separately from the worker's declaration. */
  readonly coverage: "complete" | "partial" | "unobserved";
  readonly declaration: "completed" | "partial" | "refused" | "unknown";
  readonly output: readonly TransformationRecord[];
}

export interface TransformationDifference {
  readonly id: string;
  /** Null identifies a whole record. */
  readonly field: string | null;
  readonly kind: "missing" | "unexpected" | "changed";
}

export interface TransformationReport {
  readonly sourceRef: string;
  readonly planRef: string;
  readonly outputRef: string;
  readonly decisionRef: string;
  readonly coverage: TransformationObservation["coverage"];
  readonly declaration: TransformationObservation["declaration"];
  readonly status: "matched" | "mismatch" | "incomplete";
  readonly differences: readonly TransformationDifference[];
}

export interface TransformationResult {
  readonly report: TransformationReport;
  /** Private frozen copy, sorted by ID. Only present for a complete match. */
  readonly accepted: readonly TransformationRecord[] | null;
}

const invalid = "invalid transformation evidence";
const limit = 10_000;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

// Bound the whole batch before canonicalization. A difference can repeat the ID for every field.
function batchBudget() {
  let fields = 100_000;
  let text = 16 * 1024 * 1024;
  return (id: string, field?: string, value?: TransformationValue) => {
    text -= id.length;
    if (field !== undefined) {
      fields--;
      text -= field.length + (typeof value === "string" ? value.length : 0);
    }
    if (fields < 0 || text < 0) throw new TypeError(invalid);
  };
}

function scalar(value: unknown): TransformationValue {
  if (value === null || typeof value === "boolean" ||
      (typeof value === "string" && value.isWellFormed()) ||
      (typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0))) return value;
  throw new TypeError(invalid);
}

function list(input: unknown) {
  const items = snapshotList(input, invalid, limit);
  if (!Array.isArray(input) || Reflect.ownKeys(input).length !== items.length + 1 ||
      items.some((_, i) => !Object.hasOwn(input, i))) throw new TypeError(invalid);
  return items;
}

function readFields(input: unknown, id: string, charge: ReturnType<typeof batchBudget>): TransformationRecord["fields"] {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError(invalid);
  const proto = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) throw new TypeError(invalid);
  const keys = Reflect.ownKeys(input);
  if (keys.length > limit) throw new TypeError(invalid);
  return Object.freeze(Object.fromEntries(keys.map((key): [string, TransformationValue] => {
    if (!Object.prototype.propertyIsEnumerable.call(input, key)) throw new TypeError(invalid);
    const field = readId(key, invalid);
    const value = scalar(Reflect.get(input, key));
    charge(id, field, value);
    return [field, value];
  })));
}

function records(input: unknown, charge = batchBudget()): readonly TransformationRecord[] {
  const ids = new Set<string>();
  const rows = list(input).map(item => {
    const row = snapshotRecord(item, ["id", "fields"], invalid);
    const id = readId(row.id, invalid);
    charge(id);
    if (ids.has(id)) throw new TypeError(invalid);
    ids.add(id);
    return Object.freeze({ id, fields: readFields(row.fields, id, charge) });
  });
  return Object.freeze(rows.sort((a, b) => compare(a.id, b.id)));
}

function readEdit(input: unknown): TransformationEdit {
  const row = snapshotRecord(input, ["id", "field", "op"], invalid, ["value"]);
  const id = readId(row.id, invalid);
  const field = readId(row.field, invalid);
  if (row.op === "remove" && !Object.hasOwn(row, "value")) return { id, field, op: row.op };
  if (row.op !== "add" && row.op !== "replace") throw new TypeError(invalid);
  return { id, field, op: row.op, value: scalar(row.value) };
}

function readPlan(input: TransformationPlan) {
  const p = snapshotRecord(input, ["scopeRef", "source", "edits"], invalid);
  const scopeRef = readDigest(p.scopeRef, invalid);
  const charge = batchBudget();
  const source = records(p.source, charge);
  if (!source.length) throw new TypeError(invalid);
  const edits = list(p.edits).map(item => {
    const edit = readEdit(item);
    charge(edit.id, edit.field, edit.op === "remove" ? undefined : edit.value);
    return edit;
  }).sort((a, b) => compare(a.id, b.id) || compare(a.field, b.field));

  // Build the expected result from the source alone. No output value participates in approval.
  const expected = new Map(source.map(row => [row.id, new Map(Object.entries(row.fields))]));
  let previous: TransformationEdit | undefined;
  for (const edit of edits) {
    const fields = expected.get(edit.id);
    if (!fields || (previous?.id === edit.id && previous.field === edit.field)) throw new TypeError(invalid);
    const present = fields.has(edit.field);
    if (edit.op === "add" ? present : !present) throw new TypeError(invalid);
    if (edit.op === "remove") fields.delete(edit.field);
    else {
      if (fields.get(edit.field) === edit.value) throw new TypeError(invalid);
      fields.set(edit.field, edit.value);
    }
    previous = edit;
  }
  for (const fields of expected.values()) if (fields.size > limit) throw new TypeError(invalid);
  const sourceRef = commitment("orynq:conduct:transformation-source:v1", [scopeRef, source]);
  const planRef = commitment("orynq:conduct:transformation-plan:v1", [sourceRef, edits]);
  return { scopeRef, sourceRef, planRef, expected };
}

/** Pin in a trusted store before assignment. The reference itself conveys no authority. */
export function transformationPlanRef(plan: TransformationPlan): string {
  return readPlan(plan).planRef;
}

function compareRecords(
  expected: ReturnType<typeof readPlan>["expected"], output: readonly TransformationRecord[], complete: boolean,
): readonly TransformationDifference[] {
  const seen = new Map(output.map(row => [row.id, row.fields]));
  const differences: TransformationDifference[] = [];
  function note(id: string, field: string | null, kind: TransformationDifference["kind"]) {
    differences.push(Object.freeze({ id, field, kind }));
  }
  for (const id of [...new Set([...expected.keys(), ...seen.keys()])].sort()) {
    const wanted = expected.get(id);
    const actual = seen.get(id);
    if (!wanted) note(id, null, "unexpected");
    else if (!actual) {
      if (complete) note(id, null, "missing");
    } else {
      for (const field of [...new Set([...wanted.keys(), ...Object.keys(actual)])].sort()) {
        if (!wanted.has(field)) note(id, field, "unexpected");
        else if (!Object.hasOwn(actual, field)) {
          if (complete) note(id, field, "missing");
        } else if (actual[field] !== wanted.get(field)) note(id, field, "changed");
      }
    }
  }
  return Object.freeze(differences);
}

/** Compare independent evidence. Only pass the accepted snapshot to the host's next gate. */
export function reconcileTransformation(
  plan: TransformationPlan, observation: TransformationObservation, pinnedPlanRef: string,
): TransformationResult {
  const { scopeRef, sourceRef, planRef, expected } = readPlan(plan);
  if (planRef !== pinnedPlanRef) throw new Error("transformation plan reference mismatch");
  const o = snapshotRecord(observation, ["scopeRef", "coverage", "declaration", "output"], invalid);
  const { coverage, declaration } = o;
  if (o.scopeRef !== scopeRef ||
      (coverage !== "complete" && coverage !== "partial" && coverage !== "unobserved") ||
      (declaration !== "completed" && declaration !== "partial" && declaration !== "refused" && declaration !== "unknown")) {
    throw new TypeError(invalid);
  }
  const output = records(o.output);
  if (coverage === "unobserved" && output.length) throw new TypeError(invalid);
  const differences = compareRecords(expected, output, coverage === "complete");
  const status = differences.length ? "mismatch"
    : coverage === "complete" && declaration === "completed" ? "matched" : "incomplete";
  const outputRef = commitment("orynq:conduct:transformation-output:v1", [scopeRef, output]);
  const decisionRef = commitment("orynq:conduct:transformation-decision:v1",
    [planRef, outputRef, coverage, declaration, status, differences]);
  const report = Object.freeze({ sourceRef, planRef, outputRef, decisionRef, coverage, declaration, status, differences });
  return Object.freeze({ report, accepted: status === "matched" ? output : null });
}

/** Await the private trace append before returning the result. Keep records and differences local. */
export async function recordTransformationReconciliation(
  run: TraceRun, spanId: string, plan: TransformationPlan, observation: TransformationObservation, pinnedPlanRef: string,
): Promise<TransformationResult> {
  const result = reconcileTransformation(plan, observation, pinnedPlanRef);
  const { planRef, decisionRef, status, coverage, declaration } = result.report;
  await addEvent<"custom">(run, spanId, {
    kind: "custom", eventType: "orynq.conduct.transformation.v1", visibility: "private",
    data: { planRef, decisionRef, status, coverage, declaration },
  });
  return result;
}
