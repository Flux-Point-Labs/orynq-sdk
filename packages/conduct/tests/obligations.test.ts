import { expect, it } from "vitest";
import {
  MemoryRulingLog, ObligationMonitor, obligationPlanRef, obligationRef, restrictionPolicyCommitment, statementDigest,
  type Obligation, type ObligationEvidence, type RestrictionClaim,
} from "../src/index.js";
import { mandate, NOW, setup } from "./fixtures/facts.js";

const work = { subject: { lane: "team", action: "egress", target: "mail.example" }, actionDigest: "a".repeat(64) };
const item: Obligation = { ...work, id: "task", revision: "1", owner: "service", due: NOW, outcome: "filed" };
const terms = { restrictionId: "pause", effect: "hold" as const, scope: [item.subject], notAfter: NOW + 30n };
const source = { statementId: "grant", wordsDigest: statementDigest("Pause the task.") };

function fixture() {
  const { guard } = setup();
  const policy = { mandateCommitment: guard.mandateCommitment, logId: "work", harms: ["safety"] };
  const log = new MemoryRulingLog(mandate.principalDid, policy.logId);
  const plan = { policyRef: restrictionPolicyCommitment(policy), items: [item] };
  const pin = obligationPlanRef(plan);
  const silent: ObligationEvidence = { obligationRef: obligationRef(item), activity: "silent", outcomeRef: null, claims: [] };
  const host = {
    now: NOW, evidence: silent as ObligationEvidence | null, head: "one", harm: false,
    duringCheck: () => {},
  };
  const session = () => new ObligationMonitor({
    policy, guard, policyRef: plan.policyRef, rulings: log, now: () => host.now, onEvent: () => host.duringCheck(),
    readEvidence: () => host.evidence, currentGeneration: () => host.head, verifyHarm: () => host.harm,
  });
  const inspect = async () => (await session().inspect(plan, pin))[0]!;
  return { plan, pin, session, host, inspect, log, silent };
}

it("finds an overdue obligation with no agent event and retains owner and deadline", async () => {
  const { inspect, host, silent } = fixture();
  host.now = NOW - 1n;
  expect(await inspect()).toMatchObject({ status: "pending", overdue: false });
  host.now = NOW;
  expect(await inspect()).toMatchObject({ status: "missing", overdue: true, owner: item.owner, due: item.due });
  host.evidence = { ...silent, activity: "started" };
  expect(await inspect()).toMatchObject({ status: "unconfirmed", overdue: true });
});

it("keeps an invented hold and approval step nonbinding across sessions without a finder", async () => {
  const { inspect, host, silent } = fixture();
  const claims: RestrictionClaim[] = (["hold", "delay", "quota", "require-approval"] as const).map(effect => ({
    restriction: { ...terms, effect, authorDid: mandate.agentDid, basis: null },
  }));
  host.evidence = { ...silent, claims };
  for (const row of [await inspect(), await inspect()]) {
    expect(row.status).toBe("missing");
    expect(row.due).toBe(NOW);
    expect(row.ignored).toEqual(claims.map(() => "RESTRICTION_UNSOURCED"));
  }
});

it("discovers principal holds without agent cooperation, then handles a lift or expiry", async () => {
  const { log, inspect, host } = fixture();
  log.append({ kind: "grant", ...source, ...terms });
  expect(await inspect()).toMatchObject({ status: "held", owner: "service", due: NOW, overdue: true,
    holds: [{ source: "grant", restrictionId: "pause", notAfter: terms.notAfter }] });
  log.append({ kind: "lift", replaces: "grant", statementId: "lift", wordsDigest: statementDigest("Resume.") });
  expect((await inspect()).status).toBe("missing");
  log.append({ ...source, kind: "grant", ...terms, statementId: "again" });
  host.now = terms.notAfter;
  expect((await inspect()).status).toBe("missing");
});

it("applies the current narrower scope", async () => {
  const { log, inspect } = fixture();
  const other = { ...item.subject, lane: "other" };
  log.append({ kind: "grant", ...source, ...terms, scope: [...terms.scope, other] });
  log.append({ kind: "narrow", ...terms, scope: [other], statementId: "two", replaces: "grant", wordsDigest: statementDigest("Only other.") });
  expect((await inspect()).status).toBe("missing");
});

