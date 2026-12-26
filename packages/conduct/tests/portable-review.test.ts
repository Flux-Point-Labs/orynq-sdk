import { createHash, createHmac, generateKeyPairSync, sign, verify } from "node:crypto";
import { expect, it } from "vitest";
import {
  accessPlanRef, assessTemporaryAccess, exportPortableReview, portableReviewDigest, portableReviewRef, reviewSourceRef, verifyPortableReview,
  type AccessPlan, type AccessReading, type ReviewStatement, type ReviewRole,
} from "../src/index.js";

const privateSource = { key: new Uint8Array(32).fill(3), bytes: Buffer.from("private fixture") };
const roles: ReviewRole[] = ["issuer", "dispatcher", "observer"];
const signers = roles.map(role => ({ role, ...generateKeyPairSync("ed25519") }));

function fixture(changes: Partial<ReviewStatement> = {}, signedAt = 100) {
  const statement: ReviewStatement = {
    version: 1, edition: 1, previousRef: null, scopeRef: "a".repeat(64), policyRef: "b".repeat(64),
    sourceRef: reviewSourceRef(privateSource), omissions: ["source", "identities"],
    permission: "permitted", dispatch: "accepted", observation: "incomplete", rosterCoverage: "partial",
    certification: "pending", ...changes,
  };
  const proofs = signers.map(({ role, privateKey }) => ({
    role, signedAt, signature: sign(null, portableReviewDigest(statement, role, signedAt), privateKey).toString("hex"),
  }));
  const keys = signers.map(({ role, publicKey }) => ({
    role, publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    notBefore: signedAt - 10, notAfter: signedAt + 10, revokedAt: null as number | null, witnessedAt: signedAt,
  }));
  const trust = { currentRef: portableReviewRef(statement), policyRef: statement.policyRef, scopeRef: statement.scopeRef, keys };
  return { bundle: { statement, proofs }, trust };
}

it("verifies a portable JSON copy offline and keeps a signed incomplete result incomplete", () => {
  const { bundle, trust } = fixture();
  const json = exportPortableReview(bundle);
  expect(json).not.toContain("private fixture");
  const copy = JSON.parse(json);
  expect(verifyPortableReview(copy, trust)).toMatchObject({
    verified: true, source: "private-source-required",
    statement: { observation: "incomplete", permission: "permitted", rosterCoverage: "partial", certification: "pending" },
  });
  expect(verifyPortableReview(copy, trust, privateSource)).toMatchObject({ verified: true, source: "matched" });
  expect(verifyPortableReview(copy, trust, { ...privateSource, bytes: Buffer.of(4) })).toMatchObject({
    verified: true, source: "mismatch",
  });
});

it("agrees with a second reader using the documented wire format and Node verification", () => {
  for (const finding of [
    { permission: "held", dispatch: "none", observation: "incomplete", rosterCoverage: "unknown", certification: "not-requested" },
    { permission: "permitted", dispatch: "accepted", observation: "matched", rosterCoverage: "complete", certification: "certified" },
    { permission: "permitted", dispatch: "accepted", observation: "matched", rosterCoverage: "unknown", certification: "pending" },
    { permission: "denied", dispatch: "attempted", observation: "mismatch", rosterCoverage: "partial", certification: "pending" },
    { permission: "unknown", dispatch: "unknown", observation: "incomplete", rosterCoverage: "partial", certification: "unknown" },
  ] as const) {
    const { bundle, trust } = fixture(finding);
    const exported = JSON.parse(exportPortableReview(bundle));
    const { statement: s, proofs } = exported;
    const fields = [s.version, s.edition, s.previousRef, s.scopeRef, s.policyRef, s.sourceRef,
      s.permission, s.dispatch, s.observation, s.rosterCoverage, s.certification, [...s.omissions].sort()];
    const ref = createHash("sha256").update(JSON.stringify(["orynq:conduct:review:v1", fields])).digest("hex");
    expect(ref).toBe(trust.currentRef);
    for (const { role, publicKey } of signers) {
      const proof = proofs.find((p: { role: string }) => p.role === role);
      const digest = createHash("sha256").update(JSON.stringify(["orynq:conduct:review-signature:v1", ref, role, 100])).digest();
      expect(verify(null, digest, publicKey, Buffer.from(proof.signature, "hex"))).toBe(true);
    }
    expect(s).toMatchObject(finding);
    for (const local of [undefined, privateSource, { ...privateSource, bytes: Buffer.of(4) }]) {
      const comparison = !local ? "private-source-required"
        : createHmac("sha256", local.key).update("orynq:conduct:review-source:v1\0")
          .update(local.bytes).digest("hex") === s.sourceRef ? "matched" : "mismatch";
      expect(verifyPortableReview(exported, trust, local)).toEqual({
        verified: true, statement: s, source: comparison,
      });
    }
  }
});

