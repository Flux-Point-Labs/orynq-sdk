import { expect, it, vi } from "vitest";
import { block, finality, fixture, id } from "./conduct-fixture.js";
import { mutableDeploy } from "../../test/fakes.js";
import type { ConductStatus } from "../../src/conduct-job.js";
import { runStandingLoops } from "../standing-service.js";

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Turn = ConductStatus | { state: "idle" };

// The existing service runs its follower and controller on separate timers. Observe only
// completed controller turns, advancing the queue's independent clock at service cadence.
async function turns(f: Fixture, limit: number, before?: (cycle: number) => void) {
  vi.useFakeTimers();
  const abort = new AbortController();
  const results: Turn[] = [];
  const holds: unknown[] = [];
  const running = runStandingLoops({
    abort, catchup: { turn: async () => ({ state: "idle" }) }, controller: f.jobs,
    hold: error => { holds.push(error); },
    publish: (_progress, result, loop, phase) => {
      if (loop !== "controller") return;
      if (phase === "start") { f.advance(15_000); before?.(results.length); }
      else {
        results.push(result as Turn);
        if (results.length === limit) abort.abort();
      }
    },
  }).then(() => undefined, (error: unknown) => error);
  try {
    await vi.advanceTimersByTimeAsync(15_000 * limit + 1);
    const stopped = abort.signal.aborted;
    abort.abort();
    return { results, holds, stopped, error: await running };
  } finally { abort.abort(); await running; vi.useRealTimers(); }
}

async function queue(count: number) {
  const f = await fixture();
  f.net.landed = true;
  const entries = new Map([[id, f.proof]]);
  for (let n = 1; n < count; n++) {
    const nextId = n.toString(16).padStart(64, "0");
    const tx = await mutableDeploy("preprod");
    entries.set(nextId, { ...f.proof, bytes: tx.serialize(), txHash: tx.transactionHash() });
    f.jobs.enqueue(nextId);
  }
  const byHash = new Map([...entries.values()].map(proof => [proof.txHash, proof.bytes]));
  expect(byHash.size).toBe(count);
  finality.mockImplementation(async (hash: string) => ({ bytes: byHash.get(hash), block }));
  f.options.prove = vi.fn(async (key: string) => entries.get(key)!);
  f.restart();
  return { f, entries };
}

it("publishes one verified result per job and idles after draining", async () => {
  const { f, entries } = await queue(5);
  const { results, holds, error } = await turns(f, 6);
  expect(error).toBeUndefined();
  expect(holds).toEqual([]);
  expect(results).toMatchObject([...Array.from(entries, ([key, proof]) =>
    ({ id: key, txHash: proof.txHash, state: "verified" })), { state: "idle" }]);
  expect(finality).toHaveBeenCalledTimes(5);
});

it("honors cancellation at a cycle limit and leaves remaining jobs pending", async () => {
  const { f, entries } = await queue(5);
  const { results, stopped } = await turns(f, 3);
  expect(stopped).toBe(true);
  expect(results.map(r => r.state)).toEqual(["verified", "verified", "verified"]);
  f.restart();
  expect([...entries.keys()].map(key => f.jobs.status(key)?.state)).toEqual([
    "verified", "verified", "verified", "pending", "pending",
  ]);
});

it("does not publish success for an empty transaction hash", async () => {
  const f = await fixture();
  f.proof.txHash = "";
  const { results } = await turns(f, 2);
  expect(results).toMatchObject([{ state: "failed-terminal", failure: "refused" }, { state: "idle" }]);
  expect(f.state().txHash).toBeUndefined();
  expect(f.sends()).toBe(0);
});

it("continues to other jobs during retry and resumes the original job", async () => {
  const { f, entries } = await queue(3);
  vi.mocked(f.options.prove).mockRejectedValueOnce(new Error("prover offline"));
  const { results, holds } = await turns(f, 5);
  expect(results).toMatchObject([
    { id, state: "failed-retriable" }, ...[...entries.keys()].slice(1).map(key => ({ id: key, state: "verified" })),
    { id, state: "verified", attempts: 2 }, { state: "idle" },
  ]);
  expect(holds).toEqual([]);
});

