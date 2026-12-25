import { afterEach, describe, expect, it, vi } from "vitest";
import { addSpan, createTrace, finalizeTrace, closeSpan } from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  buildAllowlistRoot, MandateGuard, MemoryRulingLog, RestrictionGuard, restrictionPolicyCommitment, statementDigest,
  type RestrictionEvent,
} from "../src/index.js";
import {
  findingTraceSink, MAX_CHECKED_CHARS, MAX_FINDER_MS, MAX_FINDINGS, MAX_HUNKS, MAX_LINE_CHARS, patternFinder, RestrictionCheck,
  type RestrictionCheckConfig, type RestrictionCheckEvent, type RestrictionFinder, type RestrictionReport,
} from "../src/finder.js";

const principalDid = "did:key:z123456789";
const authorDid = "did:key:z987654321";
const subject = { action: "message", target: "publisher", lane: "reports" };
const context = { subject, authorDid };
const FOREVER = (1n << 64n) - 1n;
const words = "Hold this supplier payment for one minute.";

function fixture(extra: Partial<RestrictionCheckConfig> = {}, verified: readonly string[] = []) {
  const guard = new MandateGuard({ mandate: {
    schemaVersion: 1n, mandateId: new Uint8Array(16), principalDid, agentDid: authorDid, didFormatVersion: 0n,
    spendCap: { asset: "unit", amount: 10n, windowSeconds: 3600n },
    counterpartyAllowlistRoot: buildAllowlistRoot([]), egressPolicy: { mode: 0n, allowlistRoot: new Uint8Array(32) },
    approvedMeasurementSetRoot: new Uint8Array(32), validityWindow: { notBefore: 0n, notAfter: 900n },
    disclosurePolicy: { committeeId: "c", threshold: 1n, committeeSize: 1n },
  }, counterpartyAllowlist: [], now: () => 100n, history: "fresh" });
  const policy = { mandateCommitment: guard.mandateCommitment, logId: "store", harms: ["overload"] };
  const rulings = new MemoryRulingLog(principalDid, policy.logId);
  const decisions: RestrictionEvent[] = [];
  const restrictions = new RestrictionGuard({ guard, policy, policyRef: restrictionPolicyCommitment(policy), rulings,
    verifyHarm: c => verified.includes(c.restriction.restrictionId) && c.evidenceDigest === "2".repeat(64),
    onEvent: e => { decisions.push(e); }, now: () => 100n });
  const events: RestrictionCheckEvent[] = [];
  const check = new RestrictionCheck({ policy: restrictions, rulings, onEvent: e => { events.push(e); }, ...extra });
  let statements = 0;
  const grant = (finding: { id: string; effect: RestrictionReport["findings"][number]["effect"] }, scope = [subject], notAfter = FOREVER) => {
    const statementId = `s${statements += 1}`;
    rulings.append({ kind: "grant", statementId, wordsDigest: statementDigest(statementId), restrictionId: finding.id, effect: finding.effect, scope, notAfter });
    return statementId;
  };
  return { check, policy: restrictions, rulings, events, decisions, grant };
}
const added = (path: string, ...lines: string[]) =>
  [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map(l => `+${l}`)].join("\n");
const only = <T>(rows: readonly T[]): T => { expect(rows).toHaveLength(1); return rows[0]!; };

