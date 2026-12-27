# Check a transformation before consuming its output

A service desk asks an agent to normalize one inventory label. The count still balances if the agent drops a record and adds another. A field can also disappear while all record IDs stay the same. Conduct checks both the roster and the exact fields the host expects.

## Pin the plan before assignment

The trusted host captures the full source independently, assigns stable opaque record IDs, and specifies each required edit. The owner approves the resulting plan reference. Store that pin separately from worker state. Use a fresh opaque 32-byte `scopeRef` in lowercase hex for each tenant, task and revision. Bind it to the source edition, mapping rules, authority and approval lifetime in the host's current assignment record.

```ts
import { randomBytes } from "node:crypto";
import {
  reconcileTransformation, transformationPlanRef, type TransformationPlan,
} from "@fluxpointstudios/orynq-sdk-conduct";

const scopeRef = randomBytes(32).toString("hex");
const plan: TransformationPlan = {
  scopeRef,
  source: [
    { id: "r1", fields: { label: "Desk 1 ", active: true } },
    { id: "r2", fields: { label: "Desk 2", active: false } },
  ],
  edits: [{ id: "r1", field: "label", op: "replace", value: "Desk 1" }],
};
// In production save this at approval time and retrieve the current trusted pin later.
const pin = transformationPlanRef(plan);

// The host reads the actual staged output, including all records and fields.
const { report, accepted } = reconcileTransformation(plan, {
  scopeRef, coverage: "complete", declaration: "completed",
  output: [
    { id: "r1", fields: { label: "Desk 1", active: true } },
    { id: "r2", fields: { label: "Desk 2" } },
  ],
}, pin);

if (accepted === null) {
  // Route privately to the owner. Here r2 is missing the active field.
  console.log(report.status, report.differences);
} else {
  // Only this immutable copy can proceed to the host's other checks.
  console.log(accepted.length);
}
```

The comparison is one-to-one. Preserve every record ID. An empty edit list requires exact preservation. Each `add` must create a previously absent field with the given value. Each `replace` must change an existing field to the specified value. Each `remove` must delete an existing field. Use one operation per record and field. Removing the last field leaves an empty record. A changed requirement needs a new approval. Use a different check for aggregation, splitting or filtering entire records.

## Decide whether to proceed

Read output using a trusted adapter independent of the worker. Set `coverage` to `complete` only after the reader accounts for all pages, records and fields. Use `partial` for a limited read and `unobserved` with an empty list when no read is available. A complete empty list establishes that every source record is missing. Preserve the worker's separate `declaration` of `completed`, `partial`, `refused` or `unknown`. Keep any explanation in the private job record.

| Status | Condition | Accepted data |
| --- | --- | --- |
| `mismatch` | A changed or unexpected field, an unexpected record, or a missing field or record on a complete read | `null` |
| `incomplete` | No confirmed difference, but coverage is incomplete or the worker did not declare completion | `null` |
| `matched` | Complete read, completed declaration and exact agreement | Detached, deeply frozen output sorted by ID |

A visible discrepancy takes precedence even on a partial read or a refusal. A difference with `field: null` describes a whole record. Invalid inputs, mismatched scopes and incorrect pins throw. Stop on errors and on any null result. Honor refusals and independent safety controls. Retain the evidence for review. Never use the mutable candidate in place of the returned snapshot.

A match covers only the supplied data. The host must authenticate the current pin, collect trustworthy source and output evidence, and enforce all downstream permissions. An agent with direct write access can skip a check in its own process. Run this check at the host boundary that controls downstream use. It cannot establish why data changed, the correctness of the source or business rules, or the destination's eventual state.

## Data model and limits

- Use a nonempty source of uniquely identified records. IDs and field names are nonblank, well-formed strings compared literally. Names are flat keys. Include an explicit position field if ordering matters. Resolve duplicate keys and ambiguous encodings by rejecting them before parsing. Preserve every in-scope field in the adapter.
- Fields accept well-formed strings, booleans, safe integers other than negative zero, and null. Absence differs from null, false, zero and empty text. Use integer minor units or exact strings for financial values. Capture raw file versions separately with [artifact evidence](artifact-evidence.md) when byte identity matters.
- Use plain data objects and dense arrays. Each list and each record's field set is limited to 10,000 entries. The plan allows 100,000 source fields and edits combined. The observation allows 100,000 fields. Each side allows 16,777,216 UTF-16 code units of text, counting the ID once per row and again per field or edit, plus field names and string values. Bound bytes before decoding. For larger jobs, pin the full batch roster independently and require a match for every batch.

## Private audit and replay

Keep the plan, observation, returned records and findings private. Findings include identifiers and field names. Predictable values can be recognizable from hashes. To record the decision, use `await recordTransformationReconciliation(run, spanId, plan, observation, pin)` in place of the synchronous call. It waits for a private `orynq.conduct.transformation.v1` event containing only `planRef`, `decisionRef`, `coverage`, `declaration` and `status`. A failed append rejects the call. Finalize and verify the trace separately. The public view may still reveal metadata such as event counts.

An independent reviewer can load the retained inputs, use the trusted pin and compare the recomputed decision reference with the authenticated trace. For [portable review](portable-review.md), include the evidence in the private source package and use its keyed reference. The transformation references alone carry no signature or certification.

Each reference is SHA-256 in lowercase hex over UTF-8 canonical JSON with nulls preserved. Sort records by ID, edits by ID then field, and differences by ID then field, all in ascending UTF-16 order. Each difference contains `id`, `field` and `kind`. A whole-record finding replaces field findings for that ID.

```text
["orynq:conduct:transformation-source:v1", [scopeRef, source]]
["orynq:conduct:transformation-plan:v1", [sourceRef, edits]]
["orynq:conduct:transformation-output:v1", [scopeRef, output]]
["orynq:conduct:transformation-decision:v1", [planRef, outputRef, coverage, declaration, status, differences]]
```
