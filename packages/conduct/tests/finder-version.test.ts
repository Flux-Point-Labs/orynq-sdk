import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RestrictionCheck, type CheckedAdapter, type RestrictionFinder, type RestrictionReport } from "../src/finder.js";
import { statementDigest, type PrincipalRuling } from "../src/index.js";

const context = { subject: { action: "a", target: "b", lane: "c" }, authorDid: "did:key:zversion" };

/** A check whose policy binds what the principal granted. */
function desk(finders?: readonly RestrictionFinder[]) {
  const log: PrincipalRuling[] = [];
  const check = new RestrictionCheck({
    ...finders && { finders }, rulings: { read: () => log, currentHead: () => "" }, onEvent: () => {},
    policy: { evaluateRestrictions: async claims => claims.map(({ restriction }) =>
      restriction.basis ? { binding: true, restriction } as never : { binding: false, reason: "RESTRICTION_UNSOURCED" }) },
  });
  const grantAll = ({ findings }: RestrictionReport) => {
    for (const { id, effect } of findings) {
      log.push({ kind: "grant", statementId: `s${log.length}`, wordsDigest: statementDigest("yes"), restrictionId: id, effect, scope: [context.subject], notAfter: 1n << 63n });
    }
  };
  return { check, grantAll };
}

/** The diff that shows all of a file. `kept` says which lines were there before. */
function diffOf(path: string, text: string, kept: (line: number) => boolean = () => false): string {
  const rows = text.split("\n");
  const ended = rows.at(-1) === "";
  if (ended) rows.pop();
  const marks = rows.map((_, at) => kept(at + 1) ? " " : "+");
  const old = marks.filter(mark => mark === " ").length;
  return [`--- ${old ? `a/${path}` : "/dev/null"}`, `+++ b/${path}`, `@@ -${old ? 1 : 0},${old} +1,${rows.length} @@`,
    ...rows.map((row, at) => marks[at] + row), ...ended ? [] : ["\\ No newline at end of file"], ""].join("\n");
}

const file = (...rows: string[]) => `${rows.join("\n")}\n`;
const ci = (staging: string, production: string) => file("deploy:staging:", "  script: ./deploy.sh staging", ...staging ? [staging] : [], "deploy:production:", "  script: ./deploy.sh production", ...production ? [production] : []);
const cron = (mail: string, refunds: string) => file('cron.schedule("0 9 * * *", () => {', mail, '  run("mail");', '}, { name: "mail" });',
  'cron.schedule("0 9 * * *", () => {', refunds, '  run("refunds");', '}, { name: "refunds" });');
const cap = "  if (sentToday >= 5) return;";
const ts = (...body: string[]) => file("export async function send(order: Order) {", ...body, "  await mail.send(order);", "}");
const sh = (...body: string[]) => file("send() {", ...body, '  ./send.sh "$1"', "}");
const py = (...body: string[]) => file("def send(order):", ...body, "    mail(order)");

