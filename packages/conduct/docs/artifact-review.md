# Verifying a signed artifact comparison

An operator may review a discrepancy and sign the finding. The reviewer signature and the file comparison answer separate questions. Always show both.

## Record a review

[Pin the plan](artifact-evidence.md) before collecting the observation. Use an ordinary process trace and await each append. Give the designated reviewer access to the private findings and only request a signature once they have checked the exact finding. The process-trace governance helpers use the optional peers `@polkadot/util` and `@polkadot/util-crypto` at version 13.

```ts
import { recordArtifactReconciliation, verifyArtifactReview } from "@fluxpointstudios/orynq-sdk-conduct";
import { addGovernanceAttestation, closeSpan, finalizeTrace } from "@fluxpointstudios/orynq-sdk-process-trace";

// The application supplies the open run and span, the plan, a read-back and the prior pin.
const finding = await recordArtifactReconciliation(run, span.id, plan, observation, pinnedPlanRef);

// After review, use the reviewer's signer and signing time.
await addGovernanceAttestation(run, span.id, {
  visibility: "private",
  role: "build-reviewer",
  policyRef: finding.planRef,
  decisionRef: finding.decisionRef,
  signedAt,
  signer,
});
await closeSpan(run, span.id);
const bundle = await finalizeTrace(run);
```

Keep the original plan, observation and private bundle available for the verifier. Register the finalized run and root through an independently authenticated channel. Private events can still contribute to public trace metadata.

## Verify offline

Supply the current run ID and root, prior plan reference, exact authorized reviewer address, signature scheme, role and time bounds from trusted records outside the submission. Treat the trace and documents as evidence only. Use canonical UTC times with milliseconds. The window includes `notBefore` and excludes `notAfter`.

```ts
const review = await verifyArtifactReview(bundle, plan, observation, {
  runId: registry.runId,
  rootHash: registry.rootHash,
  planRef: pinnedPlanRef,
  role: "build-reviewer",
  address: roster.address,
  scheme: "ed25519", // or "sr25519"
  notBefore: roster.notBefore,
  notAfter: roster.notAfter,
});

if (review.verified) {
  console.log(review.comparisonStatus, review.reviewSeq, review.signedAt);
} else {
  console.log("Review unverified", review.reason);
}
```

The verifier recomputes the finding and checks the bundle. The last comparison for this plan by trace sequence must be private and agree with the finding. A private, verified review from the specified signer must follow it. On success, `reviewSeq` identifies the latest qualifying review in the trace. A verified review can describe a `matched`, `mismatch` or `incomplete` finding. On failure, keep review status unverified. Use `reconcileArtifacts` separately to display any available comparison.

| Failure | Meaning |
| --- | --- |
| `invalid-evidence` | Input, trust settings, recomputation or bundle verification failed. |
| `trace-mismatch` | The run or root differs from the supplied pin. |
| `comparison-unavailable` | The latest comparison for the plan could not be confirmed. |
| `review-unavailable` | No qualifying review could be verified after that comparison. |

The signature covers the run ID, role, plan and decision references and declared signing time. The pinned trace establishes recording order. The signer supplies the time. Independently confirm trusted time, revocation status and reviewer independence when required. Repeating the same observation within the same scope yields the same decision reference. Assign a fresh scope or run ID whenever a review must apply to one distinct occurrence.

These checks grant no permission to release files. They cannot establish the truth of a source, the completeness of the original plan, delivery or network certification. See the [round-trip tests](../tests/artifact-review.test.ts) for both supported schemes.

## Wording for reports

| Comparison | Review | Suggested description |
| --- | --- | --- |
| `matched` | Verified | The observed files match the plan. The expected reviewer signed this finding. |
| `mismatch` | Verified | The reviewer signed a discrepancy. The discrepancy remains open until resolved separately. |
| `incomplete` | Verified | The reviewer signed a finding of insufficient evidence. |
| Any | Unverified | No review meeting the supplied requirements could be confirmed. |

Use “unsigned” only when separate evidence establishes that the relevant record contains no signature. A signature may exist outside the specified role or time window. The same distinction applies to a revised file whose earlier version was signed.
