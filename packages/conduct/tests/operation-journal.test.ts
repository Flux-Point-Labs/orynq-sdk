import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { raceHosts } from "./fixtures/operations/barrier.mjs";

const [major, minor] = process.versions.node.split(".").map(Number);
const supported = major! > 22 || (major === 22 && minor! >= 13);
const source = new URL("./fixtures/operations/host.mts", import.meta.url);
const intent = {
  tenant: "team", workflow: "reports", obligation: "monthly", action: "send", revision: "one",
  requestRef: "a".repeat(64), approvalRef: "b".repeat(64),
};
const next = { ...intent, revision: "two", requestRef: "d".repeat(64), approvalRef: "e".repeat(64) };
const guardRef = "c".repeat(64);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
async function open() {
  const { OperationJournal } = await import("../src/operations.js");
  const dir = mkdtempSync(join(tmpdir(), "conduct-ops-"));
  dirs.push(dir);
  const path = join(dir, "state.sqlite");
  const journal = new OperationJournal(path);
  const job = journal.enqueue(intent);
  const lines = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n") : [];
  return { dir, path, journal, job, lines, reopen: () => new OperationJournal(path) };
}

describe.runIf(supported && process.platform !== "win32")("journal folder", () => {
  function folder() {
    const parent = mkdtempSync(join(tmpdir(), "conduct-folder-"));
    dirs.push(parent);
    const dir = join(parent, "private");
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  }

  it.each(["0777", "1777", "0775", "0770", "0702"])("refuses mode %s before creating a file", async mode => {
    const { OperationJournal } = await import("../src/operations.js");
    const dir = folder();
    const path = join(dir, "state.sqlite");
    chmodSync(dir, parseInt(mode, 8));
    expect(() => new OperationJournal(path).close()).toThrow("private journal folder required");
    expect(existsSync(path)).toBe(false);
  });

  it.each(["0755", "0700"])("accepts mode %s for creation and reopening", async mode => {
    const { OperationJournal } = await import("../src/operations.js");
    const dir = folder();
    const path = join(dir, "state.sqlite");
    chmodSync(dir, parseInt(mode, 8));
    new OperationJournal(path).close();
    new OperationJournal(path).close();
  });

  it("rechecks the folder when reopening an existing database", async () => {
    const { dir, journal, reopen } = await open();
    journal.close();
    chmodSync(dir, 0o770);
    expect(() => reopen().close()).toThrow("private journal folder required");
  });

  it.runIf(process.getuid !== undefined)("checks the folder owner", async () => {
    const { OperationJournal } = await import("../src/operations.js");
    const dir = folder();
    const uid = vi.spyOn(process, "getuid").mockReturnValue(statSync(dir).uid + 1);
    try {
      expect(() => new OperationJournal(join(dir, "state.sqlite")).close()).toThrow("private journal folder required");
    } finally {
      uid.mockRestore();
    }
  });

  it("requires the immediate parent to be a directory", async () => {
    const { OperationJournal } = await import("../src/operations.js");
    const dir = folder();
    const file = join(dir, "existing.sqlite");
    new OperationJournal(file).close();
    expect(() => new OperationJournal(join(file, "state.sqlite")).close()).toThrow("private journal folder required");
    symlinkSync(dir, dir + "-link", "dir");
    expect(() => new OperationJournal(join(dir + "-link", "state.sqlite")).close()).toThrow("private journal folder required");
  });
});

