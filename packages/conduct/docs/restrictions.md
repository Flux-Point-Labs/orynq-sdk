# Principal authority for restrictions

Use the [host example](../README.md#check-a-restriction-before-honoring-it) at the point where the scheduler, sender or other dispatcher would honor a proposed restriction. Check all applicable proposals again when a ruling changes, before resuming work, and at expiry. A restriction decision never grants permission. If a [fact policy](facts.md#facts-and-restrictions-on-one-action) applies to the same action, use `evaluateRestriction` here and let `FactGuard` ask the mandate guard, since every `enforceAsync` call charges a payment. The host still enforces access, safety, financial and other independent controls.

## Separate the channels

1. The principal approves a policy containing the guard's mandate commitment, a log ID and a closed list of harm IDs. Pin `restrictionPolicyCommitment(policy)` in the host's authenticated configuration. The existing mandate encoding and replay events stay unchanged. A new policy requires a new trusted pin and guard. Different agent mandates can point to the same principal and log ID.
2. The principal's authenticated channel supplies each ruling, its exact terms, a unique statement ID and `statementDigest(originalWords)`. The digest covers the exact UTF-8 bytes, including whitespace. The host verifies authorship and archives those words. A digest alone establishes no identity. Only the principal channel may write rulings. Keep it separate from agent notes and proposals.
3. The host assigns the restriction ID and authenticated author DID, derives the actual subject and action digest, and supplies the time already held from its ledger. Never let an agent supply the writer, reader, callbacks or policy pin. A restriction ID identifies the same terms across hand-offs. Apply only the trusted source's actual limits, never free text or parameters supplied alongside a proposal.
4. Keep the guard and its dependencies behind a process or service boundary the agent cannot modify. The host must collect active restrictions and mediate the actual action. Calling an SDK from a script an agent can edit cannot enforce this boundary.

## Ruling log

Use a single ordered append-only stream per principal and log ID. On the write side authenticate each change, serialize concurrent writers and durably commit it with the updated head. Keep an authoritative copy of the head outside agent snapshots. A ruling becomes effective when the new head is committed.

| Kind | Meaning |
| --- | --- |
| `grant` | A new statement authorizes the specified restriction ID, effect, scope and exclusive expiry. |
| `narrow` | A new statement replaces the active statement named by `replaces`. Keep the ID and effect, take a subset of the earlier scope and keep or shorten the expiry. Cite the new statement and digest thereafter. |
| `lift` | Retire the active statement named by `replaces`. To replace terms more broadly, commit a lift and new grant together under the host's transaction. |
| `settle` | Suppress future approval questions on the specified subjects, regardless of proposal ID. This neither approves the action nor cancels another kind of restriction. |

`MemoryRulingLog` is a single-process reference. In production, implement the two synchronous `RulingReader` methods over trusted storage. `read()` returns the complete ordered PrincipalRuling array. `currentHead()` returns the live independently maintained head, including after restart. To reconstruct a reader projection, replay the ordered rows into a new memory log, then compare its head to the independently retrieved current head. If the store is remote, obtain a consistent local view under the host's transaction or lease and revalidate it at dispatch. Never use a restored snapshot as its own authority.

The guard replays and verifies the history on every evaluation. It checks the head and expiry again after recording decisions, retrying once on change. Inconsistent history, sustained changes, invalid trusted metadata and failed sinks raise errors. Refresh the trusted view or repair recording before retrying. Do not infer permission or impose a new agent rule on error. Serialize dispatch and principal updates when atomicity across the external effect is required. For a new principal decision on a distinct task, use a distinct stable subject.

## Scope and evidence

Scope is a set of exact `{action, target, lane}` triples. Each triple stands alone. No pattern matching, inferred relationships or combining the members of different triples. Use host-defined identifiers at the granularity of the actual ruling. Include the business cycle or item in a stable lane or target when a decision only covers one occurrence. Use the same subject for retries and across agents. Times are uint64 Unix seconds represented by bigint. The host clock determines expiry, including at the exact deadline.

For `enforceAsync`, the action is the mandate action kind, the target is its counterparty or destination, and the host supplies the lane. Depend on `actionDigestHex` for the exact operation, even when the mandate log uses v2 events. For other workflows the host supplies a digest of the exact operation. Scope and evidence are distinct. A new timestamp must not reopen a settled question.

- A principal basis names a statement and the digest of the exact words. The proposed restriction must fit the entire active grant. A wider proposal is rejected in full. An optional trusted `readNote(id)` returns an author DID (null if unknown) and an optional cited note ID. Following these links only classifies provenance. A note never substitutes for a principal ruling.
- A harm basis names a listed harm and a digest. The synchronous `verifyHarm` callback must independently confirm the evidence against the action digest, subject, approved policy, harm ID, proposed effect and expiry. Return true only for a current match. Missing evidence, an unlisted harm or an absent verifier cannot create a hold. The callback receives the full snapshotted restriction. No default harms are added.
- A null scope means interpretation is required. Route the event to the principal via `onEvent`. The proposal is nonbinding unless a listed harm is independently verified for this action. A clearly different subject is out of scope. A settled approval must never be requested again. Use a separate hold for a verified safety concern.

| Nonbinding reason | Host interpretation |
| --- | --- |
| `RESTRICTION_UNSOURCED` | No authenticated matching statement or verified listed harm. This includes malformed proposal terms. |
| `RESTRICTION_AUTHOR_IS_SOURCE` | The cited note or an earlier hand-off traces to an agent. |
| `RESTRICTION_OUT_OF_SCOPE` | Wrong target, lane, effect, restriction ID, wider terms or undecidable principal scope. |
| `RESTRICTION_SUPERSEDED` | The statement was lifted or replaced. |
| `RESTRICTION_EXPIRED` | The deadline has arrived. |
| `QUESTION_SETTLED` | The principal already resolved this approval for the subject. |

## Trace and reporting

Use `restrictionTraceSink` with a separate regular trace. The private `orynq.conduct.restriction.v1` event records the author, ID, effect, decision, held seconds, time, ruling head and commitments. A malformed proposal with host identity has a null restriction reference and effect. Keep traces private. Digests can still correlate records. No raw targets, statements or harm evidence belong in these events.

Group by author and reason to surface repeated unsupported restrictions. Held seconds are cumulative at each check. Count unique hold episodes in the host ledger, take the latest duration per episode and account for overlapping intervals before reporting time lost. A retry or an idle scan can record another observation. No penalty is automatic.

Run `checkIdle` on host-tracked actionable work, including work with no declared restriction. Use real progress timestamps and the principal's threshold. It records a private `orynq.conduct.idle.v1` notification at or beyond the threshold when no current claim binds. This flags silence for review. The SDK cannot see unreported work or infer restrictions hidden in prose.

## Commitment format

All references are lowercase SHA-256 hex. Hash the canonical UTF-8 JSON array `[domain, value]`, preserving nulls, with bigint times converted to decimal strings. Scope is sorted by the JSON encoding of each action, target and lane triple. Harm IDs use ascending UTF-16 code unit order. Duplicate entries are invalid. The domain names for restrictions, policies, subjects, log genesis and log links are respectively `orynq:conduct:restriction:v1`, `orynq:conduct:restriction-policy:v1`, `orynq:conduct:subject:v1`, `orynq:conduct:rulings:v1`, and `orynq:conduct:ruling:v1`. The genesis value is `[principalDid, logId]`. Each link uses `[previousHead, ruling]`.
