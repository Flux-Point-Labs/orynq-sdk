import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import * as lock from "../lock.js";
import { intentFile, removeScratch, scratch } from "./lock-scenarios.js";

afterAll(removeScratch);

const approvedRun = () => {
  const dir = scratch("run"), state = scratch("state");
  const approved = lock.readIntent(intentFile(dir, { transactions: lock.REHEARSAL_PLANS[1] }));
  lock.recordRun(dir, approved);
  return { dir, state, approved };
};

it("allows a fresh expiry for that plan and mandate only", () => {
  const { dir, state, approved } = approvedRun();
  const renewed = lock.readIntent(intentFile(dir, { transactions: lock.REHEARSAL_PLANS[1], expiresAt: "2099-02-01T00:00:00Z" }));
  lock.recordRun(dir, renewed);
  lock.bindRun(dir, state, approved, "saved run");
  lock.bindRun(dir, state, renewed, "saved run");
  expect(lock.recoveryPlan(dir, state, "saved run").identity).toBe(approved.identity);
  expect(() => lock.bindRun(dir, state, renewed, "different run")).toThrow("binding");
  expect(() => lock.recoveryPlan(dir, state, "different run")).toThrow("binding");
  expect(() => lock.recordRun(dir, lock.readIntent(intentFile(dir, { ...renewed.intent, payer: "another" })))).toThrow("another intent");
  copyFileSync(intentFile(dir), join(dir, "approved.json"));
  expect(() => lock.recoveryPlan(dir, state, "saved run")).toThrow();
});

it("checks every saved circuit against the approved steps", () => {
  const { approved } = approvedRun();
  const steps = ["st_pa", "st_pa", "st_pd4"];
  lock.checkSteps(approved, steps);
  for (const i of [0, 1, 2]) expect(() => lock.checkSteps(approved, steps.map((step, j) => i === j ? "st_ea" : step))).toThrow("circuit");
});

it("matches each transaction's own local file and expected journal key", () => {
  const { dir } = approvedRun();
  const targets = ["aa", "bb", "cc"];
  const keys = [0, 1, 2, 3, 4].map(i => lock.journalKey(i, i < 2 ? "a" : "b", "m", targets));
  expect(keys.map(k => [k.kind, k.registry, k.commitment, k.attribute])).toEqual([
    [16, "conduct-deploy:h0", "m", "aa"], [17, "conduct-step:a", "aa", "m"], [16, "conduct-deploy:h1", "m", "cc"], [17, "conduct-step:b", "bb", "m"], [17, "conduct-step:b", "cc", "m"],
  ]);
  expect(keys[0]!.registry).not.toBe(keys[2]!.registry);
  const save = (key: typeof keys[number], transactionFile: string) =>
    writeFileSync(join(dir, "step-h1-pd4-intent.json"), JSON.stringify({ key, transactionFile }), { mode: 0o600 });
  const tx = join(dir, "step-h1-pd4.tx");
  const read = () => lock.savedBytes(dir, "step-h1-pd4", keys[4]!);
  writeFileSync(tx, "cafe", { mode: 0o600 });
  save(keys[4]!, tx);
  expect(read()).toEqual(Uint8Array.of(202, 254));
  save(keys[3]!, tx);
  expect(read).toThrow("recovery");
  save(keys[4]!, join(dir, "step-h1-pa.tx"));
  expect(read).toThrow("recovery");
  save(keys[4]!, tx);
  rmSync(tx);
  expect(read).toThrow();
});

it("checks the journal bytes again before resuming", () => {
  const { dir } = approvedRun();
  const tx = join(dir, "step.tx");
  const key = lock.journalKey(1, "a", "m", ["aa"]);
  writeFileSync(tx, "cafe", { mode: 0o600 });
  writeFileSync(join(dir, "step-intent.json"), JSON.stringify({ key, transactionFile: tx }), { mode: 0o600 });
  lock.checkResumed(dir, "step", key, Uint8Array.of(202, 254));
  expect(() => lock.checkResumed(dir, "step", key, Uint8Array.of(202, 255))).toThrow("journal");
});

it("requires a distinct recovered transaction for each planned receipt", () => {
  const hashes = new Set<string>();
  lock.recordRecovered(hashes, "aa".repeat(32));
  lock.recordRecovered(hashes, "bb".repeat(32));
  expect(() => lock.recordRecovered(hashes, "aa".repeat(32))).toThrow("duplicate");
});

it.each([0, 2])("keeps the live deploy at plan index %i across an output restore", index => {
  const { dir, state, approved } = approvedRun();
  lock.bindRun(dir, state, approved, "saved run");
  const roots = ["aa", "bb", "cc"];
  const key = (address?: string) => lock.journalKey(index, address, "m", roots);
  const file = join(dir, `${lock.FILES[index]}.json`);
  const original = JSON.stringify(key("original"));
  writeFileSync(file, JSON.stringify({ address: "original", stateHex: "ab" }), { mode: 0o600 });
  expect(lock.deploymentRecord(file, true)).toEqual({ address: "original", stateHex: "ab" });
  rmSync(file);
  lock.bindRun(dir, state, approved, "saved run");
  const live = original === JSON.stringify(key());
  expect(live).toBe(true);
  expect(() => lock.deploymentRecord(file, live)).toThrow("restore");
  expect(lock.deploymentRecord(file, false)).toBeUndefined();
});

it("keeps replay steps outside the anchor registry namespace", () => {
  const address = "a0".repeat(32);
  for (const i of [1, 3, 4]) {
    const key = lock.journalKey(i, address, "m", ["aa", "bb", "cc"]);
    expect(key.registry).toBe(`conduct-step:${address}`);
  }
});

it("requires retirement of earlier height-0 bindings before starting height 0", () => {
  const dir = scratch("upgrade"), state = scratch("state");
  const approval = lock.readIntent(intentFile(dir));
  const legacy = join(state, `intent-${"f0".repeat(32)}.json`);
  writeFileSync(legacy, JSON.stringify({ out: "previous", mandateId: "aa".repeat(16) }), { mode: 0o600 });
  expect(() => lock.bindRun(dir, state, approval, "run")).toThrow("legacy");
  const higher = scratch("higher");
  lock.bindRun(higher, state, lock.readIntent(intentFile(higher, { transactions: lock.REHEARSAL_PLANS[1] })), "height 1");
  rmSync(legacy);
  lock.bindRun(dir, state, approval, "run");
  lock.bindRun(dir, state, approval, "run");
  expect(lock.recoveryPlan(dir, state, "run").height).toBe(0);
});
