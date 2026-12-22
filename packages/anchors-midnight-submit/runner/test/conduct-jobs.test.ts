import { expect, it, vi } from "vitest";
import { block, finality, fixture, id } from "./conduct-fixture.js";
import { midnightSource } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import { openConductController } from "../conduct-jobs.js";

it("deduplicates, validates before send, retains exact bytes and verifies once", async () => {
  const f = await fixture();
  f.jobs.enqueue(id);
  expect(f.state().state).toBe("pending");
  await f.jobs.turn();
  expect(f.state().state).toBe("failed-retriable");
  expect(f.calls.indexOf("state_call")).toBeGreaterThan(-1);
  expect(f.calls.indexOf("state_call")).toBeLessThan(f.calls.indexOf("author_submitExtrinsic"));
  expect(f.options.journal.live(f.jobs.key(id))?.bytes).toEqual(f.proof.bytes);
  expect(finality).not.toHaveBeenCalled();
  f.restart(); f.net.landed = true; f.advance();
  await f.jobs.turn();
  expect(f.state()).toMatchObject({ state: "verified", txHash: f.proof.txHash, outcome: { kind: "proved" } });
  f.jobs.enqueue(id); await f.jobs.turn();
  expect(finality).toHaveBeenCalledTimes(1);
  expect(f.sends()).toBe(1);
  expect(f.prove).toHaveBeenCalledTimes(1);
});
it("resolves an ambiguous broadcast from the reopened journal", async () => {
  const f = await fixture(); f.net.ambiguous = true;
  await f.jobs.turn(); f.restart(); f.net.landed = true; f.advance(); await f.jobs.turn();
  expect(f.state().state).toBe("verified"); expect(f.sends()).toBe(1);
});
it.each(["wrong bytes", "wrong block", "unfinalized", "reorg"])("holds %s without a verified result", async problem => {
  const f = await fixture(); f.net.landed = true;
  if (problem === "wrong bytes") finality.mockResolvedValue({ block, bytes: new Uint8Array() });
  if (problem === "wrong block") finality.mockResolvedValue({ block: { ...block, height: 8 }, bytes: f.proof.bytes });
  if (problem === "unfinalized") finality.mockRejectedValue(new Error("Unverified finality"));
  if (problem === "reorg") f.options.chain.finalHash = async () => { f.net.landed = false; return "ee".repeat(32); };
  await f.jobs.turn();
  expect(f.state().state).toBe("failed-retriable");
});
it.each(["Failed direct assertion", "Custom error 115", "node 115", "empty hash", "wrong hash"])("does not retry %s", async failure => {
  const f = await fixture();
  if (failure === "node 115") f.net.runtime = "0x01000773";
  else if (failure.endsWith("hash")) f.proof.txHash = failure === "empty hash" ? "" : "00".repeat(32);
  else f.prove.mockRejectedValue(new Error(failure));
  await f.jobs.turn(); f.restart(); f.advance(); await f.jobs.turn();
  expect(f.state().state).toBe("failed-terminal"); expect(f.prove).toHaveBeenCalledTimes(1); expect(f.sends()).toBe(0);
});
it("caps backoff, waits across restart and stops after the retry budget", async () => {
  const f = await fixture(); f.prove.mockRejectedValue(new Error("prover offline"));
  for (const delay of [1000, 2000, 4000, 8000, 8000]) {
    await f.jobs.turn(); f.restart();
    expect(f.state().nextAttempt).toBe(f.now() + delay);
    f.advance(delay - 1); await f.jobs.turn(); f.advance(1);
  }
  await f.jobs.turn();
  expect(f.state()).toMatchObject({ state: "failed-terminal", attempts: 6, failure: "attempts-exhausted" });
  expect(f.prove).toHaveBeenCalledTimes(6); expect(f.sends()).toBe(0);
});
it.each(["proving", "submitting"])("resumes interrupted %s with durable state", async phase => {
  const f = await fixture();
  // Stop at the async boundary, then reopen without letting the old turn write back.
  const stopped = new Promise<never>(() => {});
  let notify!: () => void;
  const observed = new Promise<void>(resolve => { notify = resolve; });
  if (phase === "proving") f.prove.mockImplementationOnce(() => { notify(); return stopped; });
  else f.net.ambiguous = true;
  if (phase === "submitting") {
    const call = f.options.source.node.call;
    vi.spyOn(f.options.source.node, "call").mockImplementation((method, params) => {
      if (method === "author_submitExtrinsic") { notify(); return stopped; }
      return call(method, params);
    });
  }
  void f.jobs.turn();
  await observed;
  expect(f.state().state).toBe(phase);
  f.restart(); f.net.landed = true;
  await f.jobs.turn();
  expect(f.state().state).toBe("verified");
  expect(f.prove).toHaveBeenCalledTimes(phase === "proving" ? 2 : 1);
});
it.each([{ kind: "unavailable", reason: "no-compiled-class" }, { kind: "unprovable", reason: "non-membership", code: 5 }])("preserves $kind without sending", async outcome => {
  const f = await fixture(); f.prove.mockResolvedValue({ outcome } as never); await f.jobs.turn();
  expect(f.state()).toMatchObject({ state: "failed-terminal", outcome }); expect(f.sends()).toBe(0);
});
it("retains the typed denial after finality", async () => {
  const f = await fixture(); f.net.landed = true;
  f.prove.mockResolvedValue({ ...f.proof, outcome: { kind: "deny", code: 4 } } as never);
  await f.jobs.turn();
  expect(f.state()).toMatchObject({ state: "verified", outcome: { kind: "deny", code: 4 } });
});
it("refuses another genesis", async () => {
  const f = await fixture(); f.net.genesis = "cc".repeat(32);
  await f.jobs.turn(); expect(f.sends()).toBe(0);
});
it("rechecks authorization before journalling", async () => {
  const f = await fixture(); f.options.authorize = async () => { throw new Error("approval expired"); };
  f.restart(); await f.jobs.turn(); expect(f.sends()).toBe(0);
});

