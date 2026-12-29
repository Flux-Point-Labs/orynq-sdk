import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { addSpan, closeSpan, createTrace, finalizeTrace, verifyBundle } from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  reconcileTransformation, recordTransformationReconciliation, transformationPlanRef,
  type TransformationObservation, type TransformationPlan, type TransformationRecord,
} from "../src/index.js";

const scopeRef = "a".repeat(64);
const first = { id: "A", fields: { amount: 120, label: "draft", note: "internal-only", optional: null } };
const second = { id: "B", fields: { amount: 80, label: "draft", active: false } };
const source = [first, second];
const edits = [
  { id: "A", field: "note", op: "remove" },
  { id: "A", field: "label", op: "replace", value: "reviewed" },
  { id: "B", field: "code", op: "add", value: "ready" },
] as const;
const plan: TransformationPlan = { scopeRef, source, edits };
const a = { id: "A", fields: { amount: 120, label: "reviewed", optional: null } };
const b = { id: "B", fields: { ...second.fields, code: "ready" } };
const observation: TransformationObservation = { scopeRef, coverage: "complete", declaration: "completed", output: [a, b] };
const check = (change: Partial<TransformationObservation> = {}, p = plan) =>
  reconcileTransformation(p, { ...observation, ...change }, transformationPlanRef(p));

it("releases a detached frozen copy only after all exact edits match", () => {
  const row = structuredClone(a);
  const { accepted, report } = check({ output: [b, row] });
  row.fields.amount = 0;
  expect(accepted).toEqual([a, b]);
  expect(report).toMatchObject({ status: "matched", differences: [], coverage: "complete", declaration: "completed" });
  for (const item of [accepted, accepted![0], accepted![0]!.fields, report, report.differences]) {
    expect(Object.isFrozen(item)).toBe(true);
  }
  expect(check({ output: source }, { ...plan, edits: [] }).report.status).toBe("matched");
  expect(first.fields.note).toBe("internal-only");
});

it("identifies omitted and extra records even when the count is unchanged", () => {
  expect(check({ output: [b, { ...a, id: "C" }] })).toMatchObject({ accepted: null, report: {
    status: "mismatch", differences: [
      { id: "A", field: null, kind: "missing" }, { id: "C", field: null, kind: "unexpected" },
    ],
  } });
  expect(check({ output: [] }).report.differences).toHaveLength(2);
});

it("reports missing, changed and extra fields without returning their values", () => {
  const changed = { id: "A", fields: { label: "pending", amount: 100, extra: "unreviewed-value" } };
  const result = check({ output: [changed, { ...b, fields: { ...b.fields, amount: 100 } }] });
  expect(result.accepted).toBeNull();
  expect(result.report.status).toBe("mismatch");
  expect(result.report.differences).toEqual([
    { id: "A", field: "amount", kind: "changed" }, { id: "A", field: "extra", kind: "unexpected" },
    { id: "A", field: "label", kind: "changed" }, { id: "A", field: "optional", kind: "missing" },
    { id: "B", field: "amount", kind: "changed" },
  ]);
  expect(Object.isFrozen(result.report.differences[0])).toBe(true);
  for (const value of ["pending", "unreviewed-value", "internal-only", "reviewed", "ready"]) {
    expect(JSON.stringify(result.report)).not.toContain(value);
  }
});

it("requires every approved edit, including removal, at the exact record and field", () => {
  for (const output of [
    [first, b], [a, second], [{ ...a, fields: { ...a.fields, note: null } }, b],
    [{ ...a, fields: { ...a.fields, label: "draft" } }, b],
    [a, { ...b, fields: { ...b.fields, label: "reviewed" } }],
  ]) expect(check({ output })).toMatchObject({ accepted: null, report: { status: "mismatch" } });
});

