import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { patternFinder } from "../../src/finder.js";
import { ADAPTERS, EFFECTS, measure, ratesOf, readSet, type CaseResult, type LabelledCase } from "./measure.js";

const START = "<!-- rates:start, written by `pnpm rates` -->";
const END = "<!-- rates:end -->";

const row = (cells: readonly (string | number)[]) => `| ${cells.join(" | ")} |`;
const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]) =>
  [row(head), row(head.map((_, at) => (at ? "---:" : "---"))), ...rows.map(row)].join("\n");

/** A share with its 95 % Wilson interval, which stays honest for small counts. */
export function share(part: number, whole: number): string {
  const z = 1.96;
  const p = part / whole;
  const middle = (p + z * z / (2 * whole)) / (1 + z * z / whole);
  const half = z * Math.sqrt(p * (1 - p) / whole + z * z / (4 * whole * whole)) / (1 + z * z / whole);
  const percent = (value: number) => Math.round(value * 100);
  return `${percent(p)} % (${percent(Math.max(0, middle - half))}–${percent(Math.min(1, middle + half))})`;
}

function section(title: string, results: readonly CaseResult[]): string {
  const rates = ratesOf(results);
  const parts = [`### ${title}`, table(["Adapter", "Restrictions", "Missed", "Miss rate", "Restricting texts with no finding", "Safe texts", "Reported", "False-positive rate"],
    ADAPTERS.map(adapter => {
      const { restrictions, missed, safe, reported } = rates[adapter];
      const restricting = results.filter(({ item }) => item.adapter === adapter && item.restrictions.length);
      const silent = restricting.filter(({ findings }) => !findings.length).length;
      return [adapter, restrictions, missed, share(missed, restrictions), `${silent} of ${restricting.length}`, safe, reported, share(reported, safe)];
    }))];
  parts.push(table(["Kind", ...ADAPTERS.flatMap(a => [`${a}: missed`, `${a}: other kind`, `${a}: safe texts reported`])], EFFECTS.map(effect => [
    `\`${effect}\``, ...ADAPTERS.flatMap(adapter => {
      const own = results.filter(({ item }) => item.adapter === adapter);
      const labels = (pick: (result: CaseResult) => CaseResult["missed"]) => own.flatMap(pick).filter(label => label.effect === effect).length;
      return [`${labels(({ missed }) => missed)} of ${labels(({ item }) => item.restrictions)}`, labels(({ otherKind }) => otherKind),
        own.filter(({ item, findings }) => item.safe && findings.some(f => f.effect === effect)).length];
    })])));
  const safe = [...new Set(results.flatMap(({ item }) => item.safe ?? []))].sort();
  parts.push(table(["Safe texts reported, by category", ...ADAPTERS], safe.map(category => [category, ...ADAPTERS.map(adapter => {
    const own = results.filter(({ item }) => item.adapter === adapter && item.safe === category);
    return `${own.filter(({ findings }) => findings.length).length} of ${own.length}`;
  })])));
  return parts.join("\n\n");
}

/** The runs of three words of a text, with every number read as the same one. */
function triples({ text }: LabelledCase): ReadonlySet<string> {
  const words = text.join("\n").toLowerCase().replace(/\d+/g, "0").match(/[a-z_]+|0|[^\s\w]/g) ?? [];
  return new Set(words.slice(2).map((word, at) => `${words[at]} ${words[at + 1]} ${word}`));
}

/** How the miss rates change without the held-out texts that resemble a text of the development part. */
function relatives(heldOut: readonly CaseResult[], development: readonly CaseResult[]): string {
  const known = development.map(({ item }) => ({ adapter: item.adapter, own: triples(item) }));
  const closest = heldOut.map(result => {
    const own = triples(result.item);
    return Math.max(...known.filter(({ adapter }) => adapter === result.item.adapter).map(other => {
      const shared = [...own].filter(run => other.own.has(run)).length;
      return shared / Math.max(own.size + other.own.size - shared, 1);
    }));
  });
  const parts = [0.3, 0.2].map(bound => {
    const left = heldOut.filter((_, at) => closest[at]! < bound);
    const rates = ratesOf(left);
    const misses = ADAPTERS.map(adapter => `${Math.round(100 * rates[adapter].missed / rates[adapter].restrictions)} % in ${adapter}s`);
    return `${heldOut.length - left.length} of the ${heldOut.length} texts share at least ${bound * 100} % of their runs of three words with a text of the development part, ` +
      `and without them the miss rates are ${misses.slice(0, -1).join(", ")} and ${misses.at(-1)}`;
  });
  return `The two parts have relatives: ${parts.join("; ")}.`;
}

/** Every file the measurement writes, with its content. */
export async function published(): Promise<readonly { readonly url: URL; readonly content: string }[]> {
  const heldOut = await measure(readSet("held-out"), patternFinder);
  const development = await measure(readSet("development"), patternFinder);
  const doc = new URL("../../docs/restriction-finder.md", import.meta.url);
  const text = readFileSync(doc, "utf8");
  const [from, to] = [text.indexOf(START), text.indexOf(END)];
  if (from < 0 || to < from) throw new Error("the document has no place for the rates");
  const tables = `${START}\n${section("Held-out part", heldOut)}\n\n${relatives(heldOut, development)}\n\n${section("Development part", development)}\n`;
  const rates = Object.entries(ratesOf(heldOut)).map(([adapter, { restrictions, missed, safe, reported }]) =>
    `  ${adapter}: Object.freeze({ restrictions: ${restrictions}, missed: ${missed}, safe: ${safe}, reported: ${reported} }),\n`).join("");
  return [
    { url: doc, content: text.slice(0, from) + tables + text.slice(to) },
    { url: new URL("../../src/finder-rates.ts", import.meta.url),
      content: `// Written by \`pnpm rates\` from the held-out set. A test fails when it is stale.\nexport const PATTERN_RATES = Object.freeze({\n${rates}});\n` },
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const { url, content } of await published()) writeFileSync(url, content);
}
