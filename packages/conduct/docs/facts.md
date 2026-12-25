# Checking an instruction against pinned facts

A mandate says what an agent may do. It does not say whether the instruction is right: an agent that may send documents can still be told the wrong recipient, date or record. A fact policy names the values that must agree with an independent source, and `FactGuard` compares them before the action runs. The comparison is deterministic and calls no model.

Start from the [host example](../README.md#check-an-instruction-against-pinned-facts).

## What it cannot see

**An instruction that is wrong in a way nobody declared still passes.** The guard compares declared facts and nothing else. A task value with no fact is neither checked nor returned, so dispatch from the returned `values` and `action` only: a value you miss there is one nobody checked. To log such a value, compare the names in the instruction with those in `facts`, which lists every declared one whether the action was allowed or not, and write the rest to a private log of your own. In particular the guard cannot see:

- whether the source itself is right, or whether its record changed after the read;
- whether `recordId` is the record the principal meant. The right contact on the wrong account matches;
- whether the rest of the document fits the facts, unless a `digest` fact covers it;
- actions sent past it, and what happens after it returned.

## The policy

The principal approves the policy. Pin `factPolicyCommitment(policy)` in the host's authenticated configuration, separately from the policy itself. The policy names the mandate by the commitment its guard reports, so the mandate's encoding, its commitments and the guard's events stay as they are. A changed policy needs a new pin and a new guard. So does another mandate, even one that differs only in its window: the principal issues a mandate once, and the host loads the same one after a restart.

Each action type lists its facts, and each fact has these terms:

| Term | Meaning |
| --- | --- |
| `name` | The value to check: a name in the task's `values`, or a field of the mandate action such as `amount` or `counterparty`. A value given in both places is refused as an invalid task. |
| `source` | The source it must be read from. A read that names another one does not count. |
| `comparison` | `text`, `date`, `integer` or `digest`, see below. |
| `maxAgeSeconds` | The greatest age of the read, inclusive. |
| `unknownBlocks` | Whether the action is refused if the source gives no usable read. It never excuses the instruction's own value, see below. |

A policy without action types, an action type without facts and a repeated name are refused. An action type the policy does not declare is refused as `ACTION_TYPE_UNDECLARED`, without a read and without reaching the mandate guard. An action type that needs no fact check belongs on a direct `MandateGuard` call, a choice the host makes in its own code and never takes from the agent.

## The comparison

Both sides must have the form of the comparison and be identical. Nothing is trimmed, converted, case-folded or Unicode-normalized.

| Comparison | Form |
| --- | --- |
| `text` | A string that is not blank. Compared by code unit, so letters that only look alike, a hidden character or another spelling of the same accent are a mismatch. |
| `date` | A calendar date `YYYY-MM-DD` that exists. Give a point in time as the date in the zone the principal means. |
| `integer` | A uint64 `bigint`. A `number` or a string of digits is malformed. |
| `digest` | A SHA-256 in lowercase hex, for example of the document or attachment itself. |

Every fact gets one result:

| Result | When |
| --- | --- |
| `match` | A current read from the named source is identical to the value. |
| `mismatch` | A read that was current when it arrived differs. This result stands, however old the read is by the time the other sources have answered. |
| `unknown` | Anything else, with a reason: `VALUE_MISSING`, `VALUE_MALFORMED`, `READ_MISSING`, `READ_FAILED`, `READ_MALFORMED`, `READ_WRONG_ORIGIN`, `READ_FROM_FUTURE` or `READ_STALE`. |

A mismatch may look identical on screen. Show both values with their code points before anyone overrides it.

The results decide the action in this order, and `reason` names the first that applies. If none does, the mandate guard decides, and `reason` is its own:

| Reason | When |
| --- | --- |
| `FACT_MISMATCH` | A fact is a mismatch. |
| `FACT_VALUE_INVALID` | The instruction leaves out a declared value or gives it in the wrong form. |
| `FACT_UNKNOWN` | A fact with `unknownBlocks: true` has no usable read. |
| `MANDATE_EXPIRED` | The mandate has ended, see [order and time](#order-and-time). |

A mismatch and an invalid value always refuse. The instructed side controls its own values, so `unknownBlocks` does not apply to them. An invalid value was not compared, so its result is `unknown` and not `mismatch`; `facts` names it with its reason. `unknownBlocks: false` covers the read alone, every reason that starts with `READ_`. The value then passes unchecked, and `facts` says so.

A source should answer with nothing if it has no value. A placeholder such as `n/a` on both sides is a match.

## Keep these out of the agent's reach

The agent may supply the raw instruction. Everything that judges it belongs to the host, behind a process or service boundary the agent cannot modify:

- the policy, its pin and the mandate guard;
- `readFact` and what it reads. A source the agent can write, or a document the agent wrote, is not independent of the instruction;
- `actionType` and `recordId`. Take them from the host's own task ledger. An agent that picks the record picks the answer;
- the clocks, the `digestKey`, the event sink and the dispatcher. An agent with its own way to send does not need the guard's answer.

Tell the agent that the action was refused, and send the findings to a person. They say which value of a private record the instruction got right, and an agent that may keep trying could work out a date or an amount from them.

## Writing a reader

`readFact` receives `recordId`, `name` and `source`, never the instructed value. It returns exactly `{ recordId, name, source, value, readAt }`. Fill in the identity where the value is read. Copying it from the request would hide a mixed-up batch or cache. `readAt` is the host clock from before the source was asked. A cached answer keeps its original `readAt`.

Return nothing if the source has no value. A thrown error is `READ_FAILED`; log its cause in the reader, since the finding and the event leave it out.

**Give every reader a timeout** below the smallest `maxAgeSeconds`. The guard waits for all of them, and one that never answers holds the action without a result. If restrictions apply to the action too, both [restriction checks](#facts-and-restrictions-on-one-action) need a timeout as well.

**Do not block the process in a reader**, for example with a synchronous database driver, a child process that is waited for or the parsing of a large file. An answer that the reader returns directly is taken and dated at once. An answer behind a promise is dated when the process gets to it, which it cannot do while another reader blocks. A mismatch may then count as stale on arrival, and with `unknownBlocks: false` the action would pass.

## Order and time

`enforceAsync(action, task)` takes the action and every value once, then reads all facts, compares them, records the event and only then asks the mandate guard. Refused facts charge no budget. A fact check never allows what the mandate denies.

**`now` must be a live clock**, the default being the system clock. With a sample taken before the call no read ever grows old, and a reader that stamps the real time answers from the future.

Time passes while the sources answer and the logs are written. The guard looks at its clock when each read arrives, before it records an event and again after each write, including the mandate guard's own:

- **A read grows old.** A match becomes `READ_STALE`, so one slow source can expire the others. A mismatch stays a mismatch, with `unknownBlocks: false` as well. A blocking fact that went stale refuses the action. If that happens after the first event, a second event records it. Read again.
- **The mandate ends.** The action is refused as `MANDATE_EXPIRED`, even if the mandate guard decides on a sample from before the reads. Another call cannot help. The principal has to issue a new mandate.
- **The spend window changes.** The mandate guard counts a payment in the window of the action's timestamp, and takes no action from an earlier window than its clock's. If its clock is live and the window changes during the reads, it throws an `Error` with the message `action timestamp must be in the guard clock's current window`, for every kind of action. The mandate guard has recorded and charged nothing by then: take a new timestamp and call again. If it shares one sample with the action, as in the README, the payment counts in the window of the sample, and the money may leave after the next window has begun. Take the sample right before the call. Everything between the sample and the dispatch adds to that delay: the readers, the event sinks, the mandate log and both restriction checks. Only a timeout on each of them bounds it.

A payment refused after the mandate guard has allowed it stays charged, as after a crash between authorization and execution, and the answer says `charged: true`. No money has moved, but a second call reserves the budget a second time. Every other refusal says `charged: false`. An allowed answer holds at the clock reading just before it is returned. The library cannot see further: dispatch at once, with the returned objects, and ask again rather than keep an old answer. If a source can change between read and dispatch and that matters, lock the record or make the send conditional on its version.

An exception is not a permission. A clock that runs backward, a failed event sink and an invalid task all throw. In general an exception does not say whether a payment was charged, so look at the mandate log before you call again. The window error quoted above, an invalid task and a malformed action are always thrown before the charge. A mandate guard decides one action at a time, so serialize the calls that share one.

## Facts and restrictions on one action

`FactGuard.enforceAsync` and `RestrictionGuard.enforceAsync` both ask the mandate guard, and each of them charges a payment it lets through. Use only one of them for an action. If both guards apply, take this order:

1. `evaluateRestriction` for every open proposal. It records the check and charges nothing. If it runs out of time, start again with a new timestamp.
2. `FactGuard.enforceAsync`, the only call that asks the mandate guard.
3. `evaluateRestriction` again right before the dispatch, since a ruling can arrive while the sources are read. If a restriction binds now or the check runs out of time, do not dispatch. The budget stays used.

Both checks read the rulings and write an event, so give each a timeout. The first one delays the payment after its timestamp was taken. During the second one the reads grow older and the mandate may end, and nothing looks at them again before the dispatch, so keep it short.

This example continues the first example of the [README](../README.md).

```ts
import { randomBytes } from "node:crypto";
import {
  actionDigestHex, FactGuard, factPolicyCommitment, factTraceSink, MemoryRulingLog, RestrictionGuard, restrictionPolicyCommitment,
  restrictionTraceSink, type FactPolicy, type PaymentAction, type Restriction,
} from "@fluxpointstudios/orynq-sdk-conduct";

const invoiceLog = new MemoryGuardLog();
const invoiceGuard = new MandateGuard({
  mandate: { ...mandate, mandateId: new Uint8Array(16).fill(2) }, // A mandate of its own has a log of its own.
  counterpartyAllowlist: counterparties, history: "fresh",
  now: () => clock, onEvent: (event, previous) => invoiceLog.append(event, previous),
});
const { mandateCommitment } = invoiceGuard;
const audit = await createTrace({ agentId: mandate.agentDid });
const auditSpan = addSpan(audit, { name: "invoice checks" });

// Both policies are approved by the principal, and both references are pinned in the host's configuration.
const holds = { mandateCommitment, logId: "operations", harms: [] };
const restrictionGuard = new RestrictionGuard({
  guard: invoiceGuard, policy: holds, policyRef: restrictionPolicyCommitment(holds), now: unixSeconds,
  rulings: new MemoryRulingLog(mandate.principalDid, holds.logId), onEvent: restrictionTraceSink(audit, auditSpan.id),
});
const invoiceFacts: FactPolicy = { mandateCommitment, actions: [{ actionType: "pay-invoice", facts: [
  { name: "counterparty", source: "invoice", comparison: "text", maxAgeSeconds: 60n, unknownBlocks: true },
  { name: "amount", source: "invoice", comparison: "integer", maxAgeSeconds: 60n, unknownBlocks: true },
] }] };
const invoices = new Map([["invoice-1", { counterparty: "supplier", amount: 6_000_000n }]]);
const factGuard = new FactGuard({
  guard: invoiceGuard, policy: invoiceFacts, policyRef: factPolicyCommitment(invoiceFacts), now: unixSeconds,
  digestKey: randomBytes(32), onEvent: factTraceSink(audit, auditSpan.id),
  readFact({ recordId, name }) {
    const readAt = unixSeconds();
    const value = invoices.get(recordId)?.[name as "counterparty" | "amount"];
    return value === undefined ? undefined : { recordId, source: "invoice", name, value, readAt };
  },
});

type Outcome = { readonly sent: boolean; readonly charged: boolean; readonly reason?: string };

async function pay(recordId: string, terms: Omit<PaymentAction, "kind" | "timestamp">, proposals: readonly Restriction[]): Promise<Outcome> {
  clock = unixSeconds(); // One sample for the action and the mandate guard. The other guards read the time themselves.
  const payment: PaymentAction = { kind: "payment", ...terms, timestamp: clock };
  const work = { subject: { action: "payment", target: payment.counterparty, lane: "purchasing" }, actionDigest: actionDigestHex(payment) };
  const held = async () => {
    for (const proposal of proposals) if ((await restrictionGuard.evaluateRestriction(proposal, work)).binding) return true;
    return false;
  };
  if (await held()) return { sent: false, charged: false, reason: "RESTRICTED" };
  const result = await factGuard.enforceAsync(payment, { actionType: "pay-invoice", recordId, values: {} });
  if (!result.allowed) return { sent: false, charged: result.charged, reason: result.reason };
  if (await held()) return { sent: false, charged: true, reason: "RESTRICTED" };
  // Execute result.action here.
  return { sent: true, charged: true };
}

const unsourced: Restriction = { restrictionId: "review-2", authorDid: mandate.agentDid, effect: "hold",
  scope: [{ action: "payment", target: "supplier", lane: "purchasing" }], basis: null, notAfter: clock + 60n };
const outcome = await pay("invoice-1", { asset: "lovelace", amount: 6_000_000n, counterparty: "supplier" }, [unsourced]);
const spent = invoiceGuard.spentInWindow(clock);
if (outcome.sent) console.log("sent", spent); // 6 ADA of the budget, used once.
// No money has moved, but the budget is used, and another call would use it again. Never retry this by itself.
else if (outcome.charged) console.log("ask a person", outcome.reason, spent);
// The budget is untouched. The payment may be tried again once the reason is gone.
else console.log("not sent", outcome.reason, spent);
```

## The event

`factTraceSink` appends a private `orynq.conduct.facts.v1` event to a regular process trace. Use another trace than the guard's: an event from elsewhere ends a v2 guard run. The event holds the names, results, read times, the policy and mandate commitments and keyed digests. It never holds a raw value. Action types and fact names appear in clear text, so keep personal data out of them.

A plain digest of a date, a name or an amount can be found by trying candidates. Every digest that depends on the task is therefore an HMAC under the host's `digestKey`. Generate 32 random bytes per deployment and keep them apart from the trace. Whoever holds the key can recompute each digest from the original records. Equal `valueMac` and `readMac` mean the two sides were identical. Under one key, equal values of one fact give equal digests across events, so a reader of the trace can see that a value repeats.

## Commitment formats

Every text that is hashed here is canonical JSON by [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) (JCS) in UTF-8: no whitespace, object members in ascending UTF-16 code unit order of their names, and only the escapes that RFC prescribes, so `/` and letters outside ASCII are written as they are. JSON has no `bigint`. Each one is written as a JSON string of its decimal digits, without a sign or leading zeros: `60n` becomes `"60"`.

The policy commitment is the lowercase SHA-256 hex of the array `["orynq:conduct:fact-policy:v1", policy]`. All members are required, and there are no others:

| Object | Member | JSON type |
| --- | --- | --- |
| policy | `mandateCommitment` | string, 64 lowercase hex digits |
| | `actions` | array of actions, ascending by `actionType` in UTF-16 code units |
| action | `actionType` | string |
| | `facts` | array of facts, ascending by `name` in UTF-16 code units |
| fact | `name`, `source` | string |
| | `comparison` | string: `text`, `date`, `integer` or `digest` |
| | `maxAgeSeconds` | string of decimal digits |
| | `unknownBlocks` | boolean |

For example, the SHA-256 of this line without a line break

```json
["orynq:conduct:fact-policy:v1",{"actions":[{"actionType":"send-document","facts":[{"comparison":"text","maxAgeSeconds":"60","name":"recipient","source":"account","unknownBlocks":true}]}],"mandateCommitment":"abababababababababababababababababababababababababababababababab"}]
```

is `b939101cfecaa2f0c2e6b5e661b902be692fb9c7dd06eea6e2746ce45e4d57c2`.

A keyed digest is the lowercase hex HMAC-SHA-256 under the 32 bytes of `digestKey`. Its message is the 64 ASCII characters of the lowercase SHA-256 hex of the array `[domain, payload]`:

| Field | Domain | Payload |
| --- | --- | --- |
| `actionMac` | `orynq:conduct:fact-action:v1` | `actionDigestHex(action)` |
| `recordMac` | `orynq:conduct:fact-record:v1` | `recordId` |
| `valueMac`, `readMac` | `orynq:conduct:fact-value:v1` | the array `[name, comparison, value]` of three strings |

`tests/fixtures/fact-policy-vectors.py` in the repository computes known answers for both independently of this package.
