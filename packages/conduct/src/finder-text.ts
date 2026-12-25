// Every quantifier here and in the patterns has an upper bound, so a match costs at most a fixed amount per character.
const COMMENT = /^[ \t]{0,200}(?:\/\/[/!]?|\/\*{1,2}|\*\/?|#{1,6}(?!!)|--(?=[\s>])|<!--|"""|''')/;
const BULLET = /^[ \t>]{0,200}(?:[-*+•][ \t]|\d{1,3}[.)][ \t]|#{1,6}[ \t])/;
const PROSE_FILE = /\.(?:md|mdx|txt|rst|adoc)$/i;
const OPEN_END = /(?:,|\b(?:a|an|the|and|or|to|of|on|by|for|from|in|with|than|until|till|before|after|not|least|most|per|is|are))$/i;

const leader = (text: string, prose: boolean): number => (prose ? BULLET : COMMENT).exec(text)?.[0].length ?? 0;

/** A line break inside a sentence, as opposed to one that starts a new item. */
function wraps(above: string, below: string): boolean {
  const end = above.trimEnd();
  if (/[.!?:;]$/.test(end)) return false;
  return OPEN_END.test(end.slice(-12)) || end.length >= 50 || /^[a-z0-9("'`]/.test(below.trimStart());
}

/**
 * `text` with one sentence per line and every character at its original offset: bullets and comment leaders become
 * blanks, a wrapped line joins the one above it, and sentence ends become line breaks.
 */
export function sentenceView(text: string, prose: boolean): string {
  let view = "";
  let above: string | null = null;
  for (const [at, line] of text.split("\n").entries()) {
    const lead = leader(line, prose);
    const body = " ".repeat(lead) + line.slice(lead);
    const flows = body.trim() !== "" && (prose ? lead === 0 : lead > 0);
    if (at) view += flows && above !== null && wraps(above, body) ? " " : "\n";
    view += body;
    above = prose || lead > 0 ? body : null;
  }
  return view.replace(/[.!?](?=["'”’)\]*_`]{0,3}(?:\s|$))/g, "\n");
}

/** Every match of a global pattern. `matchAll` copies the pattern for each text, which costs more than searching a short one. */
export function* everyMatch(text: string, pattern: RegExp): Generator<RegExpExecArray> {
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (!match[0]) pattern.lastIndex += 1;
    yield match;
  }
}

/** Where each line starts in the text that line feeds join them to, and where another one would. */
export function startsOf(lines: readonly string[]): readonly number[] {
  const starts = [0];
  for (const { length } of lines) starts.push(starts.at(-1)! + length + 1);
  return starts;
}

/** The index of the last start that is not past an offset. */
export function indexAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle]! <= offset) low = middle; else high = middle - 1;
  }
  return low;
}

export const isProse = (adapter: string, path: string | null): boolean =>
  adapter === "message" || (path !== null && PROSE_FILE.test(path));
