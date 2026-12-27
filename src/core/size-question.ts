import type { SheetFact } from "./client-facts.ts";
import { denies, isKnownWord, Masked, sizesOf, tokens } from "./icp-read.ts";
import { type SizeRange, sizeWords } from "./icp-rule.ts";

/**
 * Two sources that give another company size for the same profile (ORCHID-804): what the client says in Clay, and what
 * research proposes. A yes to the page would settle it for research without a word, so the page shows both and asks. Only
 * a size written as numbers of employees is compared, read the same way in both texts. A text with no size, with two, or
 * with a "not" in it is left alone: gw would be guessing.
 */

interface Size { range: SizeRange; raw: string }

function sizeIn(text: string): Size | null {
  const { items, text: rest } = new Masked(text, []);
  const [range, ...more] = sizesOf(items);
  // Another number in the sentence may be another size: "50-100 or 500-900 employees".
  const alone = rest.split(/[.;\n]/).every((part) => !/\d/.test(part) || !/[\uE000-\uF8FF]/.test(part));
  return range && !more.length && alone && !denies(text) ? { range, raw: items.find((i) => i.kind === "size")!.raw } : null;
}

/** How the question starts; what the two sources say comes after it. */
export const WHICH = "Which company size is right? ";
const same = (a: SizeRange, b: SizeRange) => a.min === b.min && a.max === b.max;

/** The question about both, or null when they don't give two sizes that differ. `shown`: a text as the page may show it. */
export function sizeQuestion(clay: string, research: string, shown: (s: string) => string): NonNullable<SheetFact["ask"]> | null {
  const [a, b] = [sizeIn(clay), sizeIn(research)];
  if (!a || !b || same(a.range, b.range)) return null;
  return {
    question: `${WHICH}Clay's business context says ${sizeWords(a.range)}, and research proposes ${sizeWords(b.range)}.`,
    form: EXAMPLE,
    options: [`Clay's business context: ${shown(clay)}`, `Research: ${shown(research)}`],
  };
}

/** The one line that asks it. */
export const SIZE_LINE = "rules.icp.company.default";
export const isSizeQuestion = (line: string, ask: SheetFact["ask"]): boolean => line === SIZE_LINE && !!ask && ask.recommended === undefined;

/** What may stand around a source's name: "I think Clay's is right". */
const AROUND = new Set("answer be believe business choose clay context correct go i is it's keep let let's one option pick please proposal proposes proposed research right says should size sizes t take that think this to use want yes we with".split(" "));
/** Firms that do research, not what research proposes. */
const RESEARCHERS = /\bmarket research\b|\bresearch(?:\s+(?:and|&)\s+\S+)?\s+(?:firms?|compan(?:y|ies)|business(?:es)?|organi[sz]ations?|institut\w+|agenc(?:y|ies))\b/i;
const OPTION = /^(?:option\s*)?#?([12])\s*[.)]?$/i;

