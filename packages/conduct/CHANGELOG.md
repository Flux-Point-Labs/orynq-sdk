# @fluxpointstudios/orynq-sdk-conduct

## 0.4.0

### Minor Changes

- c9894c0: Check delegated authority, cancellation, field scope and shared use limits through a trusted host before releasing model inputs.
- fef2ee2: Reconcile a scoped destination inventory with pinned dispatches and report separate coverage and stage findings.
- dcadd1e: Add a private exact disclosure reference and an in-memory simulator that checks the rendered request, approval, facts, restrictions and mandate together.
- acf03bc: Report missing obligations, independently confirmed outcomes and current holds against an owner-pinned roster.
- b1f41ef: Add an optional SQLite operation journal for shared reservations and recovery after interrupted submissions.
- cd5950b: Export signed, versioned findings for independent offline review and assess time-limited staging memberships from separate observations.

## 0.3.0

### Minor Changes

- 0a31212: Add `FactGuard`: a principal-approved fact policy names, per action type, the values that must agree with an independent source, and `enforceAsync` compares them before it asks the mandate guard. Each fact is a match, a mismatch or unknown. A mismatch, a missing or malformed instructed value and an action type the policy does not declare always refuse. A missing, stale or failed read blocks as the policy says. A mismatch that a fresh read showed stands while slower sources answer, and an action is refused if the mandate ends meanwhile. A refusal tells whether a payment's budget was already charged. The caller gets back the exact action and values that were checked. `factPolicyCommitment` is the pin and `factTraceSink` records private `orynq.conduct.facts.v1` events with keyed digests. Only declared facts are checked. Mandate commitments and guard events are unchanged. The two clock errors of `RestrictionGuard` now start with "host clock".
- b157d96: Add `RestrictionCheck` at the new subpath `@fluxpointstudios/orynq-sdk-conduct/finder`. Its built-in finder misses about four in ten restrictions in messages and commands, and two thirds in diffs, so a `clear` report never means that there is none. It looks for restrictions in outgoing messages, shell commands and the added lines of a diff, and hands each finding to `RestrictionGuard`, which alone decides whether it binds. A principal clears a finding by granting its ID, which stands for exactly one version of the text: the whole message or command, or all that the diff shows of the file. Any change to that text asks again. For wording that recurs in messages, a message cites the ruling. Every adapter only reports until the host turns on blocking and states the measured rates of its finders. `docs/restriction-finder.md` has the measured rates, and a host can plug in its own finder. `RestrictionGuard` gains `evaluateRestrictions` for several proposals against one ruling head.

## 0.2.0

### Minor Changes

- da13b7f: Add artifact plan references, version-aware reconciliation and private process-trace recording. Partial observations keep missing items unknown while preserving observed discrepancies.
- 2258ac1: Add offline verification of a private review of the latest artifact comparison for a pinned plan. Return signature verification and the comparison result separately.
- 5f5834a: A trust epoch now pins the Midnight network its mandates' checkpoints name: `ConductTrustEpoch` gains a required `network`, and a schedule epoch without one is refused. `verifyConductCheckpoint`, `verifyConductCheckpointChain` and `conductCheckpointFollows` require one network per chain, the epoch's, and `endorseReplayCheckpoint` refuses a checkpoint whose network is not the one its current epoch pins. Add `network` to every pinned schedule epoch. An epoch that served mandates on two networks, and an ended chain pinned before this field whose links mix networks, now fail closed: only the current (last) epoch of a schedule takes new checkpoints, so keep one schedule per network. Mandates on the other network either move to a new schedule whose epoch pins the old quorum policy and that network, which keeps their endorsed chains verifying, or are reissued under a new policy. A mandate whose epoch had already ended keeps its `ended` tip in the new schedule, with a current epoch of a new policy after it: only a roster that is still current is re-pinned as current, since a retired roster pinned as current could endorse new links again. A chain whose links mix networks verifies under no schedule.

  A checkpoint key or signature nonce that is not a canonical point encoding is now refused with a `TypeError`, like a small-order or mixed-order one, instead of the decoder's plain `Error`. Tests pin the eight small-order points, every non-canonical spelling, keys with a torsion component, the identity-key signature with R the identity and S = 0, and S at or above the group order, as roster keys, operator keys and signature nonces.

