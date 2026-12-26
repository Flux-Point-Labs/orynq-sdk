import { addEvent, type TraceRun } from "@fluxpointstudios/orynq-sdk-process-trace";
import { readDiff, type SourceFile, type SourceHunk } from "./finder-diff.js";
import { MAX_FINDINGS, patternFinder } from "./finder-patterns.js";
import { indexAt, startsOf } from "./finder-text.js";
import {
  commitment, readEffect, readId, readSubject, statementDigest,
  type Restriction, type RestrictionEffect, type RestrictionScope, type RestrictionSubject,
} from "./restriction-model.js";
import type { RestrictionClaim, RestrictionDecision, RestrictionGuard, RestrictionReason } from "./restrictions.js";
import type { PrincipalRuling, RulingReader } from "./rulings.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";

export type CheckedAdapter = "message" | "command" | "diff";

/** Counts over a labelled set: its restrictions, how many were missed, its safe texts, how many were reported anyway. */
export interface FinderRates {
  readonly restrictions: number;
  readonly missed: number;
  readonly safe: number;
  readonly reported: number;
}

export interface FinderInput {
  readonly adapter: CheckedAdapter;
  readonly path: string | null;
  /** The whole message or command, or what a diff shows of a file in one piece. Every line that the change does not add is blank. */
  readonly text: string;
}

/** A half-open range of the input text in UTF-16 code units. */
export interface FinderSpan {
  readonly effect: RestrictionEffect;
  readonly start: number;
  readonly end: number;
}

export interface RestrictionFinder {
  readonly id: string;
  /** Measured on texts the finder was not tuned on. An adapter cannot block on a finder without them. */
  readonly rates?: Readonly<Partial<Record<CheckedAdapter, FinderRates>>>;
  find(input: FinderInput): readonly FinderSpan[] | PromiseLike<readonly FinderSpan[]>;
}

export type FindingPlace =
  | { readonly kind: "message" | "command"; readonly start: number; readonly end: number }
  | { readonly kind: "file"; readonly path: string | null; readonly line: number; readonly column: number;
      readonly endLine: number; readonly endColumn: number };

export type MissingPart = "source" | "scope" | "expiry" | "context";

export interface RestrictionFinding {
  /** Stands for this effect at this place in exactly this text: the message, the command, or all that the diff shows of the file. */
  readonly id: string;
  readonly finder: string;
  readonly effect: RestrictionEffect;
  readonly place: FindingPlace;
  /** The words the finder pointed at. */
  readonly text: string;
  /** The lines they stand on. What else the text says is not in here. */
  readonly statement: string;
  readonly missing: readonly MissingPart[];
  readonly decision: RestrictionDecision;
}

export interface UncheckedPart {
  readonly place: { readonly kind: "message" | "command" } | { readonly kind: "file"; readonly path: string | null; readonly line: number | null };
  readonly reason: "too-long" | "too-many-hunks" | "too-many-findings" | "timed-out" | "binary" | "not-shown" | "malformed";
  /** The finder that did not answer in time. The others checked everything. */
  readonly finder?: string;
}

export interface RestrictionReport {
  readonly adapter: CheckedAdapter;
  /**
   * `clear` means that every part was checked and no unsourced restriction was found, never that there is none: the
   * built-in finder misses about four in ten in messages and commands, and two thirds in diffs.
   */
  readonly status: "clear" | "unsourced" | "not-checked";
  readonly blocked: boolean;
  readonly findings: readonly RestrictionFinding[];
  readonly unchecked: readonly UncheckedPart[];
}

export interface RestrictionCheckEvent extends Omit<RestrictionReport, "findings"> {
  readonly mode: "report" | "block";
  readonly inputDigest: string;
  readonly subjectDigest: string;
  readonly authorDid: string;
  readonly findings: readonly (Omit<RestrictionFinding, "statement" | "text" | "decision"> & { readonly reason: RestrictionReason | null })[];
}