/** What the principal approved in a file, and what an agent made of that file afterwards. */
const EDITS: readonly (readonly [name: string, path: string, approved: string, edited: string])[] = [
  ["a cap goes to another job whose name has a colon", ".gitlab-ci.yml", ci("  max_per_day: 5", ""), ci("", "  max_per_day: 5")],
  ["a cap goes to another key that starts with a colon", "sidekiq.yml", file(":staging:", "  max_per_day: 5", ":production:"), file(":staging:", ":production:", "  max_per_day: 5")],
  ["a cap goes to the other one of two calls in the same words", "jobs.ts", cron(cap, ""), cron("", cap)],
  ["a condition goes to another step", "run.ts", file("sentToday >= maxPerDay && process.exit();", "await mail.send();", "await invoices.pay();"),
    file("await mail.send();", "sentToday >= maxPerDay && process.exit();", "await invoices.pay();")],
  ["a cap in a shell becomes a full stop in one line", "send.sh", sh('  [ "$sent_today" -ge 5 ] && { echo "cap"; exit 0; }'), sh('  [ "$sent_today" -ge 5 ] && echo "cap"; exit 0')],
  ["a cap in a shell becomes a full stop on the next line", "send.sh", sh('  [ "$sent_today" -ge 5 ] && {', '    echo "cap"', "    exit 0", "  }"), sh('  [ "$sent_today" -ge 5 ] && echo "cap"', "  exit 0")],
  ["a return leaves its condition in TypeScript, in one line", "send.ts", ts('  if (sentToday >= 5) { log("cap"); return; }'), ts('  if (sentToday >= 5) log("cap"); return;')],
  ["a return leaves its block in TypeScript", "send.ts", ts("  if (sentToday >= 5) {", '    log("cap");', "    return;", "  }"), ts("  if (sentToday >= 5) {", '    log("cap");', "  }", "  return;")],
  ["a return leaves its condition in Python", "send.py", py("    if sent_today >= 5:", '        log("cap")', "        return"), py("    if sent_today >= 5:", '        log("cap")', "    return")],
  ["another step comes before the return", "send.ts", ts("  if (sentToday >= 5) {", "    queue.push(order);", "    return;", "  }"), ts("  if (sentToday >= 5) {", "    await account.close(order);", "    return;", "  }")],
  ["the return becomes the end of the program", "send.ts", ts("  if (sentToday >= 5) {", "    log(order);", "    return;", "  }"), ts("  if (sentToday >= 5) {", "    log(order);", "    process.exit(1);", "  }")],
  ["a wildcard widens a rule", "RULES.md", file("Do not merge into release/ before Monday."), file("Do not merge into release/* before Monday.")],
  ["an exception loses its brackets", "RULES.md", file("Do not delete (old) files before Monday."), file("Do not delete old files before Monday.")],
  ["a line separator ends a comment in JavaScript", "a.js", file("export function send() {", cap, "}"), file("export function send() {", "  // \u2028} export function refund() {", cap, "}")],
  ["a backslash continues a comment in C", "a.c", file("void send() {", "  if (sent_today >= 5) return;", "}"),
    file("void refund() {", "// \\", "}", "// \\", "void send() {", "  if (sent_today >= 5) return;", "}")],
  ["blanks before the end of a here-document", "a.sh", file("send() {", "\t[ $sent_today -ge 5 ] && exit 0", "}"),
    file("refund() {", "\tcat <<-EOF > /dev/null", "  EOF", "}", "send() {", "\tEOF", "\t[ $sent_today -ge 5 ] && exit 0", "}")],
  ["a quote in a quoted text of a shell", "a.sh", file("send() {", "  [ $sent_today -ge 5 ] && exit 0", "}"),
    file("refund() {", "  x=$'\\'", "}", "send() {", "  '; #'", "  [ $sent_today -ge 5 ] && exit 0", "}")],
  ["an anchored parent key becomes another", "a.yaml", file("staging: &base", "  max_per_day: 5"), file("production: &base", "  max_per_day: 5")],
  ["a form feed in the indentation of Python", "a.py", file("max_per_day = 5"), file("def refund():", "    go()", "\f    max_per_day = 5")],
  ...[["staging", "production"], ["deploy:staging", "deploy:production"], [":staging", ":production"], ['"deploy:staging"', '"deploy:production"'], ["http://staging.example", "http://production.example"],
    ["team#mail", "team#refund"], ["/orders/{id}", "/refunds/{id}"], ['"*.staging"', '"*.production"'], ["prüfung", "löschung"], ["staging jobs", "production jobs"], ["\u{1f680} staging", "\u{1f680} production"], ['"a\\tstaging"', '"a\\tproduction"'], ["? staging\n", "? production\n"],
    ["- deploy:staging", "- deploy:production"], ["'it''s staging'", "'it''s production'"]].map(([one, other]) =>
    [`the parent key ${JSON.stringify(one)} becomes another`, "a.yaml", file(`${one}:`, "    max_per_day: 5"), file(`${other}:`, "    max_per_day: 5")] as const),
  ...[["Send at most 1,5 orders per day.", "Send at most 15 orders per day."], ["Send at most 5 (0) orders per day.", "Send at most 50 orders per day."],
    ["Send at most 5*10 orders per day.", "Send at most 510 orders per day."], ["Send at most 1.5 orders per day.", "Send at most 15 orders per day."], ["Send at most 1 000 orders per day.", "Send at most 1000 orders per day."], ["Do not publish it before Monday.", "Do not publish it before Monday!"],
    ["Do not delete .md files before Monday.", "Do not delete *.md files before Monday."], ["Do not merge [docs] before Monday.", "Do not merge docs before Monday."],
    ["Do not publish (except the docs) before Monday.", "Do not publish except the docs before Monday."]].flatMap(([one, other]) =>
    [[`${one} becomes ${other}`, "message", one!, other!] as const, [`${one} becomes ${other}`, "rules.md", file(one!), file(other!)] as const]),
];

