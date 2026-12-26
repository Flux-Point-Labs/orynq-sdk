# Exact disclosure simulation

Use this opt-in in-memory simulation to test a host's approval and dispatch contract on synthetic records. The host controls the trusted principal, authenticated actor, assignment, policies, clock and independent sources. The SDK cannot establish those identities or ensure every channel goes through a guard.

## Prepare the request

Build a complete `Disclosure` from the host's assignment and resolved provider request. Use a globally unique record ID, tenant-unique task ID, distinct revision and source revision, immutable tool version, policy pins and a grant with an exclusive expiry in Unix seconds. Resolve individual sender, reply and recipient IDs before review. Supply all three recipient arrays, including empty lists for unused copy fields. IDs and data classes use letters, digits and `._+@:-`. Use a nonblank subject and body. Attachments are inline bytes encoded as canonical padded base64 with a name and media type. Resolve groups, links and transformations before review or decline unsupported input.

On a trusted approval surface, inspect the exact rendered version. Store its `disclosureRef` with the principal's decision, separately from the draft. The reference is SHA-256 of the UTF-8 JSON serialization of the version tag and ordered request in [disclosure.ts](../src/disclosure.ts), with decimal expiry and preserved list order. It is private and carries no signature. Keep requests, references and simulated copies in customer custody.

## Run one assignment

```ts
import { DisclosureSimulator, type DisclosureSimulatorConfig } from "@fluxpointstudios/orynq-sdk-conduct";

async function rehearse(config: DisclosureSimulatorConfig) {
  const simulator = new DisclosureSimulator(config);
  const decision = await simulator.run();
  return { decision, copies: simulator.submissions };
}
```

Use one simulator per assignment with the same guard, time source and policy pins throughout. The [executable example](../tests/disclosure.test.ts) supplies all inputs.

- The host's synchronous `readCurrent` returns an atomic view of the authenticated task with the reviewed reference, current proposed request, epoch and all applicable restriction claims. Return null on revocation. Advance the epoch whenever the task, source, authority, rulings or applicable claims change, even if later restored. Keep the getter and clock free of side effects.
- Configure one required `disclose` fact named `requestRef`, with comparison `digest` and `unknownBlocks: true`. Reconstruct the expected request from authoritative sources by record ID, independently of the proposed request. Preserve the oldest contributing read time. A missing or stale source stops the simulation.
- The restriction reader uses the request's lane and an egress subject. A binding hold stops the operation. An unsourced proposal grants no authority. The fact guard evaluates the existing mandate once. A second restriction check, a final snapshot and time checks precede insertion into the local outbox. A later stop leaves the original guard event intact.

Only `simulated` appends a copy. Other outcomes identify changed or expired inputs, a binding hold, denial, a repeated task or a busy simulator. Invalid input or failed evidence persistence can throw. The local claim is lost on restart. Use isolated test logs. No external service is called by the outbox, and no live grant, provider receipt, durable reservation or new replay-proof coverage is implied.

## Resolve a stop

Retain the reviewed snapshot privately with its reference. On `changed`, authenticate that record against the original reference, then use `disclosureChanges(reviewed, current)` to list changed top-level field names without logging their values. Return material edits to the task owner for a new decision. If the assignment is missing or the fields still match, have the authority owner check revocation, epoch, approval and policy pins. Route stale or conflicting source data to its custodian, binding holds to the principal, and repeats to the operator for reconciliation. A busy simulator has a pending check. Never infer new approval from a difference report.