- 8aa3d06: `MandateGuard` takes an optional `eventVersion: 2`, which writes `orynq.conduct.guard.v2` events: every decimal at 20 digits, the asset as `assetDigestHex(asset)` (domain `orynq:conduct:asset:v1|`), the counterparty or destination as its allowlist leaf, and a fixed-width action digest, `actionDigestV2Hex` (domain `orynq:conduct:guard:action:v2`). `docs/guard-event-v2.cddl` specifies the encoding. A guard writes v1 unless it names 2, and v1 bytes are unchanged.

  Each type string binds one encoding: an event of a v2 type carrying a v1 action digest, or the reverse, is refused, and a guard restores only from a history of its own version. `processTraceSink` rejects a v2 event recorded after any event other than the same mandate's previous v2 guard event, so a v2 guard run is one process trace of that mandate's guard events alone. New exports: `GUARD_EVENT_V2_CUSTOM_KIND`, `ASSET_DIGEST_DOMAIN`, `ACTION_DIGEST_V2_DOMAIN`, `assetDigestHex`, `actionDigestV2Hex` and the `GuardEventVersion` type.

- 9205130: Mandate v2: `MandateV2` adds `counterpartyAllowlistRootV2` and `egressAllowlistRootV2` to a v1 mandate, the roots of its v2 allowlist trees (`buildAllowlistRootV2`, over each member's leaf wrapped by `allowlistLeafV2` under `orynq:conduct:allowlist-leaf:v2`). `issueMandateV2` computes them from the lists the v1 roots commit and refuses other lists; `checkMandateV2Lists` and `validateMandateV2` check a v2 mandate; `mandateCommitmentV2` is its commitment under `orynq:conduct:mandate:v2|`, over the v1 CBOR and both v2 roots. v1 mandates, their CBOR and their commitment are unchanged.
- f5340a5: Conduct v2 replay support. `mandateAtomsCommitmentV2` is K2, the v2 atoms commitment: SHA-256 over `orynq:conduct:mandate-atoms:v2` zero-padded to 32 bytes, C, the validity window, the asset's domain-separated v2 digest, the cap and window, the egress mode and both v2 roots, with Python known answers. The README and the `MandateV2` and `validateMandateV2` comments state that an issuer-authenticated C2, never C, identifies a v2 mandate, and the mandate v2 known answers are regenerated from honest mandates whose v1 roots are their lists' roots.

  Checkpoints gain a second generation: `ConductCheckpointV2` carries `generation: CONDUCT_REPLAY_V2` (`orynq:conduct-replay:v2`), its mandate's C2 and v2 cursors (`ConductReplayCursorV2`: rolling root, guard and trace sequence, and the run's salted state commitment). Its root, body digest and endorsement digest use their own v2 domains, with Python known answers. A v2 checkpoint follows only a v2 predecessor, at its end cursor or at a new dedicated trace with the guard sequence and state carried over. Every checkpoint function takes either generation (`ConductCheckpoint`); v1 checkpoints, their bytes and their digests are unchanged.

- ea71bdd: Add a host-side restriction guard with principal rulings, action-specific harm evidence, private decision traces and idle-work reporting. Existing mandate enforcement remains authoritative.

### Patch Changes

- fe922c1: `toProcessTraceEvent` and `processTraceSink` copy a guard event once and derive its custom type, data and trace check from that copy.

  For a v2 event, `processTraceSink` now checks the dedicated trace before appending. The trace must be empty, or end with the v2 guard event it recorded for the same mandate at the previous guard sequence; otherwise the event is rejected and the trace is unchanged. An event appended by anything else ends the run for v2 events, and a retry is refused too. Tests now pin the v2 denial shape: a v2 denial's reason and rule are checked, and a v2 action carrying either is refused.