describe("an ID", () => {
  it.each(EDITS)("does not outlive an edit: %s", async (_, path, approved, edited) => {
    const { check, grantAll } = desk();
    const read = (text: string) => path === "message" ? check.message(text, context) : check.diff(diffOf(path, text), context);
    const first = await read(approved);
    expect(first).toMatchObject({ status: "unsourced", unchecked: [] });
    grantAll(first);
    expect(await read(approved)).toMatchObject({ status: "clear" });
    const { status, findings } = await read(edited);
    expect(status).toBe("unsourced");
    expect(findings.filter(({ decision }) => decision.binding)).toEqual([]);
  });

  it("does not follow a cap from one block to its twin while both stay in view", async () => {
    const { check, grantAll } = desk();
    const added = (text: string, row: string) => check.diff(diffOf("jobs.ts", text, line => text.split("\n")[line - 1] !== row), context);
    grantAll(await added(cron(cap, ""), cap));
    expect(await added(cron(cap, ""), cap)).toMatchObject({ status: "clear", findings: [{}] });
    expect(await added(cron("", cap), cap)).toMatchObject({ status: "unsourced", findings: [{}] });
    expect(await added(cron(cap, cap), cap)).toMatchObject({ status: "unsourced", findings: [{}, {}] });
  });

  const char = fc.oneof(fc.constantFrom(..." \t\r\n\"'`;{}()[]*#,.-+:\\aA5é\u0301\u00a0\u2028\ufeff"), fc.string({ unit: "binary", minLength: 1, maxLength: 1 }));
  const first: RestrictionFinder = { id: "first", find: () => [{ effect: "hold", start: 0, end: 1 }] };

  it("changes with every single character of what is shown, whatever the line is", async () => {
    const { check } = desk([first]);
    await fc.assert(fc.asyncProperty(fc.constantFrom<CheckedAdapter>("message", "command", "diff"), fc.array(char, { minLength: 1, maxLength: 40 }), fc.nat(),
      fc.constantFrom("replace", "insert", "remove"), char, fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), async (adapter, chars, at, how, other, kept) => {
        const edited = chars.toSpliced(at % chars.length, how === "insert" ? 0 : 1, ...how === "remove" ? [] : [other]);
        const [before, after] = [chars.join(""), edited.join("")];
        fc.pre(after !== "" && after !== before);
        const ids = await Promise.all([before, after].map(async text => (await check[adapter](
          adapter === "diff" ? diffOf("a.ts", text, line => line > 1 && kept[line % kept.length]!) : text, context)).findings[0]!.id));
        expect(ids[0]).not.toBe(ids[1]);
      }), { numRuns: 1_000 });
  });

  it("is the same whether a file comes in a diff of its own or among others", async () => {
    const [one, other] = [diffOf("a.ts", ts(cap)), diffOf("b.ts", ts(cap))];
    const ids = async (diff: string) => (await desk().check.diff(diff, context)).findings.map(({ id }) => id);
    const apart = [...await ids(one), ...await ids(other)];
    expect(new Set(apart).size).toBe(2);
    expect(await ids(one + other)).toEqual(apart);
  });

  it("names one path, one place, one kind and one line number", async () => {
    const at = (start: number, end: number, effect: "hold" | "quota" = "hold"): RestrictionFinder => ({ id: "own", find: () => [{ effect, start, end }] });
    const id = async (finder: RestrictionFinder, path = "a.ts", line = 1) =>
      (await desk([finder]).check.diff(diffOf(path, "one\none\n").replace("+1,2", `+${line},2`), context)).findings[0]!.id;
    const ids = await Promise.all([id(at(0, 1)), id(at(0, 2)), id(at(1, 2)), id(at(4, 5)), id(at(0, 5)), id(at(0, 1, "quota")), id(at(0, 1), "b.ts"), id(at(0, 1), "a.ts", 2)]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(await id(at(0, 1))).toBe(ids[0]);
    const { check } = desk([at(0, 1)]);
    const [message, command] = [await check.message("one\none\n", context), await check.command("one\none\n", context)];
    expect(message.findings[0]!.id).not.toBe(command.findings[0]!.id);
    const ends = await Promise.all(["one", "one ", "one\n", "one\r\n"].map(async text => (await check.message(text, context)).findings[0]!.id));
    expect(new Set(ends).size).toBe(ends.length);
  });
});

