import { cpus, loadavg } from "node:os";
import { fileURLToPath } from "node:url";
import { MAX_CHECKED_CHARS, RestrictionCheck, type CheckedAdapter } from "../../src/finder.js";
import { statementDigest, type PrincipalRuling } from "../../src/index.js";

/** Lines that a hostile input repeats, or one line that is as long as the input. */
interface Hostile {
  readonly path: string;
  readonly unit: string | ((size: number) => string);
  /** What a diff has between two of them: an unchanged line, or the start of another hunk or file. With "nothing" they are the diff's own rows. */
  readonly between?: { readonly kept: string } | "hunk" | "file" | "nothing";
}

const line = (unit: string, length = 4_000) => `${unit.repeat(Math.ceil(length / unit.length))}\n`;
const brackets = (size: number) => " ".repeat(size / 2) + "()".repeat(size / 4);

export const HOSTILE: Readonly<Record<string, Hostile>> = {
  "blanks, then brackets, in one endless line": { path: "a.sh", unit: brackets },
  "blanks, then brackets": { path: "a.ts", unit: `${brackets(4_096)}\n` },
  "every second line": { path: "a.ts", unit: "const total = add(first, second);\n", between: { kept: "const other = sub(first, second);" } },
  "every second line, of one character": { path: "a.ts", unit: "b\n", between: { kept: "a" } },
  "every second line, of no character": { path: "a.md", unit: "\n", between: { kept: "" } },
  "every second line, with a finding": { path: "a.md", unit: "on hold\n", between: { kept: "" } },
  "one line in each hunk": { path: "a.ts", unit: "b\n", between: "hunk" },
  "one finding in each hunk": { path: "a.ts", unit: "sleep(9e9);\n", between: "hunk" },
  "one line in each file": { path: "a.ts", unit: "b\n", between: "file" },
  "one finding in each file": { path: "a.md", unit: "on hold\n", between: "file" },
  "empty lines": { path: "a.md", unit: "\n" },
  "empty comments": { path: "a.ts", unit: "//\n" },
  "empty lines that end in CRLF": { path: "a.md", unit: "\r\n" },
  "the same wait again and again": { path: "a.sh", unit: "sleep 9000\n" },
  "a wrapped comment full of findings": { path: "a.ts", unit: "// never send this or that and then,\n" },
  "a wrapped paragraph full of findings": { path: "a.md", unit: "never send this or that and then,\n" },
  "rows of a commit message that start like a note on a binary file": { path: "a.ts", unit: `Binary files a${" and".repeat(5_000)}\n`, between: "nothing" },
  "lines full of findings": { path: "a.sh", unit: line("sleep 9000 ", 3_300) },
  "a finding on each long line": { path: "a.md", unit: line("on hold ") },
  "quotes in a cited paragraph": { path: "a.md", unit: line('p0"on hold" ') },
  "quotes that cite nothing": { path: "a.md", unit: line('"a"') },
  "half quotes, half findings": { path: "a.md", unit: line('p0"on hold" on hold ') },
  // The slowest units a search over repeated pattern words found.
  ...Object.fromEntries(["plan: banned: ", "max a ", "no max a ", "max 1 ", "untouched.", "banned ", "no banned ", "do not ", "wait for ", "a 1 ", "sleep(1*", "sent_today", "until until ", "till}no`", "-5", "max-max-", "-nightly-a-capc", "latodayttoday_todaytoday >"]
    .flatMap(unit => ["a.ts", "a.md"].flatMap((path): [string, Hostile][] => [
      [`endless ${JSON.stringify(unit)} in ${path}`, { path, unit: line(unit) }],
      [`${JSON.stringify(unit)} in many files like ${path}`, { path, unit: line(unit, 480), between: "file" }],
    ]))),
};

/** What the others are compared with. */
export const ORDINARY: Hostile = { path: "a.ts", unit: "const total = add(first, second);\n" };