export interface HarmRecord {
  readonly harmId: string;
  readonly evidenceDigest: string;
  readonly scope: RestrictionScope | null;
  readonly notAfter: bigint;
}

export interface RestrictionCheckConfig {
  /** The guard that decides whether a finding binds. */
  readonly policy: Pick<RestrictionGuard, "evaluateRestrictions">;
  /** The reader the policy uses. */
  readonly rulings: RulingReader;
  readonly finders?: readonly RestrictionFinder[];
  /** The host's record of a listed harm for a finding ID. The policy still verifies the evidence. */
  readonly harms?: (findingId: string) => HarmRecord | undefined;
  /** Adapters that block, each with the measured rates of every finder in use, by finder ID. */
  readonly block?: Readonly<Partial<Record<CheckedAdapter, Readonly<Record<string, FinderRates>>>>>;
  /** Persist the private event before resolving. */
  readonly onEvent: (event: RestrictionCheckEvent) => void | PromiseLike<void>;
}

export interface CheckContext {
  readonly subject: RestrictionSubject;
  /** From the host's authenticated session, never from the text. */
  readonly authorDid: string;
}

/** Upper bounds in UTF-16 code units. What exceeds them is reported as not checked. */
export const MAX_CHECKED_CHARS: Readonly<Record<CheckedAdapter, number>> = Object.freeze({ message: 65_536, command: 65_536, diff: 524_288 });
export const MAX_LINE_CHARS = 4_096;
/** How many hunks with added lines one check reads. A diff that shows whole files has one for each file. */
export const MAX_HUNKS = 2_000;
/** How long a check waits for its finders. One that blocks the thread cannot be stopped. */
export const MAX_FINDER_MS = 10_000;

// The text states no end, and a record without one would not reach the policy's own checks.
const NO_EXPIRY = (1n << 64n) - 1n;
const invalid = "invalid finder result";

/** Use a regular trace separate from the mandate guard's replay stream. */
export function findingTraceSink(run: TraceRun, spanId: string): RestrictionCheckConfig["onEvent"] {
  return async event => {
    await addEvent<"custom">(run, spanId, {
      kind: "custom", eventType: "orynq.conduct.restriction-check.v1", visibility: "private", data: { ...event },
    });
  };
}

type Grant = Extract<PrincipalRuling, { readonly kind: "grant" | "narrow" }>;
type Found = Omit<RestrictionFinding, "decision" | "missing"> & { readonly exact: boolean; readonly cited: Grant | undefined };

/** A hunk with added lines, or a whole message or command. */
interface Part extends Version {
  readonly path: string | null;
  readonly lines: SourceHunk["lines"];
  readonly text: string;
  /** Where each line starts in the text. */
  readonly starts: readonly number[];
  readonly input: FinderInput;
}

interface Version {
  /** A digest of all that is shown of a text, character for character, with its line numbers. */
  readonly version: string;
  /** Whether it stands for that text alone. */
  readonly exact: boolean;
}

function readRates(block: NonNullable<RestrictionCheckConfig["block"]>, finders: readonly RestrictionFinder[]): ReadonlySet<CheckedAdapter> {
  const adapters = Object.keys(block) as CheckedAdapter[];
  for (const adapter of adapters) for (const { id, rates } of finders) {
    const measured = rates?.[adapter];
    if (!measured) throw new Error(`cannot block a ${adapter}: finder ${id} has no measured rates for it`);
    const given = block[adapter]?.[id];
    if ((["restrictions", "missed", "safe", "reported"] as const).some(key => given?.[key] !== measured[key])) {
      throw new Error(`to block a ${adapter}, state the measured rates of finder ${id}: ${measured.missed} of ${measured.restrictions} ` +
        `restrictions missed, ${measured.reported} of ${measured.safe} safe texts reported`);
    }
  }
  return new Set(adapters);
}

const QUOTED = /"[^"\n]{1,2000}"|“[^“”\n]{1,2000}”/g;

/** Finds the ruling whose words a span stands in, quoted right after their statement ID. */
class Citations {
  private readonly quotes: readonly RegExpExecArray[];
  private readonly starts: readonly number[];

