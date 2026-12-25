import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readDiff, type ParsedDiff } from "../src/finder-diff.js";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "conduct-diff-")); execFileSync("git", ["init", "-q", dir], { env }); });
afterAll(() => rmSync(dir, { recursive: true }));

const env = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b",
  GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b" };
const git = (args: string[], input = "") => {
  const run = spawnSync("git", ["-C", dir, ...args], { env, input, encoding: "utf8", maxBuffer: 1 << 26 });
  if (run.status !== 0 && run.status !== 1) throw new Error(run.stderr);
  return run.stdout;
};
const blob = (text: string) => git(["hash-object", "-w", "--stdin"], text).trim();
const tree = (files: Record<string, string>) => git(["mktree", "-z"], Object.entries(files)
  .map(([name, text]) => `100644 blob ${blob(text)}\t${name}\0`).join("")).trim();
const change = (before: Record<string, string>, after: Record<string, string>, ...args: string[]) =>
  git(["diff", ...args, tree(before), tree(after)]);

const looksLikeSyntax = ["+++ b/other.ts", "--- a/other.ts", "@@ -1,1 +1,9 @@", "diff --git a/x b/x", "\\ No newline at end of file",
  "Binary files a/x and b/x differ", "+", "-", "", " ", "++ b/x", "-- a/x", "-- ", "GIT binary patch", "\t", "@@@ -1 -1 +1 @@@"];
const row = fc.oneof(fc.constantFrom(...looksLikeSyntax), fc.string({ maxLength: 12 }).map(s => s.replace(/[\n\0]/g, "x")),
  fc.constantFrom("a", "b", "c"), fc.constant("long ".repeat(5000)));
const file = fc.record({ rows: fc.array(fc.tuple(row, fc.constantFrom("\n", "\r\n")), { maxLength: 14 }), end: fc.boolean() })
  .map(({ rows, end }) => { const text = rows.map(([r, eol]) => r + eol).join(""); return end ? text : text.replace(/\r?\n$/, ""); });
const linesOf = (text: string) => { const rows = text.split("\n"); if (rows.at(-1) === "") rows.pop(); return rows; };
const hunksOf = (parsed: ParsedDiff, path: string) => parsed.files.find(file => file.path === path)?.hunks ?? [];
const newSide = (parsed: ParsedDiff, path: string) => hunksOf(parsed, path).flatMap(hunk => hunk.lines);
/** The files a diff shows in full, with their exact text. */
const wholeFiles = (parsed: ParsedDiff) => parsed.files.filter(({ whole }) => whole).map(({ path, hunks: [hunk] }) =>
  [path, hunk!.lines.map(({ text }) => text).join("\n") + (hunk!.ended ? "\n" : "")]);