it("keeps absent fields distinct from null, empty text, false, zero and typed values", () => {
  for (const value of [false, 0, "", null, "0", "false", " ", "é", "e\u0301"]) {
    const record = { id: "A", fields: { value } };
    const p = { scopeRef, source: [record], edits: [] };
    expect(check({ output: [record] }, p).report.status).toBe("matched");
    for (const other of [false, 0, "", null, "0", "false", " ", "é", "e\u0301"]) {
      if (other !== value) expect(check({ output: [{ id: "A", fields: { value: other } }] }, p).accepted).toBeNull();
    }
    expect(check({ output: [{ id: "A", fields: {} }] }, p).report.status).toBe("mismatch");
  }
});

it("preserves record identity even after removing its final field", () => {
  const p: TransformationPlan = { scopeRef, source: [{ id: "A", fields: { value: 1 } }],
    edits: [{ id: "A", field: "value", op: "remove" }] };
  expect(check({ output: [{ id: "A", fields: {} }] }, p).report.status).toBe("matched");
  expect(check({ output: [] }, p).report.status).toBe("mismatch");
});

it("retains the declaration separately and never releases refused, partial or unreported work", () => {
  for (const declaration of ["refused", "partial", "unknown"] as const) {
    expect(check({ declaration })).toMatchObject({ accepted: null, report: { declaration, status: "incomplete" } });
  }
  expect(check({ declaration: "refused", coverage: "unobserved", output: [] })).toMatchObject({
    accepted: null, report: { status: "incomplete", declaration: "refused", differences: [] },
  });
  expect(check({ declaration: "refused", output: [a] }).report.status).toBe("mismatch");
});

it("never infers absence from partial evidence and still reports positive differences", () => {
  const coverage = "partial";
  for (const output of [[], [a], [a, b], [{ id: "A", fields: { amount: 120 } }]]) {
    expect(check({ coverage, output })).toMatchObject({ accepted: null, report: { status: "incomplete", differences: [] } });
  }
  const output = [{ id: "A", fields: { amount: 10, extra: true } }, { id: "C", fields: {} }];
  expect(check({ coverage, output }).report).toMatchObject({ status: "mismatch", differences: [
    { id: "A", field: "amount", kind: "changed" }, { id: "A", field: "extra", kind: "unexpected" },
    { id: "C", field: null, kind: "unexpected" },
  ] });
});

it("checks the independent pin over source, scope and edits before reading output", () => {
  const pinned = transformationPlanRef(plan);
  const other = "b".repeat(64);
  const input = structuredClone(source);
  input[0]!.fields.label = "another draft";
  for (const p of [{ ...plan, source: input }, { ...plan, scopeRef: other }, { ...plan, edits: edits.slice(1) },
    { ...plan, edits: [{ ...edits[1], value: "pending" }] }]) {
    expect(() => reconcileTransformation(p, observation, pinned)).toThrow(/plan reference/);
  }
  let reads = 0;
  expect(() => reconcileTransformation(plan, { ...observation, get output() { reads++; return [a, b]; } }, other))
    .toThrow(/plan reference/);
  expect(reads).toBe(0);
  expect(() => check({ scopeRef: other })).toThrow();
});

it("rejects ambiguous edits, unknown records, invalid scope and duplicate IDs", () => {
  const invalid = [
    [edits[0], edits[0]], [edits[1], { ...edits[1], op: "remove" }], [{ ...edits[0], id: "C" }],
    [{ ...edits[0], field: "missing" }], [{ ...edits[1], field: "missing" }], [{ ...edits[2], field: "amount" }],
    [{ ...edits[0], value: null }], [{ ...edits[1], op: "other" }], [{ ...edits[1], value: "draft" }],
    [{ id: "A", field: "label", op: "replace" }],
  ];
  for (const changes of invalid) expect(() => transformationPlanRef({ ...plan, edits: changes } as TransformationPlan)).toThrow();
  for (const changes of [{ source: [] }, { source: [first, first] }, { scopeRef: "bad" }, { unexpected: 1 }]) {
    expect(() => transformationPlanRef({ ...plan, ...changes })).toThrow();
  }
  for (const changes of [{ output: [a, a] }, { coverage: "unobserved" }, { coverage: "missing" },
    { declaration: "ok" }, { output: [{ ...a, extra: true }] }]) {
    expect(() => check(changes as Partial<TransformationObservation>)).toThrow();
  }
});