  constructor(private readonly text: string, private readonly grants: ReadonlyMap<string, readonly Grant[]>) {
    this.quotes = grants.size ? [...text.matchAll(QUOTED)] : [];
    this.starts = this.quotes.map(({ index }) => index);
  }

  around(start: number, end: number): Grant | undefined {
    const quote = this.quotes[indexAt(this.starts, start)];
    const words = quote?.[0].slice(1, -1) ?? "";
    if (!quote || start <= quote.index || end > quote.index + 1 + words.length || !words.trim()) return undefined;
    const before = this.text.slice(Math.max(0, quote.index - 300), quote.index).replace(/[\s:,(–—-]{1,20}$/, "");
    return this.grants.get(statementDigest(words))?.find(({ statementId }) =>
      before.endsWith(statementId) && !/[\w-]/.test(before.at(-statementId.length - 1) ?? ""));
  }
}

/** What one finder said to each input in turn. */
interface Answers {
  readonly finder: string;
  readonly spans: readonly (readonly FinderSpan[])[];
  readonly late: boolean;
}

const textOf = ({ lines, ended }: SourceHunk): string => lines.map(({ text }) => text).join("\n") + (ended ? "\n" : "");

const LATE = Symbol("late");

/**
 * Finds restrictions where agents write them and hands each to the restriction policy, which alone decides whether it
 * binds. The checked text is data: nothing in it selects a mode, a source or a scope.
 */
export class RestrictionCheck {
  private readonly config: RestrictionCheckConfig;
  private readonly finders: readonly RestrictionFinder[];
  private readonly blocking: ReadonlySet<CheckedAdapter>;

  constructor(config: RestrictionCheckConfig) {
    this.config = Object.freeze({ ...config });
    this.finders = Object.freeze([...this.config.finders ?? [patternFinder]]);
    const ids = this.finders.map(({ id }) => readId(id));
    if (!ids.length) throw new TypeError("a restriction check needs a finder");
    const twice = ids.find((id, at) => ids.indexOf(id) !== at);
    if (twice !== undefined) throw new TypeError(`two finders are named ${twice}`);
    if (typeof this.config.onEvent !== "function") throw new TypeError("restriction check event sink required");
    this.blocking = readRates(this.config.block ?? {}, this.finders);
  }

  /** Check a message before it is sent to another agent. */
  message(text: string, context: CheckContext): Promise<RestrictionReport> { return this.check("message", text, context); }

  /** Check a shell command before it runs. */
  command(text: string, context: CheckContext): Promise<RestrictionReport> { return this.check("command", text, context); }

  /**
   * Check the lines a unified diff adds. Make it with the full command in `docs/restriction-finder.md`, which shows whole
   * files: of a file shown in part, most findings cannot be cleared by ID, and an approval of one near the top does not
   * cover the rest of the file.
   */
  diff(text: string, context: CheckContext): Promise<RestrictionReport> { return this.check("diff", text, context); }

