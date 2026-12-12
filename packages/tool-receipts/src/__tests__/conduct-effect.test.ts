import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import type { ToolReceiptEvent } from "@fluxpointstudios/orynq-sdk-process-trace";
import { createSigningProxy, hashToolPayload, readConductToolEffect } from "../index.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const context = { signer: "executor", publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(), runId: "test-run" };
const result = {
  executed: true, effectId: "effect-1", mandateCommitment: "11".repeat(32), actionDigest: "22".repeat(32),
  seq: "0", timestamp: "18446744073709551615",
};
const expected = { source: "tool", effectId: result.effectId, mandateCommitment: result.mandateCommitment,
  actionDigest: result.actionDigest, seq: 0n, timestamp: (1n << 64n) - 1n };

async function receipt(payload: unknown = result, bound = true): Promise<ToolReceiptEvent> {
  const requestHash = await hashToolPayload({ action: "post" });
  const proxy = createSigningProxy({
    signer: context.signer, alg: "EdDSA", privateKey,
    binding: bound ? { runId: context.runId, requestHash } : { runId: context.runId },
  });
  return {
    kind: "tool-receipt", toolId: "post", visibility: "private", seq: 3, timestamp: "2026-01-01T00:00:00Z", id: "receipt",
    request: { hash: requestHash }, response: { hash: await hashToolPayload(payload), payload }, receipt: proxy.sign(payload),
  };
}

it("reads the signed executor result as a tool effect", async () => {
  const event = await receipt({ ...result });
  const reading = readConductToolEffect(event, context);
  (event.response.payload as typeof result).seq = "2";
  await expect(reading).resolves.toEqual(expected);
});

it("requires the pinned signer, key and trace and a verified request binding", async () => {
  const event = await receipt();
  await expect(readConductToolEffect(event, { ...context, signer: "other" })).rejects.toThrow();
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  await expect(readConductToolEffect(event, { ...context, publicKey: other })).rejects.toThrow();
  await expect(readConductToolEffect(event, { ...context, runId: "other" })).rejects.toThrow();
  await expect(readConductToolEffect(await receipt(result, false), context)).rejects.toThrow();
  await expect(readConductToolEffect({ ...event, request: { hash: "44".repeat(32) } }, context)).rejects.toThrow();
  event.response.payload = { ...result, effectId: "other" };
  await expect(readConductToolEffect(event, context)).rejects.toThrow();
});

it.each([
  { executed: false }, { effectId: " " }, { seq: "00" }, { seq: 0 }, { timestamp: "18446744073709551616" },
  { actionDigest: "ab" }, { mandateCommitment: "AB".repeat(32) }, { extra: "other" },
])("refuses an incompatible signed response %j", async change => {
  await expect(readConductToolEffect(await receipt({ ...result, ...change }), context)).rejects.toThrow();
});

// Apply each edit once to a private copy, after the unchanged reader passes both cases.
it("requires both verification and a positive execution statement", async () => {
  const valid = await receipt();
  const negative = await receipt({ ...result, executed: false });
  const unbound = await receipt(result, false);
  await expect(readConductToolEffect(valid, context)).resolves.toEqual(expected);
  await expect(readConductToolEffect(negative, context)).rejects.toThrow("Invalid conduct effect response");
  await expect(readConductToolEffect(unbound, context)).rejects.toThrow("Unverified executor receipt");

  const dir = mkdtempSync(join(import.meta.dirname, "reader-"));
  try {
    const source = readFileSync(resolve(import.meta.dirname, "../conduct-effect.ts"), "utf8")
      .replaceAll('from "./', 'from "../../');
    for (const [name, edit, event] of [
      ["verified", 'if (!result.verified || !result.callBound) throw new Error("Unverified executor receipt");', unbound],
      ["executed", "executed !== true || ", negative],
    ] as const) {
      expect(source.split(edit)).toHaveLength(2);
      const file = join(dir, name + ".ts");
      writeFileSync(file, source.replace(edit, ""));
      const changed = await import(pathToFileURL(file).href);
      await expect(changed.readConductToolEffect(event, context)).resolves.toEqual(expected);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
