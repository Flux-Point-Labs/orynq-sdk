// The PoAC rehearsal's approval and exclusion: the approved intent it reads and the identity it records that intent
// under, the one-run lock of its state directory, and the record that binds one approved intent to one mandate.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { readPrivateFile, writePrivateFile } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import type { AnchorKey } from "@fluxpointstudios/orynq-sdk-anchors-midnight/journal";
import { readJsonFile } from "../src/json-file.js";
import { formatDust, parseDust } from "../src/preflight.js";

export const PREPROD_GENESIS = "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b";

/** The transactions an approved intent may name, by the replay height the run reaches. */
export const REHEARSAL_PLANS = [
  ["conduct-replay-v1 deploy", "conduct-replay-v1 st_pa"],
  ["conduct-replay-v1 deploy", "conduct-replay-v1 st_pa", "conduct-replay-v1 h1 deploy", "conduct-replay-v1 h1 st_pa", "conduct-replay-v1 h1 st_pd4"],
] as const;

export interface RehearsalIntent {
  readonly expiresAt: string;
  readonly genesis: string;
  readonly maxFeeDustPerTransaction: string;
  readonly network: "preprod";
  readonly payer: string;
  readonly transactions: readonly string[];
  /** The sha256 of each replay circuit's verifier key the deploys write on chain. */
  readonly verifierKeys: Readonly<Record<string, string>>;
}

/** An approved intent with every value in one spelling, its identity (the sha256 of that form), its cap in SPECK and its expiry. */
export interface ApprovedIntent {
  readonly intent: RehearsalIntent;
  readonly identity: string;
  readonly cap: bigint;
  readonly expiresAt: number;
  /** The replay height its transactions take the run to. */
  readonly height: number;
}

const FIELDS = ["expiresAt", "genesis", "maxFeeDustPerTransaction", "network", "payer", "transactions", "verifierKeys"];
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const SHA256 = /^[0-9a-fA-F]{64}$/;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`${name} is not a string`);
  return value;
}

// The instant an ISO 8601 time with a timezone names; a time with none, or on no calendar day, is refused.
function instant(value: string, name: string): number {
  const zone = ISO_8601.exec(value);
  const at = Date.parse(value);
  const offset = zone?.[1] === undefined ? 0 : (zone[1] === "-" ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3])) * 60_000;
  if (!zone || !Number.isFinite(at) || new Date(at + offset).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new Error(`${name} is not an ISO 8601 time with a timezone`);
  }
  return at;
}

/**
 * Reads an approved intent, refusing one that names other fields, another network or genesis, other transactions than
 * one of `REHEARSAL_PLANS`, any scalar that is not a string, or an expiry that has passed or names no timezone. Its
 * identity covers its values, not their spelling: the cap as DUST, the expiry as an instant, hex in lower case.
 */
export function readIntent(file: string, now = Date.now()): ApprovedIntent {
  const read = readJsonFile(file);
  if (typeof read !== "object" || read === null || Array.isArray(read)) throw new Error("the intent is not a JSON object");
  const fields = read as Record<string, unknown>;
  if (Object.keys(fields).sort().join() !== FIELDS.join()) throw new Error("the intent names other fields than the approved ones");
  const genesis = text(fields.genesis, "genesis").toLowerCase();
  if (text(fields.network, "network") !== "preprod" || genesis !== PREPROD_GENESIS) throw new Error("the intent does not target Midnight preprod");
  const payer = text(fields.payer, "payer").toLowerCase();
  const cap = parseDust(text(fields.maxFeeDustPerTransaction, "maxFeeDustPerTransaction"));
  if (cap === null || cap <= 0n) throw new Error("maxFeeDustPerTransaction is not a positive DUST amount");
  const height = REHEARSAL_PLANS.findIndex(plan => JSON.stringify(plan) === JSON.stringify(fields.transactions));
  if (height < 0) throw new Error("the intent names other transactions");
  const keys = fields.verifierKeys;
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) throw new Error("verifierKeys is not an object");
  const verifierKeys = Object.fromEntries(Object.entries(keys).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, digest]) => {
    if (typeof digest !== "string" || !SHA256.test(digest)) throw new Error(`verifierKeys.${name} is not a sha256`);
    return [name, digest.toLowerCase()];
  }));
  const expiresAt = instant(text(fields.expiresAt, "expiresAt"), "expiresAt");
  if (!(expiresAt > now)) throw new Error("the intent has expired");
  const intent: RehearsalIntent = {
    expiresAt: new Date(expiresAt).toISOString(), genesis, maxFeeDustPerTransaction: formatDust(cap), network: "preprod", payer,
    transactions: REHEARSAL_PLANS[height]!, verifierKeys,
  };
  return { intent, identity: sha256(JSON.stringify(intent)), cap, expiresAt, height };
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Writes `text` to a new private file under a random name in `dir` and links it to `name`; false if `name` exists. The
// random name is removed and the directory synced whatever happens, so only a killed process leaves a file behind,
// and no later process can meet it under its own name.
function linkNew(dir: string, name: string, text: string): boolean {
  const temp = join(dir, `.${name}.${randomBytes(8).toString("hex")}`);
  writePrivateFile(temp, text);
  try {
    linkSync(temp, join(dir, name));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temp, { force: true });
    syncDirectory(dir);
  }
}