/** An answer in double quotes: the person means these exact words. A first quote inside that closes one, as in `"Growing" firms with "tech"`, makes it no such answer. */
const EXACT = /^["“”]((?:[^"“”]*[\s(\d])?["“”].*|[^"“”]+)["“”]$/s;
export const inQuotes = (said: string): string | null => EXACT.exec(said.trim())?.[1]?.trim() || null;

const NUMBER = String.raw`(\d{1,3}(?:,\d{3})+|\d+)( ?k)?`;
const UNIT = /(?<=[\d+k ])(?:employees?|people|staff|headcount|ftes?)$/i;
const PLAIN: ReadonlyArray<[RegExp, (n: number, m: number) => SizeRange]> = [
  [`(?:from )?${NUMBER}(?: ?[-‐‑–—−] ?| to )${NUMBER}|between ${NUMBER} and ${NUMBER}`, (min: number, max: number) => ({ min, max })],
  [`(?:at least|no less than|no fewer than|minimum|>=|≥) ?${NUMBER}|${NUMBER}(?: ?\\+| plus| or more)`, (min: number) => ({ min, max: null })],
  [`(?:over|above|more than|>) ?${NUMBER}`, (n: number) => ({ min: n + 1, max: null })],
  [`(?:up to|at most|no more than|maximum|<=|≤) ?${NUMBER}|${NUMBER} or (?:fewer|less)`, (max: number) => ({ min: null, max })],
  [`(?:under|below|less than|fewer than|<) ?${NUMBER}`, (n: number) => ({ min: null, max: n - 1 })],
].map(([form, make]) => [new RegExp(`^(?:${form as string})$`, "i"), make as (n: number, m: number) => SizeRange]);

/**
 * The size, where the words are one plain size and nothing else: `200-2,000`, `500 or fewer`, `300 employees`. Every sign
 * counts, so `≠200-2000` is none, and neither is what reads two ways: `1-5k`, `1.000-5.000`, or `300` alone.
 */
function plainSize(typed: string): SizeRange | null {
  const whole = typed.trim().replace(/\s+/g, " ").replace(/ ?\.$/, "");
  const text = whole.replace(UNIT, "").trim();
  const numbers = (groups: Array<string | undefined>) => groups.flatMap((g, i) => (i % 2 || g === undefined ? [] : [{ n: Number(g.replaceAll(",", "")) * (groups[i + 1] ? 1000 : 1), k: !!groups[i + 1] }]));
  const forms = text === whole ? PLAIN : [...PLAIN, [new RegExp(`^${NUMBER}$`, "i"), (n: number) => ({ min: n, max: n })] as (typeof PLAIN)[number]];
  for (const [form, make] of forms) {
    const [a, b] = numbers([...(form.exec(text) ?? [])].slice(1));
    if (!a) continue;
    if (b && (a.k !== b.k || a.n > b.n)) return null;
    const size = make(a.n, b?.n ?? a.n);
    return size.max !== null && size.max < 1 ? null : size;
  }
  return null;
}
const inWords = (s: SizeRange): string => (s.min !== null && s.min === s.max ? `${s.min.toLocaleString("en-US")} employee${s.min === 1 ? "" : "s"}` : sizeWords(s));

const EMPLOYEES = /\d[\d,.]*\s*k?\s*(?:employees?|people|staff|headcount|ftes?)\b/gi;
/** Whether a sentence says how many employees. */
const givesSize = (text: string): boolean => text.search(EMPLOYEES) >= 0 || sizesOf(new Masked(text, []).items).length > 0;

export type SizeAnswer = { rule: string; clays: boolean } | { alone: string } | { worded: true };
/**
 * The answer as the rule it stands for: one of the two texts, by its option, its source's name or its size alone. A size
 * with any other words around it is the rule only in double quotes: gw can't tell "HVAC companies with 300-900
 * employees" from "wait for Dana, 300-900 employees". `worded` is that sentence without them, `alone` a third size, with
 * the rule it would make. Null for anything else: a stray word is never what every play targets.
 */
export function answeredSize(said: string, options: readonly string[], clay: string, research: string): SizeAnswer | null {
  const exact = inQuotes(said);
  const typed = exact ?? said.trim();
  const pick = (clays: boolean): SizeAnswer => ({ rule: clays ? clay : research, clays });
  const n = OPTION.exec(typed)?.[1];
  if (n || typed === options[0] || typed === options[1]) return pick(n ? n === "1" : typed === options[0]);
  if (/^\d{1,2}$/.test(typed)) return null;
  const size = plainSize(typed);
  if (size) {
    const [a, b] = [sizeIn(clay)!, sizeIn(research)!];
    if (same(size, a.range)) return pick(true);
    return same(size, b.range) ? pick(false) : { alone: research.replace(b.raw, () => inWords(size)) };
  }
  // Without another word in it, it is a size gw can't read, and no rule either: "1-5k employees".
  if (givesSize(typed) && /\p{L}/u.test(typed.replace(EMPLOYEES, "").replace(/\d[\d,.]*\s*k\b/gi, ""))) return exact === null ? { worded: true } : { rule: typed, clays: false };
  if (/[^\p{L}\s'’.,]/u.test(typed) || denies(typed) || RESEARCHERS.test(typed) || !tokens(typed).every((w) => isKnownWord(w) || AROUND.has(w))) return null;
  const [byClay, byResearch] = [/\bclay\b/i.test(typed), /\bresearch\b/i.test(typed)];
  return byClay !== byResearch ? pick(byClay) : null;
}

/** A rule in the person's own words, as it is typed. */
const EXAMPLE = '"HVAC companies with 300-900 employees"';
/** What the question takes, for whoever typed something else. */
export const sizeTakes = (clay: string): string => `Answer 1 or 2, Clay or research, one of the two sizes (${sizeWords(sizeIn(clay)!.range)}), or the whole rule in double quotes with its company size, such as ${EXAMPLE}`;
