# Check rules before they take effect

Use `RestrictionAdmission` in the service that controls which rules can run. For example, a worker proposes a new instruction to delay orders. The service rejects the proposed change unless it can confirm the source. It continues routing orders through the current version while that version remains authorized. Rejecting a proposed delay must never create a delay of its own.

## Place the check in the host

Give workers a staging channel. Keep the dispatcher, installer, authority writers, current policy, time, inventories and evidence store under separate control. Only that host may change the effective rules or act on them. Include scheduled jobs, retries, emergency releases and the dashboard. An optional SDK call in worker code cannot establish coverage.

| Method | Host supplies | On a current match |
| --- | --- | --- |
| `activate()` | Complete, built candidate for a release | The host transaction can install the exact checked content. |
| `use()` | Effective inputs immediately before applying rules | The host transaction can use the snapshots under independent action permissions. |
| `inspect()` | Independently read installed inputs | Returns `checked` without calling the transaction. |

Call each method on a host-owned instance. The **only** effect belongs in `commit`. Never act on a returned check or a trace event. A `committed` result means the transaction reported success. Record actual downstream outcomes separately. `blocked` means missing coverage or unsupported content. `stale` means the check needs a fresh view. Invalid records, inconsistent history and sink failures can throw. Treat these as no authority to use the affected version. If the transaction itself fails ambiguously, reconcile the actual state before retrying.

## Define what can change

1. Provision the [mandate, policy and ruling log](restrictions.md) through the authenticated host. Set `plan.policyRef` to that policy's trusted pin. Set `scopeRef` to a host commitment covering tenant, route, interpreter and shared semantics. Bind the mandate to the authenticated proposing agent.
2. Inventory the actual rule inputs, including instructions, response templates, warnings, command policies, code, configuration and generated assets. Give each slot a unique opaque ID, exact `{ action, target, lane }` subject and `baselineRef: restrictionSurfaceRef(neutralBytes)`. Review the initial state independently. Existing restrictions require sources too. Never promote a running version to neutral by default.
3. Combine interacting inputs into one slot if they must be approved together. The signature covers the plan and one slot. Separate ordinary payloads from rules using a trusted interpreter with a fixed schema. If text or code can control behavior, include all such bytes. Even an innocuous edit to protected content needs authority or an independent review of a new neutral plan. A [finder](restriction-finder.md) can help with that review. Its output cannot authorize content.
4. Pin two distinct Ed25519 public keys as lowercase hex in `typedKey` and `harmKey`. Keep signing keys outside the worker and verifier. Anchor `restrictionAdmissionPlanRef(plan)` independently. The ordered slots, keys, scope and policy all affect this reference. Read the live pin through `currentPlanRef()` and replace the instance after rotation.

## Issue authority outside the worker

Compute `ruleId = restrictionRuleId(planRef, slot.id, bytes)` over the exact built bytes. Each source has `kind`, `id`, `record`, `effect` and an exclusive `notAfter` in bigint Unix seconds. The issuer must verify that those precise bytes implement only the stated change, in the stated scope and time window. A signature attests to the issuer's decision. It cannot establish human authorship or the truth of an incident by itself.

| Source | Required evidence |
| --- | --- |
| `typed` | The principal's authenticated input channel captures the original words verbatim. Its ruling uses the statement ID, `statementDigest(record)`, the rule ID as `restrictionId`, the effect, subject scope and expiry. The active grant must cover the proposal. Lifts, narrower terms and settled approval questions still apply. |
| `harm` | An independent incident channel confirms an observed adverse outcome. Use the listed harm ID and the original record. The host's synchronous `verifyHarm` must independently confirm the evidence, scope and terms for this rule ID, supplied as `actionDigest`. Without that confirmation, no harm-based change is admitted. |

Sign the bytes returned by `restrictionAuthorityDigest(ruleId, source)` with the corresponding issuer key. Append the lowercase hex Ed25519 signature as `signature`. A worker note, forwarded summary or inferred preference supplies neither source. An incident report authored by the worker needs independent corroboration.

## Integrate the host

Construct `new RestrictionAdmission(host)` with the existing restriction guard configuration plus the plan, trusted `planRef` and callbacks below. See the [executable fixture](https://github.com/Flux-Point-Labs/orynq-sdk/blob/0170af338da90d5c51310743ada8bc3a8a332170/packages/conduct/tests/restriction-admission.test.ts) for a complete in-memory example.

- `readInventory(mode)` supplies a revision digest, `coverage` and all effective `{ id, bytes }` entries from the selected version. Return `null` or partial coverage for unavailable or incomplete observations. The host must independently establish completeness. Missing, extra and duplicate entries cannot pass.
- `readAuthority(id, mode)` reads the required source for the slot from a separate trusted register. Return `null` **only** if the register explicitly expects neutral content. Throw if unavailable. Keep staged and effective requirements separate. Change active requirements together with the installed version. A proposal cannot remove a requirement.
- `currentGeneration()` returns an opaque, never reused state version. Advance it for any change to the relevant inputs, permissions, route, authority, trust or deployment. Readers and harm verification must support repeated synchronous reads. For remote services use a consistent local view with a transaction or lease and compare live state at commit.
- Persist the usual private restriction decisions through `onEvent`. Persist the aggregate precondition through `onAdmission` before resolving. Use `restrictionAdmissionTraceSink(run, spanId)` for a private trace event and ensure durable storage separately. Keep IDs and generation opaque. Events omit raw words and content, but digests can be sensitive. A `matched` event can precede a stale result.
- `commit(review, surfaces)` is a synchronous, atomic compare-and-apply supplied by the trusted host. Check mode, current plan, generation, ruling head, revision, authority, clock, deadline and all ordinary permissions inside it. Consume only the provided snapshots in plan order. Return true only on success and false on a failed comparison with no effect. For asynchronous work, bind a durable intent to those exact snapshots and revalidate at the final dispatcher. Keep mandate, access, spending, safety and action checks in force. Admission grants no underlying action permission.

## Verify coverage

Read back each installation and have a separately scheduled nightly job run `inspect()` over every expected route. Reconcile the expected routes with actual results, including missing jobs, stale checks and partial inventories. Give discrepancies an owner. Use the scheduler's [idle check](restrictions.md#trace-and-reporting) for actionable work that never reaches a dispatcher.

Before enabling enforcement, replay previously adjudicated changes alongside ordinary work in an isolated host. Demonstrate that rejected proposals have no effect, ordinary work continues, authorized requirements still apply and revoked ones stop applying. Keep signed release references, source records, decisions, transaction receipts and independent read-backs for an authorized reviewer. Report the tested routes, versions and period. An unobserved path, unreported reasoning or incomplete host inventory falls outside that evidence.