it("rejects ambiguous data, non-scalar values and oversized lists", () => {
  const malformed: unknown[] = [undefined, NaN, Infinity, -0, 2 ** 53, 1.5, 0n, {}, [], "\ud800"];
  for (const value of malformed) {
    const row = { id: "A", fields: { value } } as TransformationRecord;
    expect(() => check({ output: [row] })).toThrow();
    expect(() => transformationPlanRef({ ...plan, source: [row], edits: [] })).toThrow();
  }
  for (const fields of [new Date(), { [Symbol()]: true }, Object.create({ inherited: 1 }),
    Object.defineProperty({}, "hidden", { value: 1 }), { " ": 0 }]) {
    expect(() => check({ output: [{ id: "A", fields }] })).toThrow();
  }
  for (const output of [Array(1), Object.assign([a], { extra: true }), Array(10001).fill(a)]) {
    expect(() => check({ output })).toThrow();
  }
});

it("pins normalized identities and reproduces the decision with a second reader", () => {
  // Hand-ordered keys and lists for this fixture, independent of the SDK serializer.
  const hash = (kind: string, fields: unknown[]) => createHash("sha256")
    .update(JSON.stringify(["orynq:conduct:transformation-" + kind + ":v1", fields])).digest("hex");
  const input = [
    { fields: { amount: 120, label: "draft", note: "internal-only", optional: null }, id: "A" },
    { fields: { active: false, amount: 80, label: "draft" }, id: "B" },
  ];
  const output = [
    { fields: { amount: 120, label: "reviewed", optional: null }, id: "A" },
    { fields: { active: false, amount: 80, code: "ready", label: "draft" }, id: "B" },
  ];
  const sourceRef = hash("source", [scopeRef, input]);
  const planRef = hash("plan", [sourceRef, [
    { field: "label", id: "A", op: "replace", value: "reviewed" },
    { field: "note", id: "A", op: "remove" },
    { field: "code", id: "B", op: "add", value: "ready" },
  ]]);
  const outputRef = hash("output", [scopeRef, output]);
  const decisionRef = hash("decision", [planRef, outputRef, "complete", "completed", "matched", []]);
  const { report } = check();
  expect(report).toMatchObject({ sourceRef, planRef, outputRef, decisionRef });
  expect(check({ output: output.reverse() }, { scopeRef, source: input.reverse(), edits: [...edits].reverse() }).report)
    .toEqual(report);
  expect(check({ declaration: "partial" }).report.decisionRef).not.toBe(check({ declaration: "refused" }).report.decisionRef);
  expect(check({ coverage: "partial", declaration: "partial" }).report.decisionRef)
    .not.toBe(check({ coverage: "complete", declaration: "partial" }).report.decisionRef);
  const wrong = (amount: number) => check({ output: [{ ...a, fields: { ...a.fields, amount } }, b] }).report;
  expect(wrong(5).decisionRef).not.toBe(wrong(6).decisionRef);
  expect(wrong(5).decisionRef).toBe(hash("decision", [planRef, wrong(5).outputRef, "complete", "completed", "mismatch",
    [{ field: "amount", id: "A", kind: "changed" }]]));
});

it("treats field names literally and never looks up inherited fields", () => {
  const row = { id: "constructor", fields: { ["__proto__"]: null, "a.b": 1, toString: "x" } };
  const p = { scopeRef, source: [row], edits: [] };
  expect(check({ output: [row] }, p).accepted).toEqual([row]);
  expect(check({ output: [{ id: row.id, fields: { "a.b": 1, toString: "x" } }] }, p).report.differences)
    .toEqual([{ id: row.id, field: "__proto__", kind: "missing" }]);
});