it("refuses duplicate ownership of a standing turn", async () => {
  const f = await fixture();
  const peer = openConductController(f.options);
  try {
    const turn = f.jobs.turn();
    await expect(peer.turn()).rejects.toThrow(/locked/);
    await turn;
    expect(f.sends()).toBe(1);
  } finally { peer.close(); }
});

it("holds an unknown node verdict and retries the same proof", async () => {
  const f = await fixture();
  const ok = f.net.runtime;
  f.net.runtime = "0x010101";
  await f.jobs.turn();
  expect(f.state().state).toBe("failed-retriable"); expect(f.sends()).toBe(0);
  f.net.runtime = ok; f.advance(); f.restart(); await f.jobs.turn();
  expect(f.prove).toHaveBeenCalledTimes(1);
  expect(f.sends()).toBe(1);
});

it("requires a configured preprod session and finality pins", async () => {
  const f = await fixture();
  expect(() => openConductController({ ...f.options, checkpoints: [] })).toThrow();
  expect(() => openConductController({ ...f.options, chain: { ...f.options.chain, network: "other" } })).toThrow();
  expect(() => f.jobs.enqueue("")).toThrow();
});

it("does not charge attempts during standing session warmup", async () => {
  const f = await fixture();
  f.options.session.ready = async () => { throw new Error("Standing warmup"); };
  await expect(f.jobs.turn()).rejects.toThrow("Standing warmup");
  expect(f.state().attempts).toBe(0);
});

it("treats a structured node 115 refusal as terminal", async () => {
  const f = await fixture();
  const call = f.options.source.node.call;
  let submissions = 0;
  vi.spyOn(f.options.source.node, "call").mockImplementation((method, params) => {
    if (method === "author_submitExtrinsic") {
      submissions++;
      vi.stubGlobal("fetch", async () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: 1010, data: "Custom error: 115" } }));
      return midnightSource({ operator: "fixture", node: "https://node.invalid", indexer: "", indexerWs: "", headers: {} }).node.call(method, params);
    }
    return call(method, params);
  });
  expect(await f.jobs.turn()).toMatchObject({ state: "failed-terminal", attempts: 1, failure: "refused" });
  f.restart(); f.advance(8000);
  expect(await f.jobs.turn()).toEqual({ state: "idle" });
  expect(f.state()).toMatchObject({ state: "failed-terminal", failure: "refused" });
  expect(f.state().receipt).toBeUndefined();
  expect(f.prove).toHaveBeenCalledTimes(1);
  expect(submissions).toBe(1);
  expect(finality).not.toHaveBeenCalled();
});

it("keeps checking a dispatched job for delayed finality beyond the proof budget", async () => {
  const f = await fixture();
  for (let n = 0; n < 8; n++) { await f.jobs.turn(); f.advance(10_000); }
  f.restart(); f.net.landed = true; await f.jobs.turn();
  expect(f.state().state).toBe("verified");
  expect(f.sends()).toBe(1);
});

it("keeps an ambiguous attempt recoverable when its send TTL expires", async () => {
  const f = await fixture(); f.net.ambiguous = true;
  await f.jobs.turn(); f.advance(510_000); await f.jobs.turn();
  f.restart(); f.net.landed = true; f.advance(10_000); await f.jobs.turn();
  expect(f.state().state).toBe("verified");
  expect(f.sends()).toBe(1);
});

