import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { OperationJournal } from "../../../src/operations.js";
import { meetPeer } from "./barrier.mjs";

const [dir, id, mode] = process.argv.slice(2) as [string, string, string];
const journal = new OperationJournal(join(dir, "state.sqlite"));
const before = journal.get(id)!;
if (mode === "race") await meetPeer();
const reservation = journal.reserve(id, "a".repeat(64));
if (reservation) {
  if (mode === "reserved") process.exit(80);
  appendFileSync(join(dir, "budget"), reservation.id + "\n");
  if (mode === "budget") process.exit(80);
}
const attempt = reservation && journal.begin(id, "a".repeat(64), "c".repeat(64));
if (attempt) {
  if (mode === "claimed") process.exit(81);
  for (const name of ["calls", "effects"]) {
    appendFileSync(join(dir, name), attempt.id + "\n");
    if (mode === name) process.exit(82);
  }
  journal.acknowledge(id, "accepted");
}
journal.close();
console.log(JSON.stringify({ pid: process.pid, prior: before.status, won: !!attempt }));
