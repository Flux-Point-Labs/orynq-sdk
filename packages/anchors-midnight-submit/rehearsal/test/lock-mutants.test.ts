import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import * as source from "../lock.js";
import { intentFile, racedTakeover, releaseSparesOthers, removeScratch, scratch, spellingsAgree, type LockModule } from "./lock-scenarios.js";

afterAll(removeScratch);

// One-edit mutants of rehearsal/lock.ts, each written beside a copy of the source with its relative imports made
// absolute, and killed by a scenario the source passes.
const SOURCE = resolve(import.meta.dirname, "../lock.ts");
const MUTANTS: Readonly<Record<string, readonly [string, string]>> = {
  takeover_without_recheck: ["current.dev !== stale.dev || current.ino !== stale.ino || current.text !== stale.text", "false"],
  truncated_plan: ["FILES.slice(0, intent.transactions.length)", "FILES.slice(0, 2)"],
  legacy_binding: ["if (approved.height === 0) requireCurrentBindings(state);", ""],
  live_deployment: ["if (live) throw new Error", "if (false) throw new Error"],
  deployment_slot: ["`conduct-deploy:h${index === 0 ? 0 : 1}`", "address"],
  step_registry: ["`conduct-step:${address}`", "address"],
  run_binding: ["guarded: sha256(guarded)", "guarded: null"],
  circuit_slot: ["steps.some(", "false && steps.some("],
  receipt_slot: ["saved !== JSON.stringify({ key, transactionFile })", "false"],
  resumed_bytes: ["!Buffer.from(bytes).equals(savedBytes(dir, name, key))", "false"],
  distinct_receipts: ["hashes.has(txHash)", "false"],
  // A release that removes whatever lock is there.
  release_any_pid: ["if (held?.dev === dev && held.ino === ino && readFileSync(file, \"utf8\") === `${process.pid}\\n`) {", "if (held) {"],
  // The intent identified by its file's text, not its values.
  identity_raw_text: ["identity: sha256(JSON.stringify(intent))", "identity: sha256(readFileSync(file, \"utf8\"))"],
};

const absolute = (text: string) => text.replace(/from "(\.\.\/[^"]+)"/g, (_match, path: string) =>
  `from ${JSON.stringify(resolve(import.meta.dirname, "..", path).replace(/\.js$/, ".ts"))}`);

async function mutant(id: string): Promise<LockModule> {
  const [find, replace] = MUTANTS[id]!;
  const text = readFileSync(SOURCE, "utf8");
  expect(text.split(find).length, `${id} applies once`).toBe(2);
  const dir = join(scratch("lock-mutant"), id);
  mkdirSync(dir);
  writeFileSync(join(dir, "lock.ts"), absolute(text.replace(find, () => replace)));
  return import(pathToFileURL(join(dir, "lock.ts")).href);
}

describe("the rehearsal lock's mutants are killed, with the source as the control", () => {
  function count(lock: LockModule) {
    const dir = scratch("plan");
    const approved = lock.readIntent(intentFile(dir, { transactions: lock.REHEARSAL_PLANS[1] }));
    return lock.recoveryNames(approved).length;
  }

  function planChecks(lock: LockModule) {
    const dir = scratch("run"), state = scratch("state");
    const approved = lock.readIntent(intentFile(dir, { transactions: lock.REHEARSAL_PLANS[1] }));
    lock.bindRun(dir, state, approved, "one");
    const key = lock.journalKey(1, "a", "m", ["ff"]);
    const transactionFile = join(dir, "step.tx");
    writeFileSync(transactionFile, "ab", { mode: 0o600 });
    writeFileSync(join(dir, "step-intent.json"), JSON.stringify({ key, transactionFile }), { mode: 0o600 });
    const old = scratch("legacy");
    writeFileSync(join(old, `intent-${"fa".repeat(32)}.json`), JSON.stringify({ out: "old", mandateId: "aa".repeat(16) }), { mode: 0o600 });
    return {
      legacy_binding: () => lock.bindRun(scratch("new"), old, lock.readIntent(intentFile(old)), "run"),
      live_deployment: () => lock.deploymentRecord(join(dir, "deploy.json"), true),
      run_binding: () => lock.recoveryPlan(dir, state, "two"),
      circuit_slot: () => lock.checkSteps(approved, ["st_pa", "st_pa", "st_pa"]),
      receipt_slot: () => lock.savedBytes(dir, "step", { ...key, registry: "b" }),
      resumed_bytes: () => lock.checkResumed(dir, "step", key, Uint8Array.of(1)),
      distinct_receipts: () => lock.recordRecovered(new Set(["hash"]), "hash"),
    };
  }

  it("control: the source leaves one holder of a raced stale lock, releases only its own lock, and identifies an intent by its values", () => {
    for (const check of Object.values(planChecks(source))) expect(check).toThrow();
    expect(count(source)).toBe(5);
    expect(source.journalKey(0, "a", "m", ["aa"])).toEqual(source.journalKey(0, "b", "m", ["aa"]));
    expect(source.journalKey(1, "a", "m", ["aa"]).registry).toBe("conduct-step:a");
    expect(racedTakeover(source).holders).toBe(1);
    expect(releaseSparesOthers(source)).toBe(true);
    expect(spellingsAgree(source)).toBe(true);
  });

  it("deployment_slot", async () => {
    const lock = await mutant("deployment_slot");
    expect(lock.journalKey(0, "a", "m", ["aa"])).not.toEqual(lock.journalKey(0, "b", "m", ["aa"]));
  });

  it("step_registry", async () => {
    const lock = await mutant("step_registry");
    expect(lock.journalKey(1, "a", "m", ["aa"]).registry).toBe("a");
  });

  it.each(["legacy_binding", "live_deployment", "run_binding", "circuit_slot", "receipt_slot", "resumed_bytes", "distinct_receipts"] as const)("%s", async id => {
    expect(planChecks(await mutant(id))[id]).not.toThrow();
  });

  it("truncated_plan", async () => {
    expect(count(await mutant("truncated_plan"))).toBe(2);
  });

  it("takeover_without_recheck: two takers of the same stale lock both hold it", async () => {
    expect(racedTakeover(await mutant("takeover_without_recheck")).holders).toBe(2);
  });

  it("release_any_pid: a run's release removes the lock another run holds", async () => {
    expect(releaseSparesOthers(await mutant("release_any_pid"))).toBe(false);
  });

  it("identity_raw_text: \"1\" and \"1.0\" DUST, or Z and .000Z, give two identities", async () => {
    expect(spellingsAgree(await mutant("identity_raw_text"))).toBe(false);
  });
});
