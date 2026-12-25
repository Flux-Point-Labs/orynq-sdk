---
"@fluxpointstudios/orynq-sdk-conduct": minor
---

Add `FactGuard`: a principal-approved fact policy names, per action type, the values that must agree with an independent source, and `enforceAsync` compares them before it asks the mandate guard. Each fact is a match, a mismatch or unknown. A mismatch refuses the action, an unknown blocks as the policy says, and an action type the policy does not declare is refused. The caller gets back the exact action and values that were checked. `factPolicyCommitment` is the pin and `factTraceSink` records private `orynq.conduct.facts.v1` events with keyed digests. Only declared facts are checked. Mandate commitments and guard events are unchanged. `RestrictionGuard` words its clock errors "host clock" instead of "restriction clock".
