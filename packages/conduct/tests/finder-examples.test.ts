import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function output(name: string, ...args: string[]): Promise<string[]> {
  vi.resetModules();
  const log = vi.spyOn(console, "log").mockClear().mockImplementation(() => {});
  vi.spyOn(process, "argv", "get").mockReturnValue(["node", name, ...args]);
  await import(`../docs/examples/${name}.mjs`);
  return log.mock.calls.map(row => row.join(" "));
}

describe("the runnable examples", () => {
  beforeEach(() => { vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null"); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("check a message and a command", async () => {
    expect(await output("check-message")).toEqual([
      "delay | The weekly report is ready. Do not publish it before Monday. | RESTRICTION_UNSOURCED | missing: source, scope, expiry",
      "asked the principal: true",
      "after the ruling: clear",
      "with another word: unsourced",
      "citing the ruling: clear",
      "command: unsourced | sleep 7200",
      "when a finder fails: not checked, model down",
    ]);
  });

  it("check a diff", async () => {
    expect(await output("check-diff")).toEqual(['src/send.ts:2 quota | if (sentToday >= 5) return "later"; | RESTRICTION_UNSOURCED', "unsourced"]);
  });

  describe("check a commit", () => {
    let parent: string;
    let dir: string;
    beforeEach(() => {
      parent = mkdtempSync(join(tmpdir(), "conduct-example-"));
      dir = join(parent, "ends in a blank ");
      mkdirSync(join(dir, "b"), { recursive: true });
      vi.stubEnv("GIT_DIR", join(dir, ".git"));
      vi.stubEnv("GIT_WORK_TREE", dir);
      git("init", "-q", "-b", "main");
    });
    afterEach(() => { rmSync(parent, { recursive: true }); });

    const run = (input: string | Buffer, ...args: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=a", "-c", "user.email=a@b", "-c", "commit.gpgsign=false", ...args], { input, encoding: "utf8" }).trim();
    const git = (...args: string[]) => run("", ...args);
    const write = (name: string, text: string) => { writeFileSync(join(dir, name), text); };
    /** The full ID of a commit of all files. */
    const commit = (files: Record<string, string> = {}) => {
      for (const [name, text] of Object.entries(files)) write(name, text);
      git("add", "-A");
      git("commit", "-qm", "work");
      return git("rev-parse", "HEAD");
    };
    const wait = { "send.sh": "sleep 9000\n./send.sh\n" };
    const waits = ["send.sh:1 delay | sleep 9000 | RESTRICTION_UNSOURCED", "unsourced"];

    it("file by file, whatever the work tree holds", async () => {
      const large = "const total = add(first, second);\n".repeat(9_000);
      const base = commit({ "send.sh": "./send.sh\n" });
      const work = commit({ ...wait, "b/send.sh": "sleep 7200\n", "one.ts": large, "two.ts": large, "*.sh": "echo\n" });
      write("send.sh", "./send.sh\n");
      const other = "b/send.sh:1 delay | sleep 7200 | RESTRICTION_UNSOURCED";
      await expect(output("check-diff", base, work)).resolves.toEqual([other, ...waits]);
      expect(await output("check-diff", base)).toEqual([other, "unsourced"]);
      expect(await output("check-diff", work, work)).toEqual(["clear"]);
    });

    const blob = (text: string) => run(text, "hash-object", "-w", "--stdin");
    /** The ID of a tree with exactly these entries, in this order. */
    const tree = (...entries: [mode: string, name: string | Buffer, id: string][]) => run(Buffer.concat(entries.flatMap(([mode, name, id]) =>
      [Buffer.from(`${mode} `), Buffer.from(name), Buffer.of(0), Buffer.from(id, "hex")])), "hash-object", "-t", "tree", "-w", "--stdin", "--literally");
    const file = (name: string | Buffer, text: string): [string, string | Buffer, string] => ["100644", name, blob(text)];

    it("and a file whose name is not UTF-8, beside a folder whose name reads the same", async () => {
      const named = tree(["40000", "\ufffd", tree(file("a.sh", "./send.sh\n"))], file(Buffer.of(0xff), wait["send.sh"]));
      expect(await output("check-diff", tree(), named)).toEqual(["\ufffd:1 delay | sleep 9000 | RESTRICTION_UNSOURCED", "unsourced"]);
    });

    it("and every file of a damaged tree", async () => {
      const [z, hidden] = [file("z", "z\n"), file("send.sh", wait["send.sh"])];
      const folder: [string, string, string] = ["40000", "send.sh", tree(file("a", "a\n"))];
      const base = tree(file("send.sh", "./send.sh\n"), z);
      for (const [before, after] of [
        [base, tree(hidden, z)],
        [base, tree(file("send.sh", "./send.sh now\n"), z, hidden)],
        [tree(z), tree(folder, z, hidden)],
        [base, tree(file("send.sh", "./send.sh\n"), folder, z, hidden)],
      ] as const) expect(await output("check-diff", before, after)).toEqual(waits);
    });

    it("and a file whose name and text look like the start of another one", async () => {
      const row = "diff --git a/z b/z";
      const text = `${row}\n\u2028${row}\nindex 1111111..2222222\nsleep 9000\n`;
      expect(await output("check-diff", tree(file("a", "a\n")), tree(file("a", text), file(`b\n${row.replaceAll("/", " ")}`, text)))).toEqual([
        "a:4 delay | sleep 9000 | RESTRICTION_UNSOURCED", "b\ndiff --git a z b z:4 delay | sleep 9000 | RESTRICTION_UNSOURCED", "unsourced"]);
    });

    it("and report a submodule that moves, also where the repository says to ignore it", async () => {
      const move = (to: string) => {
        git("update-index", "--add", "--cacheinfo", `160000,${to.repeat(40)},lib`);
        git("commit", "-qm", "move");
        return git("rev-parse", "HEAD");
      };
      commit({ ".gitmodules": '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n' });
      const moved = ["lib:- not checked | not-shown", "not-checked"];
      expect(await output("check-diff", move("1"), move("2"))).toEqual(moved);
      git("config", "-f", join(dir, ".gitmodules"), "submodule.lib.ignore", "all");
      git("add", ".gitmodules");
      expect(await output("check-diff", move("3"), move("4"))).toEqual(moved);
    });

    it("and not what git was told to show in its place", async () => {
      const base = commit({ "send.sh": "./send.sh\n" });
      const harmless = commit({ "send.sh": "./send.sh now\n" });
      git("reset", "-q", "--hard", base);
      const work = commit(wait);
      expect(await output("check-diff", base, work)).toEqual(waits);
      git("replace", work, harmless);
      expect(await output("check-diff", base, work)).toEqual(waits);
    });

    it("by full IDs only, because a tag can have the name of a branch", async () => {
      const base = commit({ "send.sh": "./send.sh\n" });
      git("switch", "-qc", "work");
      const work = commit(wait);
      git("tag", "main", work);
      expect(git("diff", "main", work)).toBe("");
      expect(await output("check-diff", git("rev-parse", "refs/heads/main"), work)).toEqual(waits);
      for (const versions of [["main", work], [base, "work"], ["main"], [base.slice(0, 39), work], [`${base}0`, work], [`${base}^{tree}`, work], [base, ""], [base, base, work]]) {
        await expect(output("check-diff", ...versions), versions.join(" ")).rejects.toThrow("full ID");
      }
    });
  });
});