const LOCK = "run.lock";
const PID_LINE = /^([1-9]\d{0,9})\n$/;
const SIGNALS = ["SIGINT", "SIGTERM"] as const;

interface Holder { readonly pid: number; readonly text: string; readonly dev: number; readonly ino: number }

// The lock file's holder, or undefined when there is no lock file; a file that names no pid is refused.
function holderOf(file: string): Holder | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const { dev, ino } = fstatSync(fd);
    const text = readFileSync(fd, "utf8");
    const pid = Number(PID_LINE.exec(text)?.[1]);
    if (!(pid <= 0x7fffffff)) throw new Error(`${file} names no process; remove it once no rehearsal runs`);
    return { pid, text, dev, ino };
  } finally {
    closeSync(fd);
  }
}

// Only ESRCH says the holder is gone; any other probe failure (EPERM for another user's process) refuses.
function alive(pid: number, file: string): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    throw new Error(`cannot tell whether pid ${pid}, which holds ${file}, is alive (${code ?? message})`);
  }
}

// Only reapers can remove a stale lock. Serialize their compare-and-unlink on a stable
// inode. A normal acquisition uses an exclusive link and a live owner cannot be reaped.
// Never unlink the SQLite file, even when the last reaper exits.
function reap(dir: string, file: string, stale: Holder): void {
  const gate = new DatabaseSync(join(dir, "reap.sqlite"));
  try {
    gate.exec("BEGIN IMMEDIATE");
    const current = holderOf(file);
    if (!current) return;
    if (current.dev !== stale.dev || current.ino !== stale.ino || current.text !== stale.text) {
      throw new Error(`another rehearsal run took over the stale lock ${file} at the same time`);
    }
    unlinkSync(file);
    syncDirectory(dir);
  } finally {
    gate.close();
  }
}

// The release of the lock this process linked at `file`: it removes the lock only while the lock is still that file
// naming this process, and it runs on SIGINT and SIGTERM before the signal stops the process.
function holding(file: string): () => void {
  const { dev, ino } = statSync(file);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const signal of SIGNALS) process.off(signal, stop);
    const held = statSync(file, { throwIfNoEntry: false });
    if (held?.dev === dev && held.ino === ino && readFileSync(file, "utf8") === `${process.pid}\n`) {
      unlinkSync(file);
      syncDirectory(dirname(file));
    }
  };
  const stop = (signal: NodeJS.Signals) => {
    release();
    process.kill(process.pid, signal);
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  return release;
}

/**
 * Takes the one-run lock of `dir`: a file naming this process, linked into place whole. A lock whose holder is gone
 * (ESRCH) is taken over; one whose holder lives, cannot be probed, or that names no process is refused. Returns the
 * release, which also runs on SIGINT and SIGTERM.
 */
export function runLock(dir: string): () => void {
  const file = join(dir, LOCK);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (linkNew(dir, LOCK, String(process.pid))) return holding(file);
    const holder = holderOf(file);
    if (holder === undefined) continue;
    if (alive(holder.pid, file)) throw new Error(`another rehearsal run (pid ${holder.pid}) holds ${file}`);
    reap(dir, file, holder);
  }
  throw new Error(`${file} could not be taken`);
}

/**
 * Records `text` at `file` once: written whole under a random name, linked into place and the directory synced, so a
 * crash never leaves a partial record. Returns whether `file` holds `text`; false when it already held other text.
 */
export function recordOnce(file: string, text: string): boolean {
  linkNew(dirname(file), basename(file), text);
  return readPrivateFile(file) === text;
}

/** Records, once, that the approved intent whose binding file is `file` covers `binding`; another binding is refused. */
export function bindIntent(file: string, binding: string): void {
  if (!recordOnce(file, binding)) throw new Error(`the approved intent already covers another mandate (${file}); a new rehearsal needs a new approved intent`);
}

export const FILES = ["deploy", "step", "deploy-h1", "step-h1-pa", "step-h1-pd4"] as const;

// Keep the original approval on disk. A new approval may extend expiry only, and
// has to bind to the very same guarded run in the state directory.
export function recordRun(dir: string, approved: ApprovedIntent): void {
  const file = join(dir, "approved.json");
  if (recordOnce(file, JSON.stringify(approved.intent))) return;
  const original = readIntent(file, -Infinity);
  if (approved.expiresAt <= original.expiresAt ||
      JSON.stringify({ ...original.intent, expiresAt: approved.intent.expiresAt }) !== JSON.stringify(approved.intent)) {
    throw new Error("this output directory belongs to another intent");
  }
}

const runFile = (dir: string, state: string) => join(state, `run-${sha256(dir)}.json`);
const binding = (dir: string, original: ApprovedIntent, guarded: string) =>
  JSON.stringify({ dir, identity: original.identity, guarded: sha256(guarded) });
const approvalFile = (state: string, identity: string) => join(state, `intent-${identity}.json`);