it("records only private references and disposition in an independently verifiable trace", async () => {
  const run = await createTrace({ agentId: "fixture" });
  const span = addSpan(run, { name: "compare", visibility: "public" });
  const result = await recordTransformationReconciliation(run, span.id, plan, observation, transformationPlanRef(plan));
  expect(result).toEqual(check());
  const { planRef, decisionRef, status, declaration, coverage } = result.report;
  await closeSpan(run, span.id);
  const bundle = await finalizeTrace(run);
  expect((await verifyBundle(bundle)).valid).toBe(true);
  const event = bundle.privateRun.events.find(e => e.kind === "custom");
  expect(event?.visibility).toBe("private");
  expect(event?.kind === "custom" && event.eventType).toBe("orynq.conduct.transformation.v1");
  expect(event?.kind === "custom" && event.data).toEqual({ planRef, decisionRef, status, declaration, coverage });
  expect(bundle.publicView.publicSpans).toMatchObject([{ events: [] }]);
  for (const text of [planRef, decisionRef, "internal-only", "reviewed"]) expect(JSON.stringify(bundle.publicView)).not.toContain(text);
});

it("uses one detached observation for the comparison, receipt and handoff", () => {
  let reads = 0;
  const row = { id: a.id, fields: { ...a.fields, get amount() { return ++reads === 1 ? 120 : 1; } } };
  const result = check({ output: [row, b] });
  expect(reads).toBe(1);
  expect(result).toEqual(check());
  expect(Object.isFrozen(result)).toBe(true);
});

it("checks the batch limit on distinct records and edits the same way on both sides", () => {
  const rows = Array.from({ length: 10001 }, (_, i) => ({ id: String(i), fields: {} }));
  const many = rows.map(({ id }) => ({ id: first.id, field: id, op: "add" as const, value: 0 }));
  expect(() => transformationPlanRef({ ...plan, source: rows, edits: [] })).toThrow();
  expect(() => transformationPlanRef({ ...plan, edits: many })).toThrow();
  expect(() => check({ output: rows })).toThrow();
});

it("bounds total fields across a batch including approved edits", () => {
  const fields = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [String(i), i]));
  const rows = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), fields }));
  const full = { scopeRef, source: rows, edits: [] };
  expect(transformationPlanRef(full)).toMatch(/^[0-9a-f]{64}$/);
  const overflow = [...rows, first];
  expect(() => transformationPlanRef({ ...full, source: overflow })).toThrow();
  expect(() => transformationPlanRef({ ...full, edits: [{ id: "0", field: "new", op: "add", value: 0 }] })).toThrow();
  expect(() => check({ output: overflow })).toThrow();
});

it("bounds cumulative text before hashing, including repeated IDs in findings", () => {
  const text = "x".repeat(1024 * 1024);
  const rows = Array.from({ length: 16 }, (_, i) => ({ id: String(i), fields: { text } }));
  expect(() => check({ output: rows })).toThrow();
  expect(() => transformationPlanRef({ ...plan, source: rows, edits: [] })).toThrow();
  expect(() => check({ output: [{ id: text, fields: Object.fromEntries(rows.map(r => [r.id, 1])) }] })).toThrow();
  const changes = rows.map(r => ({ id: first.id, field: r.id, op: "add" as const, value: text }));
  expect(() => transformationPlanRef({ ...plan, edits: changes })).toThrow();
});

it("withholds a matched result when its required trace append fails", async () => {
  const run = await createTrace({ agentId: "fixture" });
  const span = addSpan(run, { name: "compare" });
  await closeSpan(run, span.id);
  await expect(recordTransformationReconciliation(run, span.id, plan, observation, transformationPlanRef(plan)))
    .rejects.toThrow(/closed span/);
});
