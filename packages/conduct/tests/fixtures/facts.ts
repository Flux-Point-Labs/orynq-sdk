import {
  buildAllowlistRoot, FactGuard, factPolicyCommitment, MandateGuard, MemoryGuardLog,
  type FactEvent, type FactGuardConfig, type FactPolicy, type FactRead, type FactRequest, type FactRule, type GuardEventSink, type MandateV1,
} from "../../src/index.js";

export const NOW = 7200n;
export const mandate: MandateV1 = {
  schemaVersion: 1n, mandateId: new Uint8Array(16), principalDid: "did:key:z123456789", agentDid: "did:key:z987654321",
  didFormatVersion: 0n, spendCap: { asset: "unit", amount: 10n, windowSeconds: 3600n },
  counterpartyAllowlistRoot: buildAllowlistRoot(["supplier"]),
  egressPolicy: { mode: 1n, allowlistRoot: buildAllowlistRoot(["mail.example"]) },
  approvedMeasurementSetRoot: new Uint8Array(32), validityWindow: { notBefore: 0n, notAfter: 9000n },
  disclosurePolicy: { committeeId: "c", threshold: 1n, committeeSize: 1n },
};
export const mail = { kind: "egress", destination: "mail.example", timestamp: NOW } as const;
export const pay = { kind: "payment", asset: "unit", amount: 6n, counterparty: "supplier", timestamp: NOW } as const;

export const recipient: FactRule = { name: "recipient", source: "account", comparison: "text", maxAgeSeconds: 60n, unknownBlocks: true };
export const documentDate: FactRule = { name: "documentDate", source: "document", comparison: "date", maxAgeSeconds: 60n, unknownBlocks: true };
export const instructed = { recipient: "anna@client.example", documentDate: "2026-12-01" };
export const task = { actionType: "send-document", recordId: "case-7", values: instructed };

export const truth: Readonly<Record<string, unknown>> = { ...instructed };
export const read = (request: FactRequest, change: object = {}): FactRead =>
  ({ ...request, value: truth[request.name], readAt: NOW, ...change } as FactRead);

export interface Options extends Partial<FactGuardConfig> {
  readonly facts?: readonly FactRule[];
  readonly actionType?: string;
  readonly mandateSink?: GuardEventSink;
  /** The mandate guard's clock if it differs from the fact guard's. */
  readonly mandateNow?: () => bigint;
}

export function setup({ facts = [recipient, documentDate], actionType = task.actionType, mandateSink, mandateNow, ...extra }: Options = {}) {
  const log = new MemoryGuardLog();
  const now = extra.now ?? (() => NOW);
  const guard = new MandateGuard({
    mandate, counterpartyAllowlist: ["supplier"], egressAllowlist: ["mail.example"], history: "fresh", now: mandateNow ?? now,
    onEvent: mandateSink ?? ((event, previous) => log.append(event, previous)),
  });
  const policy: FactPolicy = { mandateCommitment: guard.mandateCommitment, actions: [{ actionType, facts }] };
  const events: FactEvent[] = [];
  const config: FactGuardConfig = {
    guard, policy, policyRef: factPolicyCommitment(policy), readFact: request => read(request),
    digestKey: new Uint8Array(32).fill(7), onEvent: event => { events.push(event); }, now, ...extra,
  };
  return { log, guard, policy, events, config, host: new FactGuard(config) };
}
