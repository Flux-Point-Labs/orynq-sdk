import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize, serialize } from "node:v8";
import { snapshotGuardEvent, type GuardEvent } from "./events.js";
import { MandateGuard, type GuardConfig } from "./guard.js";
import {
  GUARD_LOG_GENESIS, nextGuardLogHead, readGuardLogHead, sameGuardLogHead, type GuardHistory, type GuardLogHead,
} from "./log.js";

/** One private local database per guard history. Requires Node 22.13+ with node:sqlite. */
export class SqliteGuardLog {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (!path || path === ":memory:") throw new Error("Expected a durable guard log path");
    const file = resolve(path);
    try {
      closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Expected a private regular file owned by the caller");
    }
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("PRAGMA busy_timeout=10000; PRAGMA synchronous=EXTRA");
      this.transaction("BEGIN IMMEDIATE", () => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS guard_events(seq TEXT PRIMARY KEY, body BLOB NOT NULL) STRICT;
          CREATE TABLE IF NOT EXISTS guard_head(id INTEGER PRIMARY KEY CHECK(id=1), n TEXT NOT NULL, hash TEXT NOT NULL) STRICT;
        `);
        this.db.prepare("INSERT OR IGNORE INTO guard_head VALUES (1, '0', ?)").run(GUARD_LOG_GENESIS.hash);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(begin: string, work: () => T): T {
    this.db.exec(begin);
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* SQLite may already have rolled back. */ }
      throw error;
    }
  }

  private head(): GuardLogHead {
    const row = this.db.prepare("SELECT n, hash FROM guard_head WHERE id=1").get();
    if (!row || typeof row.n !== "string" || !/^(0|[1-9][0-9]*)$/.test(row.n)) throw new Error("Invalid guard log head");
    return readGuardLogHead({ count: BigInt(row.n), hash: row.hash as string });
  }

  append(event: GuardEvent, previous: GuardLogHead): GuardLogHead {
    const expected = readGuardLogHead(previous);
    const snapshot = snapshotGuardEvent(event);
    return this.transaction("BEGIN IMMEDIATE", () => {
      const current = this.head();
      if (!sameGuardLogHead(current, expected)) throw new Error("Stale guard log head");
      const next = nextGuardLogHead(current, snapshot);
      this.db.prepare("INSERT INTO guard_events VALUES (?, ?)").run(snapshot.seq.toString(), serialize(snapshot));
      this.db.prepare("UPDATE guard_head SET n=?, hash=? WHERE id=1").run(next.count.toString(), next.hash);
      return next;
    });
  }

  history(): GuardHistory {
    return this.transaction("BEGIN", () => {
      const head = this.head();
      let computed = GUARD_LOG_GENESIS;
      const events = this.db.prepare("SELECT seq, body FROM guard_events ORDER BY length(seq), seq").all().map(row => {
        if (row.seq !== computed.count.toString() || !(row.body instanceof Uint8Array)) throw new Error("Invalid guard log row");
        const event = snapshotGuardEvent(deserialize(row.body) as GuardEvent);
        computed = nextGuardLogHead(computed, event);
        return event;
      });
      if (!sameGuardLogHead(computed, head)) throw new Error("Guard history differs from recorded head");
      return { events, head };
    });
  }

  restore(config: Omit<GuardConfig, "history" | "onEvent">): MandateGuard {
    return new MandateGuard({ ...config, history: this.history(), onEvent: this.append.bind(this) });
  }

  close(): void { this.db.close(); }
}
