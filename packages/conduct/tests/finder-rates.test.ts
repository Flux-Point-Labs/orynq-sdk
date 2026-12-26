import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { patternFinder, type RestrictionFinder } from "../src/finder.js";
import { ADAPTERS, EFFECTS, measure, ratesOf, readSet } from "./finder-set/measure.js";
import { published, share } from "./finder-set/rates.js";

describe("the published rates", () => {
  it("are what the script measures now", async () => {
    for (const { url, content } of await published()) expect(readFileSync(url, "utf8"), `${url.pathname} is stale, run pnpm rates`).toBe(content);
  });

  it("are true where a sentence repeats them", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\s+(?:\* )?/g, " ");
    const doc = read("../docs/restriction-finder.md");
    for (const text of [doc, read("../README.md"), read("../src/finder-check.ts")]) expect(text).toMatch(/four in ten (?:restrictions )?in messages and commands, and two thirds in diffs/);
    const missed = ADAPTERS.map(adapter => patternFinder.rates[adapter].missed / patternFinder.rates[adapter].restrictions);
    for (const [at, words] of [4 / 10, 4 / 10, 2 / 3].entries()) expect(Math.abs(missed[at]! - words)).toBeLessThan(0.05);
    for (const part of ["held-out", "development"] as const) {
      const set = readSet(part);
      expect(doc).toContain(`The **${part} part** has ${set.length} texts with ${set.flatMap(item => item.restrictions).length} restrictions`);
    }
  });

  it("rest on a set with every kind in every adapter and both parts apart", () => {
    const parts = [readSet("held-out"), readSet("development")];
    for (const part of parts) {
      expect(new Set(part.map(({ id }) => id)).size).toBe(part.length);
      for (const adapter of ADAPTERS) {
        const own = part.filter(item => item.adapter === adapter);
        expect(own.filter(item => item.safe).length).toBeGreaterThanOrEqual(40);
        for (const effect of EFFECTS) expect(own.flatMap(item => item.restrictions).filter(r => r.effect === effect).length).toBeGreaterThanOrEqual(5);
      }
      for (const { restrictions, safe } of part) expect(Boolean(restrictions.length)).toBe(safe === undefined);
    }
    const texts = parts.map(part => new Set(part.map(({ text }) => text.join("\n"))));
    expect([...texts[0]!].filter(text => texts[1]!.has(text))).toEqual([]);
  });
});

describe("the measurement", () => {
  const finder = (spans: Awaited<ReturnType<RestrictionFinder["find"]>>): RestrictionFinder => ({ id: "x", find: () => spans });
  const text = ["Keep it at five.", "Lunch is at noon."];
  const labelled = { id: "1", adapter: "message", text, restrictions: [{ effect: "quota", text: "at five" }] } as const;
  const safe = { id: "2", adapter: "message", text, restrictions: [], safe: "ordinary" } as const;

  it("counts a label as found by any touching span, and a report on a safe text as false", async () => {
    const rates = async (...spans: Parameters<typeof finder>[0]) => ratesOf(await measure([labelled, safe], finder(spans))).message;
    expect(await rates()).toEqual({ restrictions: 1, missed: 1, safe: 1, reported: 0 });
    expect(await rates({ effect: "quota", start: 0, end: 9 })).toEqual({ restrictions: 1, missed: 0, safe: 1, reported: 1 });
    expect(await rates({ effect: "quota", start: 0, end: 8 }, { effect: "hold", start: 17, end: 22 })).toEqual({ restrictions: 1, missed: 1, safe: 1, reported: 1 });
    const [result] = await measure([labelled], finder([{ effect: "hold", start: 9, end: 10 }, { effect: "hold", start: 17, end: 22 }]));
    expect(result).toMatchObject({ missed: [], otherKind: labelled.restrictions, extra: [{ text: "Lunch" }] });
  });

  it("matches a diff label by file and line", async () => {
    const diff = ["--- a/x", "+++ b/x", "@@ -1 +1,3 @@", " a", "+cap = 5", "+b"];
    const item = { id: "3", adapter: "diff", text: diff, restrictions: [{ effect: "quota", text: "cap" }] } as const;
    const missed = async (start: number, end: number) => ratesOf(await measure([item], finder([{ effect: "quota", start, end }]))).diff.missed;
    expect(await missed(2, 5)).toBe(0);
    expect(await missed(10, 11)).toBe(1);
  });

  it("refuses a label that is ambiguous or absent", async () => {
    for (const label of ["at", "supper"]) {
      await expect(measure([{ ...labelled, restrictions: [{ effect: "quota", text: label }] }], finder([]))).rejects.toThrow("label must occur");
    }
  });

  it("states a share with its interval", () => {
    expect(share(0, 50)).toBe("0 % (0–7)");
    expect(share(25, 50)).toBe("50 % (37–63)");
    expect(share(50, 50)).toBe("100 % (93–100)");
  });
});
