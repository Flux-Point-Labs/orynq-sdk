import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { patternFinder } from "../src/finder.js";
import { PATTERNS } from "../src/finder-patterns.js";
import { checkerWith, context, HOSTILE, hostile, ORDINARY, seconds } from "./finder-set/cost.js";

const SMALL = 8_192;
const TIMES = 8;
// Work proportional to the length grows eightfold, work quadratic in it sixty-four-fold.
const TOO_MUCH = 24;
/** What a hostile input may cost, in ordinary ones of the same length. The slowest takes four to six, a test of the whole line for each match in it eight to ten. */
const TOO_DEAR = 7;

/** How much more CPU time an input of eight times the size takes. */
async function growth(run: (text: string) => unknown, make: (size: number) => string, small = SMALL): Promise<number> {
  const [short, long] = [make(small), make(small * TIMES)];
  await run(short);
  return await seconds(() => run(long), 3) / Math.max(await seconds(() => run(short), 3), 0.0005);
}
const endless = (unit: string) => (size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

describe("the cost of a hostile input", () => {
  it("is measured by something that notices quadratic work", async () => {
    expect(await growth(text => /a{1,100000}b/.test(text), endless("a"), 2_048)).toBeGreaterThan(TOO_MUCH);
    expect(await growth(text => text.split("").map(char => char.charCodeAt(0)).sort(), endless("ab"), 65_536)).toBeLessThan(TOO_MUCH);
  });

  // The slowest units a search over repeated pattern words found, and the shapes the readers loop over.
  it.each(["plan: banned: ", "max a ", "no max a ", "max 1 ", "untouched.", "banned ", "no banned ", "do not ", "wait for ", "no a ", "a 1 ", "[ ", "((", "if ", "\n", " ", "\t", "\"", "“",
    "- ", "// ", "/*", "sleep(1*", "_", "0", "9*", "sent_today", "approval ", "until until ", "a\n\n"])("grows with the length of endless %j", async unit => {
    expect(await growth(text => patternFinder.find({ adapter: "command", path: null, text }), endless(unit))).toBeLessThan(TOO_MUCH);
  });

  it("is no higher for a name full of the words of a cap than for one of digits, when neither sets a number", async () => {
    const cap = PATTERNS.find(pattern => "letterLimitPerAgent = 5".search(pattern) >= 0)!;
    const cost = (unit: string) => seconds(() => endless(unit)(SMALL * TIMES).replace(cap, ""), 5);
    expect(await cost("-nightly-a-capc") / await cost("-5")).toBeLessThan(1);
  });

  it("is no higher for a short text than for a longer one in a new process, where the patterns are compiled first", () => {
    const finder = new URL("../src/finder-patterns.ts", import.meta.url).href;
    const first = (length: number) => Number(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      const { patternFinder } = await import(${JSON.stringify(finder)});
      const before = process.cpuUsage();
      patternFinder.find({ adapter: "command", path: null, text: "a ".repeat(${length / 2}) });
      const { user, system } = process.cpuUsage(before);
      console.log(user + system);`], { cwd: new URL("..", import.meta.url), encoding: "utf8" }));
    expect(first(32) / first(2_000)).toBeLessThan(3);
  }, 60_000);

  it.each(Object.entries(HOSTILE).flatMap(([name, { path }]) => [
    [name, "diff"] as const, ...path.endsWith(".md") ? [[name, "message"] as const] : [], ...path.endsWith(".sh") ? [[name, "command"] as const] : [],
  ]))("grows with the length of %s in a %s, however many rulings and findings there are", { retry: 2 }, async (name, adapter) => { // On a busy machine one measurement can be off by half.
    const [none, many] = [checkerWith(0), checkerWith(5_000)];
    const shape = HOSTILE[name]!;
    expect(await growth(text => none[adapter](text, context), size => hostile(shape, adapter, size))).toBeLessThan(TOO_MUCH);
    const size = SMALL * TIMES;
    const [text, plain] = [hostile(shape, adapter, size), hostile(ORDINARY, adapter, size)];
    const usual = await seconds(() => many[adapter](plain, context), 3);
    expect(await seconds(() => many[adapter](text, context), 3) / usual).toBeLessThan(TOO_DEAR);
  });
});
