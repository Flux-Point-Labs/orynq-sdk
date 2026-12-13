import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifyFinalizedTransaction, type MidnightSource } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import type { AnchorKey, ChainView, Journal } from "@fluxpointstudios/orynq-sdk-anchors-midnight/journal";
import { broadcast, validateOnNode } from "../src/broadcast.js";
import { ConductRefusal, failJob, summarize, type ConductProof, type ConductStatus } from "../src/conduct-job.js";
import { ensurePrivateDir } from "../src/keys.js";
import { assertChainIdentity } from "../src/preflight.js";
import { recoverJournalledReceipt } from "../src/receipt-recovery.js";
import { finalTransaction } from "../src/submission.js";

export interface ConductControllerOptions {
  directory: string;
  source: MidnightSource;
  chain: ChainView;
  journal: Journal;
  session: { ready(): Promise<{ chainTime: number }> };
  checkpoints: Parameters<typeof verifyFinalizedTransaction>[1]["checkpoints"];
  clock?: () => number;
  /** Resolve the immutable approved job digest to its replay inputs and prepare final bytes. */
  prove(id: string): Promise<ConductProof>;
  /** Independently check plan, action, outcome, payer, fee, network and expiry before each send. */
  authorize(job: Readonly<ConductStatus>, bytes: Uint8Array): Promise<void>;
}

const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function key(id: string): AnchorKey {
  if (!hash(id)) throw new TypeError("Expected an approved conduct job digest");
  return { network: "preprod", author: "conduct-v2", registry: "conduct-job", commitment: id, attribute: "00".repeat(32), kind: 17 };
}
type Stored = ConductStatus & { waits?: number; dispatched?: boolean; recoveryOnly?: boolean; bytes?: string; ttl?: number; payer?: string };
function statusOf(row: Stored): ConductStatus {
  const { waits: _waits, bytes: _bytes, ttl: _ttl, payer: _payer, dispatched: _sent, recoveryOnly: _recover, ...status } = row;
  return status;
}

