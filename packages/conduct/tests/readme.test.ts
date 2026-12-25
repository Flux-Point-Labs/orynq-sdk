import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryGuardLog } from "../src/index.js";

const examples = (file: string) =>
  [...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(/^```ts\n(.*?)^```$/gms)].map(match => match[1]!);
const [first, facts, restrictions, ...others] = examples("../README.md") as [string, string, string];
const [bothGuards, ...otherFacts] = examples("../docs/facts.md") as [string];

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

/** Replaces what surrounds an example, such as a slow source. Each `from` must occur exactly once. */
function surround(code: string, edits: Record<string, string>): string {
  return Object.entries(edits).reduce((text, [from, to]) => {
    expect(text.split(from), from).toHaveLength(2);
    return text.replace(from, () => to);
  }, code);
}

/** Runs an example as a module of its own on the given date and returns what it logged. */
async function run(code: string, date: Date): Promise<unknown[][]> {
  const dir = mkdtempSync(join(tmpdir(), "conduct-readme-"));
  dirs.push(dir);
  const file = join(dir, "example.ts");
  writeFileSync(file, code);
  vi.useFakeTimers({ now: date, toFake: ["Date"] });
  vi.stubGlobal("wait", (seconds: number) => { vi.setSystemTime(Date.now() + seconds * 1000); });
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  log.mockClear();
  await import(pathToFileURL(file).href);
  return [...log.mock.calls];
}

const today = new Date();
const paid = [true, 1, { count: 1n, hash: expect.stringMatching(/^[a-f0-9]{64}$/) }];

describe.each([["today", today], ["in 2100", new Date("2100-01-01T00:00:00Z")]])("the examples %s", (_when, date) => {
  it.each<[string, string, unknown[][]]>([
    ["the first payment", "", []],
    ["the fact check", facts, [
      [false, [{ name: "recipient", status: "mismatch" }]],
      ["send to", "anna@client.example"],
    ]],
    ["the restrictions", restrictions, [
      [{ binding: false, reason: "RESTRICTION_UNSOURCED" }],
      [{ binding: true }],
      [{ binding: false, reason: "RESTRICTION_SUPERSEDED" }],
      ["Notify the principal", "idle"],
      ["idle violation", true],
      ["SPEND_CAP_EXCEEDED"],
    ]],
    ["both guards on one payment", bothGuards, [["sent", 6_000_000n]]],
  ])("run %s", async (_name, code, output) => {
    expect(await run(first + code, date)).toEqual([paid, ...output]);
  });
});

it("cover every example of the README and of the fact check", () => {
  expect([others, otherFacts]).toEqual([[], []]);
});

describe("a host that copies the README", () => {
  const stale = (name: string) => ({ name, status: "unknown", reason: "READ_STALE" });

  it("refuses if a source takes longer to answer than a read may be old", async () => {
    const slow = surround(facts, { "rows.find(": "(wait(61), rows).find(" });
    expect(await run(first + slow, today)).toEqual([paid, [false, [stale("documentDate"), stale("recipient")]]]);
  });

  it("refuses if the mandate log takes that long", async () => {
    const slow = surround(facts, { "mailLog.append(event, previous)": "(wait(61), mailLog.append(event, previous))" });
    expect(await run(first + slow, today)).toEqual([paid, [false, [{ name: "recipient", status: "mismatch" }]]]);
  });

  it("allows the action if the sources take a second", async () => {
    const usual = surround(facts, { "rows.find(": "(wait(1), rows).find(" });
    expect(await run(first + usual, today)).toEqual([paid, [false, [{ name: "recipient", status: "mismatch" }]], ["send to", "anna@client.example"]]);
  });

  it.each<[string, string, Record<string, string>, unknown[]]>([
    ["the facts refuse the payment", "", { "amount: 6_000_000n, counterparty": "amount: 7_000_000n, counterparty" }, ["not sent", "FACT_MISMATCH", 0n]],
    ["a restriction binds before the reads", "", { "[unsourced]": "[ruled()]" }, ["not sent", "RESTRICTED", 0n]],
    ["a read goes stale after the budget was used", "", { "invoiceLog.append(event, previous)": "(wait(61), invoiceLog.append(event, previous))" }, ["ask a person", "FACT_UNKNOWN", 6_000_000n]],
    ["a ruling arrives during the reads", "during = ruled;", { "[unsourced]": "[proposal]" }, ["ask a person", "RESTRICTED", 6_000_000n]],
  ])("sees from `pay` whether the budget was used if %s", async (_when, before, edits, output) => {
    const principal = `
import { statementDigest } from "@fluxpointstudios/orynq-sdk-conduct";
const statement = { statementId: "p1", wordsDigest: statementDigest("Hold this payment.") };
const terms = { restrictionId: "review-2", effect: "hold", scope: [{ action: "payment", target: "supplier", lane: "purchasing" }], notAfter: unixSeconds() + 60n } as const;
const proposal: Restriction = { ...terms, authorDid: mandate.agentDid, basis: { kind: "principal", ...statement } };
let rulings: MemoryRulingLog;
let during = (): unknown => undefined;
const ruled = () => { if (rulings.read().length === 0) rulings.append({ kind: "grant", ...terms, ...statement }); return proposal; };
${before}
`;
    const example = surround(bothGuards, {
      "rulings: new MemoryRulingLog(": "rulings: rulings = new MemoryRulingLog(",
      "const value = invoices.get(": "during(); const value = invoices.get(", ...edits,
    });
    expect(await run(first + principal + example, today)).toEqual([paid, output]);
  });

  it("keeps the mandate, the budget and the policy pin across a restart", async () => {
    vi.stubGlobal("savedLog", new MemoryGuardLog());
    const durable = surround(first, { "new MemoryGuardLog()": "savedLog" });
    const start = new Date("2027-06-01T00:30:00Z"); // Both runs fall into one spend window.
    expect(await run(durable, start)).toEqual([paid]);
    const restarted = surround(durable, { 'history: "fresh"': "history: savedLog.history()" });
    const [again] = await run(restarted, new Date(start.getTime() + 3000));
    expect(again).toEqual([false, 1, { count: 2n, hash: expect.any(String) }]);

    const pinned = `${first}${facts}\nconsole.log(factPolicyRef);`;
    const pins = [await run(pinned, today), await run(pinned, new Date("2100-01-01T00:00:00Z"))].map(calls => calls.at(-1));
    expect(pins[0]).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
    expect(pins[1]).toEqual(pins[0]);
  });
});
