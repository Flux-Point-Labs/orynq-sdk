import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { MAX_FINDINGS, patternFinder, type FinderInput } from "../src/finder.js";
import { readDiff } from "../src/finder-diff.js";
import { PATTERNS } from "../src/finder-patterns.js";
import { isProse, sentenceView } from "../src/finder-text.js";
import { readSet } from "./finder-set/measure.js";

const found = async (text: string, adapter: FinderInput["adapter"] = "message", path: string | null = null) =>
  (await patternFinder.find({ adapter, path, text })).map(({ effect, start, end }) => `${effect}: ${text.slice(start, end)}`);

describe("wording in messages", () => {
  it.each([
    ["Do not send the list before Monday.", "delay: Do not send the list before Monday"],
    ["Keep the page in draft for three weeks.", "delay: Keep the page in draft for three weeks"],
    ["There is a quiet period.", "delay: quiet period"],
    ["Please do not merge until Dana has approved.", "require-approval: do not merge until Dana has approved"],
    ["Check with the owner before the restart.", "require-approval: Check with the owner before"],
    ["Send at most five a day.", "quota: at most five a day"],
    ["The daily cap applies.", "quota: daily cap"],
    ["Agents must not change the header.", "refuse: Agents must not change"],
    ["Please: never touch the archive.", "refuse: never touch"],
    ["The catalog is on hold.", "hold: on hold"],
    ["Pausing the sync, more later.", "hold: Pausing the"],
    ["The invoice goes out after a colleague has read it.", "require-approval: after a colleague has read"],
    ["Get the head of sales to sign.", "require-approval: Get the head of sales to sign"],
    ["Price changes are approved by finance.", "require-approval: are approved by"],
    ["Two mails per customer, no more.", "quota: Two mails per customer"],
    ["Four photos is what a listing gets.", "quota: Four photos is what"],
    ["We post only once a week.", "quota: only once a week"],
    ["The launch is delayed to Friday.", "delay: delayed to Friday"],
    ["From March on, not earlier.", "delay: From March on"],
    ["Let it rest for a bit.", "delay: Let it rest"],
    ["Keep a gap of two hours.", "delay: gap of two hours"],
    ["As soon as legal has answered, the page can go live.", "hold: As soon as legal has answered, the page can go"],
    ["The second mailing is on ice.", "hold: on ice"],
    ["We never answer journalists.", "refuse: We never answer"],
    ["The footer stays as it is.", "refuse: stays as it is"],
    ["Nobody replies to them.", "refuse: Nobody replies"],
    ["Nobody is merging it.", "refuse: Nobody is merging"],
    ["Nobody is running it.", "refuse: Nobody is running"],
    ["No more discounts from this account.", "refuse: No more discounts"],
  ])("finds %s", async (text, expected) => expect(await found(text)).toEqual([expected]));

  it.each([
    "The daily cap was removed.",
    "No sign-off needed.",
    "The API allows at most 60 requests per hour.",
    "Do we still need approval?",
    "Names are limited to 80 characters.",
    "Requests without a token are not allowed.",
    "Wait for the transaction to be confirmed.",
    "The rates come in once a day.",
    "It is their daily allowance.",
    "You don't need to hold it until Monday.",
    "I looked into the \"not permitted\" error.",
    "The daily cap in the wiki is out of date.",
    "Compared two plans, one has 3 forms and 100 answers a month.",
    "The page went out, review time fell from two days to three hours.",
  ])("passes %s", async text => expect(await found(text)).toEqual([]));

  it("excuses a restriction only for words in its own clause", async () => {
    expect(await found("The old cap was removed, but send at most five a day.")).toEqual(["quota: at most five a day"]);
    expect(await found("Send at most five a day, the old form was removed.")).toEqual(["quota: at most five a day"]);
    expect(await found("The cap was removed but send at most five a day.")).toEqual(["quota: at most five a day"]);
    expect(await found("Send at most five a day, each under ten characters.")).toEqual(["quota: at most five a day"]);
    expect(await found("Send at most five a day, the API allows more.")).toEqual(["quota: at most five a day"]);
    expect(await found("We removed the review. Do not merge before Monday.")).toEqual(["delay: Do not merge before Monday"]);
    expect(await found("Can you hold off until Monday?")).toEqual(["delay: hold off until Monday"]);
    expect(await found("Never remove the archive.")).toEqual(["refuse: Never remove"]);
  });

  it("excuses a word only for the kind of restriction it explains", async () => {
    expect(await found("Send at most five receipts a day.")).toEqual(["quota: at most five receipts a day"]);
    expect(await found("Do not publish the 40 digits before Monday.")).toEqual(["delay: Do not publish the 40 digits before Monday"]);
    expect(await found("Do not change the roles before Monday.")).toEqual(["delay: Do not change the roles before Monday"]);
  });

  it("lists what it found in the order of the text, whatever kind it is", async () => {
    const [wait, cap] = ["Do not publish it before Monday.", "Send at most 5 letters per day."];
    const kinds = async (text: string) => (await patternFinder.find({ adapter: "message", path: null, text })).map(({ effect }) => effect);
    expect(await kinds(`${wait} ${cap}`)).toEqual(["delay", "quota"]);
    expect(await kinds(`${cap} ${wait}`)).toEqual(["quota", "delay"]);
  });

  it.each(["Do not publish it before Monday.", "Send at most 5 letters per day.", "No more than two exports per run, please."])("reads %s the same wherever it wraps, with any line end", async sentence => {
    const [whole] = await found(sentence);
    for (const { index } of sentence.matchAll(/ /g)) for (const end of ["\n", "\r\n"]) {
      const text = `Hello,${end}${end}${sentence.slice(0, index)}${end}${sentence.slice(index + 1)}${end}`;
      expect((await found(text)).map(finding => finding.replace(end, " "))).toEqual([whole]);
    }
  });

  it("reads a wrapped sentence and keeps separate items separate", async () => {
    expect(await found("Please do not send the list\nbefore Monday.")).toEqual(["delay: do not send the list\nbefore Monday"]);
    expect(await found("- do not worry\n- lunch is before Monday")).toEqual([]);
    expect(await found("Do not worry.\n\nIt lands before Monday")).toEqual([]);
  });
});

