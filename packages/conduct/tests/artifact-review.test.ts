import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  addEvent, addGovernanceAttestation, addSpan, closeSpan, createEd25519GovernanceSigner,
  createSr25519GovernanceSigner, createTrace, finalizeTrace, verifyBundle,
} from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  artifactPlanRef, reconcileArtifacts, recordArtifactReconciliation, verifyArtifactReview,
  type ArtifactObservation, type ArtifactReviewTrust,
} from "../src/index.js";

const scopeDigest = "10".repeat(32);
const file = { idDigest: "11".repeat(32), contentDigest: "12".repeat(32) };
const plan = { scopeDigest, expected: [file] };
const complete: ArtifactObservation = { scopeDigest, coverage: "complete", items: [file] };
const revised: ArtifactObservation = { ...complete, items: [{ ...file, contentDigest: "20".repeat(32) }] };
const partial: ArtifactObservation = { ...complete, coverage: "partial" };
const signedAt = "2026-01-02T12:00:00.000Z";
const role = "build-reviewer";
type Step = "compare" | "sign" | "change" | "other" | "wrong-policy" | "wrong-decision" | "public" | "other-data" | "invalid" | "other-plan";

async function sample(steps: Step[] = ["compare", "sign"], observation = complete, sr = false) {
  const run = await createTrace({ agentId: "build" });
  const span = addSpan(run, { name: "review" });
  const signer = await (sr ? createSr25519GovernanceSigner : createEd25519GovernanceSigner)({ seed: randomBytes(32) });
  const planRef = await artifactPlanRef(plan);
  const expected = await reconcileArtifacts(plan, observation, planRef);
  for (const step of steps) {
    if (step === "compare" || step === "change") {
      await recordArtifactReconciliation(run, span.id, plan, step === "change" ? revised : observation, planRef);
    } else if (step === "other-plan") {
      const second = { ...plan, scopeDigest: "ff".repeat(32) };
      await recordArtifactReconciliation(run, span.id, second, { ...complete, scopeDigest: second.scopeDigest },
        await artifactPlanRef(second));
    } else if (step === "other-data") {
      await addEvent<"custom">(run, span.id, {
        kind: "custom", eventType: "orynq.conduct.artifacts.v1", visibility: "private",
        data: { planRef, decisionRef: expected.decisionRef, status: "incomplete" },
      });
    } else {
      await addGovernanceAttestation(run, span.id, {
        role: step === "other" ? "unrelated-role" : role,
        policyRef: step === "wrong-policy" ? "other-policy" : planRef,
        decisionRef: step === "wrong-decision" ? "other-decision" : expected.decisionRef,
        signedAt, visibility: step === "public" ? "public" : "private",
        signer: step === "invalid" ? { ...signer, sign: () => "00".repeat(64) } : signer,
      });
    }
  }
  await closeSpan(run, span.id);
  const bundle = await finalizeTrace(run);
  const trust: ArtifactReviewTrust = {
    runId: run.id, rootHash: bundle.rootHash, planRef, role, address: signer.address,
    scheme: sr ? "sr25519" : "ed25519",
    notBefore: signedAt, notAfter: "2026-01-02T12:01:00.000Z",
  };
  const verify = (override: Partial<ArtifactReviewTrust> = {}) =>
    verifyArtifactReview(bundle, plan, observation, { ...trust, ...override });
  return { bundle, trust, verify, expected };
}