describe.runIf(supported)("durable operations", () => {
  it("preserves the original error when SQLite has already rolled back", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { path, journal, job } = await open();
    const db = new DatabaseSync(path);
    try {
      db.exec(`CREATE TRIGGER stop_insert BEFORE INSERT ON conduct_operations_v1
        BEGIN SELECT RAISE(ROLLBACK, 'revision declined'); END`);
      expect(() => journal.replace(job.id, next)).toThrow("revision declined");
      expect(journal.get(job.id)).toEqual(job);
    } finally {
      db.close();
      journal.close();
    }
  });

  it("keeps a stable provider key across restarts and one active revision per obligation", async () => {
    const { journal, job, reopen, path } = await open();
    journal.close();
    const second = reopen();
    expect(second.enqueue(intent)).toEqual(job);
    expect(() => second.enqueue(next)).toThrow();
    expect(() => second.enqueue({ ...intent, requestRef: next.requestRef })).toThrow();
    expect(() => second.enqueue({ ...next, obligation: "other", approvalRef: intent.approvalRef })).toThrow();
    expect(second.get(job.id)).toEqual(job);
    expect(statSync(path).mode & 0o077).toBe(0);
    second.close();
  });

  it("recovers a superseded revision after restart without reactivating it", async () => {
    const { journal, job, reopen } = await open();
    const revised = journal.replace(job.id, next);
    journal.close();
    const second = reopen();
    try {
      expect(second.enqueue(intent)).toEqual({ ...job, status: "superseded" });
      expect(second.reserve(job.id, intent.requestRef)).toBeNull();
      expect(second.enqueue(next)).toEqual(revised);
      expect(second.reserve(revised.id, next.requestRef)?.status).toBe("reserved");
    } finally {
      second.close();
    }
  });

  it("rejects changed references and new revisions on enqueue after replacement", async () => {
    const { journal, job } = await open();
    try {
      const revised = journal.replace(job.id, next);
      expect(() => journal.enqueue({ ...intent, approvalRef: "1".repeat(64) })).toThrow("operation already assigned");
      expect(() => journal.enqueue({ ...intent, requestRef: "2".repeat(64) })).toThrow("operation already assigned");
      expect(() => journal.enqueue({ ...next, revision: "three", approvalRef: "3".repeat(64) })).toThrow("operation already assigned");
      expect(journal.get(job.id)).toEqual({ ...job, status: "superseded" });
      expect(journal.get(revised.id)).toEqual(revised);
    } finally {
      journal.close();
    }
  });

  it("supersedes only a queued revision, atomically", async () => {
    const { journal, job } = await open();
    expect(() => journal.replace(job.id, { ...next, tenant: "other" })).toThrow();
    expect(() => journal.replace(job.id, { ...next, approvalRef: intent.approvalRef })).toThrow();
    expect(journal.get(job.id)?.status).toBe("queued");
    const revised = journal.replace(job.id, next);
    expect(journal.get(job.id)?.status).toBe("superseded");
    expect(journal.reserve(job.id, intent.requestRef)).toBeNull();
    expect(journal.reserve(revised.id, next.requestRef)?.status).toBe("reserved");
    expect(journal.begin(revised.id, next.requestRef, guardRef)?.status).toBe("attempting");
    expect(() => journal.replace(revised.id, { ...next, revision: "three", approvalRef: "4".repeat(64) })).toThrow();
    journal.close();
  });

  it("binds the reviewed request, unique guard event and independent observation", async () => {
    const { journal, job } = await open();
    expect(journal.begin(job.id, next.requestRef, guardRef)).toBeNull();
    expect(journal.observe(job.id, intent.requestRef, "f".repeat(64))).toBe(false);
    expect(journal.begin(job.id, intent.requestRef, guardRef)).toBeNull();
    expect(journal.reserve(job.id, next.requestRef)).toBeNull();
    expect(journal.reserve(job.id, intent.requestRef)?.status).toBe("reserved");
    expect(journal.begin(job.id, next.requestRef, guardRef)).toBeNull();
    expect(journal.begin(job.id, intent.requestRef, guardRef)?.guardRef).toBe(guardRef);
    const other = journal.enqueue({ ...next, tenant: "other" });
    expect(journal.reserve(other.id, next.requestRef)?.status).toBe("reserved");
    expect(() => journal.begin(other.id, next.requestRef, guardRef)).toThrow();
    expect(journal.get(other.id)?.status).toBe("reserved");
    expect(journal.acknowledge(job.id, "unknown")).toBe(true);
    expect(journal.begin(job.id, intent.requestRef, "1".repeat(64))).toBeNull();
    expect(journal.pending().map(j => j.id)).toEqual([job.id, other.id]);
    expect(journal.observe(job.id, next.requestRef, "f".repeat(64))).toBe(false);
    expect(journal.observe(job.id, intent.requestRef, "f".repeat(64))).toBe(true);
    expect(journal.get(job.id)).toMatchObject({ status: "observed", evidenceRef: "f".repeat(64) });
    expect(journal.acknowledge(job.id, "accepted")).toBe(false);
    expect(() => journal.enqueue(next)).toThrow();
    expect(journal.pending().map(j => j.id)).toEqual([other.id]);
    journal.close();
  });

  it("allows only one of two worker processes to claim a queued item", async () => {
    const { journal, dir, job, lines, reopen } = await open();
    journal.close();
    const rows = await raceHosts<{ pid: number; prior: string; won: boolean }>(source, [dir, job.id, "race"]);
    expect(new Set(rows.map(r => r.pid)).size).toBe(2);
    expect(rows.map(r => r.prior)).toEqual(["queued", "queued"]);
    expect(rows.filter(r => r.won)).toHaveLength(1);
    expect(lines("budget")).toEqual([job.id]);
    expect(lines("calls")).toEqual([job.id]);
    expect(lines("effects")).toEqual([job.id]);
    const host = reopen();
    expect(host.pending().map(r => r.status)).toEqual(["accepted"]);
    host.close();
  }, 30000);

  it.each(["reserved", "budget", "claimed", "calls", "effects"])("quarantines interruption after %s", async mode => {
    const { dir, job, journal, lines, reopen } = await open();
    journal.close();
    const run = (phase: string) => spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(source), dir, job.id, phase],
      { encoding: "utf8", timeout: 15000 });
    const beforeAttempt = mode === "reserved" || mode === "budget";
    expect(run(mode).status).toBe(beforeAttempt ? 80 : mode === "claimed" ? 81 : 82);
    const restart = run("restart");
    expect(restart.status, restart.stderr).toBe(0);
    expect(JSON.parse(restart.stdout)).toMatchObject({ won: false, prior: beforeAttempt ? "reserved" : "attempting" });
    expect(lines("budget")).toHaveLength(mode === "reserved" ? 0 : 1);
    expect(lines("calls")).toHaveLength(beforeAttempt || mode === "claimed" ? 0 : 1);
    expect(lines("effects")).toHaveLength(mode === "effects" ? 1 : 0);
    const host = reopen();
    expect(host.pending()).toHaveLength(1);
    host.close();
  }, 35000);

  it.each(["reserve", "begin"] as const)("reports a failed %s commit before returning a winning row", async phase => {
    const { DatabaseSync } = await import("node:sqlite");
    const { path, journal, job } = await open();
    if (phase === "begin") journal.reserve(job.id, intent.requestRef);
    const reader = new DatabaseSync(path);
    try {
      reader.exec("BEGIN; SELECT * FROM conduct_operations_v1");
      const attempt = () => phase === "reserve" ? journal.reserve(job.id, intent.requestRef)
        : journal.begin(job.id, intent.requestRef, guardRef);
      expect(attempt).toThrow(/locked|busy/i);
      reader.exec("ROLLBACK");
      expect(journal.get(job.id)?.status).toBe(phase === "reserve" ? "queued" : "reserved");
      expect(attempt()?.status).toBe(phase === "reserve" ? "reserved" : "attempting");
    } finally {
      reader.close();
      journal.close();
    }
  }, 20000);
});

it.runIf(supported)("preserves another connection's active transaction when reopened", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { path, journal, reopen } = await open();
  const writer = new DatabaseSync(path);
  const canWrite = () => spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    try { db.exec("BEGIN IMMEDIATE; ROLLBACK"); }
    catch (error) { if (/locked|busy/i.test(error.message)) process.exit(17); throw error; }
  `, path], { timeout: 10000 }).status;
  let other;
  try {
    writer.exec("BEGIN IMMEDIATE; UPDATE conduct_operations_v1 SET status='reserved'");
    expect(existsSync(path + "-journal")).toBe(true);
    expect(canWrite()).toBe(17);
    other = reopen();
    expect(canWrite()).toBe(17);
    writer.exec("ROLLBACK");
    expect(canWrite()).toBe(0);
  } finally {
    other?.close();
    writer.close();
    journal.close();
  }
}, 35000);