it("a later refusal stops writes but still reconciles an earlier ambiguous send", async () => {
  const f = await fixture();
  f.net.ambiguous = true;
  await f.jobs.turn();
  const ok = f.net.runtime;
  f.net.runtime = "0x01000773";
  f.advance(); await f.jobs.turn();
  expect(f.state()).not.toHaveProperty("failure");
  f.net.runtime = ok; f.restart(); f.advance(8000); await f.jobs.turn();
  expect(f.sends()).toBe(1);
  f.net.landed = true; f.advance(8000); await f.jobs.turn();
  expect(f.state().state).toBe("verified");
  expect(f.state()).not.toHaveProperty("failure");
});

it("retains the first successful send on the final proving attempt", async () => {
  const f = await fixture();
  for (let n = 0; n < 5; n++) {
    f.prove.mockRejectedValueOnce(new Error("prover unavailable"));
    await f.jobs.turn();
    f.advance(8000);
  }
  await f.jobs.turn();
  expect(f.state().state).toBe("failed-retriable");
  f.net.landed = true; f.advance(8000); f.restart();
  await f.jobs.turn();
  expect(f.state().state).toBe("verified");
  expect(f.sends()).toBe(1);
});

it("verifies the first attempt when the exact transaction is already final on readback", async () => {
  const f = await fixture();
  f.net.landed = true;
  expect(await f.jobs.turn()).toMatchObject({
    id, state: "verified", attempts: 1, outcome: { kind: "proved" }, txHash: f.proof.txHash,
    receipt: { txHash: f.proof.txHash, block, broadcasts: 1 },
  });
  expect(f.prove).toHaveBeenCalledTimes(1);
  expect(f.sends()).toBe(1);
  expect(finality).toHaveBeenCalledTimes(1);
});

it("waits through two proof outages and verifies on the third attempt", async () => {
  const f = await fixture();
  for (const delay of [1000, 2000]) {
    f.prove.mockRejectedValueOnce(new Error("proof service offline"));
    expect(await f.jobs.turn()).toMatchObject({ state: "failed-retriable", nextAttempt: f.now() + delay });
    f.advance(delay - 1);
    expect(await f.jobs.turn()).toEqual({ state: "idle" });
    expect(f.sends()).toBe(0);
    f.advance(1);
  }
  f.net.landed = true;
  expect(await f.jobs.turn()).toMatchObject({ state: "verified", attempts: 3, txHash: f.proof.txHash });
  expect(f.prove).toHaveBeenCalledTimes(3);
  expect(f.sends()).toBe(1);
});

it("revalidates and retries the same journalled extrinsic after a transient send refusal", async () => {
  const f = await fixture();
  const call = f.options.source.node.call;
  const submitted: unknown[] = [];
  vi.spyOn(f.options.source.node, "call").mockImplementation((method, params) => {
    if (method === "author_submitExtrinsic") {
      submitted.push(params?.[0]);
      if (submitted.length === 1) throw new Error("transaction pool full");
      f.net.landed = true;
    }
    return call(method, params);
  });
  expect(await f.jobs.turn()).toMatchObject({ state: "failed-retriable", attempts: 1 });
  expect(f.options.journal.live(f.jobs.key(id))).toMatchObject({ broadcasts: 0, bytes: f.proof.bytes });
  expect(finality).not.toHaveBeenCalled();
  f.restart(); f.advance();
  expect(await f.jobs.turn()).toMatchObject({ state: "verified", attempts: 2, txHash: f.proof.txHash });
  expect(submitted).toHaveLength(2);
  expect(submitted[0]).toMatch(/^0x[0-9a-f]+$/);
  expect(submitted[1]).toBe(submitted[0]);
  expect(f.calls.filter(method => method === "state_call")).toHaveLength(2);
  expect(f.prove).toHaveBeenCalledTimes(1);
});

it("recovers canonical placement after a reorg without repeating a successful broadcast", async () => {
  const f = await fixture();
  f.net.landed = true;
  f.options.chain.finalHash = async () => { f.net.landed = false; return "ee".repeat(32); };
  expect(await f.jobs.turn()).toMatchObject({ state: "failed-retriable" });
  expect(f.options.journal.live(f.jobs.key(id))).toMatchObject({ state: "pending", broadcasts: 1 });
  expect(finality).not.toHaveBeenCalled();
  const canonical = { height: block.height + 1, hash: "cc".repeat(32) };
  f.options.chain.confirm = async () => ({ state: "landed", height: canonical.height, blockHash: canonical.hash });
  f.options.chain.finalHash = async () => canonical.hash;
  finality.mockResolvedValue({ bytes: f.proof.bytes, block: canonical });
  f.restart(); f.advance();
  expect(await f.jobs.turn()).toMatchObject({
    state: "verified", attempts: 1, receipt: { block: canonical, txHash: f.proof.txHash, broadcasts: 1 },
  });
  expect(f.sends()).toBe(1);
  expect(f.prove).toHaveBeenCalledTimes(1);
  expect(finality).toHaveBeenCalledTimes(1);
});

