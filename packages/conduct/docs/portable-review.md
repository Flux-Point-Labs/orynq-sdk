# Portable review

An issuer, dispatcher and observer can attest to the same account of a task. A reviewer can check the edition and the three signatures offline. A verified report can still describe a denial, an unconfirmed call, a discrepancy or an incomplete inventory. Display every field separately.

## Custody and trust

1. Keep the assignment, observations, policy, source files and identity mappings in private custody. For each private source package generate a fresh 32-byte key with a secure random generator. Compute `reviewSourceRef({ key, bytes })` over the exact saved bytes. Retain both inputs privately. Use an independently allocated opaque 32-byte reference for the scope, and a reference to the approved policy version. Encode references as lowercase hexadecimal. Keep predictable hashes of private values out of the public fields.
2. Prepare a version 1 `ReviewStatement`. Declare the omitted source and identities, plus any omitted prompts, attachments and provider records. Record permission, dispatch, observation, roster coverage and optional certification independently. Set `rosterCoverage` to `complete` only when every independent roster item has an accounted disposition, including explicit holds or failures. Use `partial` for gaps against a known roster and `unknown` when no trustworthy roster exists. A complete destination scan alone cannot establish roster coverage. A saved copy can substantiate only the observation it covers. Preserve disagreements. An accepted submission alone says nothing about its delivery.
3. Each authority must inspect the complete statement, check the evidence within its role and sign the raw 32 bytes returned by `portableReviewDigest(statement, role, signedAt)` using its own Ed25519 key. Record the role, Unix time in whole seconds and lowercase hex signature. Use `exportPortableReview({ statement, proofs })` to emit a normalized JSON document with a fixed schema. Export checks shape only. Review the public fields for release separately.
4. Give the reviewer an authenticated trust record through a separate channel. Pin the scope, policy and latest `portableReviewRef(statement)`. For each role supply a distinct trusted public key (32 bytes), validity interval [notBefore, notAfter), revocation time or null, and independently witnessed time of this signature. Never copy trust or time from the file under review. Independence of the authorities and freshness of those pins are host responsibilities.
5. A first edition has number 1 and a null previous reference. A correction increments the edition, links the previous statement reference, and needs fresh signatures. Supply the independently verified predecessor as `prior: { edition, ref }` in the trust record. Missing or inconsistent predecessor evidence fails verification. Preserve the old document and the old trust record for historical review. The check covers one link. To audit a full history, repeat at each edition with the corresponding historical pins.

```ts
import { exportPortableReview, verifyPortableReview, type ReviewTrust, type ReviewSource } from "@fluxpointstudios/orynq-sdk-conduct";

function inspect(json: string, trust: ReviewTrust, local?: ReviewSource) {
  const bundle = JSON.parse(json);
  if (exportPortableReview(bundle) !== json) throw new Error("Expected the exact exported JSON");
  const report = verifyPortableReview(bundle, trust, local);
  if (!report.verified) throw new Error("Unable to authenticate this edition");
  return { claims: report.statement, sourceComparison: report.source };
}
```

Accept bounded JSON from an approved transport. Reject malformed JSON and ambiguous duplicate keys before processing. A verified signature establishes who attested to these claims under the supplied trust record. It does not establish truth, authority to act, identity of the human behind a key, external certification or completeness of the underlying work. Check external certificates separately. A missing private source yields `private-source-required`. A mismatch remains visible even when the signatures verify. A match establishes byte correspondence only. Recompute the finding locally to check its substance.

## Independent reader

All tuples use compact JSON arrays encoded as UTF-8, integer numbers and no extra whitespace. The statement fields are constrained to ASCII tokens, references, numbers, null and a sorted list of distinct omission tokens. All hashes and signatures in JSON use lowercase hexadecimal.

- Source reference is HMAC-SHA256 under the private key over the ASCII bytes of `orynq:conduct:review-source:v1`, one zero byte and the original bytes.
- Statement reference is SHA-256 over `["orynq:conduct:review:v1",[version,edition,previousRef,scopeRef,policyRef,sourceRef,permission,dispatch,observation,rosterCoverage,certification,sortedOmissions]]`.
- For each role, verify a strict Ed25519 signature over SHA-256 of `["orynq:conduct:review-signature:v1",statementRef,role,signedAt]`. Require exactly one issuer, one dispatcher and one observer, each with a distinct valid key and a trusted witness time equal to the signed time and earlier than any effective revocation.

See [the two-reader tests](../tests/portable-review.test.ts) for an independent reconstruction using Node's crypto library.

## Temporary access example

Use `accessPlanRef(plan)` privately to pin the exact tenant, workflow, obligation, action, revision, ticket, user, group, staging environment and half-open interval [starts, expires). Use whole Unix seconds. Supply the pin from the original trusted ticket. An independent directory reader must check the exact membership during the grant and again after expiry. Call `assessTemporaryAccess(plan, pinnedRef, readings, asOf)` on the complete retained sequence through that time. Mixed scope and future readings are rejected.

A positive observation during the window supports membership at that instant. The function cannot attribute that membership to a particular grant. A negative reading after expiry counts only if the check was exhaustive. Missing evidence remains unknown. Any positive reading at or after expiry is overdue, even when a subsequent complete read shows absence. Keep the first overdue time and last absence together. Separate overlapping authorizations during investigation. This example never provisions, extends or revokes access.

The [staging example](../tests/portable-review.test.ts) stores the plan, readings and finding in the private source package. A reviewer with access can verify its reference and repeat the assessment. Never publish the ticket, the raw plan reference or the source key.