/** An input of about that size: a diff, or its text as a message or a command. */
export function hostile({ path, unit, between }: Hostile, adapter: CheckedAdapter, size: number): string {
  const text = typeof unit === "string" ? unit : `${unit(adapter === "diff" ? size - 100 : size)}\n`;
  if (adapter !== "diff" || between === "nothing") return text.repeat(Math.ceil(size / text.length)).slice(0, size);
  const rows = text.replace(/\n$/, "").split("\n");
  const added = rows.map(row => `+${row}\n`).join("");
  const pieces: string[] = [];
  let left = size - 100;
  for (let at = 1; ; at += 1) {
    const piece = between === "file" ? `--- /dev/null\n+++ b/${at}${path}\n@@ -0,0 +1,${rows.length} @@\n${added}`
      : between === "hunk" ? `@@ -${at},0 +${at * (rows.length + 1)},${rows.length} @@\n${added}` : between ? ` ${between.kept}\n${added}` : added;
    left -= piece.length;
    if (left < 0 && at > 1) break;
    pieces.push(piece);
  }
  if (between === "file") return pieces.join("");
  const [old, now] = [typeof between === "object" ? pieces.length : 0, pieces.length * (rows.length + (typeof between === "object" ? 1 : 0))];
  return `--- a/${path}\n+++ b/${path}\n${between === "hunk" ? "" : `@@ -${old ? 1 : 0},${old} +1,${now} @@\n`}${pieces.join("")}`;
}

const scope = [{ action: "a", target: "b", lane: "c" }];

/** A check with that many rulings, whose words all differ. */
export function checkerWith(rulings: number): RestrictionCheck {
  const log = Array.from({ length: rulings }, (_, at): PrincipalRuling => ({ kind: "grant", statementId: `p${at}`,
    wordsDigest: statementDigest(at ? `on hold ${at}` : "on hold"), restrictionId: `r${at}`, effect: "hold", scope, notAfter: 1n }));
  return new RestrictionCheck({ rulings: { read: () => log, currentHead: () => "" }, onEvent: () => {},
    policy: { evaluateRestrictions: async claims => claims.map(() => ({ binding: false, reason: "RESTRICTION_UNSOURCED" })) } });
}

export const context = { subject: scope[0]!, authorDid: "did:key:zcost" };

/** CPU seconds a call takes, the least of several runs. */
export async function seconds(run: () => unknown, rounds: number): Promise<number> {
  let least = Infinity;
  for (let round = 0; round < rounds; round += 1) {
    const before = process.cpuUsage();
    await run();
    const { user, system } = process.cpuUsage(before);
    least = Math.min(least, (user + system) / 1e6);
  }
  return least;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const load = () => `load ${loadavg()[0]!.toFixed(0)} on ${cpus().length} cores`;
  const first = await seconds(() => checkerWith(0).message("Do not publish it before Monday.", context), 1);
  console.log(`first check in the process, of a short message: ${first.toFixed(2)} s CPU (${load()})`);
  for (const adapter of ["diff", "message", "command"] as const) {
    const taken: [number, string][] = [];
    for (const rulings of [0, 5_000]) for (const [name, shape] of Object.entries(HOSTILE)) {
      const text = hostile(shape, adapter, MAX_CHECKED_CHARS[adapter]);
      const check = checkerWith(rulings);
      if (text.length > MAX_CHECKED_CHARS[adapter]) throw new Error(`${name} is over the bound`);
      const runs = [await seconds(() => check[adapter](text, context), 1), await seconds(() => check[adapter](text, context), 1)];
      taken.push([Math.max(...runs), `${name}, ${rulings} rulings`]);
    }
    taken.sort(([one], [other]) => other - one);
    console.log(`${adapter}, ${MAX_CHECKED_CHARS[adapter]} characters, the slowest of ${taken.length} inputs, each by its slower run of two (${load()}):`);
    for (const [time, name] of taken.slice(0, 5)) console.log(`  ${time.toFixed(2)} s CPU  ${name}`);
  }
}
