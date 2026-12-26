// Usage, inside a repository: node check-diff.mjs <base> <commit>, with the full ID of the commit or merge result that is
// about to land. For the main branch as <base>, `git rev-parse refs/heads/main` prints it.
// Without <commit> it checks the work tree. Run `git add -N .` at the top of the repository first, or new files stay out,
// and stop if that fails.
import { execFileSync } from "node:child_process";
import { RestrictionCheck } from "@fluxpointstudios/orynq-sdk-conduct/finder";
import { agentDid, demoHost } from "./host.mjs";

const sample = `diff --git a/src/send.ts b/src/send.ts
index 1111111..2222222 100644
--- a/src/send.ts
+++ b/src/send.ts
@@ -1,4 +1,5 @@
 export function send(items: Item[]) {
+  if (sentToday >= 5) return "later";
   const ready = items.filter(item => item.ready);
   return post(ready);
 }
`;
const options = ["-U1000000", "--no-renames", "--no-relative", "--ignore-submodules=none", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];

/** The diff of each file on its own, so that a large change stays within the bound for one diff. */
function diffs(...versions) {
  // A tag can have the name of a branch, and git then takes the tag.
  if (versions.length > 2 || !versions.every(version => /^(?:[\da-f]{40}|[\da-f]{64})$/.test(version))) throw new Error("name one or two versions, each by its full ID");
  const all = execFileSync("git", ["--no-replace-objects", "diff", ...options, ...versions, "--"], { encoding: "utf8", maxBuffer: 2 ** 28 });
  // Git puts a mark before each line of a text, so only the header of a file starts a line like this. Asked for the diff of
  // one file, git can leave out a part of a damaged tree.
  return all.split(/(?<=\n)(?=diff --git )/);
}

const { policy, rulings } = demoHost();
const check = new RestrictionCheck({ policy, rulings, onEvent: () => {} }); // Persist the event in production.
const subject = { action: "merge", target: "main", lane: "code" };
const versions = process.argv.slice(2);
const statuses = new Set();
for (const diff of versions.length ? diffs(...versions) : [sample]) {
  const { status, findings, unchecked } = await check.diff(diff, { subject, authorDid: agentDid });
  for (const { place, effect, statement, decision } of findings) {
    console.log(`${place.path}:${place.line} ${effect} | ${statement.trim()} | ${decision.binding ? "binding" : decision.reason}`);
  }
  for (const { place, reason } of unchecked) console.log(`${place.path ?? "?"}:${place.line ?? "-"} not checked | ${reason}`);
  statuses.add(status);
}
console.log(["unsourced", "not-checked"].find(status => statuses.has(status)) ?? "clear");