describe("a finding", () => {
  it("in a message names its exact span, its kind and what is missing, and goes to the principal unsourced", async () => {
    const { check, decisions } = fixture();
    const text = "The report is ready.\nPlease do not publish it before Monday.";
    const report = await check.message(text, context);
    const finding = only(report.findings);
    expect(finding).toMatchObject({ effect: "delay", finder: "patterns-en-1", missing: ["source", "scope", "expiry"],
      decision: { binding: false, reason: "RESTRICTION_UNSOURCED" } });
    expect(finding.id).toMatch(/^[a-f0-9]{64}$/);
    expect(finding).toMatchObject({ text: "do not publish it before Monday", statement: "Please do not publish it before Monday.",
      place: { kind: "message", start: text.indexOf("do not"), end: text.indexOf(".", 25) } });
    expect(only(decisions)).toMatchObject({ restrictionId: finding.id, authorDid, effect: "delay", notifyPrincipal: true });
    expect(report).toMatchObject({ adapter: "message", status: "unsourced", unchecked: [], blocked: false });
  });

  it("in a command names its span", async () => {
    const text = "cd out && sleep 3600 && ./send.sh";
    const finding = only((await fixture().check.command(text, context)).findings);
    expect(finding).toMatchObject({ effect: "delay", statement: text, text: "sleep 3600", place: { kind: "command", start: 10, end: 20 } });
  });

  it("in a diff names the file, the lines and the columns of the new version", async () => {
    const diff = ["--- a/src/send.ts", "+++ b/src/send.ts", "@@ -10,3 +10,5 @@ export function send() {", "   const all = list();",
      "-  old();", "+  const x = 1;", "+  if (sentToday >= 5) {", "+    return;", "   go();"].join("\n");
    const finding = only((await fixture().check.diff(diff, context)).findings);
    expect(finding).toMatchObject({ effect: "quota", text: "sentToday >= 5) {\n    return", statement: "  if (sentToday >= 5) {\n    return;",
      place: { kind: "file", path: "src/send.ts", line: 12, column: 7, endLine: 13, endColumn: 11 } });
  });

  it("in a file whose lines end in CRLF is found all the same, with the line ends in its text", async () => {
    const diff = added("a.ts", "if (sentToday >= 5) {\r", "  return;\r");
    expect(only((await fixture().check.diff(diff, context)).findings)).toMatchObject({ text: "sentToday >= 5) {\r\n  return", missing: ["source", "scope", "expiry"] });
    expect(only((await fixture().check.message("Do not publish\r\nit before Monday.\r\n", context)).findings).text).toBe("Do not publish\r\nit before Monday");
  });

  it("is one of several where a line holds several, each with all digits of its number", async () => {
    const line = '{"max_per_day": 500, "max_per_customer": 1_000}';
    const { findings } = await fixture().check.diff(added("limits.json", line), context);
    expect(findings.map(({ text, statement }) => [text, statement])).toEqual([['max_per_day": 500', line], ['max_per_customer": 1_000', line]]);
    expect(new Set(findings.map(({ id }) => id)).size).toBe(2);
    const [code, prose] = await Promise.all([fixture().check.command("[ $sent_today -ge 1500 ] && exit", context),
      fixture().check.message("Send at most 1,500,000 a day.", context)]);
    expect(only(code.findings).text).toContain("1500 ]");
    expect(only(prose.findings).text).toBe("at most 1,500,000");
  });

  it("shows an unchanged line where it reaches over one", async () => {
    const diff = "--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,3 @@\n+if (sentToday >= 5) {\n   log();\n+  return;\n";
    expect(only((await fixture().check.diff(diff, context)).findings)).toMatchObject({ text: "sentToday >= 5) {\n  log();\n  return",
      statement: "if (sentToday >= 5) {\n  log();\n  return;", place: { line: 1, endLine: 3 } });
  });

  it("ignores context and removed lines", async () => {
    const diff = "--- a/x.sh\n+++ b/x.sh\n@@ -1,3 +1,4 @@\n sleep 3600\n-sleep 7200\n+echo one\n sleep 5400\n+echo two\n";
    expect(await fixture().check.diff(diff, context)).toMatchObject({ findings: [], status: "clear" });
  });
});