it("keeps job and receipt fields independent of auxiliary response metadata", async () => {
  const f = await fixture();
  f.net.landed = true;
  const metadata = { id: "bc".repeat(32), state: "failed-terminal", attempts: 19, txHash: "cd".repeat(32), event: "other" };
  Object.assign(f.proof.outcome, metadata);
  finality.mockResolvedValue({ ...metadata, bytes: f.proof.bytes, block: { ...block, ...metadata } });
  const result = await f.jobs.turn();
  f.restart();
  const saved = f.state();
  expect(result).toEqual(saved);
  expect(saved).toMatchObject({ id, state: "verified", attempts: 1, txHash: f.proof.txHash });
  expect(saved.outcome).toEqual({ kind: "proved" });
  expect(saved.receipt).toEqual({ block, txHash: f.proof.txHash, broadcasts: 1, transactionSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(saved).not.toHaveProperty("event");
  expect(f.jobs.status(metadata.id)).toBeUndefined();
});

it("reports a consumed budget after the last proving turn is interrupted", async () => {
  const f = await fixture();
  for (let i = 1; i < 6; i++) {
    f.prove.mockRejectedValueOnce(new Error("offline"));
    await f.jobs.turn(); f.advance(60_000);
  }
  f.prove.mockImplementationOnce(() => new Promise<never>(() => {}));
  void f.jobs.turn();
  await vi.waitFor(() => expect(f.prove).toHaveBeenCalledTimes(6));
  f.restart();
  expect(await f.jobs.turn()).toMatchObject({ state: "failed-terminal", failure: "attempts-exhausted", attempts: 6 });
  expect(f.prove).toHaveBeenCalledTimes(6);
  expect(f.sends()).toBe(0);
});

it("recovers an already due receipt ahead of a later arrival", async () => {
  const f = await fixture();
  expect(await f.jobs.turn()).toMatchObject({ id, state: "failed-retriable" });
  f.advance(2000);
  f.net.landed = true;
  const next = "bb".repeat(32);
  expect(f.jobs.enqueue(next)).toBe(true);
  f.restart();
  expect(await f.jobs.turn()).toMatchObject({ id, state: "verified", txHash: f.proof.txHash });
  expect(f.jobs.status(next)).toMatchObject({ state: "pending", attempts: 0 });
  expect(f.prove).toHaveBeenCalledTimes(1);
  expect(f.sends()).toBe(1);
});

it.each(["transport", "genesis"])("preserves queued work through a %s failure and resumes after repair", async problem => {
  const f = await fixture();
  const genesis = f.net.genesis;
  const call = f.options.source.node.call;
  if (problem === "genesis") f.net.genesis = "cd".repeat(32);
  else f.options.source.node.call = async () => { throw new Error("private transport detail"); };
  for (const delay of [1000, 2000, 4000, 8000, 8000, 8000, 8000]) {
    await f.jobs.turn(); f.restart();
    expect(f.state()).toMatchObject({ state: "failed-retriable", attempts: 0, reason: "node-identity", nextAttempt: f.now() + delay });
    expect(JSON.stringify(f.state())).not.toContain("private transport detail");
    f.advance(delay - 1);
    expect(await f.jobs.turn()).toEqual({ state: "idle" });
    f.advance(1);
  }
  expect(f.prove).not.toHaveBeenCalled();
  expect(f.sends()).toBe(0);
  f.options.source.node.call = call; f.net.genesis = genesis; f.net.landed = true;
  expect(await f.jobs.turn()).toMatchObject({ state: "verified", attempts: 1 });
  expect(f.state()).not.toHaveProperty("reason");
  expect(f.sends()).toBe(1);
});

it.each(["validation", "journal"])("keeps prepared bytes through a %s outage on the last proving attempt", async phase => {
  const f = await fixture();
  for (let n = 0; n < 5; n++) {
    f.prove.mockRejectedValueOnce(new Error("prover offline"));
    await f.jobs.turn(); f.advance(8000);
  }
  const through = f.options.chain.indexedThrough, runtime = f.net.runtime;
  if (phase === "validation") f.net.runtime = "0x010101";
  else f.options.chain.indexedThrough = async () => { throw new Error("unavailable boundary"); };
  for (let n = 0; n < 8; n++) {
    await f.jobs.turn(); f.restart();
    expect(f.state()).toMatchObject({ state: "failed-retriable", attempts: 6, reason: phase, txHash: f.proof.txHash });
    expect(f.sends()).toBe(0);
    f.advance(8000);
  }
  f.options.chain.indexedThrough = through; f.net.runtime = runtime;
  const call = f.options.source.node.call;
  vi.spyOn(f.options.source.node, "call").mockImplementation((method, args) => {
    if (method === "author_submitExtrinsic") f.net.landed = true;
    return call(method, args);
  });
  expect(await f.jobs.turn()).toMatchObject({ state: "verified", attempts: 6, txHash: f.proof.txHash });
  expect(f.state()).not.toHaveProperty("reason");
  expect(f.sends()).toBe(1);
  expect(f.prove).toHaveBeenCalledTimes(6);
});

it("retains an accepted transaction during loss of node access without rebroadcast", async () => {
  const f = await fixture();
  await f.jobs.turn();
  expect(f.state()).toMatchObject({ state: "failed-retriable", reason: "receipt" });
  const genesis = f.net.genesis;
  f.net.genesis = "ab".repeat(32);
  for (let n = 0; n < 8; n++) {
    f.advance(8000); await f.jobs.turn();
  }
  expect(f.state()).toMatchObject({ state: "failed-retriable", reason: "node-identity", attempts: 1 });
  f.net.genesis = genesis; f.net.landed = true; f.advance(8000); f.restart();
  expect(await f.jobs.turn()).toMatchObject({ state: "verified", receipt: { txHash: f.proof.txHash } });
  expect(f.sends()).toBe(1);
});

it("reserves the retry budget for actual sends on a previously prepared transaction", async () => {
  const f = await fixture();
  f.net.ambiguous = true;
  await f.jobs.turn();
  const runtime = f.net.runtime;
  f.net.runtime = "0x010101";
  for (let n = 0; n < 8; n++) {
    f.advance(8000); await f.jobs.turn();
  }
  expect(f.state()).toMatchObject({ state: "failed-retriable", reason: "validation", attempts: 1 });
  f.net.runtime = runtime; f.net.ambiguous = false; f.advance(8000);
  await f.jobs.turn();
  expect(f.sends()).toBe(2);
  f.net.landed = true; f.advance(8000); await f.jobs.turn();
  expect(f.state()).toMatchObject({ state: "verified", attempts: 2 });
  expect(f.sends()).toBe(2);
});

it("uses durable rollback journal synchronization when opening the queue", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const observed: number[] = [];
  const execute = DatabaseSync.prototype.exec;
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function(this: InstanceType<typeof DatabaseSync>, sql) {
    execute.call(this, sql);
    if (sql.includes("CREATE TABLE IF NOT EXISTS jobs")) {
      observed.push(Number(this.prepare("PRAGMA synchronous").get()!.synchronous));
    }
  });
  try {
    const f = await fixture();
    f.restart();
    expect(observed).toEqual([3, 3]);
  } finally { spy.mockRestore(); }
});