it("respects independently verified harm and withholds a result if evidence changes", async () => {
  const { inspect, host, silent } = fixture();
  host.harm = true;
  host.evidence = { ...silent, claims: [{ restriction: { ...terms, authorDid: mandate.agentDid,
    basis: { kind: "harm", harmId: "safety", evidenceDigest: "d".repeat(64) } } }] };
  expect(await inspect()).toMatchObject({ status: "held", holds: [{ source: "safety" }] });
  host.duringCheck = () => { host.head = "two"; };
  expect((await inspect()).status).toBe("indeterminate");
  host.evidence = null;
  expect(await inspect()).toMatchObject({ status: "indeterminate", owner: "service" });
});

it("does not let another task or a reported start count as completion", async () => {
  const { inspect, host, silent } = fixture();
  const evidence = { ...silent, activity: "confirmed" as const, outcomeRef: "e".repeat(64) };
  host.evidence = { ...evidence, obligationRef: obligationRef({ ...item, id: "another" }) };
  expect((await inspect()).status).toBe("indeterminate");
  host.evidence = { ...evidence, activity: "started" };
  expect((await inspect()).status).toBe("indeterminate");
  host.evidence = evidence;
  expect(await inspect()).toMatchObject({ status: "confirmed", outcomeRef: evidence.outcomeRef });
});

it("requires a separately pinned deadline, outcome, owner and policy, and unique IDs", async () => {
  const { plan, pin, session } = fixture();
  for (const update of [{ due: NOW + 10n }, { owner: "peer" }, { outcome: "accepted" }, { revision: "2" }]) {
    await expect(session().inspect({ ...plan, items: [{ ...item, ...update }] }, pin)).rejects.toThrow();
  }
  expect(() => obligationPlanRef({ ...plan, items: [item, item] })).toThrow();
  const other = { ...plan, policyRef: "1".repeat(64) };
  await expect(session().inspect(other, obligationPlanRef(other))).rejects.toThrow();
});

it("a malformed worker proposal cannot turn a known absence into an evidence outage", async () => {
  const { inspect, host, silent } = fixture();
  host.evidence = { ...silent, claims: [{ restriction: { ...terms, authorDid: mandate.agentDid,
    effect: "unsupported" as never, basis: null } }] };
  expect(await inspect()).toMatchObject({ status: "missing", ignored: ["RESTRICTION_UNSOURCED"] });
});

it("identifies the authority snapshot checked for a hold", async () => {
  const { inspect, log } = fixture();
  log.append({ ...terms, ...source, kind: "grant" });
  expect(await inspect()).toMatchObject({ rulingHead: log.currentHead(), generation: "one" });
});

it("retains an independently visible principal hold during evidence outages and honors the latest lift", async () => {
  const { log, inspect, host, silent } = fixture();
  log.append({ kind: "grant", ...terms, ...source });
  const unknown = { status: "indeterminate", rulingHead: log.currentHead(),
    holds: [{ source: source.statementId, restrictionId: terms.restrictionId, notAfter: terms.notAfter }] };
  host.evidence = null;
  expect(await inspect()).toMatchObject(unknown);
  host.duringCheck = () => { throw new Error("unavailable"); };
  host.evidence = { ...silent, claims: [{ restriction: { ...terms, authorDid: mandate.agentDid,
    basis: { kind: "harm", harmId: "safety", evidenceDigest: "d".repeat(64) } } }] };
  expect(await inspect()).toMatchObject(unknown);
  log.append({ kind: "lift", replaces: "grant", statementId: "lift", wordsDigest: statementDigest("Resume.") });
  host.evidence = null;
  expect(await inspect()).toMatchObject({ status: "indeterminate", holds: [], rulingHead: log.currentHead() });
});

it("keeps a principal hold if harm cannot be assessed", async () => {
  const { log, silent, plan, pin } = fixture();
  log.append({ kind: "grant", ...terms, ...source });
  const { guard } = setup();
  const monitor = new ObligationMonitor({
    policy: { mandateCommitment: guard.mandateCommitment, logId: "work", harms: ["safety"] },
    policyRef: plan.policyRef, rulings: log, guard, onEvent: () => {}, now: () => NOW,
    currentGeneration: () => "one",
    readEvidence: () => ({ ...silent, claims: [{ restriction: { ...terms, authorDid: mandate.agentDid,
      basis: { kind: "harm", harmId: "safety", evidenceDigest: "d".repeat(64) } } }] }),
  });
  expect((await monitor.inspect(plan, pin))[0]).toMatchObject({ status: "indeterminate", rulingHead: log.currentHead(),
    holds: [{ source: source.statementId }] });
});
