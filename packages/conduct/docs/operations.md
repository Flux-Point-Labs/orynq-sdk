# Durable operation journal

The optional `@fluxpointstudios/orynq-sdk-conduct/operations` entry point uses Node's built-in SQLite on Node 22.13+ (tested on Node 24). Root imports remain independent of SQLite.

Create a dedicated local folder with mode `0700` as the account that runs the workers. Use an absolute database path inside it on a system with POSIX file permissions and working SQLite locks. The immediate parent must be a directory owned by the worker account with no group or other write access. Leave SQLite's `-journal` file in place for crash recovery.

Keep all workers for the same operation on that database. Do not use a network share, divergent backups, or one database per session.

## One logical effect

Assign a stable tenant, workflow, obligation and action. The host supplies opaque identifiers, an immutable revision, the reference of the exact reviewed request and a globally unique authenticated approval reference for this operation. Use a separate obligation for a separately authorized corrective effect. Replay the same input to recover its original ID. Never mint a new identity to retry an uncertain call.

```ts
import { OperationJournal, type OperationIntent } from "@fluxpointstudios/orynq-sdk-conduct/operations";

function start(path: string, assigned: OperationIntent) {
  const journal = new OperationJournal(path);
  try {
    const row = journal.enqueue(assigned);
    return journal.reserve(row.id, assigned.requestRef);
  } finally {
    journal.close();
  }
}
```

- A queued edition can be replaced only by a new approval and revision for the same obligation. Replaying the earlier input returns its original row with status `superseded` and leaves the replacement unchanged. Other states cannot be replaced.
- Only a worker receiving a non-null result from its own reservation may proceed to the authority and budget checks. The journal supplies no credential or permission. Verify the exact current request, approval, identity, scope, facts, stops and guard decision in the trusted service. Hold and investigate when any of these are unavailable. Use a dedicated durable guard log and an independent budget ledger where applicable.
- Bind the guard event to this operation using a unique reference to that event in its log. Only a non-null result from `begin(id, requestRef, guardRef)` records the one attempt. Revalidate time-sensitive conditions before the external call. Use the original ID for provider correlation and idempotency where supported. A failed commit or uncertain outcome is never permission to retry.
- Record an acknowledgment with `acknowledge(id, "accepted")` or `acknowledge(id, "unknown")`. Both remain open. A trusted reader may call `observe(id, requestRef, evidenceRef)` only after separately verifying the provider evidence and exact effect. The evidence reference identifies a unique per-operation observation. Store actual source material separately.

## Recovery

After a restart use `pending()` to find every reservation, attempt and unconfirmed submission. A reservation without an attempt can still have a budget charge. Reconcile the original approval with the guard ledger before deciding its disposition. A denied or interrupted reservation remains quarantined. No API here refunds a charge or re-enables an attempt. An attempt without acknowledgment may already have reached the provider. Look it up under the original ID. Escalate unresolved items to the designated owner. A lease timeout never frees the slot.

The journal controls local transitions only. It cannot guarantee one remote effect, authenticate evidence, prevent an independent caller from writing directly, detect rollback of the entire database, or make an external guard and provider one transaction. Keep a separate audit trail of authorizations, refusals and reconciliation. SQLite is configured for rollback journaling with synchronous EXTRA.