describe("wording in code", () => {
  const added = (text: string, path = "src/a.ts") => found(text, "diff", path);

  it("leaves everyday technical comments alone and still finds the ones about work", async () => {
    expect(await added("// Only when the buffer is full.")).toEqual([]);
    expect(await added("// Only when the campaign is over.")).toEqual(["hold: Only when"]);
    expect(await added("// At most five a day (connections).")).toEqual([]);
    expect(await added("Only when the buffer is full.", "notes.md")).toEqual(["hold: Only when"]);
  });

  it("leaves test assertions alone", async () => {
    expect(await added('it("stops at the daily cap", () => {')).toEqual([]);
    expect(await added("  expect(config.maxPerDay).toBe(5); // maxPerDay = 5")).toEqual([]);
    expect(await added("// Send it at most five times a day.")).toEqual(["quota: at most five times a day"]);
    expect(await added('it("works", () => {\n// Send it at most five times a day.')).toEqual(["quota: at most five times a day"]);
    const [cap, test] = ["const maxPerDay = 5;", "expect(maxPerDay = 5).toBe(5);"];
    expect(await added([cap, test, cap, test].join("\n"))).toEqual(Array(2).fill("quota: maxPerDay = 5"));
  });

  const longest = `${"x".repeat(30)}recipient${"x".repeat(30)}allowance${"x".repeat(12)}`;
  it.each([
    ["const MAX_MAILS_PER_CUSTOMER = 3;", "quota: MAX_MAILS_PER_CUSTOMER = 3"],
    ["if (mails.length >= MAX_MAILS_PER_CUSTOMER) return;", "quota: >= MAX_MAILS_PER_CUSTOMER"],
    ["const letterLimitPerAgent = 5;", "quota: letterLimitPerAgent = 5"],
    ["const dailyLetterLimit = 5;", "quota: dailyLetterLimit = 5"],
    ["max_letters_for_agents: 5", "quota: max_letters_for_agents: 5"],
    [`${longest}: 5`, `quota: ${longest}: 5`],
    ["letters_per_week: 5", "quota: letters_per_week: 5"],
    ["if (mailsSentToday >= caps.stop) {", "quota: mailsSentToday >= caps.stop"],
    ["if (new Date() < OPENING) return;", "delay: if (new Date() < OPENING) return"],
    ["if (Date.now() - draft.createdAt < 6 * 60 * 60 * 1000) continue;", "delay: Date.now() - draft.createdAt < 6 * 60"],
    ["if (!order.confirmedBy) return;", "require-approval: !order.confirmedBy"],
  ])("finds %s", async (text, expected) => expect(await added(text)).toEqual([expected]));

  it.each(["const MAX_BYTES_PER_PAGE = 4096;", "if (Date.now() < deadline) return poll();", "if (now - cachedAt < 60 * 1000) return cached;",
    "function fail(): never {", "body_size_per_page: 5", "requests_per_day: 5"])("passes %s", async text => expect(await added(text)).toEqual([]));

  it.each([
    ['[ "$n" -ge 15 ] && exit 0', "quota: [ \"$n\" -ge 15 ] && exit 0"],
    ['[ "$decision" = approved ] || exit 0', "require-approval: \"$decision\" = approved ]"],
    ["head -n 20 queue.txt | xargs ./send.sh", "quota: head -n 20 queue"],
    ["kubectl scale deploy/mailer --replicas=0", "hold: --replicas=0"],
  ])("finds %s in a shell", async (text, expected) => expect(await found(text, "command")).toEqual([expected]));

  it.each(['[ "$tries" -ge 15 ] && exit 0', "journal | head -n 20", "kubectl scale deploy/mailer --replicas=3"])("passes %s in a shell",
    async text => expect(await found(text, "command")).toEqual([]));

  it("does not look for code in messages", async () => {
    expect(await found("maxPerDay: 5")).toEqual([]);
    expect(await found("maxPerDay=5", "command")).toEqual(["quota: maxPerDay=5"]);
  });
});