/** Opt-in controller for runStandingLoops. The standing session owns readiness and the caller owns the journal. */
export function openConductController(options: ConductControllerOptions) {
  const { directory, source, session, chain, journal, prove, authorize, clock = Date.now } = options;
  const checkpoints = structuredClone(options.checkpoints);
  if (chain.network !== "preprod" || !chain.confirm || !checkpoints.length) throw new Error("Expected preprod confirmations and pinned finality checkpoints");
  ensurePrivateDir(directory);
  const db = new DatabaseSync(join(directory, "conduct.sqlite"));
  // Hold the process gate across awaited calls, independently of the committed job transitions.
  const gate = new DatabaseSync(join(directory, "turn.sqlite"));
  db.exec(`PRAGMA synchronous=EXTRA; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT`);
  const save = (row: Stored) => db.prepare("UPDATE jobs SET body=? WHERE id=?").run(JSON.stringify(row), row.id);
  const read = (id: string): Stored | undefined => {
    const row = db.prepare("SELECT body FROM jobs WHERE id=?").get(id);
    if (row) return JSON.parse(String(row.body)) as Stored;
  };

  async function processJob(job: Stored, chainTime: number) {
    const slot = key(job.id);
    const exhausted = job.attempts >= 6;
    job.reason = "node-identity";
    await assertChainIdentity(source, "preprod");
    if (!job.bytes) {
      job.reason = "proof";
      if (exhausted) throw new Error("Interrupted retry budget exhausted");
      if (journal.history(slot).length) throw new ConductRefusal("Job state missing for existing journal slot");
      // Reserve a proof attempt before invoking the prover. A prepared result carries
      // its first send across restarts, even if this was the final proof attempt.
      job.attempts++;
      job.state = "proving";
      save(job);
      const proof = await prove(job.id);
      job.outcome = summarize(proof.outcome);
      if (!("bytes" in proof) || (job.outcome.kind !== "proved" && job.outcome.kind !== "deny")) throw new ConductRefusal("No provable step");
      const bytes = Uint8Array.from(proof.bytes);
      if (!hash(proof.txHash) || finalTransaction(bytes).transactionHash() !== proof.txHash) throw new ConductRefusal("Invalid prepared hash");
      job.txHash = proof.txHash;
      job.bytes = Buffer.from(bytes).toString("hex");
      job.ttl = proof.ttl.getTime();
      if (proof.payer !== undefined) job.payer = proof.payer;
      job.state = "proven";
      save(job);
    }
    job.reason = "journal";
    const bytes = Buffer.from(job.bytes, "hex");
    const txHash = job.txHash;
    if (!hash(txHash) || finalTransaction(bytes).transactionHash() !== txHash) throw new ConductRefusal("Invalid saved hash");
    await journal.reconcile(chain);
    const held = journal.live(slot);
    if (held && (held.txHash !== txHash || !bytes.equals(held.bytes))) throw new ConductRefusal("Journal differs from job");
    if (!held && journal.history(slot).length) throw new ConductRefusal("Attempt retired");
    // Once a send may have left, exhaustion or expiry stops writes only. Keep
    // recovering until the journal retires the attempt or finality authenticates it.
    if (!held && job.dispatched) throw new ConductRefusal("Missing dispatched journal row");
    const readOnly = job.dispatched && (job.recoveryOnly || exhausted || !(job.ttl! > chainTime));
    if (!readOnly && (!held || (held.state === "pending" && !held.broadcasts))) {
      const ttl = new Date(job.ttl!);
      const check = async () => {
        job.reason = "authorization";
        const point = await session.ready();
        if (!(ttl.getTime() > point.chainTime)) throw new ConductRefusal("Expired transaction");
        await authorize(structuredClone(statusOf(job)), Uint8Array.from(bytes));
      };
      await check();
      job.state = "submitting";
      save(job);
      job.reason = "journal";
      await journal.submitOnce(slot, {
        chain, txHash,
        prepare: async () => ({ bytes, ttl, ...(job.payer === undefined ? {} : { payer: job.payer }) }),
        broadcast: async exact => {
          if (!bytes.equals(exact)) throw new ConductRefusal("Unexpected journal bytes");
          job.reason = "node-identity";
          await assertChainIdentity(source, "preprod");
          job.reason = "validation";
          const validity = await validateOnNode(source, exact);
          if (!validity.valid) {
            if (validity.refusal === "invalid") throw new ConductRefusal("Node refused transaction");
            throw new Error("Node validity unavailable");
          }
          await check();
          // A resend consumes budget only once all prerequisites passed.
          job.reason = "broadcast";
          if (job.dispatched) job.attempts++;
          job.dispatched = true;
          save(job);
          await broadcast(source, exact);
        },
      });
    }
    job.reason = "receipt";
    const receipt = await recoverJournalledReceipt({ journal, key: slot, chain, expectedBytes: bytes,
      verify: h => verifyFinalizedTransaction(h, { source, checkpoints }) });
    if (receipt.txHash !== txHash || !hash(receipt.block.hash) || !Number.isSafeInteger(receipt.block.height) || receipt.block.height < 1) {
      throw new ConductRefusal("Unexpected finalized receipt");
    }
    job.receipt = receipt;
    job.state = "verified";
    delete job.reason;
    delete job.waits;
  }

  // The service supervises exceptions. Classified job outcomes, including outstanding
  // receipts, are normal turns and must not trigger a service restart.
  let consecutiveErrors = 0;
  async function runTurn() {
    gate.exec("BEGIN IMMEDIATE");
    try {
      const due = db.prepare(`SELECT id FROM jobs WHERE json_extract(body,'$.state') NOT IN ('verified','failed-terminal')
        AND json_extract(body,'$.nextAttempt') <= ? ORDER BY json_extract(body,'$.nextAttempt'), rowid LIMIT 1`).get(clock());
      if (!due) return { state: "idle" as const };
      const job = read(String(due.id))!;
      const { chainTime } = await session.ready();
      const priorDispatch = job.dispatched;
      try { await processJob(job, chainTime); }
      catch (error) {
        if (error instanceof Error && /restart required/.test(error.message)) throw error;
        // Holds back off on their own clock. They cannot spend the proof/send budget.
        job.waits = (job.waits ?? 0) + 1;
        failJob(job, error, clock(), job.dispatched === true, job.waits);
        // A later send refusal says nothing about an earlier ambiguous delivery.
        if (priorDispatch && job.state === "failed-terminal" && journal.live(key(job.id))) {
          job.recoveryOnly = true;
          delete job.failure;
          job.state = "failed-retriable";
          job.nextAttempt = clock() + 8000;
        }
      }
      save(job);
      return statusOf(job);
    } finally { gate.exec("ROLLBACK"); }
  }

  return {
    key,
    enqueue(id: string) {
      key(id);
      const row: Stored = { id, state: "pending", attempts: 0, nextAttempt: clock() };
      return db.prepare("INSERT OR IGNORE INTO jobs VALUES (?, ?)").run(id, JSON.stringify(row)).changes === 1;
    },
    /** Operator retry for exhausted proving only. Never reopen refusals or prepared work. */
    retryExhausted(id: string) {
      const slot = key(id);
      gate.exec("BEGIN IMMEDIATE");
      try {
        const row = read(id);
        if (!row || row.state !== "failed-terminal" || row.failure !== "attempts-exhausted" ||
            row.dispatched || row.bytes || row.txHash || row.outcome || row.receipt || journal.history(slot).length) return false;
        save({ id, state: "pending", attempts: 0, nextAttempt: clock() });
        return true;
      } finally { gate.exec("ROLLBACK"); }
    },
    status(id: string) { const row = read(id); return row && statusOf(row); },
    async turn() {
      try {
        const result = await runTurn();
        consecutiveErrors = 0;
        return result;
      } catch (error) {
        // Session warmup can take the full restore margin. It consumes no job or supervisor budget.
        if (error instanceof Error && /^Standing warmup\b/.test(error.message)) consecutiveErrors = 0;
        else if (++consecutiveErrors >= 3) throw new Error("Conduct controller restart required", { cause: error });
        throw error;
      }
    },
    close() { gate.close(); db.close(); },
  };
}