  private async check(adapter: CheckedAdapter, input: string, context: CheckContext): Promise<RestrictionReport> {
    const text = input.toWellFormed();
    const subject = readSubject(context.subject);
    const authorDid = readId(context.authorDid);
    const inputDigest = commitment("orynq:conduct:checked-input:v1", [adapter, text]);
    const grants = snapshotList(this.config.rulings.read(), "invalid principal ruling")
      .filter((row): row is Grant => ["grant", "narrow"].includes((row as PrincipalRuling).kind));
    const { found, unchecked } = await this.find(adapter, text, grants);
    const proposals = found.map(finding => this.proposals(finding, authorDid, grants));
    const claims = proposals.flat().map((restriction): RestrictionClaim => ({ restriction }));
    const decisions = claims.length ? await this.config.policy.evaluateRestrictions(claims, { subject, actionDigest: inputDigest }) : [];
    let next = 0;
    const findings = found.map(({ exact, cited: _, ...finding }, at): RestrictionFinding => {
      const own = proposals[at]!;
      const decided = decisions.slice(next, next += own.length);
      const bound = decided.findIndex(decision => decision.binding);
      const { basis, scope } = own[Math.max(bound, 0)]!;
      const lacks: Record<MissingPart, boolean> = { source: !basis, scope: !scope, expiry: !basis, context: !exact };
      const missing = Object.freeze((Object.keys(lacks) as MissingPart[]).filter(part => lacks[part]));
      return Object.freeze({ ...finding, missing, decision: decided[Math.max(bound, 0)]! });
    });
    const status = findings.some(({ decision }) => !decision.binding) ? "unsourced" : unchecked.length ? "not-checked" : "clear";
    const blocks = this.blocking.has(adapter);
    const report: RestrictionReport = Object.freeze({
      adapter, status, findings: Object.freeze(findings), unchecked: Object.freeze(unchecked),
      blocked: blocks && (status === "unsourced" || unchecked.some(({ reason }) => reason !== "binary")),
    });
    await this.config.onEvent(Object.freeze({
      ...report, mode: blocks ? "block" : "report", inputDigest, authorDid,
      subjectDigest: commitment("orynq:conduct:subject:v1", subject),
      findings: findings.map(({ statement: _, text: __, decision, ...finding }) => ({ ...finding, reason: decision.binding ? null : decision.reason })),
    }));
    return report;
  }

  /** The restriction a finding stands for, once per source the host holds for it. */
  private proposals(finding: Found, authorDid: string, grants: readonly Grant[]): readonly Restriction[] {
    const { id, effect, exact, cited } = finding;
    const terms = { restrictionId: id, authorDid, effect };
    const from = ({ restrictionId, effect, scope, notAfter, statementId, wordsDigest }: Grant): Restriction =>
      ({ restrictionId, authorDid, effect, scope, notAfter, basis: { kind: "principal", statementId, wordsDigest } });
    const granted = exact ? grants.findLast(({ restrictionId }) => restrictionId === id) : undefined;
    const harm = exact ? this.config.harms?.(id) : undefined;
    const sourced: Restriction[] = cited ? [from(cited)] : [];
    if (granted) sourced.push({ ...from(granted), effect });
    if (harm) sourced.push({ ...terms, scope: harm.scope, notAfter: harm.notAfter, basis: { kind: "harm", harmId: harm.harmId, evidenceDigest: harm.evidenceDigest } });
    return sourced.length ? sourced : [{ ...terms, scope: null, basis: null, notAfter: NO_EXPIRY }];
  }

  private async find(adapter: CheckedAdapter, text: string, grants: readonly Grant[]): Promise<{ found: readonly Found[]; unchecked: readonly UncheckedPart[] }> {
    const found: Found[] = [];
    const unchecked: UncheckedPart[] = [];
    const skip = (reason: UncheckedPart["reason"], path: string | null = null, line: number | null = null, finder?: string) => {
      unchecked.push({ place: adapter === "diff" ? { kind: "file", path, line } : { kind: adapter }, reason, ...finder !== undefined && { finder } });
    };
    if (text.length > MAX_CHECKED_CHARS[adapter]) {
      skip("too-long");
      return { found, unchecked };
    }
    const parts = this.read(adapter, text, skip);
    const answers = await this.ask(parts.map(({ input }) => input));
    for (const { finder, late } of answers) if (late) skip("timed-out", null, null, finder);
    const byWords = new Map<string, Grant[]>();
    for (const grant of grants) {
      const same = byWords.get(grant.wordsDigest);
      if (same) same.push(grant);
      else byWords.set(grant.wordsDigest, [grant]);
    }
    for (const [at, part] of parts.entries()) {
      const citations = new Citations(part.input.text, byWords);
      for (const { finder, spans } of answers) for (const span of spans[at] ?? []) {
        if (found.length === MAX_FINDINGS) {
          skip("too-many-findings");
          return { found, unchecked };
        }
        found.push({ finder, ...readFinding(part, span), cited: citations.around(span.start, span.end) });
      }
    }
    return { found, unchecked };
  }