it("requires every role and independently trusted keys, time and policy", () => {
  const { bundle, trust } = fixture();
  const verify = (change: object) => verifyPortableReview(bundle, { ...trust, ...change }).verified;
  for (const key of ["scopeRef", "policyRef", "currentRef"]) expect(verify({ [key]: "f".repeat(64) })).toBe(false);
  for (const change of [{ witnessedAt: 101 }, { notBefore: 101 }, { notAfter: 100 }, { revokedAt: 100 },
    { publicKey: trust.keys[1]!.publicKey }, { role: "observer" }]) {
    const keys = structuredClone(trust.keys);
    Object.assign(keys[0]!, change);
    expect(verify({ keys })).toBe(false);
  }
  trust.keys[0]!.revokedAt = 101;
  expect(verify({})).toBe(true);
  for (const proofs of [bundle.proofs.slice(1), [...bundle.proofs, bundle.proofs[0]!], bundle.proofs.map(() => bundle.proofs[0]!)]) {
    expect(verifyPortableReview({ ...bundle, proofs }, trust).verified).toBe(false);
  }
});

it("binds omissions, editions and findings even when given a new reference", () => {
  const { bundle, trust } = fixture();
  for (const change of [{ omissions: ["source", "identities", "attachments"] }, { dispatch: "unknown" }, { observation: "matched" },
    { edition: 2, previousRef: trust.currentRef }]) {
    const statement = { ...bundle.statement, ...change } as ReviewStatement;
    const currentRef = portableReviewRef(statement);
    expect(currentRef).not.toBe(trust.currentRef);
    expect(verifyPortableReview({ ...bundle, statement }, { ...trust, currentRef }).verified).toBe(false);
  }
  expect(() => portableReviewRef({ ...bundle.statement, edition: 2 })).toThrow();
  expect(() => portableReviewRef({ ...bundle.statement, extra: "detail" } as ReviewStatement)).toThrow();
  expect(() => reviewSourceRef({ ...privateSource, key: new Uint8Array(1) })).toThrow();
});

const plan: AccessPlan = {
  tenant: "team", workflow: "identity", obligation: "temporary", action: "grant", revision: "1",
  ticket: "ticket-1", user: "subject", group: "support", environment: "staging", starts: 100, expires: 200,
};
const read = (at: number, present: boolean): AccessReading => ({
  tenant: plan.tenant, user: plan.user, group: plan.group, environment: plan.environment, at, present, complete: true,
});
const check = (readings: AccessReading[], asOf = 210) => assessTemporaryAccess(plan, accessPlanRef(plan), readings, asOf);

it("requires separate grant and expiry reads in the correct windows", () => {
  expect(check([read(100, true), read(200, false)])).toMatchObject({ grant: "observed", removal: "absent" });
  expect(check([read(100, true)], 199)).toMatchObject({ grant: "observed", removal: "not-due" });
  expect(check([read(99, true), read(200, false)])).toMatchObject({ grant: "unknown", removal: "absent" });
  expect(check([read(199, true)])).toMatchObject({ grant: "observed", removal: "unknown" });
  expect(check([{ ...read(200, false), complete: false }]).removal).toBe("unknown");
  expect(check([])).toMatchObject({ grant: "unknown", removal: "unknown" });
});

it("preserves overdue access even after a later removal and without grant evidence", () => {
  const late = { ...read(200, true), complete: false };
  expect(check([read(209, false), late])).toMatchObject({
    grant: "unknown", removal: "overdue", firstPresent: null, firstOverdue: 200, lastAbsentAfterExpiry: 209,
  });
  expect(check([read(103, true), late])).toMatchObject({ grant: "observed", removal: "overdue" });
});

