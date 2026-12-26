import { describe, expect, it } from "vitest";
import { everyMatch, sentenceView } from "../src/finder-text.js";

const view = (text: string, prose = true) => sentenceView(text, prose).split("\n").map(row => row.trim().replace(/\s{1,99}/g, " ")).filter(row => row);

describe("the sentence view", () => {
  it.each(["- One. Two,\n  three\n\n// Four\n", "\n\n# One\ntwo", "\n\none", " \n\n\none.\n"])("keeps every character of %j at its offset", text => {
    for (const prose of [true, false]) {
      expect(sentenceView(text, prose)).toHaveLength(text.length);
      expect(sentenceView(text, prose).search(/[a-z]{3}/)).toBe(text.search(/[a-z]{3}/));
    }
  });

  it.each([
    ["an open end", "Send it to\nDana", ["Send it to Dana"]],
    ["a long line", `${"a word ".repeat(8)}then\nDana`, [`${"a word ".repeat(8)}then Dana`]],
    ["a small first letter", "Send it\nsoon", ["Send it soon"]],
    ["a capital after a short line", "Send it\nSoon", ["Send it", "Soon"]],
    ["a colon", "Rules:\nsend it", ["Rules:", "send it"]],
    ["a blank line", "Do not\n\nsend it", ["Do not", "send it"]],
    ["a new item", "- do not\n- send it", ["do not", "send it"]],
    ["the end of a sentence", "Send it. Then stop.", ["Send it", "Then stop"]],
    ["a decimal point", "Send 1.5 pages", ["Send 1.5 pages"]],
  ])("reads across a line break by its text: %s", (_, text, rows) => expect(view(text)).toEqual(rows));

  it("joins comments with comments only", () => {
    expect(view("// never send\n// the list", false)).toEqual(["never send the list"]);
    expect(view("// never send,\nsend();", false)).toEqual(["never send,", "send();"]);
    expect(view("// never send\ngo()\n// the list", false)).toEqual(["never send", "go()", "the list"]);
    expect(view("send(list,\n// never\n)", false)).toEqual(["send(list,", "never", ")"]);
  });
});

describe("every match", () => {
  it.each([/a/g, /a{0,2}/g, /^/gm, /\b/g, /x/g, /(?<=a)b/g])("of %s is found once, also after a search that was left early", pattern => {
    const text = "aaab a\nab";
    for (const _ of everyMatch(text, pattern)) break;
    expect([...everyMatch(text, pattern)]).toEqual([...text.matchAll(new RegExp(pattern))]);
  });
});