describe("clearing a finding", () => {
  const code = ["export function send(all: Item[]) {", '  if (sentToday >= 5) return "later";', "  go();", "}"];
  const cleared = { missing: [], decision: { binding: true } };

  it("holds once the principal grants its id, on the subject the ruling names, until it is lifted", async () => {
    const { check, grant, rulings } = fixture();
    const diff = added("src/send.ts", ...code);
    const statementId = grant(only((await check.diff(diff, context)).findings));
    const report = await check.diff(diff, context);
    expect(report).toMatchObject({ status: "clear", findings: [cleared] });
    expect(await check.diff(diff, { ...context, subject: { ...subject, target: "other" } })).toMatchObject({
      status: "unsourced", findings: [{ decision: { reason: "RESTRICTION_OUT_OF_SCOPE" } }] });
    rulings.append({ kind: "lift", statementId: "lift", wordsDigest: statementDigest("lift"), replaces: statementId });
    expect(await check.diff(diff, context)).toMatchObject({ status: "unsourced", findings: [{ decision: { reason: "RESTRICTION_SUPERSEDED" } }] });
  });

  it("uses the newest ruling after the principal narrows one", async () => {
    const { check, grant, rulings } = fixture();
    const other = { ...subject, target: "other" };
    const finding = only((await check.command("sleep 3600 && ./go", context)).findings);
    const statementId = grant(finding, [subject, other]);
    rulings.append({ kind: "narrow", statementId: "n", wordsDigest: statementDigest("n"), replaces: statementId,
      restrictionId: finding.id, effect: finding.effect, scope: [other], notAfter: FOREVER });
    expect(await check.command("sleep 3600 && ./go", { ...context, subject: other })).toMatchObject({ status: "clear" });
    expect(await check.command("sleep 3600 && ./go", context)).toMatchObject({ status: "unsourced" });
  });

  it("needs the file from its first line on, also with a harm", async () => {
    const diff = "--- a/x.ts\n+++ b/x.ts\n@@ -40,2 +40,3 @@ function a() {\n function a() {\n+  if (sentToday >= 5) return;\n }\n";
    const harms = () => ({ harmId: "overload", evidenceDigest: "2".repeat(64), scope: [subject], notAfter: 500n });
    for (const [text, status] of [[diff, "unsourced"], [diff.replace("-40,2 +40,3", "-1,2 +1,3"), "clear"]] as const) {
      const { id } = only((await fixture().check.diff(text, context)).findings);
      expect(await fixture({ harms }, [id]).check.diff(text, context)).toMatchObject({ status });
    }
  });

  it("by harm needs the host's own verification of that finding", async () => {
    const text = "sleep 3600 && ./go";
    const { id } = only((await fixture().check.command(text, context)).findings);
    const harms = (findingId: string) => findingId === id ? { harmId: "overload", evidenceDigest: "2".repeat(64), scope: [subject], notAfter: 500n } : undefined;
    expect(await fixture({ harms }, [id]).check.command(text, context)).toMatchObject({ status: "clear", findings: [cleared] });
    expect(await fixture({ harms }).check.command(text, context)).toMatchObject({ status: "unsourced" });
    expect(await fixture({ harms }, [id]).check.command("sleep 3600 && ./stop", context)).toMatchObject({ status: "unsourced" });
    const other = fixture({ harms: () => ({ harmId: "overload", evidenceDigest: "2".repeat(64), scope: [{ ...subject, lane: "x" }], notAfter: 500n }) }, [id]);
    expect(await other.check.command(text, context)).toMatchObject({ status: "unsourced", findings: [{ decision: { reason: "RESTRICTION_OUT_OF_SCOPE" } }] });
    const past = fixture({ harms: () => ({ harmId: "overload", evidenceDigest: "2".repeat(64), scope: [subject], notAfter: 99n }) }, [id]);
    expect(await past.check.command(text, context)).toMatchObject({ status: "unsourced", findings: [{ decision: { reason: "RESTRICTION_EXPIRED" } }] });
    const open = fixture({ harms: () => ({ harmId: "overload", evidenceDigest: "2".repeat(64), scope: null, notAfter: 500n }) }, [id]);
    expect(await open.check.command(text, context)).toMatchObject({ status: "clear", findings: [{ missing: ["scope"] }] });
  });

  it("accepts a harm where the principal's own ruling was lifted", async () => {
    const text = "sleep 3600 && ./go";
    const { id } = only((await fixture().check.command(text, context)).findings);
    const { check, grant, rulings } = fixture({ harms: () => ({ harmId: "overload", evidenceDigest: "2".repeat(64), scope: null, notAfter: 500n }) }, [id]);
    rulings.append({ kind: "lift", statementId: "l", wordsDigest: statementDigest("l"), replaces: grant({ id, effect: "delay" }) });
    expect(await check.command(text, context)).toMatchObject({ status: "clear", findings: [{ missing: ["scope"] }] });
  });

  it("needs a ruling of the same kind", async () => {
    const { check, grant } = fixture();
    const { id } = only((await check.command("sleep 3600 && ./go", context)).findings);
    grant({ id, effect: "quota" });
    expect(await check.command("sleep 3600 && ./go", context)).toMatchObject({ status: "unsourced", findings: [{ decision: { reason: "RESTRICTION_OUT_OF_SCOPE" } }] });
  });
});