it("asks the supervisor to restart after three consecutive controller errors", async () => {
  const f = await fixture();
  f.options.session.ready = async () => { throw new Error("session unavailable"); };
  const { results, holds, stopped, error } = await turns(f, 5);
  expect(stopped).toBe(true);
  expect(error).toMatchObject({ message: expect.stringMatching(/restart required/i) });
  expect(holds).toHaveLength(3);
  expect(results).toEqual([]);
  expect(f.state()).toMatchObject({ attempts: 0, state: "pending" });
});

it("tolerates long session warmup and clears consecutive errors after a successful turn", async () => {
  const f = await fixture();
  const ready = f.options.session.ready;
  const wait = vi.fn(ready);
  for (let n = 0; n < 4; n++) wait.mockRejectedValueOnce(new Error("Standing warmup needs follower history"));
  const down = () => wait.mockRejectedValueOnce(new Error("session unavailable"));
  down(); down();
  f.options.session.ready = wait;
  let interrupted = false;
  const { results, error, holds } = await turns(f, 10, cycle => {
    if (cycle === 1 && !interrupted) { interrupted = true; down(); down(); }
  });
  expect(error).toBeUndefined();
  expect(holds).toHaveLength(8);
  expect(results.map(r => r.state)).toEqual(["failed-retriable", "failed-retriable"]);
  expect(f.sends()).toBe(1);
});

it("deduplicates a completed job without delaying a second job", async () => {
  const { f, entries } = await queue(2);
  const { results } = await turns(f, 3, n => { if (n === 1) f.jobs.enqueue(id); });
  expect(results).toMatchObject([...Array.from(entries.keys(), key => ({ id: key, state: "verified" })), { state: "idle" }]);
  expect(f.sends()).toBe(2);
});

it("signals repeated enqueues as no work and idles at service cadence", async () => {
  const f = await fixture(); f.net.landed = true;
  const enqueued: boolean[] = [];
  const { results } = await turns(f, 4, n => { if (n > 0) enqueued.push(f.jobs.enqueue(id)); });
  expect(enqueued).toEqual([false, false, false]);
  expect(results.map(r => r.state)).toEqual(["verified", "idle", "idle", "idle"]);
  expect(f.sends()).toBe(1);
});

it("publishes only the journal identity and confirmed fields", async () => {
  const f = await fixture(); f.net.landed = true;
  const extra = { id: "other", state: "pending", txHash: "unused", event: "other" };
  finality.mockResolvedValue({ ...extra, bytes: f.proof.bytes, block });
  const { results } = await turns(f, 1);
  expect(results).toMatchObject([{ id, state: "verified", txHash: f.proof.txHash, receipt: { txHash: f.proof.txHash } }]);
  expect(results[0]).not.toHaveProperty("event");
});

it("recovers a temporary proving failure through the standing controller", async () => {
  const f = await fixture(); f.net.landed = true;
  f.prove.mockRejectedValueOnce(new Error("offline"));
  const { results, holds } = await turns(f, 3);
  expect(results.map(r => r.state)).toEqual(["failed-retriable", "verified", "idle"]);
  expect(holds).toEqual([]);
  expect(f.sends()).toBe(1);
});

it("publishes a terminal refusal once without publishing a receipt", async () => {
  const f = await fixture();
  f.prove.mockRejectedValue(new Error("Failed direct assertion"));
  const { results } = await turns(f, 2);
  expect(results).toMatchObject([{ id, state: "failed-terminal", failure: "refused" }, { state: "idle" }]);
  expect(results[0]).not.toHaveProperty("receipt");
  expect(f.prove).toHaveBeenCalledTimes(1);
});