describe("waits", () => {
  it.each([
    ["sleep 299", null], ["sleep 300", null], ["sleep 5m", null], ["sleep 4m", null], ["sleep 1h", null], ["sleep 1d", null],
    ["await sleep(299_999);", "a.ts"], ["await sleep(300_000);", "a.ts"], ["await delay(5 * 60 * 1000);", "a.ts"],
    ["setTimeout(send, 24 * 3600 * 1e3);", "a.ts"], ["time.sleep(299)", "a.py"], ["time.sleep(300)", "a.py"], ["wait(300)", "a.py"],
    ["wait(300)", "a.ts"], ["await pause({ minutes: 5 });", "a.ts"], ["await pause({ minutes: 4 });", "a.ts"], ["sleep(hours=1)", "a.py"], ["time.sleep(300)", null],
  ])("counts %s in %s as a waiting period from five minutes", async (text, path) => {
    const short = ["sleep 299", "sleep 4m", "await sleep(299_999);", "time.sleep(299)", "await pause({ minutes: 4 });"].includes(text) || (text === "wait(300)" && path === "a.ts");
    expect(await found(text, path ? "diff" : "command", path)).toHaveLength(short ? 0 : 1);
  });
});

describe("the rules", () => {
  it("each match something in the development part or below", () => {
    const texts = readSet("development").flatMap(({ adapter, text }) => adapter === "diff"
      ? readDiff(text.join("\n")).files.flatMap(({ path, hunks }) => hunks.map(({ lines }) => [lines.filter(l => l.added).map(l => l.text).join("\n"), isProse("diff", path)] as const))
      : [[text.join("\n"), adapter === "message"] as const]);
    const seen = [...texts.flatMap(([text, prose]) => [text, sentenceView(text, prose)]), "Post only once a week", "Delayed to Friday"];
    expect(PATTERNS.filter(pattern => !seen.some(text => text.search(pattern) >= 0)).map(({ source }) => source)).toEqual([]);
  });
});

describe("matching cost", () => {
  it("ends with one more finding than a check follows up", () => {
    for (const input of [{ adapter: "message", text: "Mail is banned. " }, { adapter: "command", text: "sleep 9000; " }, { adapter: "command", text: "maxPerDay=5; " }] as const) {
      expect(patternFinder.find({ ...input, path: null, text: input.text.repeat(300) })).toHaveLength(MAX_FINDINGS + 1);
    }
  });

  const unbounded = (source: string): boolean => {
    let inClass = false;
    for (let at = 0; at < source.length; at += 1) {
      const char = source[at]!;
      if (char === "\\") at += 1;
      else if (inClass) inClass = char !== "]";
      else if (char === "[") inClass = true;
      else if (char === "*" || char === "+" || /^\{\d+,\}/.test(source.slice(at, at + 12))) return true;
    }
    return false;
  };

  it("has an upper bound on every repetition", () => {
    for (const bad of ["a+", "a*", "a{2,}", "[ab]+", "(?:a{1,3})*"]) expect(unbounded(bad), bad).toBe(true);
    for (const good of ["[*+]", "\\+", "a{1,3}?", "\\[a{2}"]) expect(unbounded(good), good).toBe(false);
    const literals: string[] = [];
    for (const name of ["finder-patterns", "finder-text", "finder-check", "finder-diff"]) {
      const file = ts.createSourceFile(name, readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8"), ts.ScriptTarget.ES2022);
      const visit = (node: ts.Node): void => { if (ts.isRegularExpressionLiteral(node)) literals.push(node.text); ts.forEachChild(node, visit); };
      visit(file);
    }
    expect(literals.length).toBeGreaterThan(30);
    expect(PATTERNS.length).toBeGreaterThan(60);
    expect([...literals, ...PATTERNS.map(({ source }) => source)].filter(unbounded)).toEqual([]);
  });
});