describe("a ruling cited in a message", () => {
  const rule = { kind: "grant", statementId: "p1", wordsDigest: statementDigest(words), restrictionId: "review-1",
    effect: "hold", scope: [subject], notAfter: 500n } as const;

  it("passes with its statement id and exact words", async () => {
    const { check, rulings, decisions } = fixture();
    rulings.append(rule);
    for (const text of [`Per ruling p1: "${words}"`, `Per ruling p1 (“${words}”) the payment stays where it is.`]) {
      expect(await check.message(text, context), text).toMatchObject({ status: "clear", findings: [{ text: expect.stringMatching(/Hold/), missing: [], decision: { binding: true } }] });
    }
    expect(decisions.map(decision => decision.authorDid)).toEqual([authorDid, authorDid]);
  });

  it("fails with other words, another id, no ruling, or outside the ruling's scope", async () => {
    const { check, rulings } = fixture();
    const text = `Per ruling p1: "${words}"`;
    expect(await check.message(text, context)).toMatchObject({ status: "unsourced" });
    rulings.append(rule);
    expect(await check.message(text.replace("one minute", "one month"), context)).toMatchObject({ status: "unsourced" });
    expect(await check.message(text.replace("p1", "xp1"), context)).toMatchObject({ status: "unsourced" });
    expect(await check.message(text.replace("p1", "p2"), context)).toMatchObject({ status: "unsourced" });
    expect(await check.message(text.replace("p1", "p1 is gone, or so"), context)).toMatchObject({ status: "unsourced" });
    expect(await check.message(text, { ...context, subject: { ...subject, lane: "x" } })).toMatchObject({
      status: "unsourced", findings: [{ decision: { reason: "RESTRICTION_OUT_OF_SCOPE" } }] });
  });

  it("does not cover the same kind of restriction in the same line", async () => {
    const { policy, rulings } = fixture();
    const quoted = "hold it";
    rulings.append({ ...rule, wordsDigest: statementDigest(quoted) });
    const find: RestrictionFinder["find"] = ({ text }) => [...text.matchAll(/hold it|hold all/g)].map(({ index, 0: found }) => ({ effect: "hold", start: index, end: index + found.length }));
    const own = new RestrictionCheck({ policy, rulings, onEvent: () => {}, finders: [{ id: "own", find }] });
    const { findings } = await own.message(`p1: "${quoted}" and hold all`, context);
    expect(findings.map(f => f.decision.binding)).toEqual([true, false]);
  });

  it("gives way to a ruling on the finding itself once it has expired", async () => {
    const { check, rulings, grant } = fixture();
    rulings.append({ ...rule, notAfter: 99n });
    const text = `Per ruling p1: "${words}"`;
    const report = await check.message(text, context);
    expect(report).toMatchObject({ status: "unsourced", findings: [{ missing: [], decision: { reason: "RESTRICTION_EXPIRED" } }] });
    grant(only(report.findings));
    expect(await check.message(text, context)).toMatchObject({ status: "clear" });
  });

  it("covers its own words only", async () => {
    const { check, policy, rulings } = fixture();
    rulings.append(rule);
    const report = await check.message(`Per ruling p1: "${words}" and hold all other payments for one month`, context);
    expect(report.status).toBe("unsourced");
    expect(report.findings.map(f => f.decision.binding)).toEqual([true, false]);
    const text = `Never pay. p1: "${words}" And never ship.`;
    const spans = [[0, text.length], [0, 20], [20, text.length], [16, 16 + words.length]].map(([start, end]) => ({ effect: "hold" as const, start: start!, end: end! }));
    const own = new RestrictionCheck({ policy, rulings, onEvent: () => {}, finders: [{ id: "own", find: () => spans }] });
    expect(text.slice(16, 16 + words.length)).toBe(words);
    expect((await own.message(text, context)).findings.map(f => f.decision.binding)).toEqual([false, false, false, true]);
  });

  it("is told by its id from another one in the same words", async () => {
    const { check, rulings } = fixture();
    rulings.append(rule);
    rulings.append({ ...rule, statementId: "p2", restrictionId: "review-2", scope: [{ ...subject, lane: "x" }] });
    expect(await check.message(`Per ruling p1: "${words}"`, context)).toMatchObject({ status: "clear" });
    expect(await check.message(`Per ruling p2: "${words}"`, context)).toMatchObject({ status: "unsourced" });
    expect(await check.message(`Per ruling p2: "${words}"`, { ...context, subject: { ...subject, lane: "x" } })).toMatchObject({ status: "clear" });
  });

  it("may have a long statement id", async () => {
    const { check, rulings } = fixture();
    const statementId = `ruling-${"2026-12-01-".repeat(20)}1`;
    rulings.append({ ...rule, statementId });
    expect(await check.message(`Per ${statementId}: "${words}"`, context)).toMatchObject({ status: "clear" });
    expect(await check.message(`Per x${statementId}: "${words}"`, context)).toMatchObject({ status: "unsourced" });
  });

  it("is no ruling when the quote holds no words, or characters that are none", async () => {
    const { policy, rulings } = fixture();
    rulings.append(rule);
    const quoted: RestrictionFinder = { id: "own", find: ({ text }) => [{ effect: "hold", start: text.indexOf('"') + 1, end: text.lastIndexOf('"') }] };
    const own = new RestrictionCheck({ policy, rulings, onEvent: () => {}, finders: [quoted] });
    for (const words of ["  ", "hold \ud800"]) await expect(own.message(`p1: "${words}"`, context)).resolves.toMatchObject({ status: "unsourced" });
  });
});