## 0.1.1

### Patch Changes

- 8e0589e: Add experimental conduct checkpoint chains with Ed25519 quorum endorsements and a Compact replay profile for synthetic conduct checkpoints. A mandate's checkpoints form one chain: each binds its height, predecessor root and start and end replay cursors, the first starts at a fixed genesis cursor and every later one at its predecessor's end, so spend carries across checkpoints. Endorsements bind the chain position, the context and the quorum policy, whose threshold must exceed half the roster; verification counts distinct valid roster signatures. A chain is verified under a trust schedule (`[{ trust, mandates, ended }]`: roster eras in rotation order, the last current, each serving its own mandates and naming each one's operator key, each ended era pinning every mandate's tip as `{ height, chainDigest }` or `null`; no policy and no mandate in two epochs), under the policy of the one epoch serving its mandate. A mandate never outlives its roster: endorsers sign only for the current epoch's mandates, so a rotation ends the outgoing epoch's mandates, whose history verifies under their own epoch only as exactly the pinned chain (`conductChainDigest` over every body), so a retired roster can neither extend, fork nor replace it. Operator keys are checked as curve points only where used. `verifyConductCheckpoint` verifies one link under the same schedule, and only for a mandate of its current epoch. Every public function copies its arguments once at the entry (`snapshotConductCheckpoint`, `snapshotConductTrust`, `snapshotConductTrustSchedule`, `snapshotConductLink`, mandates re-decoded from their own encoding) and reads only the copies, refusing a missing or extra field. Each checkpoint is authorized by its mandate's operator: `authorizeConductCheckpoint` refuses an operator key that is no curve point before recording anything, then signs the checkpoint's body digest (every field but the endorsements) and records one body per mandate and height. `endorseReplayCheckpoint`, exported from `@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay`, copies every argument once at the entry and signs only for a mandate of the current epoch of the endorser's pinned trust schedule, under that epoch's policy and with its operator key for the mandate, when the finalized deploy transaction is of the checkpoint's network and its initial state equals byte for byte what the pinned constructor deploys for the checkpoint (the deploy transaction and the current state each read with the ledger its own header tag names) (`replayDeployState`, with a maintenance authority that can sign nothing), the current state holds the completed replay at the checkpoint's end with no maintenance update applied, the predecessor carries a quorum under the current policy, and the mandate and pinned verifier keys match; it records the checkpoint's body digest per mandate and height before it signs, and re-signs only that body. An operator that signs two bodies at one position can stall its own chain there. The replay deploys from a start cursor and carries prior spend between payment approvals, refusals, and egress in a bounded ledger checkpoint. Production checkpoint issuance, observation, and network integration are separate.
- Updated dependencies [88965ad]
- Updated dependencies [709a96c]
- Updated dependencies [2f9aff4]
  - @fluxpointstudios/orynq-sdk-core@0.5.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.1

## 0.1.0

### Minor Changes

- 35dd4da: Add canonical v1 agent mandates, predicate compilation and runtime payment/egress guards with process-trace events. Guards require explicit accounting history (`"fresh"` or replay that must end at the event log's head) and an event sink for payments. A sink appends only if the log's head still equals the expected previous head and returns the new head, which the guard verifies before authorizing. The package ships that contract with its `MemoryGuardLog` reference, the guard log head (`nextGuardLogHead`) and a process-trace sink adapter (`processTraceSink`).

### Patch Changes

- 7c75f0c: `MandateGuard.head` reports the head the event sink last confirmed, so a sink cannot read the head it is expected to return. The documentation states that the guard trusts the host's log to perform the append and compare-and-swap it reports.
- Updated dependencies [14bb540]
- Updated dependencies [14bb540]
- Updated dependencies [ab2e261]
  - @fluxpointstudios/orynq-sdk-core@0.4.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.0