// Earlier versions accepted height 0 only. Their binding stores neither the original
// approval nor its expiry, so it cannot be compared under the new normalization.
function requireCurrentBindings(state: string): void {
  for (const name of readdirSync(state)) {
    if (!/^intent-[a-f0-9]{64}\.json$/.test(name)) continue;
    const text = readPrivateFile(join(state, name));
    const saved = JSON.parse(text);
    if (typeof saved?.dir !== "string" || !SHA256.test(saved.identity) || !SHA256.test(saved.guarded) ||
        readPrivateFile(runFile(saved.dir, state)) !== text) {
      throw new Error(`legacy or inconsistent binding ${name}; height 0 requires retirement of earlier approvals`);
    }
  }
}

/** Each approval covers only one run. Each run keeps its original plan and openings. */
export function bindRun(dir: string, state: string, approved: ApprovedIntent, guarded: string): void {
  if (approved.height === 0) requireCurrentBindings(state);
  recordRun(dir, approved);
  const original = readIntent(join(dir, "approved.json"), -Infinity);
  const expected = binding(dir, original, guarded);
  if (!recordOnce(runFile(dir, state), expected)) throw new Error("the saved plan or guarded run differs from its binding");
  bindIntent(approvalFile(state, original.identity), expected);
  if (approved.identity !== original.identity) bindIntent(approvalFile(state, approved.identity), expected);
}

/** Historical reads check both bindings without extending the approval or writing any files. */
export function recoveryPlan(dir: string, state: string, guarded: string): ApprovedIntent {
  const original = readIntent(join(dir, "approved.json"), -Infinity);
  const expected = binding(dir, original, guarded);
  if (readPrivateFile(runFile(dir, state)) !== expected || readPrivateFile(approvalFile(state, original.identity)) !== expected) {
    throw new Error("the saved plan or guarded run differs from its binding");
  }
  return original;
}

export function recoveryNames({ intent }: ApprovedIntent): readonly string[] {
  return FILES.slice(0, intent.transactions.length);
}

/** Check the saved openings before the first deploy, including every planned step. */
export function checkSteps({ intent }: ApprovedIntent, circuits: readonly string[]): void {
  const steps = intent.transactions.filter(name => !name.endsWith(" deploy"));
  if (circuits.length !== 3 || steps.some((step, i) => step.split(" ").at(-1) !== circuits[i])) {
    throw new Error("the saved circuits differ from the approved steps");
  }
}

/** Both submission and recovery derive the same key from the guarded run. */
export function journalKey(index: number, address: string | undefined, mandate: string, roots: readonly string[]): AnchorKey {
  const deploying = index === 0 || index === 2;
  // A deployment's random address belongs to its exact journalled bytes. Look
  // up that deployment by the mandate and height even before an address exists.
  // Neither a deploy nor a step targets an anchor registry. Keep their journal
  // slots outside that namespace so only exact transactions settle them.
  const registry = deploying ? `conduct-deploy:h${index === 0 ? 0 : 1}` : address && `conduct-step:${address}`;
  const target = roots[[0, 0, 2, 1, 2][index]!];
  if (!registry || !target || !mandate) throw new Error("missing deployment or target for planned transaction");
  return {
    network: "preprod", registry, author: "conduct-replay-v1", kind: deploying ? 16 : 17,
    commitment: deploying ? mandate : target, attribute: deploying ? target : mandate,
  };
}

/** Only a free journal slot can start a new deployment without its original files. */
export function deploymentRecord(file: string, live: boolean): { address: string; stateHex: string } | undefined {
  if (existsSync(file)) {
    const { address, stateHex } = JSON.parse(readPrivateFile(file));
    if (typeof address !== "string" || !address || typeof stateHex !== "string") throw new Error(`invalid deployment in ${file}`);
    return { address, stateHex };
  }
  if (live) throw new Error(`the journal holds this deployment; restore ${file} and its transaction files before resuming`);
  return undefined;
}

/** Sidecars are checked against the expected slot. Never follow a path supplied by a sidecar. */
export function savedBytes(dir: string, name: string, key: AnchorKey): Uint8Array {
  const transactionFile = join(dir, `${name}.tx`);
  const saved = readPrivateFile(join(dir, `${name}-intent.json`));
  if (saved !== JSON.stringify({ key, transactionFile })) throw new Error(`${name} has inconsistent recovery metadata`);
  const encoded = readPrivateFile(transactionFile);
  if (!/^(?:[a-f0-9]{2})+$/.test(encoded)) throw new Error(`${name} has invalid transaction bytes`);
  return new Uint8Array(Buffer.from(encoded, "hex"));
}

export function checkResumed(dir: string, name: string, key: AnchorKey, bytes: Uint8Array): void {
  if (!Buffer.from(bytes).equals(savedBytes(dir, name, key))) throw new Error(`${name} differs from the journal`);
}

export function recordRecovered(hashes: Set<string>, txHash: string): void {
  if (hashes.has(txHash)) throw new Error("duplicate transaction in recovery");
  hashes.add(txHash);
}
