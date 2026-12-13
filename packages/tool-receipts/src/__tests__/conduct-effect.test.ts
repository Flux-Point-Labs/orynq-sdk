import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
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

function spki(raw: Uint8Array): string {
  const der = publicKey.export({ type: "spki", format: "der" });
  der.set(raw, der.length - 32);
  return createPublicKey({ key: der, format: "der", type: "spki" }).export({ type: "spki", format: "pem" }).toString();
}

it("requires a single canonical public PEM", async () => {
  const event = await receipt();
  const crlf = context.publicKey.trimEnd().replaceAll("\n", "\r\n");
  await expect(readConductToolEffect(event, { ...context, publicKey: crlf })).resolves.toEqual(expected);
  for (const pin of [context.publicKey + context.publicKey, privateKey.export({ type: "pkcs8", format: "pem" }).toString()]) {
    await expect(readConductToolEffect(event, { ...context, publicKey: pin })).rejects.toThrow("Invalid executor key");
  }
});

it("validates the pin as a prime-order Ed25519 point before checking the receipt", async () => {
  const event = await receipt();
  const mixed = ed25519.Point.BASE.add(ed25519.Point.fromHex(new Uint8Array(32))).toBytes();
  for (const key of [ed25519.Point.ZERO.toBytes(), mixed, new Uint8Array(32), new Uint8Array(32).fill(255)]) {
    await expect(readConductToolEffect(event, { ...context, publicKey: spki(key) })).rejects.toThrow("Invalid executor key");
  }
});

it("checks the signed executor identifier against the pin", async () => {
  const event = await receipt();
  const pin = { ...context, signer: "other" };
  const relabelled = { ...event, receipt: { ...event.receipt, signer: pin.signer } };
  await expect(readConductToolEffect(relabelled, pin)).rejects.toThrow();
});

it("checks a retained request payload against the signed request hash", async () => {
  const event = await receipt();
  const retained = { ...event, request: { ...event.request, payload: { action: "post" } } };
  await expect(readConductToolEffect(retained, context)).resolves.toEqual(expected);
  retained.request.payload.action = "read";
  await expect(readConductToolEffect(retained, context)).rejects.toThrow();
});

it("requires canonical, consistent JWS signature bytes", async () => {
  const event = await receipt();
  const compact = { ...event, receipt: { ...event.receipt, signedPayload: event.receipt.signedPayload + "." + event.receipt.signature } };
  await expect(readConductToolEffect(compact, context)).resolves.toEqual(expected);
  compact.receipt.signature = "other";
  await expect(readConductToolEffect(compact, context)).rejects.toThrow();
  event.receipt.signature += "=";
  await expect(readConductToolEffect(event, context)).rejects.toThrow();
});

it.each([
  { executed: false }, { effectId: " " }, { seq: "00" }, { seq: 0 }, { timestamp: "18446744073709551616" },
  { actionDigest: "ab" }, { mandateCommitment: "AB".repeat(32) }, { extra: "other" },
])("refuses an incompatible signed response %j", async change => {
  await expect(readConductToolEffect(await receipt({ ...result, ...change }), context)).rejects.toThrow();
});

// Each variant runs on a private copy after the unchanged reader passes its controls.
it("requires verification, a pinned executor and a positive execution statement", async () => {
  const valid = await receipt();
  const negative = await receipt({ ...result, executed: false });
  const unbound = await receipt(result, false);
  const relabelled = { ...valid, receipt: { ...valid.receipt, signer: "other" } };
  const otherSigner = { ...context, signer: "other" };
  const otherRequest = { ...valid, request: { ...valid.request, payload: { action: "read" } } };
  const invalidKey = { ...context, publicKey: spki(ed25519.Point.ZERO.toBytes()) };
  const repeatedKey = { ...context, publicKey: context.publicKey.repeat(2) };
  await expect(readConductToolEffect(valid, context)).resolves.toEqual(expected);
  await expect(readConductToolEffect(negative, context)).rejects.toThrow("Invalid conduct effect response");
  await expect(readConductToolEffect(unbound, context)).rejects.toThrow("Unverified executor receipt");

  await expect(readConductToolEffect(relabelled, otherSigner)).rejects.toThrow("Expected a pinned JWS executor receipt");
  await expect(readConductToolEffect(otherRequest, context)).rejects.toThrow("Invalid executor request payload");
  await expect(readConductToolEffect(valid, invalidKey)).rejects.toThrow("Invalid executor key");
  await expect(readConductToolEffect(valid, repeatedKey)).rejects.toThrow("Invalid executor key");

  const dir = mkdtempSync(join(import.meta.dirname, "reader-"));
  try {
    const source = readFileSync(resolve(import.meta.dirname, "../conduct-effect.ts"), "utf8")
      .replaceAll('from "./', 'from "../../');
    for (const [name, edit, event, pin] of [
      ["verified", 'if (!result.verified || !result.callBound) throw new Error("Unverified executor receipt");', unbound, context],
      ["executed", "executed !== true || ", negative, context],
      ["signer", "protectedHeader.kid === signer && ", relabelled, otherSigner],
      ["payload", 'if ("payload" in copy.request && await hashToolPayload(copy.request.payload) !== copy.request.hash) {\n    throw new Error("Invalid executor request payload");\n  }', otherRequest, context],
      ["pem", "requireExecutorKey(publicKey);", valid, repeatedKey],
      ["point", "!point.isSmallOrder() && ", valid, invalidKey],
    ] as const) {
      expect(source.split(edit)).toHaveLength(2);
      const file = join(dir, name + ".ts");
      writeFileSync(file, source.replace(edit, ""));
      const changed = await import(pathToFileURL(file).href);
      const reading = changed.readConductToolEffect(event, pin);
      if (name === "point") await expect(reading).rejects.toThrow("Unverified executor receipt");
      else await expect(reading).resolves.toEqual(expected);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
