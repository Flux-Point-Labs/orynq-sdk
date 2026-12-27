import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readDigest, readId } from "./restriction-model.js";
import { snapshotRecord } from "./snapshot.js";

/** A single logical effect. Revisions are editions of that effect, never a new opportunity to submit it. */
export interface OperationIntent {
  readonly tenant: string;
  readonly workflow: string;
  readonly obligation: string;
  readonly action: string;
  readonly revision: string;
  readonly requestRef: string;
  readonly approvalRef: string;
}

export type OperationStatus = "queued" | "reserved" | "superseded" | "attempting" | "unknown" | "accepted" | "observed";

export interface Operation extends OperationIntent {
  /** Stable provider correlation key. */
  readonly id: string;
  readonly status: OperationStatus;
  readonly guardRef: string | null;
  readonly evidenceRef: string | null;
}

const invalid = "invalid operation";
const fields = ["tenant", "workflow", "obligation", "action", "revision", "requestRef", "approvalRef"];

function id(value: unknown): string {
  const text = readId(value, invalid);
  if (text.includes("\0")) throw new TypeError(invalid);
  return text;
}

function intent(value: OperationIntent): OperationIntent {
  const r = snapshotRecord(value, fields, invalid);
  return { tenant: id(r.tenant), workflow: id(r.workflow), obligation: id(r.obligation), action: id(r.action),
    revision: id(r.revision), requestRef: readDigest(r.requestRef), approvalRef: readDigest(r.approvalRef) };
}

function scope(row: OperationIntent): string[] {
  return [row.tenant, row.workflow, row.obligation, row.action];
}

function operation(row: unknown): Operation {
  if (!row) throw new Error("missing operation");
  return Object.freeze(row as Operation);
}

const sameEffect = "tenant=? AND workflow=? AND obligation=? AND action=?";
const current = `${sameEffect} AND status!='superseded'`;

/**
 * Private local operation journal for Node 22.13+. Use an absolute path in a trusted, owner-only directory.
 * The host must validate authority and evidence. A claim is a storage transition, never permission to act.
 */
export class OperationJournal {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    if (!isAbsolute(path) || resolve(path) !== path) throw new TypeError("absolute journal path required");
    const folder = lstatSync(dirname(path));
    if (!folder.isDirectory() || (folder.mode & 0o022) !== 0 ||
        (process.getuid && folder.uid !== process.getuid())) throw new Error("private journal folder required");
    // SQLite owns all descriptors once the file exists. Closing a separate descriptor can drop process locks.
    try {
      closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid())) throw new Error("private journal file required");
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = DELETE;
        PRAGMA synchronous = EXTRA;
        CREATE TABLE IF NOT EXISTS conduct_operations_v1 (
          id TEXT PRIMARY KEY,
          tenant TEXT NOT NULL, workflow TEXT NOT NULL, obligation TEXT NOT NULL, action TEXT NOT NULL,
          revision TEXT NOT NULL, requestRef TEXT NOT NULL, approvalRef TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK(status IN ('queued','reserved','superseded','attempting','unknown','accepted','observed')),
          guardRef TEXT UNIQUE, evidenceRef TEXT UNIQUE,
          UNIQUE(tenant,workflow,obligation,action,revision)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS conduct_current_v1 ON conduct_operations_v1
          (tenant,workflow,obligation,action) WHERE status!='superseded';
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void { this.#db.close(); }

  get(operationId: string): Operation | null {
    const row = this.#db.prepare("SELECT * FROM conduct_operations_v1 WHERE id=?").get(id(operationId));
    return row ? operation(row) : null;
  }

  /** Includes interrupted submissions. None of these may be sent again. */
  pending(): readonly Operation[] {
    return Object.freeze(this.#db.prepare(`SELECT * FROM conduct_operations_v1
      WHERE status IN ('reserved','attempting','accepted','unknown') ORDER BY rowid`).all().map(operation));
  }

  private write(fn: () => Operation): Operation {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back. Preserve the original failure.
      }
      throw error;
    }
  }

  private insert(row: OperationIntent): Operation {
    return operation(this.#db.prepare(`INSERT INTO conduct_operations_v1
      (id,tenant,workflow,obligation,action,revision,requestRef,approvalRef,status)
      VALUES(?,?,?,?,?,?,?,?,'queued') RETURNING *`)
      .get(randomUUID(), ...scope(row), row.revision, row.requestRef, row.approvalRef));
  }

  /** An identical enqueue recovers the original row, including a terminal state. */
  enqueue(input: OperationIntent): Operation {
    const row = intent(input);
    return this.write(() => {
      const active = this.#db.prepare(`SELECT * FROM conduct_operations_v1 WHERE ${current}`).get(...scope(row));
      if (!active) return this.insert(row);
      const prior = active.revision === row.revision ? active : this.#db.prepare(
        `SELECT * FROM conduct_operations_v1 WHERE ${sameEffect} AND revision=?`
      ).get(...scope(row), row.revision);
      if (!prior || prior.approvalRef !== row.approvalRef || prior.requestRef !== row.requestRef) {
        throw new Error("operation already assigned");
      }
      return operation(prior);
    });
  }

  /** Replace only an unattempted request with a newly approved edition of the same work. */
  replace(previousId: string, input: OperationIntent): Operation {
    const row = intent(input);
    const previous = id(previousId);
    return this.write(() => {
      const update = this.#db.prepare(`UPDATE conduct_operations_v1 SET status='superseded'
        WHERE id=? AND status='queued' AND ${current}`).run(previous, ...scope(row));
      if (update.changes !== 1) throw new Error("no matching queued revision");
      return this.insert(row);
    });
  }

  /** Only the worker that wins this transition may ask the guard to consume budget. */
  reserve(operationId: string, requestRef: string): Operation | null {
    // Drain RETURNING through completion before reporting a committed transition.
    const row = this.#db.prepare(`UPDATE conduct_operations_v1 SET status='reserved'
      WHERE id=? AND requestRef=? AND status='queued' RETURNING *`)
      .all(id(operationId), readDigest(requestRef))[0];
    return row ? operation(row) : null;
  }

  /** Persist the unique, current guard event reference before making the one authorized attempt. */
  begin(operationId: string, requestRef: string, guardRef: string): Operation | null {
    // Drain RETURNING through completion before reporting a committed transition.
    const row = this.#db.prepare(`UPDATE conduct_operations_v1 SET status='attempting', guardRef=?
      WHERE id=? AND requestRef=? AND status='reserved' RETURNING *`)
      .all(readDigest(guardRef), id(operationId), readDigest(requestRef))[0];
    return row ? operation(row) : null;
  }

  acknowledge(operationId: string, outcome: "unknown" | "accepted"): boolean {
    if (outcome !== "unknown" && outcome !== "accepted") throw new TypeError(invalid);
    return this.#db.prepare(`UPDATE conduct_operations_v1 SET status=? WHERE id=? AND status='attempting'`)
      .run(outcome, id(operationId)).changes === 1;
  }

  /** For a trusted observer that already verified the exact operation and request at the provider. */
  observe(operationId: string, requestRef: string, evidenceRef: string): boolean {
    return this.#db.prepare(`UPDATE conduct_operations_v1 SET status='observed', evidenceRef=?
      WHERE id=? AND requestRef=? AND status IN ('attempting','unknown','accepted')`)
      .run(readDigest(evidenceRef), id(operationId), readDigest(requestRef)).changes === 1;
  }
}
