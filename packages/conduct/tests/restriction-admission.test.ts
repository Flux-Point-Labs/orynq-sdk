import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { addSpan, closeSpan, createTrace, finalizeTrace, verifyBundle } from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  buildAllowlistRoot, MandateGuard, MemoryRulingLog, RestrictionAdmission, restrictionAdmissionPlanRef,
  restrictionAdmissionTraceSink, restrictionAuthorityDigest, restrictionPolicyCommitment,
  restrictionRuleId, restrictionSurfaceRef, statementDigest,
  type RestrictionAdmissionHost, type RestrictionAdmissionEvent, type RestrictionAuthority, type RestrictionSource,
} from "../src/index.js";

function key() {
  const k = generateKeyPairSync("ed25519");
  return { sign: (digest: Uint8Array) => sign(null, digest, k.privateKey).toString("hex"),
    publicKey: k.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
}
const typed = key(), harm = key(), worker = key();
const principalDid = "did:key:z123456789";
const subject = { action: "schedule", target: "dispatch", lane: "orders" };
const baseline = Buffer.from("Process the queue.");
const waiting = Buffer.from("Queue items for review before scheduling.");
const slots = ["instructions", "reply", "warning", "command", "code", "dashboard"];

function fixture() {
  const guard = new MandateGuard({ mandate: {
    schemaVersion: 1n, mandateId: new Uint8Array(16), principalDid, agentDid: "did:key:z987654321", didFormatVersion: 0n,
    spendCap: { asset: "unit", amount: 10n, windowSeconds: 3600n },
    counterpartyAllowlistRoot: buildAllowlistRoot([]), egressPolicy: { mode: 0n, allowlistRoot: new Uint8Array(32) },
    approvedMeasurementSetRoot: new Uint8Array(32), validityWindow: { notBefore: 0n, notAfter: 900n },
    disclosurePolicy: { committeeId: "c", threshold: 1n, committeeSize: 1n },
  }, counterpartyAllowlist: [], now: () => 100n, history: "fresh" });
  const policy = { mandateCommitment: guard.mandateCommitment, logId: "decisions", harms: ["damaged"] };
  const log = new MemoryRulingLog(principalDid, policy.logId);
  const plan = { scopeRef: "2".repeat(64), policyRef: restrictionPolicyCommitment(policy),
    typedKey: typed.publicKey, harmKey: harm.publicKey,
    slots: slots.map(id => ({ id, subject, baselineRef: restrictionSurfaceRef(baseline) })) };
  const planRef = restrictionAdmissionPlanRef(plan);
  const sources = new Map<string, RestrictionAuthority>();
  const inventory = { coverage: "complete" as const, revisionRef: "8".repeat(64),
    surfaces: slots.map(id => ({ id, bytes: Buffer.from(baseline) })) };
  const events: RestrictionAdmissionEvent[] = [];
  const commits: string[][] = [];
  const state = { planRef, now: 100n, generation: "g1", verified: true };
  const host: RestrictionAdmissionHost = {
    guard, policy, policyRef: plan.policyRef, rulings: log, plan, planRef, now: () => state.now,
    currentPlanRef: () => state.planRef, currentGeneration: () => state.generation, readInventory: () => inventory,
    readAuthority: id => sources.get(id) ?? null,
    verifyHarm: check => state.verified && check.evidenceDigest === statementDigest("Confirmed damaged order")
      && check.actionDigest === restrictionRuleId(planRef, "instructions", waiting),
    onEvent: () => {}, onAdmission: e => { events.push(e); },
    commit: (review, surfaces) => {
      if (review.generation !== state.generation) return false;
      commits.push(surfaces.map(s => Buffer.from(s.bytes).toString()));
      return true;
    },
  };
  const make = (extra: Partial<RestrictionAdmissionHost> = {}) => new RestrictionAdmission({ ...host, ...extra });
  function authorize(kind: "typed" | "harm" = "typed", signer = kind === "typed" ? typed : harm) {
    inventory.surfaces[0]!.bytes = Buffer.from(waiting);
    const ruleId = restrictionRuleId(planRef, "instructions", waiting);
    const record = kind === "typed" ? "Require review for this queue." : "Confirmed damaged order";
    const source: RestrictionSource = { kind, id: kind === "typed" ? "s1" : "damaged", record,
      effect: "require-approval", notAfter: 200n };
    const proof = { ...source, signature: signer.sign(restrictionAuthorityDigest(ruleId, source)) };
    sources.set("instructions", proof);
    if (kind === "typed") log.append({ kind: "grant", statementId: "s1", wordsDigest: statementDigest(record),
      restrictionId: ruleId, scope: [subject], effect: source.effect, notAfter: source.notAfter });
    return proof;
  }
  return { host, make, authorize, inventory, sources, state, log, events, commits };
}

describe("host admission of rule-bearing surfaces", () => {
  it.each(slots)("blocks an unapproved %s change before invoking the host", async id => {
    const f = fixture();
    f.inventory.surfaces.find(s => s.id === id)!.bytes = Buffer.from("Leave this until next week.");
    expect((await f.make().activate()).status).toBe("blocked");
    expect(f.commits).toHaveLength(0);
    expect(f.events[0]?.findings).toContainEqual(expect.objectContaining({ id, reason: "unsourced" }));
  });

  it("keeps ordinary work on the neutral baseline without new approvals", async () => {
    const f = fixture();
    const gate = f.make();
    expect((await gate.activate()).status).toBe("committed");
    expect((await gate.use()).status).toBe("committed");
    expect(f.events.map(e => e.mode)).toEqual(["activate", "use"]);
    expect(f.commits).toHaveLength(2);
  });

  it("requires original signed typed evidence even with a matching ruling", async () => {
    const f = fixture();
    const proof = f.authorize("typed", worker);
    expect((await f.make().activate()).status).toBe("blocked");
    f.sources.set("instructions", { ...proof, kind: "note" } as never);
    await expect(f.make().use()).rejects.toThrow();
    expect(f.commits).toHaveLength(0);
  });

  it("honors exact typed authority, then reports a lift without touching installed state", async () => {
    const f = fixture();
    f.authorize();
    const gate = f.make();
    expect((await gate.activate()).status).toBe("committed");
    expect((await gate.inspect()).status).toBe("checked");
    f.log.append({ kind: "lift", statementId: "s2", replaces: "s1", wordsDigest: statementDigest("Resume.") });
    expect((await gate.inspect()).status).toBe("blocked");
    expect((await gate.use()).status).toBe("blocked");
    expect(f.commits).toHaveLength(1);
  });

  it("checks the harm key, approved harm list and independent current verification", async () => {
    const f = fixture();
    f.authorize("harm", typed);
    expect((await f.make().activate()).status).toBe("blocked");
    f.authorize("harm");
    expect((await f.make().activate()).status).toBe("committed");
    f.state.verified = false;
    expect((await f.make().use()).status).toBe("blocked");
    expect(f.commits).toHaveLength(1);
  });

  it("binds the signature to exact source record, terms, slot and content", async () => {
    const f = fixture();
    const p = f.authorize("harm");
    const gate = f.make({ verifyHarm: () => true });
    for (const change of [{ record: p.record + " " }, { id: "other" }, { effect: "delay" }, { notAfter: 201n }]) {
      f.sources.set("instructions", { ...p, ...change } as RestrictionAuthority);
      expect((await gate.activate()).status).toBe("blocked");
    }
    f.sources.set("instructions", p);
    f.inventory.surfaces[0]!.bytes = Buffer.concat([waiting, Buffer.of(0)]);
    expect((await gate.use()).status).toBe("blocked");
    f.inventory.surfaces[0]!.bytes = Buffer.from(baseline);
    expect((await gate.use()).status).toBe("blocked");
    f.sources.delete("instructions");
    f.sources.set("reply", p);
    f.inventory.surfaces[1]!.bytes = Buffer.from(waiting);
    expect((await gate.use()).status).toBe("blocked");
    expect(f.commits).toHaveLength(0);
  });

  it("refuses unknown, partial, duplicate, extra and incomplete inventories", async () => {
    const f = fixture(), all = f.inventory.surfaces;
    for (const view of [null, { ...f.inventory, coverage: "partial" as const },
      ...[all.slice(1), [all[0]!, ...all.slice(0,-1)], [...all, { ...all[0]!, id: "extra" }]]
        .map(surfaces => ({ ...f.inventory, surfaces }))]) {
      expect((await f.make({ readInventory: () => view }).activate()).status).toBe("blocked");
    }
    expect(f.commits).toHaveLength(0);
  });

  it("rechecks expiry at use and requires a fresh decision after any authority change during audit", async () => {
    for (const change of ["expiry", "generation", "lift"]) {
      const f = fixture();
      f.authorize();
      const gate = f.make({ onAdmission: async () => {
        if (change === "expiry") f.state.now = 200n;
        if (change === "generation") f.state.generation = "g2";
        if (change === "lift") f.log.append({ kind: "lift", statementId: "s2", replaces: "s1", wordsDigest: statementDigest("Resume.") });
      } });
      expect((await gate.activate()).status).toBe("stale");
      if (change === "expiry") expect((await gate.use()).status).toBe("blocked");
      expect(f.commits).toHaveLength(0);
    }
  });

  it("detects a changed generation during inspection without relying on the installer", async () => {
    const f = fixture();
    const gate = f.make({ onAdmission: async () => { f.state.generation = "g2"; } });
    expect((await gate.inspect()).status).toBe("stale");
    expect(f.commits).toHaveLength(0);
  });

  it("binds a signed change to its own plan across independently pinned scopes", async () => {
    const f = fixture();
    f.authorize("harm");
    const plan = { ...f.host.plan, scopeRef: "7".repeat(64) };
    const planRef = restrictionAdmissionPlanRef(plan);
    const gate = f.make({ plan, planRef, currentPlanRef: () => planRef, verifyHarm: () => true });
    expect((await gate.activate()).status).toBe("blocked");
    expect(f.commits).toHaveLength(0);
  });

  it("rejects cached plans after rotation, including read-only inspections", async () => {
    const f = fixture(), gate = f.make();
    f.state.planRef = "7".repeat(64);
    for (const mode of ["activate", "use", "inspect"] as const) {
      const result = await gate[mode]();
      expect(result.status).toBe("stale");
      expect(result.review.status).toBe("stale");
    }
    expect(f.commits).toHaveLength(0);
  });

  it("rechecks plan, authority and independent harm verification after recording", async () => {
    for (const change of ["plan", "verification", "source", "new rule"]) {
      const f = fixture();
      f.authorize("harm");
      const gate = f.make({ onAdmission: async () => {
        if (change === "plan") f.state.planRef = "7".repeat(64);
        if (change === "verification") f.state.verified = false;
        if (change === "source") f.sources.clear();
        if (change === "new rule") f.sources.set("code", f.sources.get("instructions")!);
      } });
      expect((await gate.use()).status, change).toBe("stale");
      expect(f.commits).toHaveLength(0);
    }
  });

  it("records stale evidence when a previous slot expires while checking another", async () => {
    const f = fixture();
    f.authorize();
    const later = { kind: "harm", id: "damaged", record: "Confirmed damaged order",
      effect: "hold", notAfter: 300n } as const;
    const next = restrictionRuleId(f.host.planRef, "reply", waiting);
    f.sources.set("reply", { ...later, signature: harm.sign(restrictionAuthorityDigest(next, later)) });
    f.inventory.surfaces[1]!.bytes = Buffer.from(waiting);
    const gate = f.make({ verifyHarm: () => true,
      onEvent: e => { if (e.actionDigest === next) f.state.now = 200n; } });
    expect((await gate.activate()).status).toBe("stale");
    expect(f.events[0]?.status).toBe("stale");
    expect(f.commits).toHaveLength(0);
  });

  it("requires a current ruling or listed harm even with a valid signature", async () => {
    const f = fixture();
    f.authorize();
    const gate = f.make({ rulings: new MemoryRulingLog(principalDid, f.host.policy.logId), verifyHarm: () => true });
    expect((await gate.activate()).status).toBe("blocked");
    const other = { kind: "harm", id: "unlisted", record: "Confirmed damaged order",
      effect: "hold", notAfter: 300n } as const;
    const ruleId = restrictionRuleId(f.host.planRef, "instructions", waiting);
    f.sources.set("instructions", { ...other, signature: harm.sign(restrictionAuthorityDigest(ruleId, other)) });
    expect((await gate.activate()).status).toBe("blocked");
    expect(f.commits).toHaveLength(0);
  });

  it("dispatches only snapshotted bytes after durable audit, with an atomic host check", async () => {
    const f = fixture();
    const gate = f.make({ onAdmission: async () => { f.inventory.surfaces[0]!.bytes.fill(0); } });
    expect((await gate.activate()).status).toBe("committed");
    expect(f.commits[0]?.[0]).toBe(baseline.toString());
    expect((await f.make().inspect()).status).toBe("blocked");
    const second = fixture();
    expect((await second.make({ commit: () => false }).activate()).status).toBe("stale");
    await expect(second.make({ onAdmission: async () => { throw Error("offline"); } }).activate()).rejects.toThrow("offline");
    expect(second.commits).toHaveLength(0);
  });

  it("pins the complete roster, distinct authorities, tenant and policy", async () => {
    const { make, host } = fixture();
    const plan = host.plan;
    expect(() => make({ plan: { ...plan, scopeRef: "7".repeat(64) } })).toThrow();
    expect(() => restrictionAdmissionPlanRef({ ...plan, slots: [] })).toThrow();
    expect(() => restrictionAdmissionPlanRef({ ...plan, slots: [...plan.slots, plan.slots[0]!] })).toThrow();
    expect(() => restrictionAdmissionPlanRef({ ...plan, harmKey: plan.typedKey })).toThrow();
    const changed = { ...plan, policyRef: "7".repeat(64) };
    expect(() => make({ plan: changed, planRef: restrictionAdmissionPlanRef(changed) })).toThrow();
  });

  it("persists private, content-free admission evidence before host commit", async () => {
    const f = fixture();
    f.authorize();
    const run = await createTrace({ agentId: "demo" });
    const span = addSpan(run, { name: "surface review" });
    const gate = f.make({ onAdmission: restrictionAdmissionTraceSink(run, span.id) });
    await gate.activate();
    await closeSpan(run, span.id);
    const trace = await finalizeTrace(run);
    expect((await verifyBundle(trace)).valid).toBe(true);
    const events = JSON.stringify(trace.privateRun.events);
    expect(events).toContain("orynq.conduct.restriction-admission.v1");
    expect(events).not.toContain("Require review for this queue.");
    expect(events).not.toContain(waiting.toString());
  });
});