describe("the diff reader against git", () => {
  it("places every new-side line exactly, whatever the lines look like", () => {
    fc.assert(fc.property(file, file, fc.constantFrom("-U0", "-U1", "-U3", "-U99999", "-W"), (before, after, context) => {
      const parsed = readDiff(change({ "f.ts": before }, { "f.ts": after }, "--text", context));
      expect(parsed.gaps).toEqual([]);
      const lines = linesOf(after);
      for (const { line, text } of newSide(parsed, "f.ts")) expect(text).toBe(lines[line - 1]);
      for (const { lines: shown, ended } of hunksOf(parsed, "f.ts")) if (shown.at(-1)?.line === lines.length) expect(ended).toBe(after.endsWith("\n"));
      const kept = newSide(parsed, "f.ts").filter(l => !l.added).length;
      if (context === "-U99999" && before !== after) {
        expect(wholeFiles(parsed)).toEqual(after ? [["f.ts", after]] : []);
        expect(kept).toBeLessThanOrEqual(linesOf(before).length);
      }
    }), { numRuns: 60 });
  });

  it("knows a file that is shown whole: one hunk from its first line on, in the only part of the diff about it", () => {
    const whole = (diff: string) => readDiff(diff).files.map(file => file.whole);
    const [before, after] = ["a\n".repeat(30), `b\n${"a\n".repeat(28)}c`];
    const shown = change({ f: before }, { f: after }, "-U99999");
    expect(wholeFiles(readDiff(shown))).toEqual([["f", after]]);
    for (const part of [change({ f: before }, { f: after }), `${shown}${shown}`, shown.replace("+1,30", "+2,30"), shown.replace("+1,30", "+1,31"), `${shown}@@ x @@\n`,
      `${shown}@@ -40 +39,0 @@\n-one\n`, shown.slice(shown.indexOf("@@"))]) expect(whole(part), part).toEqual([false]);
  });

  it("marks as added every line of a new file and none of a deleted one", () => {
    fc.assert(fc.property(file.filter(text => text !== ""), text => {
      const added = readDiff(change({ other: "x" }, { other: "x", "new file.ts": text }, "--text"));
      expect(added.gaps).toEqual([]);
      expect(newSide(added, "new file.ts").map(l => [l.text, l.added])).toEqual(linesOf(text).map(t => [t, true]));
      const gone = readDiff(change({ other: "x", gone: text }, { other: "x" }, "--text"));
      expect([gone.gaps, newSide(gone, "gone")]).toEqual([[], []]);
    }), { numRuns: 20 });
  });

  it("reads combined diffs of a merge", () => {
    fc.assert(fc.property(file, file, file, (one, two, merged) => {
      const parents = [one, two].map(text => git(["commit-tree", "-m", "p", tree({ f: text })]).trim());
      const merge = git(["commit-tree", "-m", "m", "-p", parents[0]!, "-p", parents[1]!, tree({ f: merged })]).trim();
      const parsed = readDiff(git(["diff-tree", "--no-commit-id", "--text", "-c", "-p", merge]));
      expect(parsed.gaps).toEqual([]);
      const lines = linesOf(merged);
      for (const { line, text, added } of newSide(parsed, "f")) {
        expect(text).toBe(lines[line - 1]);
        if (!linesOf(one).includes(text) || !linesOf(two).includes(text)) expect(added).toBe(true);
      }
    }), { numRuns: 30 });
  });

  it("follows a rename and reads quoted, spaced and unprefixed names", () => {
    const body = "one\ntwo\nthree\nfour\nfive\n";
    const renamed = readDiff(change({ "old.ts": body }, { "new name.ts": `${body}six\n` }, "-M"));
    expect(newSide(renamed, "new name.ts").filter(l => l.added)).toEqual([{ line: 6, text: "six", added: true }]);
    expect(readDiff(change({ a: "" }, { "päth\t\"q\".ts": "x\n", a: "" })).files[0]!.path).toBe("päth\t\"q\".ts");
    expect(readDiff(change({ a: "x\n" }, { a: "y\n" }, "--no-prefix")).files[0]!.path).toBe("a");
    expect(readDiff("--- b/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-x\n+y\n").files[0]!.path).toBe("b/x.ts");
    const raw = git(["-c", "core.quotePath=false", "diff", tree({ a: "" }), tree({ "pä\t.ts": "x\n", a: "" })]);
    expect(raw).toContain('"b/pä\\t.ts"');
    expect(readDiff(raw).files[0]!.path).toBe("pä\t.ts");
    expect(wholeFiles(readDiff("--- a/x.ts\t2026-01-01 10:00\n+++ b/x.ts\t2026-01-02 10:00\n@@ -0,0 +1 @@\n+y\n"))).toEqual([["x.ts", "y\n"]]);
  });

  it("counts the lines of a hunk by its header", () => {
    const read = (...rows: string[]) => readDiff(["--- a/x", "+++ b/x", ...rows].join("\n"));
    const { gaps, files } = read("@@ -1 +1 @@", "-a", "\\ No newline at end of file", "+b", "\\ No newline at end of file", "@@ -9,2 +9 @@", " c", "-d");
    expect([gaps, files.map(({ path, hunks }) => [path, hunks.map(({ lines, ended }) => [lines, ended])])]).toEqual([[], [["x", [
      [[{ line: 1, text: "b", added: true }], false], [[{ line: 9, text: "c", added: false }], true]]]]]);
  });

  it.each([["ends in one", "a\nb\n", true], ["ends in none", "a\nb", false]])("tells whether a file %s, whatever the other side does", (_, after, ended) => {
    for (const before of ["a\n", "a", "a\nb\nc", "a\nb\nc\n", "b\n"]) {
      const parsed = readDiff(change({ f: before }, { f: after }, "-U9"));
      expect(hunksOf(parsed, "f").map(hunk => hunk.ended)).toEqual([ended]);
      expect(wholeFiles(parsed)).toEqual([["f", after]]);
    }
  });

  it("reads a diff whose own lines end in CRLF or whose blank context lines were stripped", () => {
    const diff = "--- a/x\r\n+++ b/x\r\n@@ -1,3 +1,4 @@\r\n a\r\n\r\n+new\r\n b\r\n";
    expect(wholeFiles(readDiff(diff))).toEqual([["x", "a\r\n\r\nnew\r\nb\r\n"]]);
    expect(wholeFiles(readDiff(diff.replaceAll("\r", "")))).toEqual([["x", "a\n\nnew\nb\n"]]);
    expect(newSide(readDiff(diff), "x").map(({ line, added }) => [line, added])).toEqual([[1, false], [2, false], [3, true], [4, false]]);
  });

  it("keeps a carriage return and every blank in its text", () => {
    const after = "\ta \r\nb\r\n \u00a0\n\r\n\f";
    expect(wholeFiles(readDiff(change({ g: "" }, { g: "", f: after })))).toEqual([["f", after]]);
  });
});