describe("artifact review evidence", () => {
  it.each([false, true])("verifies the pinned review using the SDK signer (sr25519 = %s)", async sr => {
    const { verify, expected, bundle } = await sample(["compare", "other", "sign"], complete, sr);
    const result = await verify();
    expect(result).toEqual({
      verified: true, planRef: expected.planRef, decisionRef: expected.decisionRef,
      comparisonStatus: "matched", reviewSeq: bundle.privateRun.events[2]!.seq, signedAt,
    });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it("returns a sequence instead of a private identifier, ignoring unrelated plans and array order", async () => {
    const { bundle, verify } = await sample(["compare", "sign", "other-plan"]);
    const review = bundle.privateRun.events[1]!;
    bundle.privateRun.events.reverse();
    const result = await verify();
    expect(result).toMatchObject({ verified: true, reviewSeq: 1 });
    expect(JSON.stringify(result)).not.toContain(review.id);
  });

  it("preserves the actual comparison status when someone signs a finding", async () => {
    for (const observation of [revised, partial]) {
      const { expected, verify } = await sample(undefined, observation);
      expect(await verify()).toMatchObject({ verified: true, comparisonStatus: expected.status });
      expect(expected.status).not.toBe("matched");
    }
  });

  it("a valid bundle can have no relevant review", async () => {
    const { bundle, verify } = await sample(["compare"]);
    expect((await verifyBundle(bundle)).valid).toBe(true);
    expect(await verify()).toEqual({ verified: false, reason: "review-unavailable" });
  });

  it("requires a valid, private signature scoped to the same policy and decision", async () => {
    for (const step of ["other", "wrong-policy", "wrong-decision", "public", "invalid"] as const) {
      const { verify } = await sample(["compare", step]);
      expect(await verify(), step).toEqual({ verified: false, reason: "review-unavailable" });
    }
  });

  it("pins role, exact address and scheme", async () => {
    const { trust, verify } = await sample();
    for (const override of [{ role: "unknown" }, { address: trust.address.toUpperCase() }, { scheme: "sr25519" }] as const) {
      expect(await verify(override)).toMatchObject({ verified: false });
    }
  });

  it("uses an inclusive lower bound and exclusive upper bound for the signed time", async () => {
    const { verify } = await sample();
    expect(await verify()).toMatchObject({ verified: true });
    expect(await verify({ notBefore: "2026-01-02T12:00:00.001Z" })).toMatchObject({ verified: false });
    expect(await verify({ notBefore: "2026-01-02T11:59:00.000Z", notAfter: signedAt })).toMatchObject({ verified: false });
    expect(await verify({ notBefore: "invalid" })).toMatchObject({ verified: false });
  });

  it("checks both trace pins and the integrity of the full bundle", async () => {
    const { bundle, verify } = await sample();
    expect(await verify({ runId: "other" })).toEqual({ verified: false, reason: "trace-mismatch" });
    expect(await verify({ rootHash: "01".repeat(32) })).toEqual({ verified: false, reason: "trace-mismatch" });
    expect(await verify({ planRef: "sha256:" + "02".repeat(32) })).toMatchObject({ verified: false });
    bundle.privateRun.events[0]!.hash = "00".repeat(32);
    expect(await verify()).toEqual({ verified: false, reason: "invalid-evidence" });
  });

  it("requires the latest comparison of this plan to precede review in trace order", async () => {
    for (const steps of [
      ["sign"], ["sign", "compare"], ["compare", "sign", "compare"],
      ["compare", "sign", "change"], ["other-data", "sign"],
    ] satisfies Step[][]) {
      const { verify } = await sample(steps);
      expect(await verify(), steps.join(",")).toMatchObject({ verified: false });
    }
  });

  it("uses the retained observation and makes a private snapshot before the first await", async () => {
    const { trust, bundle } = await sample();
    expect(await verifyArtifactReview(bundle, plan, revised, trust)).toEqual({
      verified: false, reason: "comparison-unavailable",
    });
    const inputs = structuredClone({ trust, bundle, plan, complete });
    const done = verifyArtifactReview(inputs.bundle, inputs.plan, inputs.complete, inputs.trust);
    inputs.bundle.privateRun.events.length = 0;
    inputs.plan.expected.length = 0;
    Object.assign(inputs.complete, { items: [] });
    Object.assign(inputs.trust, { role: "other" });
    expect(await done).toMatchObject({ verified: true });
  });

  it("does not return raw evidence or throw on a malformed bundle", async () => {
    const { trust } = await sample();
    const bad = { data: "private fields" } as never;
    expect(await verifyArtifactReview(bad, plan, complete, trust)).toEqual({ verified: false, reason: "invalid-evidence" });
  });
});
