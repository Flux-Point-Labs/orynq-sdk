/** One line of a file's new side, without its line feed: a context line, or one the change adds. */
export interface SourceLine {
  readonly line: number;
  readonly text: string;
  readonly added: boolean;
}

/** Consecutive lines of one file. */
export interface SourceHunk {
  readonly lines: readonly SourceLine[];
  /** Whether the last line ends in a line feed. */
  readonly ended: boolean;
}

/** All that a diff shows of one file's new side. */
export interface SourceFile {
  readonly path: string | null;
  readonly hunks: readonly SourceHunk[];
  /** Whether that is one hunk from the first line on, read to its end. */
  readonly whole: boolean;
}

export interface DiffGap {
  readonly path: string | null;
  readonly line: number | null;
  /** `not-shown` is a change whose lines the diff leaves out, `malformed` a row that is none of a diff. */
  readonly reason: "binary" | "not-shown" | "malformed";
}

export interface ParsedDiff {
  readonly files: readonly SourceFile[];
  readonly gaps: readonly DiffGap[];
}

const HUNK = /^@@(@{0,8}) ((?:-\d{1,9}(?:,\d{1,9})? ){1,9})\+(\d{1,9})(?:,(\d{1,9}))? @@\1/;
/** The rows between a file's first line and its hunks that change nothing by themselves. */
const MODE = /^(?:(?:old|new|deleted file|new file) mode|mode) [\d,.]{6,99}$/;
const INDEX = /^index [\da-f,]{4,999}\.\.([\da-f]{4,64})(?: \d{6})?$/;
/** The object names of no file and of an empty one. */
const EMPTY = /^(?:0{4,64}|e69de29[\da-f]{0,33}|473a0f4[\da-f]{0,57})$/;
const MOVED = /^(?:rename|copy) (?:from|to) |^(?:dis)?similarity index \d{1,3}%$/;
const BINARY_ROW = /^(?:(?:literal|delta) \d{1,15}|[A-Za-z][\w!#$%&()*+;<=>?@^`{|}~-]{5,65})$/;
/** What stands for content that is kept elsewhere: a submodule, or a file in Git LFS. */
const POINTER = /^(?:Subproject commit [\da-f]{40,64}(?:-dirty)?\r?$|oid sha256:)/;
/** Names of files that hold no text. Git calls every file binary that it is told to, so one with another name may be a text. */
const BINARY_NAME = new RegExp("[^/]\\.(?:png|jpe?g|gif|webp|avif|bmp|ico|icns|tiff?|psd|heic|pdf|docx?|xlsx?|pptx?|od[tsp]|zip|t?gz|bz2|xz|zst|7z|rar|tar|jar|war|" +
  "whl|deb|rpm|dmg|iso|apk|exe|dll|so|dylib|class|pyc|wasm|woff2?|ttf|otf|eot|mp[34]|m4a|wav|ogg|flac|mov|avi|mkv|webm|sqlite3?)$", "i");
const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

// Git quotes a path with unusual bytes like a C string, with an octal escape for each byte it does not print.
function unquote(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"') || path.length < 2) return path;
  const parts = path.slice(1, -1).split(/\\([0-3][0-7]{2}|.)/);
  return Buffer.concat(parts.map((part, at) => at % 2 === 0 ? Buffer.from(part)
    : Buffer.of(part.length === 3 ? parseInt(part, 8) : ESCAPES[part] ?? part.charCodeAt(0)))).toString("utf8");
}

const fileName = (header: string): string => unquote(header.split("\t", 1)[0]!.replace(/\r$/, ""));

/** The new name in a row such as `Binary files a/x and b/x differ`, empty where a binary row has none, null for any other row. */
function binaryName(row: string): string | null {
  if (row === "GIT binary patch" || row === "Binary files differ") return "";
  if (!row.startsWith("Binary files ") || !row.endsWith(" differ")) return null;
  const names = row.slice("Binary files ".length, -" differ".length);
  const and = names.lastIndexOf(" and ");
  return and > 0 ? names.slice(and + " and ".length) || null : null;
}

function newPath(before: string, after: string): string {
  const [old, now] = [fileName(before), fileName(after)];
  if (now === "/dev/null") return old.replace(/^a\//, "");
  return old === "/dev/null" || old.startsWith("a/") ? now.replace(/^b\//, "") : now;
}

/**
 * The new side of a unified or combined diff. Hunk headers decide where a hunk ends, so an added line that looks like a
 * header stays an added line. Text that does not follow its own headers is a gap, never silently skipped.
 */
export function readDiff(diff: string): ParsedDiff {
  const rows = diff.split("\n");
  if (rows.at(-1) === "") rows.pop();
  const files = new Map<string | null, Hunk[]>();
  const gaps: DiffGap[] = [];
  let path: string | null = null;
  /** Whether the lines of the current file are still to come, its names were read, it has a row that means nothing, and it was deleted. */
  let [owed, named, odd, deleted] = [false, false, false, false];
  const gap = (reason: DiffGap["reason"], line: number | null = null) => { gaps.push({ path, line, reason }); };
  const begin = (name: string | null) => {
    if (owed) gap("not-shown");
    [path, owed, named, odd, deleted] = [name, name !== null, false, false, false];
  };
  for (let at = 0; at < rows.length; at += 1) {
    const row = rows[at]!.replace(/\r$/, "");
    if (row.startsWith("diff ")) {
      const name = row.lastIndexOf(" b/");
      begin(fileName(row.slice(name < 0 ? row.lastIndexOf(" ") + 1 : name + 1)).replace(/^b\//, ""));
    } else if (row.startsWith("--- ") && rows[at + 1]?.startsWith("+++ ")) {
      const name = newPath(row.slice(4), rows[at += 1]!.slice(4));
      if (!owed || named) begin(name);
      [path, named] = [name, true];
    } else if (row.startsWith("@@")) {
      const hunk = readHunk(rows, at);
      const hunks = files.get(path);
      if (hunks) hunks.push(hunk);
      else files.set(path, [hunk]);
      if (hunk.lines.some(({ text, added }) => added && POINTER.test(text))) gap("not-shown");
      const unread = hunk.lines.find(({ text, added }) => /\r(?!$)/.test(text) || (added && text.includes("\0")));
      if (unread) gap("malformed", unread.line);
      if (hunk.broken || path === null) gap("malformed", hunk.next);
      owed = false;
      at = hunk.end;
    } else if (MODE.test(row)) [owed, deleted] = [false, row.startsWith("deleted ")];
    else if (INDEX.test(row)) owed = !EMPTY.test(INDEX.exec(row)![1]!);
    else if (MOVED.test(row)) {
      if (/^(?:rename|copy) to/.test(row)) gap("not-shown");
      owed = false;
    } else if (binaryName(row) !== null) {
      const name = binaryName(row);
      if (!owed && name !== "/dev/null" && !row.startsWith("GIT")) begin(name ? fileName(name).replace(/^b\//, "") : null);
      if (owed || !deleted) gap(BINARY_NAME.test(path ?? "") ? "binary" : "not-shown");
      owed = false;
      while (row.startsWith("GIT") && (rows[at + 1] === "" || BINARY_ROW.test(rows[at + 1] ?? ""))) at += 1;
    } else if (row && !odd) {
      odd = true;
      gap("malformed");
    }
  }
  begin(null);
  return { gaps, files: [...files].map(([name, hunks]) => ({ path: name, hunks,
    whole: name !== null && hunks.length === 1 && !hunks[0]!.broken && hunks[0]!.lines[0]?.line === 1 })) };
}

interface Hunk extends SourceHunk {
  readonly end: number;
  readonly next: number | null;
  readonly broken: boolean;
}

function readHunk(rows: readonly string[], start: number): Hunk {
  const header = HUNK.exec(rows[start]!);
  if (!header) return { lines: [], ended: true, end: start, next: null, broken: true };
  const old = header[2]!.trim().split(" ").map(range => Number(range.split(",")[1] ?? 1));
  const parents = header[1]!.length + 1;
  let line = Number(header[3]);
  let left = Number(header[4] ?? 1);
  const lines: SourceLine[] = [];
  let at = start + 1;
  let [changed, ended] = [false, true];
  let broken = old.length !== parents;
  for (; !broken && (left > 0 || old.some(count => count > 0)); at += 1) {
    const row = rows[at];
    // Some tools strip the blank that marks an empty context line.
    const bare = row === "" || row === "\r";
    const marks = bare ? " ".repeat(parents) : row?.slice(0, parents);
    if (marks === undefined || marks.length < parents || /[^ +-]/.test(marks) || (marks.includes("+") && marks.includes("-"))) {
      broken = true;
      break;
    }
    const removed = marks.includes("-");
    const inParent = (parent: number): boolean => marks[parent] === (removed ? "-" : " ");
    // A row past the counts belongs to what comes next, which may be another file.
    if (!removed && left === 0 || old.some((count, parent) => count === 0 && inParent(parent))) {
      broken = true;
      break;
    }
    changed ||= marks.trim() !== "";
    old.forEach((_, parent) => { if (inParent(parent)) old[parent]! -= 1; });
    if (rows[at + 1]?.startsWith("\\")) {
      at += 1;
      ended &&= removed;
    }
    if (removed) continue;
    lines.push({ line, text: bare ? row : row!.slice(parents), added: marks.includes("+") });
    line += 1;
    left -= 1;
  }
  return { lines, ended, end: at - 1, next: line, broken: broken || !changed };
}