describe("what the diff reader could not read", () => {
  it("reads a name that looks like the start of the second one", () => {
    const nested = (text: string) => git(["mktree"], `040000 tree ${tree({ "y.sh": text })}\tx b\n`).trim();
    const diff = git(["diff", nested("one\n"), nested("two\n")]);
    expect(diff).toContain("diff --git a/x b/y.sh b/x b/y.sh\n");
    expect(readDiff(diff)).toMatchObject({ files: [{ path: "x b/y.sh", hunks: [{}] }], gaps: [] });
  });

  it("names a binary file, and a text that git was told to treat as one", () => {
    const binary = (name: string, reason: string, ...args: string[]) =>
      expect(readDiff(change({ [name]: "\0a" }, { [name]: "\0b" }, ...args))).toEqual({ files: [], gaps: [{ path: name, line: null, reason }] });
    for (const args of [[], ["--binary"]]) for (const [name, reason] of [
      ["p.png", "binary"], ["TOOL.EXE", "binary"], ["a.sh", "not-shown"], ["Makefile", "not-shown"], [".env", "not-shown"], [".png", "not-shown"],
      ["Dockerfile.prod", "not-shown"], ["jobs.mk", "not-shown"], ["png", "not-shown"], ["a.pngx", "not-shown"],
    ] as const) binary(name, reason, ...args);
    const plain = "diff -ur a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -0,0 +1 @@\n+one\nBinary files a/p.png and b/p.png differ\nBinary files a/a.sh and b/a.sh differ\n";
    expect(readDiff(plain).gaps).toEqual([{ path: "p.png", line: null, reason: "binary" }, { path: "a.sh", line: null, reason: "not-shown" }]);
    expect(readDiff("Binary files a/salt and pepper.png and b/salt.png differ\n").gaps).toEqual([{ path: "salt.png", line: null, reason: "binary" }]);
    expect(readDiff("Binary files differ\n").gaps).toEqual([{ path: null, line: null, reason: "not-shown" }]);
    for (const row of ["Binary files a/p.png differ", "Binary files a/p.png and  differ", "Binary files  and b/p.png differ", "Binary files a/p.png and b/picture.png", "The two files a/p.png and b/p.png differ"]) {
      expect(readDiff(`${row}\n`).gaps, row).toEqual([{ path: null, line: null, reason: "malformed" }]);
    }
  });

  it("passes changes that show all there is", () => {
    for (const args of [[], ["--binary"]]) expect(readDiff(change({ a: "", "a.sh": "\0a" }, { a: "" }, ...args))).toEqual({ files: [], gaps: [] });
    const [body, mode] = ["one\ntwo\n", (bits: string) => git(["mktree"], `${bits} blob ${blob("one\n")}\tf\n`).trim()];
    for (const text of [
      change({ a: "" }, { a: "", "empty.ts": "" }), change({ a: "", "empty.ts": "" }, { a: "" }), change({ a: "", b: body }, { a: "" }),
      change({ a: "", b: body }, { a: "" }, "--irreversible-delete"), git(["diff", mode("100644"), mode("100755")]),
    ]) {
      expect(text).toContain("diff --git");
      expect(readDiff(text).gaps).toEqual([]);
    }
  });

  const pointer = (id: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${id.repeat(64)}\nsize 120\n`;
  const submodule = (commit: string) => git(["mktree", "--missing"], `160000 commit ${commit.repeat(40)}\tlib\n`).trim();
  const body = "one\ntwo\nthree\nfour\nfive\n";
  it.each<[string, () => string]>([
    ["a pure rename", () => change({ "old.ts": body }, { "new.ts": body }, "-M")],
    ["a rename with a change", () => change({ "old.ts": body }, { "new.ts": `${body}six\n` }, "-M")],
    ["a copy", () => change({ "old.ts": body }, { "old.ts": body, "new.ts": body }, "-C", "--find-copies-harder")],
    ["a submodule that moves", () => git(["diff", submodule("1"), submodule("2")])],
    ["a submodule that moves, in a diff whose own lines end in CRLF", () => git(["diff", submodule("1"), submodule("2")]).replaceAll("\n", "\r\n")],
    ["a file that Git LFS keeps elsewhere", () => change({ x: "one\n" }, { x: pointer("1") })],
    ["a file that Git LFS keeps elsewhere and that changes, with no line around it", () => change({ x: pointer("1") }, { x: pointer("2") }, "-U0")],
    ["a new submodule", () => git(["diff", tree({}), submodule("2")])],
    ["a file header without a hunk", () => "diff --git a/x b/x\nindex 1111111..2222222 100644\n--- a/x\n+++ b/x\n"],
    ["a plain file header without a hunk", () => "--- a/w\n+++ b/w\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+one\n"],
    ["a change whose lines were left out", () => "diff --git a/x b/x\nindex 1111111..2222222 100644\n"],
    ["a new file whose lines were left out", () => "diff --git a/x b/x\nnew file mode 100644\nindex 0000000..2222222\n"],
    ["a deletion that still names a new version", () => "diff --git a/x b/x\ndeleted file mode 100644\nindex 1111111..2222222\nBinary files a/x and b/x differ\n"],
    ["a first line and nothing else", () => "diff --git a/x b/x\ndiff --git a/y b/y\nnew file mode 100644\nindex 0000000..e69de29\n"],
  ])("reports %s as not shown", (_, text) => {
    expect(text()).not.toBe("");
    expect(readDiff(text()).gaps).toEqual([{ path: expect.any(String), line: null, reason: "not-shown" }]);
  });

  it.each([
    ["everywhere", []], ["but not in headers", ["-c", "color.diff.meta=normal"]],
    ["but not in headers and hunk headers", ["-c", "color.diff.meta=normal", "-c", "color.diff.frag=normal"]],
  ])("reports a diff that is coloured %s", (_, colours) => {
    const text = git(["-c", "color.ui=always", ...colours, "diff", tree({ x: "one\n" }), tree({ x: "two\n" })]);
    expect(text).toContain("\u001b[");
    expect(readDiff(text).gaps.map(({ reason }) => reason)).toContain("malformed");
  });

  it("reports a diff of words, which marks no line as added", () => {
    const text = change({ x: " cap = 10\n rest\n" }, { x: " cap = 5\n rest\n" }, "--word-diff");
    expect(text).toContain("{+5+}");
    expect(readDiff(text).gaps.map(({ reason }) => reason)).toContain("malformed");
  });

  it.each([[[]], [["--binary"]]])("reports a hidden file whose name ends like a deletion and whose ID starts like that of an empty one, with %j", args => {
    const path = "jobs and /dev/null";
    for (const before of [{ NAME: "\0a" }, {}] as Record<string, string>[]) {
      const hidden = change(before, { NAME: "\0b" }, ...args).replaceAll("NAME", path).replace(/\.\.[\da-f]{7}/, "..e69de29");
      for (const first of ["", change({ gone: "\0" }, {}, ...args)]) expect(readDiff(first + hidden)).toEqual({ files: [], gaps: [{ path, line: null, reason: "not-shown" }] });
    }
  });

  it("reports an added line with a NUL character in it, as a text in UTF-16 has", () => {
    expect(readDiff(change({ x: "\0\n" }, { x: "\0\none\nt\0w\0o\0\n" }, "--text")).gaps).toEqual([{ path: "x", line: 3, reason: "malformed" }]);
  });

  it("reports a line with a carriage return in it, which other programs show as two", () => {
    expect(readDiff(change({ x: "" }, { x: "one\ntwo\rthree\rfour" })).gaps).toEqual([{ path: "x", line: 2, reason: "malformed" }]);
  });

  it("reports what is no row of a diff once for each file", () => {
    const x = "--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+one\n";
    const other = `${x}Only in new: big\nand more\n`;
    expect(readDiff(other + other.replaceAll("/x", "/y")).gaps).toEqual(["x", "y"].map(path => ({ path, line: null, reason: "malformed" })));
    expect(readDiff(`${x}Submodule lib 1111111..2222222:\n  > a change\n`).gaps).toHaveLength(1);
    expect(readDiff(x.replace(/^/gm, "> ")).gaps).toEqual([{ path: null, line: null, reason: "malformed" }]);
    expect(readDiff(`commit 1\n\n    wait\n\n${x}`).gaps).toEqual([{ path: null, line: null, reason: "malformed" }]);
  });

  it("reports a hunk that is cut short, and keeps the lines before the cut", () => {
    fc.assert(fc.property(file, file, (before, after) => {
      fc.pre(linesOf(before).join() !== linesOf(after).join() && linesOf(after).length > 0);
      const rows = change({ f: before }, { f: after }, "--text", "-U99999").split("\n").slice(0, -1).filter(r => !r.startsWith("\\ "));
      const cut = readDiff(rows.slice(0, -1).join("\n"));
      expect(cut.gaps).toEqual([{ path: "f", line: expect.any(Number), reason: "malformed" }]);
      for (const { line, text } of newSide(cut, "f")) expect(text).toBe(linesOf(after)[line - 1]);
    }), { numRuns: 30 });
  });

  it.each([
    ["an added line past the end of its hunk", "--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+one\n+two"],
    ["an added line past a blank line after its hunk", "--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+one\n\n+two"],
    ["a removed line past the end of its hunk", "--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+one\n-two"],
    ["a line past the end of a combined hunk", "--- a/x\n+++ b/x\n@@@ -1,0 -1 +1 @@@\n+one\n +two"],
    ["a hunk that changes nothing", "--- a/x\n+++ b/x\n@@ -1 +1 @@\n one"],
    ["a hunk header that is no header", "--- a/x\n+++ b/x\n@@ nonsense @@\n+one"],
    ["a hunk without a file", "@@ -0,0 +1 @@\n+one"],
    ["a context line in a hunk that has none", "--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n one"],
    ["an unchanged line that the old side does not have", "--- a/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+one\n two"],
    ["an unchanged line that the new side does not have", "--- a/x\n+++ b/x\n@@ -1,2 +0,0 @@\n-one\n two"],
    ["a combined header with one range", "--- a/x\n+++ b/x\n@@@ -0,0 +1 @@@\n++one"],
    ["a combined line that is both added and removed", "--- a/x\n+++ b/x\n@@@ -1 -1 +1 @@@\n+-one"],
    ["a combined line that is both, in a hunk that adds nothing", "--- a/x\n+++ b/x\n@@@ -1,0 -1 +1,0 @@@\n+-one"],
    ["a combined line that is too short", "--- a/x\n+++ b/x\n@@@ -1,0 -1,0 +1 @@@\n+"],
    ["a line with a mark that is none", "--- a/x\n+++ b/x\n@@ -0,0 +1 @@\nxone"],
    ["a broken hunk header with nothing below it", "--- a/x\n+++ b/x\n@@ nonsense @@"],
    ["text that is no diff", "please send it"],
    ["a dashed line that is no file header", "--- a note\nplease send it"],
  ])("reports %s", (_, text) => {
    expect(readDiff(text).gaps.map(gap => gap.reason)).toContain("malformed");
  });

  it("reads on after a hunk that it could not read", () => {
    const parsed = readDiff("--- a/x\n+++ b/x\n@@ nonsense @@\n@@ -0,0 +1,2 @@\n+one\n--- a/y\n+++ b/y\n@@ -0,0 +1 @@\n+two\n");
    expect([newSide(parsed, "x"), newSide(parsed, "y")]).toMatchObject([[{ text: "one" }], [{ text: "two" }]]);
    expect(parsed.gaps).toMatchObject([{ path: "x" }, { path: "x", line: 2 }]);
  });

  it("names the file a cut hunk deletes", () => {
    expect(readDiff("--- a/gone\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n").gaps).toEqual([{ path: "gone", line: 0, reason: "malformed" }]);
  });

  it("finds nothing to report in an empty diff", () => {
    for (const text of ["", "\n"]) expect(readDiff(text)).toEqual({ files: [], gaps: [] });
  });
});
