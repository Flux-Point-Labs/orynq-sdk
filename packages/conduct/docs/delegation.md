# Delegated access

Run this check in the trusted service that controls access to data, model endpoints and tools. The agent can propose a use. It cannot supply an identity, grant chain, source, clock, route status or counter store.

## Integration

```ts
import { DelegationGate, type DelegationHost, type DelegationUse } from "@fluxpointstudios/orynq-sdk-conduct";

function select(host: DelegationHost, proposed: DelegationUse) {
  const result = new DelegationGate(host).use(proposed);
  if (result.status !== "reserved") return result.status;
  // Only for this exact operation and approved endpoint in the host.
  return { use: result.use, input: result.values };
}
```

Each call reserves one unit, even if a later check stops the work. Call once at the controlled boundary. Use a separate reservation and a fresh authority check when a new operation begins. A reservation alone cannot authorize sending a disclosure. The host still checks the final rendered request, approval, source and applicable restrictions. Do not cache a result or give the agent a credential.

1. Bind one host to an authenticated workload, its assigned record and its trusted issuer. Verify the issuer and every delegation with your identity provider. Load an atomic view on every call. Anchor the first grant to the principal, with no parent. Every subsequent issuer must be the previous subject. Each child narrows or preserves the task, audience, purpose, time, field set, operations and use limit. Time is in Unix seconds, with an exclusive end.
2. Resolve global, integration and task stops from current policy. Mark a route enforced only when the application owns the service identity and has accounted for alternate paths, effective access grants and network permissions. Observed and unknown routes release no values. For an unavailable or uncertain view, return null.
3. Read only the requested approved scalar fields from the assigned record. Use a fresh generation identifier whenever authority, assignment, source, applicable policy, route or cancellation changes. Treat returned text as data. The application remains responsible for classification and for choosing the model endpoint.
4. In one synchronous host transaction, compare the generation, actor, principal, tenant, time window and current scope to the claim. Check all stops again. Match every grant ID, current count and ceiling against the shared ledger, then increment every counter or none. Grant IDs must be unique within the tenant across restarts and sessions. Return true only after commit. Never increment from a stale snapshot. On an uncertain result reconcile the ledger before repeating.
5. Record the decision, generation and check time in the host audit trail without logging input fields. An indeterminate outcome needs the assignment owner. Cancel queued uses immediately when authority changes. Treat an already accepted external operation as in flight and reconcile it. A newer grant cannot recall it.

See [the synthetic tests](../tests/delegation.test.ts) for two sessions, a shared parent and cancellation. The fixture is in memory. Persistence, issuer authentication, credential custody and provider effects stay with the host.
