import { afterEach, expect, it, vi } from "vitest";
import { openJournal, type ChainView } from "@fluxpointstudios/orynq-sdk-anchors-midnight/journal";
import { midnightSource, type MidnightSource } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import { fresh, mutableDeploy } from "../../test/fakes.js";
import { NETWORK_IDENTITY } from "../../src/preflight.js";
import { openConductController, type ConductControllerOptions } from "../conduct-jobs.js";

// Exercise the real journal, validateOnNode, broadcast, and recoverJournalledReceipt offline.
// The consensus verifier is the boundary substituted by these synthetic fixtures.
const finality = vi.hoisted(() => vi.fn());
vi.mock("@fluxpointstudios/orynq-sdk-anchors-midnight", async original => ({
  ...await original<typeof import("@fluxpointstudios/orynq-sdk-anchors-midnight")>(), verifyFinalizedTransaction: finality,
}));
const id = "ac".repeat(32);
const block = { height: 4, hash: "ab".repeat(32) };
const cleanups: (() => void)[] = [];
afterEach(() => { vi.unstubAllGlobals(); for (const close of cleanups.splice(0)) close(); finality.mockReset(); });

async function fixture() {
  const tx = await mutableDeploy("preprod");
  const bytes = tx.serialize(), txHash = tx.transactionHash();
  const proof = { outcome: { kind: "proved" as const }, bytes, txHash, ttl: new Date(Date.now() + 500_000) };
  const prove = vi.fn(async () => proof);
  let now = Date.now();
  const net = { landed: false, ambiguous: false, runtime: "0x00" + "0500000000000000000408aabb400000000000000001", genesis: NETWORK_IDENTITY.preprod.genesis };
  const calls: string[] = [];
  const source = { node: { call: async (method: string, args: unknown[]) => {
    calls.push(method);
    switch (method) {
      case "system_chain": return "Midnight Preprod";
      case "chain_getBlockHash": return "0x" + (args[0] === 0 ? net.genesis : block.hash);
      case "state_getRuntimeVersion": return { specVersion: 1000300 };
      case "midnight_ledgerVersion": return "=8.1.2";
      case "state_call": return net.runtime;
      case "author_submitExtrinsic": if (net.ambiguous) throw new Error("timeout"); return "ok";
      default: throw new Error(method);
    }
  } } } as unknown as MidnightSource;
  const chain: ChainView = {
    network: "preprod", lookup: async () => null, indexedThrough: async () => ({ ...block, time: new Date(now) }),
    finalHash: async () => net.landed ? block.hash : "cd".repeat(32), holdsContract: async () => false,
    confirm: async () => net.landed ? { state: "landed", height: block.height, blockHash: block.hash } : { state: "pending" },
  };
  finality.mockResolvedValue({ bytes, block });
  const path = fresh("journal.sqlite");
  const options: ConductControllerOptions = {
    directory: fresh("jobs"), source, chain, clock: () => now, journal: openJournal(path), session: { ready: async () => ({ chainTime: now }) },
    checkpoints: [{}] as never, prove, authorize: async () => {},
  };
  let controller = openConductController(options);
  const close = () => { controller.close(); options.journal.close(); };
  cleanups.push(close);
  const restart = () => { close(); options.journal = openJournal(path); controller = openConductController(options); };
  controller.enqueue(id);
  return { net, proof, prove, calls, options, restart, get jobs() { return controller; },
    advance: (ms = 1000) => { now += ms; }, now: () => now, state: () => controller.status(id)!,
    sends: () => calls.filter(m => m === "author_submitExtrinsic").length };
}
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
  await f.jobs.turn(); expect(f.state().state).toBe("failed-terminal");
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
  vi.spyOn(f.options.source.node, "call").mockImplementation((method, params) => {
    if (method === "author_submitExtrinsic") {
      vi.stubGlobal("fetch", async () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: 1010, data: "Custom error: 115" } }));
      return midnightSource({ operator: "fixture", node: "https://node.invalid", indexer: "", indexerWs: "", headers: {} }).node.call(method, params);
    }
    return call(method, params);
  });
  await f.jobs.turn();
  expect(f.state().state).toBe("failed-terminal");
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
  f.net.runtime = ok; f.restart(); f.advance(8000); await f.jobs.turn();
  expect(f.sends()).toBe(1);
  f.net.landed = true; f.advance(8000); await f.jobs.turn();
  expect(f.state().state).toBe("verified");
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
