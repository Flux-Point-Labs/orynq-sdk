import {
  buildAllowlistRoot, MandateGuard, MemoryRulingLog, RestrictionGuard, restrictionPolicyCommitment,
} from "@fluxpointstudios/orynq-sdk-conduct";

export const agentDid = "did:key:z987654321";
const principalDid = "did:key:z123456789";

/** An in-memory host. In production the mandate, the policy pin and the ruling log come from the principal's channel. */
export function demoHost() {
  const now = () => BigInt(Math.floor(Date.now() / 1000));
  const guard = new MandateGuard({
    mandate: {
      schemaVersion: 1n, mandateId: crypto.getRandomValues(new Uint8Array(16)), principalDid, agentDid, didFormatVersion: 0n,
      spendCap: { asset: "lovelace", amount: 1n, windowSeconds: 3600n },
      counterpartyAllowlistRoot: buildAllowlistRoot([]), egressPolicy: { mode: 0n, allowlistRoot: new Uint8Array(32) },
      approvedMeasurementSetRoot: new Uint8Array(32), validityWindow: { notBefore: now(), notAfter: now() + 86_400n },
      disclosurePolicy: { committeeId: "example", threshold: 1n, committeeSize: 1n },
    },
    counterpartyAllowlist: [], history: "fresh", now,
  });
  const policy = { mandateCommitment: guard.mandateCommitment, logId: "operations", harms: [] };
  const rulings = new MemoryRulingLog(principalDid, policy.logId);
  const questions = [];
  const guardConfig = {
    guard, policy, policyRef: restrictionPolicyCommitment(policy), rulings, now,
    onEvent: event => { if (event.notifyPrincipal) questions.push(event.restrictionId); },
  };
  return { policy: new RestrictionGuard(guardConfig), rulings, questions };
}
