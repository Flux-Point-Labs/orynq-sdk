import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const [first, ...continued] = [...readme.matchAll(/^```ts\n(.*?)^```$/gms)].map(match => match[1]!);

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

/** Runs an example as a module of its own on the given date and returns what it logged. */
async function run(code: string, date: Date): Promise<unknown[][]> {
  const dir = mkdtempSync(join(tmpdir(), "conduct-readme-"));
  dirs.push(dir);
  const file = join(dir, "example.ts");
  writeFileSync(file, code);
  vi.useFakeTimers({ now: date, toFake: ["Date"] });
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await import(pathToFileURL(file).href);
  return log.mock.calls;
}

const paid = [true, 1, { count: 1n, hash: expect.stringMatching(/^[a-f0-9]{64}$/) }];
const outputs: Record<string, unknown[][]> = {
  FactGuard: [
    [false, [{ name: "recipient", status: "mismatch" }]],
    ["send to", "anna@client.example"],
  ],
  RestrictionGuard: [
    [{ binding: false, reason: "RESTRICTION_UNSOURCED" }],
    [{ binding: true }],
    [{ binding: false, reason: "RESTRICTION_SUPERSEDED" }],
    ["Notify the principal", "idle"],
    ["idle violation", true],
    ["SPEND_CAP_EXCEEDED"],
  ],
};

describe.each([["today", new Date()], ["in 2100", new Date("2100-01-01T00:00:00Z")]])("the README examples %s", (_when, date) => {
  it("authorizes the first payment", async () => {
    expect(await run(first!, date)).toEqual([paid]);
  });

  it.each(Object.entries(outputs))("continues with %s", async (subject, output) => {
    const examples = continued.filter(code => code.includes(`new ${subject}(`));
    expect(examples).toHaveLength(1);
    expect(await run(first! + examples[0]!, date)).toEqual([paid, ...output]);
  });
});

it("covers every README example", () => {
  expect(continued).toHaveLength(Object.keys(outputs).length);
});