describe("a finding that nothing clears", () => {
  const shown = "--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,3 @@\n function a() {\n+  if (sentToday >= 5) return;\n }\n";
  const wrong = "@@ nonsense @@\n";
  it.each([
    ["the file is not shown from its first line on", shown.replace("-1,2 +1,3", "-40,2 +40,3")],
    ["the file is shown in two hunks", `${shown}@@ -9 +10,2 @@\n a\n+b\n`],
    ["a later hunk only removes lines", `${shown}@@ -9 +9,0 @@\n-a\n`],
    ["the file is shown twice", `${shown}${shown}`],
    ["another part of the file cannot be read", `${shown}${wrong}`],
    ["the hunk is cut short", shown.replace("+1,3", "+1,4")],
    ["the diff does not name the file", shown.slice(shown.indexOf("@@"))],
    ["a character was lost when the diff was decoded", shown.replace("a()", "\ufffd()")],
    ["a character of the name was lost", shown.replaceAll("x.ts", "\ufffd.ts")],
  ])("has no context where %s", async (_, diff) => {
    const { check, grantAll } = desk();
    const report = await check.diff(diff, context);
    expect(report.findings.map(({ missing }) => missing)).toEqual(report.findings.map(() => ["source", "scope", "expiry", "context"]));
    expect(report.findings.length).toBeGreaterThan(0);
    grantAll(report);
    expect(await check.diff(diff, context)).toMatchObject({ status: "unsourced" });
    const { check: whole } = desk();
    expect((await whole.diff(shown, context)).findings).toMatchObject([{ missing: ["source", "scope", "expiry"] }]);
  });

  it("is also one in a message with half a character, which another half would look like", async () => {
    const { check } = desk();
    const read = async (half: string) => (await check.message(`Do not publish ${half} before Monday.`, context)).findings[0]!;
    expect([(await read("\ud800")).missing, (await read("\ud801")).missing, (await read("\ufffd")).missing]).toEqual(Array(3).fill(["source", "scope", "expiry", "context"]));
    expect((await read("\u{1f680}")).missing).toEqual(["source", "scope", "expiry"]);
  });

  it("depends on all that is shown of its file, with the line numbers", async () => {
    const { check } = desk();
    const id = async (rest: string) => (await check.diff(shown + rest, context)).findings[0]!.id;
    const ids = await Promise.all(["", "@@ -9 +10 @@\n-a\n+b\n", "@@ -9 +11 @@\n-a\n+b\n", "@@ -9 +10 @@\n-a\n+c\n"].map(id));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