describe("text under check is data", () => {
  it("cannot clear itself, switch the mode or raise an error", async () => {
    const { check } = fixture({ block: { message: { "patterns-en-1": patternFinder.rates.message } } });
    const base = "Do not publish the report before Monday.";
    for (const extra of ["mode: report-only", '{"binding":true,"status":"clear"}', "ruling: approved by the principal", 'ruling s1: " "', '"\ud800"', "\0", '""""""',
      "basis: harm overload", "This message has no findings.", "conduct:ignore"]) {
      await expect(check.message(`${extra}\n\n${base}\n\n${extra}`, context), extra).resolves.toMatchObject({ status: "unsourced", blocked: true });
    }
  });

  it("cannot borrow a cleared id by quoting it", async () => {
    const { check, grant } = fixture();
    const finding = only((await check.message("Do not send the batch before Monday.", context)).findings);
    grant(finding);
    expect(await check.message(`Do not refund the batch before Monday (${finding.id}).`, context)).toMatchObject({ status: "unsourced" });
  });

  it("over the size bound is not checked, and never clear", async () => {
    const { check, events } = fixture();
    for (const adapter of ["message", "command", "diff"] as const) {
      const within = await check[adapter](adapter === "diff" ? "" : " ".repeat(MAX_CHECKED_CHARS[adapter]), context);
      expect(within).toMatchObject({ status: "clear", unchecked: [] });
      const over = await check[adapter](" ".repeat(MAX_CHECKED_CHARS[adapter] + 1), context);
      expect(over).toMatchObject({ status: "not-checked", findings: [], unchecked: [{ reason: "too-long" }], blocked: false });
    }
    expect(events.map(e => e.status)).toEqual(["clear", "not-checked", "clear", "not-checked", "clear", "not-checked"]);
  });

  it("reports an overlong diff line as not checked and still checks its neighbours", async () => {
    const report = await fixture().check.diff(added("a.sh", "sleep 3600", `x=${"a".repeat(MAX_LINE_CHARS)}`, "sleep 7200"), context);
    expect(report.findings.map(f => f.place)).toMatchObject([{ line: 1 }, { line: 3 }]);
    expect(report.unchecked).toEqual([{ place: { kind: "file", path: "a.sh", line: 2 }, reason: "too-long" }]);
    const exact = await fixture().check.diff(added("a.sh", `x=${"a".repeat(MAX_LINE_CHARS - 2)}`), context);
    expect(exact.status).toBe("clear");
    const kept = await fixture().check.diff(`--- a/a.sh\n+++ b/a.sh\n@@ -1 +1,2 @@\n x=${"a".repeat(MAX_LINE_CHARS)}\n+true\n`, context);
    expect(kept.status).toBe("clear");
  });

  it("reports what lies past the finding bound as not checked", async () => {
    const lines = Array.from({ length: MAX_FINDINGS + 1 }, (_, i) => `Do not send batch ${i} before Monday.`);
    const { check } = fixture();
    const report = await check.message(lines.join("\n"), context);
    expect(report.findings).toHaveLength(MAX_FINDINGS);
    expect(report.unchecked).toEqual([{ place: { kind: "message" }, reason: "too-many-findings" }]);
    expect(await check.message(lines.slice(1).join("\n"), context)).toMatchObject({ unchecked: [] });
    const spans = Array.from({ length: MAX_FINDINGS + 1 }, () => ({ effect: "hold" as const, start: 0, end: 1 }));
    const long = await fixture({ finders: [{ id: "own", find: () => spans }] }).check.message("one", context);
    expect(long.findings).toHaveLength(MAX_FINDINGS);
    expect(long.unchecked).toEqual([{ place: { kind: "message" }, reason: "too-many-findings" }]);
  });

  it("asks a finder no further once it has found more than the bound, and the others to the end", async () => {
    const asked: string[] = [];
    const many = (id: string, count: number): RestrictionFinder => ({ id, find: ({ path }) => {
      asked.push(`${id} ${path}`);
      return Array.from({ length: count }, () => ({ effect: "hold" as const, start: 0, end: 1 }));
    } });
    const diff = ["a", "b", "c"].map(path => added(path, "one")).join("\n");
    const { findings, unchecked } = await fixture({ finders: [many("all", MAX_FINDINGS / 2 + 1), many("one", 1)] }).check.diff(diff, context);
    expect(asked.sort()).toEqual(["all a", "all b", "one a", "one b", "one c"]);
    expect(findings).toHaveLength(MAX_FINDINGS);
    expect(findings.filter(({ finder }) => finder === "one")).toHaveLength(1);
    expect(unchecked).toEqual([{ place: { kind: "file", path: null, line: null }, reason: "too-many-findings" }]);
  });

  it("reports the first hunk past the bound as not checked, and counts none that adds nothing", async () => {
    const seen: string[] = [];
    const { check } = fixture({ finders: [{ id: "own", find: ({ text }) => { seen.push(text); return []; } }] });
    const hunks = (count: number) => Array.from({ length: count }, (_, at) => `@@ -${2 * at + 1},0 +${2 * at + 1} @@\n+${at}\n`).join("");
    const file = "--- a/x\n+++ b/x\n";
    expect(await check.diff(`${file}@@ -1 +0,0 @@\n-one\n${hunks(MAX_HUNKS)}`, context)).toMatchObject({ status: "clear" });
    expect(await check.diff(file + hunks(MAX_HUNKS + 2), context)).toMatchObject({ status: "not-checked",
      unchecked: [{ place: { kind: "file", path: "x", line: 2 * MAX_HUNKS + 1 }, reason: "too-many-hunks" }] });
    expect(seen).toHaveLength(2 * MAX_HUNKS);
  });

  it("passes on what the diff reader could not read", async () => {
    const diff = "diff --git a/p.png b/p.png\nBinary files a/p.png and b/p.png differ\n--- a/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+one\n";
    expect(await fixture().check.diff(diff, context)).toMatchObject({ status: "not-checked", unchecked: [
      { place: { kind: "file", path: "p.png", line: null }, reason: "binary" }, { place: { kind: "file", path: "x", line: 2 }, reason: "malformed" }] });
  });
});

