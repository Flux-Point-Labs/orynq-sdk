# Comparing a planned set of artifacts with an observation

Use this check when the identity and version of every file matter. For example, a release may contain the expected number of files while substituting a different build for a reviewed one.

## Pin the expectation first

Have the source of authority assign a fresh opaque scope to each job and revision. Scope the identities to that job. Use lowercase SHA-256 hex without a prefix for all input digests. Each identity must be unique within each list. Files with different identities may have identical contents. Keep source data, secret salts and the identity mapping private.

```ts
import { sha256StringHex } from "@fluxpointstudios/orynq-sdk-core/utils";
import { artifactPlanRef, reconcileArtifacts } from "@fluxpointstudios/orynq-sdk-conduct";

// Fictional, predictable test values. Use random scopes and opaque identities in production.
const scopeDigest = await sha256StringHex("sample build 99");
const idDigest = await sha256StringHex("sample binary");
const expected = [{ idDigest, contentDigest: await sha256StringHex("reviewed version") }];
const plan = { scopeDigest, expected };
const pinned = await artifactPlanRef(plan);

// Retain the reference separately before collecting evidence.
// Later, obtain the version from the destination's own read-back.
const result = await reconcileArtifacts(plan, {
  scopeDigest,
  coverage: "complete",
  items: [{ idDigest, contentDigest: await sha256StringHex("different version") }],
}, pinned);
// result.status === "mismatch" and result.changed contains idDigest.
```

An application must authenticate its reference and check that it is current for the intended job. A reference supplied by the same untrusted party as the observation cannot establish independence. Use signed records or an independently controlled registry. The SDK never contacts a source system or creates a reference on behalf of the verifier.

## Reading the result

| Status | Evidence |
| --- | --- |
| matched | A complete observation contains every required identity at exactly the pinned version, with no extra identities. |
| mismatch | At least one observed item differs or lies outside the plan, or a complete observation lacks an expected identity. Positive differences remain visible under partial coverage. |
| incomplete | No positive difference was established, but coverage, the expected set or a version is unavailable. |

The caller declares coverage. Use partial for an unfinished listing and unobserved with an empty list when there is no observation. A complete empty listing establishes that every required item is missing. A failed or unobserved run cannot establish that claim.

A null expected set means there is no independent inventory. An empty expected array is rejected. Set an expected contentDigest to null for a known identity whose version is unavailable. Only expected versions may be null. Each list is limited to 10,000 entries. Invalid digests, repeated IDs, inconsistent coverage, a different scope or an incorrect pin reject the operation.

The private findings hold identity digests in ascending order. Missing is null unless coverage is complete and requirements are known. Unexpected and changed are null when there is no observation or no independent inventory. Under partial coverage these lists describe only the items observed so far. Unpinned lists the expected identities with no version and is null when the inventory is unknown. An empty list means no such finding in the applicable population.

## Commitments and sign-off

For interoperability, both references use the prefix `sha256:` followed by the lowercase hex digest of the UTF-8 canonical JSON array below. Entries are pairs of identity and content digest, ordered by identity. Preserve nulls.

```text
["orynq:conduct:artifact-plan:v1", scopeDigest, expectedPairsOrNull]
["orynq:conduct:artifact-result:v1", planRef, coverage, observedPairs, status]
```

Call `recordArtifactReconciliation(run, spanId, plan, observation, pinned)` to perform the same check and append a private custom event of type `orynq.conduct.artifacts.v1`. It records only planRef, decisionRef and status. Use a regular trace separate from dedicated guard replay. Await each append before closing its span. The public trace can still expose metadata such as event counts. Retain the original evidence privately for recomputation.

To record an actual authorized review, use the process-trace package's `addGovernanceAttestation` with a role appropriate to this decision, policyRef set to the planRef, decisionRef set to the exact result reference and explicit private visibility. Verify the bundle, then require a verified, authorized attestation for the intended role, scheme, trusted identity, run and both exact references. Verify freshness and applicable policy separately. A valid bundle alone may contain no approvals. A new version needs a new review. See the governance integration test for a complete synthetic round trip.

The check establishes agreement with caller-supplied inputs. It cannot establish source authenticity, file semantics, authority, actual delivery, settlement or network certification. Repeating an identical observation in the same scope yields the same reference. Use distinct scope revisions when those checks must be distinguishable.

See [Verifying a signed artifact comparison](artifact-review.md) for the offline verification API and trust requirements.
