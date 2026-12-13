# Reading executor reports for conduct reconciliation

Use `readConductToolEffect(event, { signer, publicKey, runId })` with the executor's trusted signer name, Ed25519 public key as a single canonical SPKI public PEM and the enclosing trace's run ID. Supply the pins independently of the event. The reader requires a prime-order Ed25519 key and a canonical base64url JWS binding the signer in its protected `kid`, the run ID, the request hash and the full response. A retained request payload must hash to the signed request hash. A compact JWS must agree with the receipt’s separate signature field. The signing proxy accepts `binding: { runId, requestHash }` with `alg: "EdDSA"`.

The executor signs and retains this exact response shape in `event.response.payload`.

```ts
const payload = {
  executed: true,
  effectId: "execution-451",
  mandateCommitment, // lowercase SHA-256 hex
  actionDigest,      // lowercase SHA-256 hex
  seq: "3",          // guard sequence as a canonical uint64 decimal
  timestamp: "1793100000", // execution time in seconds, same decimal format
};
const effect = await readConductToolEffect(event, { signer, publicKey, runId });
```

The returned tool observation carries the effect ID, mandate commitment, action digest, sequence and execution time. Invalid, unbound or unsuccessful reports reject. This authenticates the pinned executor's report. It cannot establish whether every effect was observed or whether the executor operates independently. Assurance remains single-operator.
