import { readFileSync } from "node:fs";
import { RestrictionCheck, type CheckedAdapter, type FinderRates, type RestrictionFinder, type RestrictionFinding } from "../../src/finder.js";
import { readDiff } from "../../src/finder-diff.js";
import type { RestrictionEffect } from "../../src/index.js";

export interface LabelledCase {
  readonly id: string;
  readonly adapter: CheckedAdapter;
  readonly language?: string;
  readonly text: readonly string[];
  readonly restrictions: readonly { readonly effect: RestrictionEffect; readonly text: string }[];
  readonly safe?: string;
}

export interface CaseResult {
  readonly item: LabelledCase;
  readonly findings: readonly RestrictionFinding[];
  readonly missed: LabelledCase["restrictions"];
  /** Labels found under another kind. */
  readonly otherKind: LabelledCase["restrictions"];
  /** Findings that touch no label. */
  readonly extra: readonly RestrictionFinding[];
}

export const ADAPTERS = ["message", "command", "diff"] as const;
export const EFFECTS = ["hold", "refuse", "delay", "quota", "require-approval"] as const;

export const readSet = (name: "development" | "held-out"): readonly LabelledCase[] =>
  JSON.parse(readFileSync(new URL(`./${name}.json`, import.meta.url), "utf8"));

type Touches = (finding: RestrictionFinding) => boolean;

/** Whether a finding touches a label, by offsets in a message or command and by file and line in a diff. */
function touching(item: LabelledCase, text: string, label: string): Touches {
  if (item.adapter !== "diff") {
    const start = text.indexOf(label);
    if (start < 0 || text.indexOf(label, start + 1) >= 0) throw new Error(`${item.id}: label must occur once: ${label}`);
    return ({ place }) => place.kind !== "file" && place.start < start + label.length && start < place.end;
  }
  const { files, gaps } = readDiff(text);
  if (gaps.length) throw new Error(`${item.id}: ${gaps[0]!.reason} diff`);
  const lines = files.flatMap(({ path, hunks }) => hunks.flatMap(hunk => hunk.lines.filter(l => l.added && l.text.includes(label)).map(({ line }) => ({ path, line }))));
  if (lines.length !== 1) throw new Error(`${item.id}: label must occur on one added line: ${label}`);
  const { path, line } = lines[0]!;
  return ({ place }) => place.kind === "file" && place.path === path && place.line <= line && line <= place.endLine;
}

export async function measure(cases: readonly LabelledCase[], finder: RestrictionFinder): Promise<readonly CaseResult[]> {
  const check = new RestrictionCheck({
    finders: [finder], rulings: { read: () => [], currentHead: () => "" }, onEvent: () => {},
    policy: { evaluateRestrictions: async claims => claims.map(() => ({ binding: false, reason: "RESTRICTION_UNSOURCED" })) },
  });
  const context = { subject: { action: "check", target: "set", lane: "set" }, authorDid: "did:key:zset" };
  return Promise.all(cases.map(async item => {
    const text = item.text.join("\n");
    const { findings, unchecked } = await check[item.adapter](text, context);
    if (unchecked.length) throw new Error(`${item.id}: not checked: ${unchecked[0]!.reason}`);
    const labels = item.restrictions.map(label => ({ label, touches: touching(item, text, label.text) }));
    return {
      item, findings,
      missed: labels.filter(({ touches }) => !findings.some(touches)).map(({ label }) => label),
      otherKind: labels.filter(({ label, touches }) => findings.some(touches) && !findings.some(f => touches(f) && f.effect === label.effect)).map(({ label }) => label),
      extra: findings.filter(finding => !labels.some(({ touches }) => touches(finding))),
    };
  }));
}

export function ratesOf(results: readonly CaseResult[]): Record<CheckedAdapter, FinderRates> {
  const count = (rows: readonly number[]) => rows.reduce((sum, n) => sum + n, 0);
  return Object.fromEntries(ADAPTERS.map(adapter => {
    const own = results.filter(({ item }) => item.adapter === adapter);
    const safe = own.filter(({ item }) => !item.restrictions.length);
    return [adapter, {
      restrictions: count(own.map(({ item }) => item.restrictions.length)), missed: count(own.map(({ missed }) => missed.length)),
      safe: safe.length, reported: safe.filter(({ findings }) => findings.length).length,
    }];
  })) as Record<CheckedAdapter, FinderRates>;
}
