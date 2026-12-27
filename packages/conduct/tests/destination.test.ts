import { expect, it } from "vitest";
import {
  destinationPlanRef, reconcileDestination, type DestinationPlan, type DestinationInventory,
} from "../src/index.js";

const scope = { tenant: "team", destination: "provider", stage: "saved", from: 10n, until: 20n };
const expected = {
  operationId: "op", subject: "record", revision: "1", requestRef: "a".repeat(64), fields: ["file", "recipient"],
  submittedAt: 11n, acknowledgment: "accepted" as const,
};
const item = {
  operationId: "op", subject: "record", revision: "1", requestRef: "a".repeat(64),
  fields: ["recipient", "file"], externalId: "copy", observedAt: 14n,
};
const plan: DestinationPlan = { ...scope, expected: [expected] };
const inventory: DestinationInventory = {
  ...scope, reader: "auditor", provenance: "separate-reader", through: 20n, position: "last",
  paginationComplete: true, errors: [], exclusions: [], items: [item],
};
const compare = (changes: Partial<DestinationInventory> = {}, p = plan) =>
  reconcileDestination(p, { ...inventory, ...changes }, destinationPlanRef(p));

it("confirms just the observed stage, with its coverage and trust", () => {
  const report = compare();
  expect(report).toMatchObject({ status: "matched", coverage: "complete", stage: "saved",
    reader: "auditor", provenance: "separate-reader", position: "last",
    rows: [{ operationId: "op", acknowledgment: "accepted", status: "matched", externalIds: ["copy"] }],
    unlinked: [] });
  expect(report.decisionRef).toMatch(/^[a-f0-9]{64}$/);
  expect(compare({ provenance: "same-operator" }).decisionRef).not.toBe(report.decisionRef);
  expect(compare({ position: "later" }).decisionRef).not.toBe(report.decisionRef);
  expect(compare({ items: [{ ...item, externalId: "other" }] }).decisionRef).not.toBe(report.decisionRef);
});

it("leaves acknowledgment open while the copy lags and reports absence only for complete coverage", () => {
  expect(compare({ items: [], through: 17n })).toMatchObject({ status: "incomplete", rows: [
    { status: "unconfirmed", acknowledgment: "accepted" }] });
  expect(compare({ items: [] })).toMatchObject({ status: "mismatch", rows: [{ status: "missing" }] });
  expect(compare({ items: [{ ...item, observedAt: 19n }] }).status).toBe("matched");
});

it("shows positive discrepancies even in a partial inventory", () => {
  for (const change of [{ subject: "other" }, { revision: "2" }, { requestRef: "b".repeat(64) }, { observedAt: 10n }]) {
    expect(compare({ paginationComplete: false, items: [{ ...item, ...change }] })).toMatchObject({
      status: "mismatch", coverage: "partial", rows: [{ status: "changed" }],
    });
  }
  expect(compare({ items: [{ ...item, fields: ["recipient"] }] })).toMatchObject({
    status: "incomplete", rows: [{ status: "unconfirmed" }],
  });
});

it("keeps duplicate and unlinked effects visible in both directions", () => {
  const manual = { ...item, operationId: null, externalId: "manual" };
  const extra = { ...item, operationId: "other", externalId: "extra" };
  const report = compare({ items: [item, { ...item, externalId: "again" }, manual, extra] });
  expect(report).toMatchObject({ status: "mismatch", rows: [{ status: "duplicate" }], unlinked: ["extra", "manual"] });
  expect(compare({ items: [manual] })).toMatchObject({ rows: [{ status: "missing" }], unlinked: ["manual"] });
  expect(() => compare({ items: [item, item] })).toThrow();
});

it("never clears unknown scope, skipped pages, exclusions or errors", () => {
  for (const change of [{ paginationComplete: false }, { exclusions: ["folder"] }, { errors: ["read"] }, { through: 18n }]) {
    expect(compare(change)).toMatchObject({ coverage: "partial", status: "incomplete" });
  }
  expect(compare({}, { ...plan, expected: null })).toMatchObject({ status: "incomplete", unlinked: null });
  expect(compare({}, { ...plan, expected: [] })).toMatchObject({ status: "mismatch", unlinked: ["copy"] });
});

it("checks the independently pinned edition and exact observation scope", () => {
  for (const change of [{ tenant: "other" }, { destination: "elsewhere" }, { stage: "filed" }, { from: 9n }, { until: 21n }]) {
    expect(() => compare(change)).toThrow();
  }
  expect(() => reconcileDestination(plan, inventory, destinationPlanRef({ ...plan, expected: [] }))).toThrow();
  expect(() => compare({ items: [{ ...item, observedAt: 20n }] })).toThrow();
  expect(() => compare({ through: 13n })).toThrow();
  expect(() => compare({}, { ...plan, expected: [expected, expected] })).toThrow();
});

it("checks an independently known immutable draft ID before crediting a saved copy", () => {
  const planWithId = { ...plan, expected: [{ ...expected, expectedExternalId: "immutable-id" }] };
  expect(compare({ items: [] }, planWithId).rows[0]?.acknowledgment).toBe("accepted");
  expect(compare({}, planWithId).rows[0]?.status).toBe("changed");
  expect(compare({ items: [{ ...item, externalId: "immutable-id" }] }, planWithId).status).toBe("matched");
  expect(destinationPlanRef(planWithId)).not.toBe(destinationPlanRef(plan));
});

it("retains each comparison when duplicate copies differ in a partial inventory", () => {
  const changed = { ...item, externalId: "second", subject: "another", revision: "2", requestRef: "d".repeat(64) };
  const report = compare({ items: [item, changed], paginationComplete: false });
  expect(report.rows[0]).toMatchObject({ status: "duplicate", comparisons: [
    { externalId: "copy", status: "matched", differences: [], fields: ["file", "recipient"] },
    { externalId: "second", status: "changed", differences: ["subject", "revision", "requestRef"] },
  ] });
  expect(report.coverage).toBe("partial");
});
