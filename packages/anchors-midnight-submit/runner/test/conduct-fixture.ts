import { afterEach, vi, type Mock } from "vitest";
import { openJournal, type ChainView } from "@fluxpointstudios/orynq-sdk-anchors-midnight/journal";
import { type MidnightSource } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import { fresh, mutableDeploy } from "../../test/fakes.js";
import { NETWORK_IDENTITY } from "../../src/preflight.js";
import { openConductController, type ConductControllerOptions } from "../conduct-jobs.js";

// Exercise the real journal, validateOnNode, broadcast, and recoverJournalledReceipt offline.
// The consensus verifier is the boundary substituted by these synthetic fixtures.
const finality: Mock = vi.hoisted(() => vi.fn());
vi.mock("@fluxpointstudios/orynq-sdk-anchors-midnight", async original => ({
  ...await original<typeof import("@fluxpointstudios/orynq-sdk-anchors-midnight")>(), verifyFinalizedTransaction: finality,
}));
export const id = "ac".repeat(32);
export const block = { height: 4, hash: "ab".repeat(32) };
const cleanups: (() => void)[] = [];
afterEach(() => { vi.unstubAllGlobals(); for (const close of cleanups.splice(0)) close(); finality.mockReset(); });

export async function fixture() {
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

export { finality };
