import { createHash, randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import {
  addGovernanceAttestation,
  addSpan,
  closeSpan,
  createEd25519GovernanceSigner,
  createTrace,
  finalizeTrace,
  verifyBundle,
  verifyGovernanceAttestations,
} from "@fluxpointstudios/orynq-sdk-process-trace";
import { artifactPlanRef, recordArtifactReconciliation } from "../src/index.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

it("binds private build evidence to the exact observation signed by the release authority", async () => {
  const scopeDigest = digest("build-17");
  const idDigest = digest("dist/app.js");
  const contentDigest = digest("export default 17;");
  const plan = { scopeDigest, expected: [{ idDigest, contentDigest }] };
  const planRef = await artifactPlanRef(plan);
  const run = await createTrace({ agentId: "builder" });
  const span = addSpan(run, { name: "release", visibility: "public" });
  const record = (content: string) => recordArtifactReconciliation(run, span.id, plan, {
    scopeDigest, coverage: "complete", items: [{ idDigest, contentDigest: content }],
  }, planRef);

  const original = await record(contentDigest);
  const signer = await createEd25519GovernanceSigner({ seed: randomBytes(32) });
  const role = "release-authority";
  await addGovernanceAttestation(run, span.id, {
    role, signer, policyRef: planRef, decisionRef: original.decisionRef, visibility: "private",
  });
  const changedDigest = digest("export default 18;");
  const changed = await record(changedDigest);
  expect(original.status).toBe("matched");
  expect(changed.status).toBe("mismatch");
  await closeSpan(run, span.id);
  const bundle = await finalizeTrace(run);
  expect(bundle.privateRun.events.filter(e => e.kind === "custom")).toMatchObject(
    [original, changed].map(({ decisionRef, status }) => ({
      visibility: "private", data: { planRef, decisionRef, status },
    })),
  );
  const governance = { authorizedAttestorsByRole: { [role]: [signer.address] } };
  await expect(verifyBundle(bundle, { governance })).resolves.toMatchObject({
    valid: true, checks: { governanceValid: true, publicViewValid: true },
  });
  const approvals = await verifyGovernanceAttestations(bundle, governance);
  expect(approvals).toMatchObject([{
    role, authorized: true, verified: true, policyRef: planRef, decisionRef: original.decisionRef,
  }]);
  expect(approvals.some(a => a.verified && a.decisionRef === changed.decisionRef)).toBe(false);
  await expect(verifyGovernanceAttestations(bundle, {
    authorizedAttestorsByRole: { reviewer: [signer.address] },
  })).resolves.toMatchObject([{ authorized: false, verified: false }]);

  expect(bundle.publicView.publicSpans).toMatchObject([{ events: [] }]);
  const publicView = JSON.stringify(bundle.publicView);
  for (const value of [scopeDigest, idDigest, contentDigest, changedDigest, planRef, original.decisionRef, changed.decisionRef]) {
    expect(publicView).not.toContain(value);
  }
});
