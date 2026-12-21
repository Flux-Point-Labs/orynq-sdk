import { createHash } from "node:crypto";
import { addSpan, createTrace, closeSpan } from "@fluxpointstudios/orynq-sdk-process-trace";
import { describe, it, expect } from "vitest";
import {
  artifactPlanRef,
  reconcileArtifacts,
  recordArtifactReconciliation,
  type ArtifactPlan,
  type ArtifactObservation,
} from "../src/index.js";

const hex = (n: number) => n.toString(16).padStart(64, "0");
const entry = (id: number, version = id + 10) => ({ idDigest: hex(id), contentDigest: hex(version) });
const scopeDigest = hex(42);
const plan = { scopeDigest, expected: [entry(2), entry(1)] };
const seen = { scopeDigest, coverage: "complete", items: [entry(1), entry(2)] } as const;

async function compare(o: ArtifactObservation = seen, p: ArtifactPlan = plan) {
  return reconcileArtifacts(p, o, await artifactPlanRef(p));
}

describe("artifact evidence", () => {
  it("matches exact versions irrespective of order and pins the v1 representation", async () => {
    const r = await compare();
    expect(r).toMatchObject({ status: "matched", missing: [], unexpected: [], changed: [], unpinned: [] });
    expect(await compare({ ...seen, items: [...seen.items].reverse() },
      { ...plan, expected: [...plan.expected].reverse() })).toEqual(r);
    const ref = (value: unknown) => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const planRef = ref(["orynq:conduct:artifact-plan:v1", scopeDigest, [[hex(1), hex(11)], [hex(2), hex(12)]]]);
    expect(r.planRef).toBe(planRef);
    expect(r.decisionRef).toBe(ref(["orynq:conduct:artifact-result:v1", planRef, "complete",
      [[hex(1), hex(11)], [hex(2), hex(12)]], "matched"]));
    expect(Object.isFrozen(r)).toBe(true);
    expect(Object.isFrozen(r.changed)).toBe(true);
  });

  it("identifies both differences when counts agree", async () => {
    const r = await compare({ ...seen, items: [entry(3), entry(1)] });
    expect(r).toMatchObject({ status: "mismatch", missing: [hex(2)], unexpected: [hex(3)], changed: [] });
    expect(r.decisionRef).not.toBe((await compare()).decisionRef);
  });

  it("distinguishes a content revision from a missing item and binds its bytes", async () => {
    const changed = (n: number) => compare({ ...seen, items: [entry(1, n), entry(2)] });
    const r = await changed(21);
    expect(r).toMatchObject({ status: "mismatch", missing: [], unexpected: [], changed: [hex(1)] });
    expect((await changed(22)).decisionRef).not.toBe(r.decisionRef);
  });

  it("does not infer missing items from a partial observation", async () => {
    const partial = { ...seen, coverage: "partial" } as const;
    expect(await compare({ ...partial, items: [entry(1)] })).toMatchObject({ status: "incomplete", missing: null });
    const all = await compare(partial);
    expect(all.status).toBe("incomplete");
    expect(all.decisionRef).not.toBe((await compare()).decisionRef);
    expect(await compare({ ...partial, items: [entry(4), entry(1, 55)] })).toMatchObject({
      status: "mismatch", missing: null, changed: [hex(1)], unexpected: [hex(4)],
    });
  });

  it("an observed empty set differs from no observation", async () => {
    const empty = await compare({ ...seen, items: [] });
    expect(empty).toMatchObject({ status: "mismatch", missing: [hex(1), hex(2)] });
    const absent = await compare({ ...seen, coverage: "unobserved", items: [] });
    expect(absent).toMatchObject({ status: "incomplete", missing: null, unexpected: null, changed: null });
    expect(empty.decisionRef).not.toBe(absent.decisionRef);
    await expect(compare({ ...seen, coverage: "unobserved" })).rejects.toThrow();
  });

  it("unavailable requirements and membership-only plans cannot yield an exact match", async () => {
    const unknown = { scopeDigest, expected: null };
    expect(await compare(seen, unknown)).toMatchObject({
      status: "incomplete", missing: null, unexpected: null, changed: null, unpinned: null,
    });
    const unpinned = { ...plan, expected: [entry(1), { idDigest: hex(2), contentDigest: null }] };
    expect(await compare(seen, unpinned)).toMatchObject({
      status: "incomplete", unpinned: [hex(2)], missing: [], changed: [], unexpected: [],
    });
    await expect(artifactPlanRef({ scopeDigest, expected: [] })).rejects.toThrow();
  });

  it("requires the separately supplied plan reference and the same scope", async () => {
    const ref = await artifactPlanRef(plan);
    const next = { ...plan, scopeDigest: hex(43) };
    expect(await artifactPlanRef(next)).not.toBe(ref);
    await expect(reconcileArtifacts(plan, { ...seen, scopeDigest: hex(43) }, ref)).rejects.toThrow();
    await expect(reconcileArtifacts({ ...plan, expected: [entry(2), entry(1, 23)] }, seen, ref)).rejects.toThrow();
    await expect(reconcileArtifacts(plan, seen, "")).rejects.toThrow();
    await expect(reconcileArtifacts(plan, seen, new String(ref) as string)).rejects.toThrow();
  });

  it("rejects repeated identities, malformed records and oversized lists", async () => {
    for (const items of [[entry(1), entry(1)], [entry(1), entry(1, 20)],
      [{ ...entry(1), idDigest: "external-name" }], [{ ...entry(1), contentDigest: "A".repeat(64) }],
      [{ ...entry(1), owner: "untrusted" }], new Array(10_001)]) {
      await expect(compare({ ...seen, items })).rejects.toThrow();
      await expect(artifactPlanRef({ scopeDigest, expected: items })).rejects.toThrow();
    }
    await expect(compare({ ...seen, coverage: "other" } as unknown as ArtifactObservation)).rejects.toThrow();
    await expect(compare({ ...seen, items: [{ ...entry(1), contentDigest: null as never }] })).rejects.toThrow();
    await expect(artifactPlanRef({ ...plan, scopeDigest: "local" })).rejects.toThrow();
  });

  it("reads once and detaches both inputs before hashing", async () => {
    const ref = await artifactPlanRef(plan);
    const expected = plan.expected.map(item => ({ ...item }));
    let reads = 0;
    const items = [{ idDigest: hex(1), get contentDigest() { return ++reads === 1 ? hex(11) : hex(9); } }, entry(2)];
    const promise = reconcileArtifacts({ scopeDigest, expected }, { ...seen, items }, ref);
    expected.length = 0;
    items[1] = entry(3);
    expect(await promise).toEqual(await compare());
    expect(reads).toBe(1);
  });

  it("appends only private references and surfaces failed appends", async () => {
    const run = await createTrace({ agentId: "build" });
    const span = addSpan(run, { name: "review" });
    const ref = await artifactPlanRef(plan);
    await expect(recordArtifactReconciliation(run, span.id, plan, seen, "invalid")).rejects.toThrow();
    expect(run.events).toHaveLength(0);
    const r = await recordArtifactReconciliation(run, span.id, plan, seen, ref);
    expect(run.events).toHaveLength(1);
    expect(run.events[0]).toMatchObject({ kind: "custom", eventType: "orynq.conduct.artifacts.v1", visibility: "private" });
    const event = run.events[0]!;
    if (event.kind !== "custom") throw Error("expected custom event");
    expect(event.data).toEqual({ planRef: ref, decisionRef: r.decisionRef, status: "matched" });
    await closeSpan(run, span.id);
    await expect(recordArtifactReconciliation(run, span.id, plan, seen, ref)).rejects.toThrow();
  });
});