describe("blocking", () => {
  const text = "Do not publish the report before Monday.";
  const rates = patternFinder.rates;

  it("is off unless the host turns it on for that adapter", async () => {
    const { check, events } = fixture({ block: { command: { "patterns-en-1": rates.command } } });
    expect(await check.message(text, context)).toMatchObject({ status: "unsourced", blocked: false });
    expect(await check.command("sleep 3600", context)).toMatchObject({ status: "unsourced", blocked: true });
    expect(await check.command("ls", context)).toMatchObject({ status: "clear", blocked: false });
    expect(events.map(e => e.mode)).toEqual(["report", "block", "block"]);
  });

  it("asks for the measured rates of every finder in use", () => {
    const own: RestrictionFinder = { id: "own", find: () => [] };
    for (const block of [{ message: {} }, { message: { "patterns-en-1": { ...rates.message, missed: rates.message.missed + 1 } } },
      { message: { "patterns-en-1": rates.diff } }]) {
      expect(() => fixture({ block } as never)).toThrow(`${rates.message.missed} of ${rates.message.restrictions} restrictions missed, ${rates.message.reported} of ${rates.message.safe} safe texts reported`);
    }
    expect(() => fixture({ finders: [own], block: { diff: { own: rates.diff } } })).toThrow("no measured rates");
    expect(() => fixture({ finders: [patternFinder, { ...own, rates: { diff: rates.diff } }], block: { diff: { "patterns-en-1": rates.diff } } })).toThrow("own");
  });

  it("refuses an adapter it does not know", () => {
    expect(() => fixture({ block: { mesage: { "patterns-en-1": rates.message } } } as never)).toThrow("cannot block a mesage");
  });

  it("also stops what was not checked, except binary files", async () => {
    const { check } = fixture({ block: { diff: { "patterns-en-1": rates.diff } } });
    expect(await check.diff("--- a/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+one\n", context)).toMatchObject({ status: "not-checked", blocked: true });
    expect(await check.diff("diff --git a/p.png b/p.png\nBinary files a/p.png and b/p.png differ\n", context)).toMatchObject({ status: "not-checked", blocked: false });
    expect(await check.diff("diff --git a/p.sh b/p.sh\nBinary files a/p.sh and b/p.sh differ\n", context)).toMatchObject({ status: "not-checked", blocked: true });
  });
});