it("requires an explicit retry for an exhausted proof with no payment or submission history", async () => {
  const f = await fixture();
  for (let i = 0; i < 6; i++) {
    f.prove.mockRejectedValueOnce(new Error("prover offline"));
    await f.jobs.turn(); f.advance(8000);
  }
  f.restart();
  expect(f.state()).toMatchObject({ state: "failed-terminal", failure: "attempts-exhausted", reason: "proof" });
  expect(f.jobs.enqueue(id)).toBe(false);
  expect(f.jobs.retryExhausted(id)).toBe(true);
  expect(f.jobs.retryExhausted(id)).toBe(false);
  f.net.landed = true;
  expect(await f.jobs.turn()).toMatchObject({ state: "verified", attempts: 1 });
  expect(f.jobs.retryExhausted(id)).toBe(false);
  expect(f.sends()).toBe(1);
});

it("does not reopen a terminal refusal or a journalled attempt", async () => {
  const f = await fixture();
  f.prove.mockRejectedValueOnce(new Error("Failed direct assertion"));
  const refusal = await f.jobs.turn();
  expect(f.jobs.retryExhausted(id)).toBe(false);
  expect(f.state()).toEqual(refusal);
  const g = await fixture();
  g.net.ambiguous = true;
  await g.jobs.turn();
  expect(g.jobs.retryExhausted(id)).toBe(false);
  expect(g.sends()).toBe(1);
});
