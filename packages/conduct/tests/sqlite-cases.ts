import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { GUARD_LOG_GENESIS, MandateGuard, MemoryGuardLog } from "../src/index.js";
import { SqliteGuardLog } from "../src/sqlite.js";
import { mandate, NOW } from "./fixtures/k1/mandate.mjs";

const dirs: string[] = [];
function path() {
  const dir = mkdtempSync(join(tmpdir(), "conduct-log-"));
  dirs.push(dir);
  return join(dir, "guard.db");
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const config = { mandate: mandate(), counterpartyAllowlist: ["supplier"], now: () => NOW };
const payment = { kind: "payment", asset: "lovelace", amount: 6_000_000n, timestamp: NOW, counterparty: "supplier" } as const;
const memory = new MemoryGuardLog();
new MandateGuard({ ...config, history: "fresh", onEvent: memory.append.bind(memory) }).enforce(payment);
const first = memory.history().events[0]!;

it("uses synchronous EXTRA on each guard connection, including after reopen", () => {
  const file = path();
  for (const reopening of [false, true]) {
    const log = new SqliteGuardLog(file);
    try {
      // synchronous is connection-local. A second connection would read its own default.
      const db = log["db"];
      expect(db.prepare("PRAGMA main.journal_mode").get()?.journal_mode).toBe("delete");
      expect(db.prepare("PRAGMA main.synchronous").get()?.synchronous).toBe(3);
      if (reopening) expect(log.history()).toEqual(memory.history());
      else log.append(first, GUARD_LOG_GENESIS);
    } finally { log.close(); }
  }
});

it("checks count and hash on append and replays a consistent history", () => {
  const file = path();
  const log = new SqliteGuardLog(file);
  expect(statSync(file).mode & 0o077).toBe(0);
  expect(() => log.append(first, { count: 0n, hash: "11".repeat(32) })).toThrow(/head/);
  expect(log.append(first, GUARD_LOG_GENESIS)).toEqual(memory.history().head);
  expect(() => log.append(first, GUARD_LOG_GENESIS)).toThrow(/head/);
  expect(log.history()).toEqual(memory.history());
  log.close();
});

it("rolls back the event when recording the head fails", () => {
  const file = path();
  const log = new SqliteGuardLog(file);
  const db = new DatabaseSync(file);
  db.exec("CREATE TRIGGER stop_update BEFORE UPDATE ON guard_head BEGIN SELECT RAISE(ABORT,'stop'); END");
  expect(() => log.append(first, GUARD_LOG_GENESIS)).toThrow(/stop/);
  expect(db.prepare("select count(*) n from guard_events").get()?.n).toBe(0);
  db.close();
  log.close();
});

const child = (file: string, mode: string) => ["--import", "tsx", "--input-type=module", "-e", `
  import { SqliteGuardLog } from "${new URL("../src/sqlite.ts", import.meta.url).href}";
  import { MandateGuard } from "${new URL("../src/index.ts", import.meta.url).href}";
  import { mandate, NOW } from "${new URL("./fixtures/k1/mandate.mts", import.meta.url).href}";
  const log = new SqliteGuardLog(process.argv[1]);
  const guard = new MandateGuard({ mandate: mandate(), counterpartyAllowlist: ["supplier"], now: () => NOW,
    history: log.history(), onEvent(event, previous) {
      const head = log.append(event, previous);
      if (process.argv[2] === "crash") process.kill(process.pid, "SIGKILL");
      return head;
    } });
  if (process.argv[2] === "race") { process.stdout.write("ready"); await new Promise(resolve => process.stdin.once("data", resolve)); }
  try { guard.enforce({ kind: "payment", asset: "lovelace", amount: 6000000n, counterparty: "supplier", timestamp: NOW }); }
  catch (error) { if (!/head/.test(error.message)) throw error; process.exitCode = 2; }
  log.close();
`, file, mode];

it("restores spend after a process dies before the sink returns", () => {
  const file = path();
  const result = spawnSync(process.execPath, child(file, "crash"), { encoding: "utf8", timeout: 15000 });
  expect(result.signal, result.stderr).toBe("SIGKILL");
  const log = new SqliteGuardLog(file);
  const guard = log.restore(config);
  expect(guard.spentInWindow(NOW)).toBe(payment.amount);
  expect(guard.enforce(payment).allowed).toBe(false);
  expect(log.history().head.count).toBe(2n);
  log.close();
}, 20000);

it("admits exactly one of two processes with the same head", async () => {
  const file = path();
  const writers = [0, 1].map(() => spawn(process.execPath, child(file, "race")));
  const exits = writers.map(p => once(p, "close").then(([code]) => code));
  try {
    await Promise.all(writers.map((p, i) => Promise.race([once(p.stdout, "data"), exits[i]!.then(() => { throw new Error("writer exited early"); })])));
    writers.forEach(p => p.stdin.end("go"));
    expect((await Promise.all(exits)).sort()).toEqual([0, 2]);
    const log = new SqliteGuardLog(file);
    expect(log.history()).toEqual(memory.history());
    log.close();
  } finally { writers.forEach(p => p.kill()); }
}, 20000);