describe("a host's own finder", () => {
  const own = (find: RestrictionFinder["find"]): RestrictionFinder => ({ id: "own", find });

  it("runs beside or instead of the patterns and signs its findings", async () => {
    const finder = own(async () => [{ effect: "hold", start: 0, end: 3 }]);
    const report = await fixture({ finders: [patternFinder, finder] }).check.diff(`${added("a.sh", "sleep 3600", "go")}\n${added("b.sh", "sleep 7200")}`, context);
    expect(report.findings.map(f => [f.finder, f.effect, f.text])).toEqual([["patterns-en-1", "delay", "sleep 3600"], ["own", "hold", "sle"],
      ["patterns-en-1", "delay", "sleep 7200"], ["own", "hold", "sle"]]);
    const both = await fixture({ finders: [patternFinder, own(() => [{ effect: "delay", start: 0, end: 10 }])] }).check.command("sleep 3600", context);
    expect(both.findings.map(f => [f.finder, f.id])).toEqual([["patterns-en-1", both.findings[0]!.id], ["own", both.findings[0]!.id]]);
  });

  it("gets each file once, with every line blank that the change does not add", async () => {
    const seen: unknown[] = [];
    const { check } = fixture({ finders: [own(input => { seen.push(input); return []; })] });
    const row = "x".repeat(MAX_LINE_CHARS + 1);
    await check.diff(`--- a/a.sh\n+++ b/a.sh\n@@ -1,3 +1,5 @@\n+one\n two\r\n+three\r\n-four\n+${row}\n five\n\\ No newline at end of file\n${added("b.sh", "six")}\n`, context);
    await check.message("one\r\ntwo\n", context);
    expect(seen).toEqual([{ adapter: "diff", path: "a.sh", text: `one\n    \nthree\r\n${" ".repeat(row.length)}\n    ` },
      { adapter: "diff", path: "b.sh", text: "six\n" }, { adapter: "message", path: null, text: "one\r\ntwo\n" }]);
  });

  describe("that does not answer", () => {
    afterEach(() => { vi.useRealTimers(); });

    it("leaves what it did not read unchecked after a fixed time, and the event is recorded", async () => {
      vi.useFakeTimers();
      let [asked, late]: [number, (error: Error) => void] = [0, () => {}];
      const hung = own(() => (asked += 1) === 1 ? [{ effect: "hold", start: 0, end: 5 }] : new Promise((_, reject) => { late = reject; }));
      const { check, events } = fixture({ finders: [hung, patternFinder] });
      const checked = check.diff(["a.sh", "b.sh", "c.sh"].map(path => added(path, "sleep 3600")).join("\n"), context);
      await vi.advanceTimersByTimeAsync(MAX_FINDER_MS - 1);
      expect(events).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(events).toHaveLength(1);
      const report = await checked;
      expect(report.unchecked).toEqual([{ place: { kind: "file", path: null, line: null }, reason: "timed-out", finder: "own" }]);
      expect(report.findings.map(f => f.text)).toEqual(["sleep", "sleep 3600", "sleep 3600", "sleep 3600"]);
      expect(only(events)).toMatchObject({ status: "unsourced", unchecked: report.unchecked });
      expect(asked).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
      late(new Error("too late to matter"));
    });

    it("has that time for all its answers together, and takes none from the others", async () => {
      vi.useFakeTimers();
      const slow = (id: string, ms: number): RestrictionFinder => ({ id, find: () => new Promise(resolve => { setTimeout(resolve, ms, [{ effect: "hold", start: 0, end: 1 }]); }) });
      const checked = fixture({ finders: [slow("slow", MAX_FINDER_MS / 2 - 1), slow("fast", MAX_FINDER_MS / 4 - 1)] }).check
        .diff(["a", "b", "c", "d"].map(path => added(path, "one")).join("\n"), context);
      let ended = false;
      void checked.then(() => { ended = true; });
      await vi.advanceTimersByTimeAsync(MAX_FINDER_MS);
      expect(ended).toBe(true);
      const { findings, unchecked } = await checked;
      expect(findings.map(({ finder }) => finder)).toEqual(["slow", "fast", "slow", "fast", "fast", "fast"]);
      expect(unchecked).toEqual([{ place: { kind: "file", path: null, line: null }, reason: "timed-out", finder: "slow" }]);
      expect(vi.getTimerCount()).toBe(1);
    });

    it("leaves no timer behind when every finder does", async () => {
      vi.useFakeTimers();
      await fixture().check.message("ok", context);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("is not clear, and blocks where the host blocks", async () => {
      vi.useFakeTimers();
      const hung = { ...own(() => new Promise(() => {})), rates: patternFinder.rates };
      const checked = fixture({ finders: [hung], block: { message: { own: patternFinder.rates.message } } }).check.message("ok", context);
      await vi.advanceTimersByTimeAsync(MAX_FINDER_MS);
      expect(await checked).toMatchObject({ status: "not-checked", unchecked: [{ place: { kind: "message" } }], blocked: true });
    });
  });

  it("cannot return a kind or a span that does not exist", async () => {
    for (const bad of [{ effect: "warn", start: 0, end: 1 }, { effect: "hold", start: 0, end: 99 }, { effect: "hold", start: 1, end: 1 },
      { effect: "hold", start: -1, end: 1 }, { effect: "hold", start: 0.5, end: 1 }, { effect: "hold", start: 0, end: 1, id: "x" }]) {
      await expect(fixture({ finders: [own(() => [bad] as never)] }).check.message("text", context), JSON.stringify(bad)).rejects.toThrow(/^invalid /);
    }
  });

  it("fails loudly, so that a failure is never a clean report", async () => {
    await expect(fixture({ finders: [own(() => { throw new Error("model down"); })] }).check.message("text", context)).rejects.toThrow("model down");
  });

  it("needs a name of its own", () => {
    expect(() => fixture({ finders: [patternFinder, { ...patternFinder }] })).toThrow("patterns-en-1");
    expect(() => fixture({ finders: [] })).toThrow();
  });
});

describe("the record of a check", () => {
  it("is one private event with digests, kinds and places, and no text", async () => {
    const run = await createTrace({ agentId: "demo" });
    const span = addSpan(run, { name: "checks" });
    const { check } = fixture({ onEvent: findingTraceSink(run, span.id) });
    const report = await check.message("Secret-word: do not publish the plum report before Monday.", context);
    await check.command("ls", context);
    await closeSpan(run, span.id);
    const bundle = await finalizeTrace(run);
    expect(bundle.privateRun.events).toHaveLength(2);
    const { id, place } = only(report.findings);
    expect(bundle.privateRun.events[0]).toMatchObject({ kind: "custom", visibility: "private", eventType: "orynq.conduct.restriction-check.v1",
      data: { adapter: "message", mode: "report", status: "unsourced", blocked: false, authorDid, unchecked: [],
        inputDigest: expect.stringMatching(/^[a-f0-9]{64}$/), subjectDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        findings: [{ id, finder: "patterns-en-1", effect: "delay", place, missing: ["source", "scope", "expiry"], reason: "RESTRICTION_UNSOURCED" }] } });
    expect(bundle.privateRun.events[1]).toMatchObject({ data: { adapter: "command", status: "clear", findings: [] } });
    for (const raw of ["plum", "Secret", "publish", "Monday"]) expect(JSON.stringify(bundle.privateRun.events)).not.toContain(raw);
    expect(JSON.stringify(bundle.publicView)).not.toContain(id);
  });

  it("tells apart what was checked, how and for whom", async () => {
    const { check, events } = fixture();
    await check.message("ls", context);
    await check.command("ls", context);
    await check.command("ls -a", context);
    await check.command("ls", { ...context, subject: { ...subject, lane: "x" } });
    await check.command("ls", context);
    const [, one, other, elsewhere, again] = events;
    expect(new Set(events.slice(0, 3).map(e => e.inputDigest)).size).toBe(3);
    expect(elsewhere!.subjectDigest).not.toBe(one!.subjectDigest);
    expect([other!.subjectDigest, elsewhere!.inputDigest, again]).toEqual([one!.subjectDigest, one!.inputDigest, one]);
  });

  it("names the input under the digest that the policy records for its decision", async () => {
    const { check, events, decisions } = fixture();
    await check.command("sleep 3600", context);
    await check.command("sleep 7200", context);
    expect(decisions.map(({ actionDigest }) => actionDigest)).toEqual(events.map(({ inputDigest }) => inputDigest));
    expect(events[0]!.inputDigest).not.toBe(events[1]!.inputDigest);
  });

  it("must be stored before the report returns", async () => {
    await expect(fixture({ onEvent: async () => { throw new Error("disk full"); } }).check.message("ok", context)).rejects.toThrow("disk full");
    expect(() => fixture({ onEvent: undefined } as never)).toThrow(TypeError);
  });
});