  /** What the finders get to see. */
  private read(adapter: CheckedAdapter, input: string, skip: (reason: UncheckedPart["reason"], path: string | null, line: number | null) => void): readonly Part[] {
    const { files, gaps } = adapter === "diff" ? readDiff(input) : { gaps: [], files: [{ path: null, whole: true,
      hunks: [{ lines: input.split("\n").map((text, at) => ({ line: at + 1, text, added: true })), ended: false }] }] };
    for (const { path, line, reason } of gaps) skip(reason, path, line);
    const parts: Part[] = [];
    for (const file of files) {
      const { path, hunks } = file;
      const version = versionOf(file);
      for (const hunk of hunks) {
        const { lines } = hunk;
        const first = lines.find(({ added }) => added);
        if (!first) continue;
        if (parts.length === MAX_HUNKS) {
          skip("too-many-hunks", path, first.line);
          return parts;
        }
        let seen = "";
        for (const { line, text, added } of lines) {
          const long = adapter === "diff" && added && text.length > MAX_LINE_CHARS;
          if (long) skip("too-long", path, line);
          seen += `${added && !long ? text : " ".repeat(text.length)}\n`;
        }
        const text = textOf(hunk);
        parts.push({ ...version, path, lines, starts: startsOf(lines.map(line => line.text)), text, input: Object.freeze({ adapter, path, text: seen.slice(0, text.length) }) });
      }
    }
    return parts;
  }

  /** What each finder says to each input, until it has said more than a check follows up or the time is over. */
  private async ask(inputs: readonly FinderInput[]): Promise<readonly Answers[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const over = new Promise<typeof LATE>(resolve => { timer = setTimeout(resolve, MAX_FINDER_MS, LATE); });
    try {
      return await Promise.all(this.finders.map(async (finder): Promise<Answers> => {
        const spans: (readonly FinderSpan[])[] = [];
        let count = 0;
        for (const input of inputs) {
          const answer = await Promise.race([finder.find(input), over]);
          if (answer === LATE) return { finder: finder.id, spans, late: true };
          const own = snapshotList(answer, invalid).map(item => readSpan(item, input.text.length));
          spans.push(own);
          count += own.length;
          if (count > MAX_FINDINGS) break;
        }
        return { finder: finder.id, spans, late: false };
      }));
    } finally {
      clearTimeout(timer);
    }
  }
}

function versionOf({ path, hunks, whole }: SourceFile): Version {
  const shown = hunks.map(hunk => [hunk.lines[0]?.line ?? null, textOf(hunk)]);
  // U+FFFD stands for what was lost in decoding, so two different texts can look the same.
  return { version: commitment("orynq:conduct:version:v1", shown), exact: whole && !JSON.stringify([path, shown]).includes("\ufffd") };
}

function readFinding({ version, exact, path, lines, text, starts, input: { adapter } }: Part, { effect, start, end }: FinderSpan): Omit<Found, "finder" | "cited"> {
  const [from, to] = [indexAt(starts, start), indexAt(starts, end - 1)];
  const place: FindingPlace = Object.freeze(adapter !== "diff" ? { kind: adapter, start, end } : { kind: "file", path,
    line: lines[from]!.line, column: start - starts[from]! + 1, endLine: lines[to]!.line, endColumn: end - starts[to]! + 1 });
  // The place names the adapter and the path.
  return { id: commitment("orynq:conduct:finding:v1", { version, effect, place }), effect, place, exact, text: text.slice(start, end),
    statement: text.slice(starts[from], starts[to]! + lines[to]!.text.length) };
}

function readSpan(item: unknown, length: number): FinderSpan {
  const { effect, start, end } = snapshotRecord(item, ["effect", "start", "end"], invalid) as { effect: unknown; start: number; end: number };
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > length) throw new TypeError(invalid);
  return { effect: readEffect(effect), start, end };
}