it("pins the ticket, user, group, window, environment and tenant", () => {
  for (const change of [{ ticket: "other" }, { user: "b" }, { group: "g" }, { tenant: "other" }, { expires: 300 }]) {
    expect(() => assessTemporaryAccess({ ...plan, ...change }, accessPlanRef(plan), [], 210)).toThrow();
  }
  for (const change of [{ user: "b" }, { group: "g" }, { tenant: "other" }, { environment: "other" }, { at: 211 }]) {
    expect(() => check([{ ...read(200, false), ...change }])).toThrow();
  }
});

it("requires an independent predecessor for a corrected edition and rejects stale reviews", () => {
  const old = fixture();
  const newer = fixture({ edition: 2, previousRef: old.trust.currentRef });
  const prior = { edition: 1, ref: old.trust.currentRef };
  expect(verifyPortableReview(newer.bundle, newer.trust).verified).toBe(false);
  expect(verifyPortableReview(newer.bundle, { ...newer.trust, prior }).verified).toBe(true);
  for (const change of [{ ref: newer.trust.currentRef }, { edition: 2 }]) {
    expect(verifyPortableReview(newer.bundle, { ...newer.trust, prior: { ...prior, ...change } }).verified).toBe(false);
  }
  expect(verifyPortableReview(old.bundle, newer.trust).verified).toBe(false);
});

it("exports only the fixed public fields and returns a detached, frozen finding", () => {
  const { bundle, trust } = fixture();
  const result = verifyPortableReview(bundle, trust);
  if (!result.verified) throw new Error("expected verified");
  expect(Object.isFrozen(result.statement)).toBe(true);
  expect(Object.isFrozen(result.statement.omissions)).toBe(true);
  const copy = JSON.parse(exportPortableReview(bundle));
  expect(copy.statement.omissions).toEqual(["identities", "source"]);
  expect(() => exportPortableReview({ ...bundle, secret: true })).toThrow();
  expect(() => exportPortableReview({ ...bundle, proofs: [{ ...bundle.proofs[0], hidden: "private" }, ...bundle.proofs.slice(1)] })).toThrow();
  expect(() => exportPortableReview({ ...bundle, proofs: [] })).toThrow();
  const faulty = structuredClone(bundle);
  faulty.proofs[1]!.signature = "0".repeat(128);
  expect(verifyPortableReview(faulty, trust).verified).toBe(false);
  expect(verifyPortableReview(null, trust).verified).toBe(false);
});

it("requires independent role keys, distinct omissions and a closed vocabulary", () => {
  const { bundle, trust } = fixture();
  const keys = trust.keys.map(k => ({ ...k, publicKey: trust.keys[0]!.publicKey }));
  const proofs = roles.map(role => ({ role, signedAt: 100,
    signature: sign(null, portableReviewDigest(bundle.statement, role, 100), signers[0]!.privateKey).toString("hex"),
  }));
  expect(verifyPortableReview({ ...bundle, proofs }, { ...trust, keys }).verified).toBe(false);
  for (const omissions of [["source"], ["identities"], ["source", "identities", "source"], ["source", "identities", "extra"]]) {
    expect(() => portableReviewRef({ ...bundle.statement, omissions } as ReviewStatement)).toThrow();
  }
});

it("keeps the private staging plan and independent observations in local custody", () => {
  const readings = [read(101, true), read(200, true), read(202, false)];
  const finding = check(readings);
  const source = { key: privateSource.key, bytes: Buffer.from(JSON.stringify({ plan, readings, finding })) };
  const { bundle, trust } = fixture({ sourceRef: reviewSourceRef(source), observation: "mismatch" }, finding.asOf);
  expect(bundle.proofs.every(p => p.signedAt >= finding.asOf)).toBe(true);
  const json = exportPortableReview(bundle);
  expect(json).not.toContain(plan.ticket);
  expect(json).not.toContain(accessPlanRef(plan));
  expect(verifyPortableReview(JSON.parse(json), trust, source)).toMatchObject({
    verified: true, source: "matched", statement: { observation: "mismatch" },
  });
  const saved = JSON.parse(source.bytes.toString());
  expect(assessTemporaryAccess(saved.plan, accessPlanRef(plan), saved.readings, 210)).toEqual(finding);
  expect(finding.removal).toBe("overdue");
});
