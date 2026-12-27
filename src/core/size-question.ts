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
    options: [`Clay's business context: ${shown(clay)}`, `Research: ${shown(research)}`],
  };
}

/** The one line that asks it. */
export const SIZE_LINE = "rules.icp.company.default";
export const isSizeQuestion = (line: string, ask: SheetFact["ask"]): boolean => line === SIZE_LINE && !!ask && ask.recommended === undefined;

/** What may stand around an answer without being part of a rule: "I think Clay's is right". */
const AROUND = new Set("answer be believe business choose clay context correct don don't dont go i isn isn't it's keep let let's never no not one option pick please proposal proposes proposed research right says should size sizes t take that think this to use want yes we with".split(" "));
/** Firms that do research, not what research proposes. */
const RESEARCHERS = /\bmarket research\b|\bresearch(?:\s+(?:and|&)\s+\S+)?\s+(?:firms?|compan(?:y|ies)|business(?:es)?|organi[sz]ations?|institut\w+|agenc(?:y|ies))\b/i;
const OPTION = /^(?:option\s*)?#?([12])\s*[.)]?$/i;

/** Words that say the answer isn't settled, or whom to ask for it: "not sure, maybe 200-2000 employees?", "neither, 100-500". */
const UNSETTLED = /[?？]|\b(?:(?:not|never)(?:\s+\w+)?\s+(?:sure|certain)|unsure|uncertain|unclear|maybe|perhaps|might|could\s+be|possibly|probably|ask|says|said|wrong|neither|(?:none|either)\s+(?:of|is|one|way|works)|(?:don['’]?t|do\s+not)\s+know|idk|no\s+idea|it\s+depends|i\s+guess|tb[cd]|(?:check|confirm)\s+with|(?:let\s+me|need\s+to|have\s+to)\s+(?:check|look|see|confirm))\b|^\W*check\b|^\W*(?:both|either|none|whichever|whatever)\s*[,.;:–—-]/i;
/** An answer in double quotes: the person means these exact words. A first quote inside that closes one is no such answer. */
const EXACT = /^["“”]((?:[^"“”]*[\s(])?["“].*|[^"“”]+)["“”]$/s;

export type SizeAnswer = { rule: string; clays: boolean } | { alone: string } | { unsettled: true };
/**
 * The answer as the rule it stands for: one of the two texts, by its option, its source's name or its size, or the
 * person's own whole rule, which gives a company size itself. `alone`: words that say only a third size, which is no rule
 * by itself, with the rule they would make. `unsettled`: a sentence with a size that asks or doubts, which is the rule only
 * in double quotes. Null for anything else: a stray word is never what every play targets.
 */
export function answeredSize(said: string, options: readonly string[], clay: string, research: string): SizeAnswer | null {
  const exact = EXACT.exec(said.trim())?.[1]?.trim();
  const typed = exact ?? said.trim();
  const doubt = exact === undefined && UNSETTLED.test(typed);
  const pick = (clays: boolean): SizeAnswer => ({ rule: clays ? clay : research, clays });
  const n = OPTION.exec(typed)?.[1];
  if (n || typed === options[0] || typed === options[1]) return pick(n ? n === "1" : typed === options[0]);
  if (/^\d{1,2}$/.test(typed)) return null;
  const asked = typed.replace(/[?？]/g, " ").trim(); // the sign itself makes no sentence of a size
  const { items, text } = new Masked(asked, []);
  const bare = (x: string) => tokens(x).every((w) => isKnownWord(w) || AROUND.has(w));
  const onlySize = !RESEARCHERS.test(typed) && items.every((i) => i.kind === "size") && (bare(text) || (sizeIn(`${asked} employees`) !== null && bare(new Masked(`${asked} employees`, []).text)));
  // Words that name a market or a place besides a size are a rule of their own.
  if (!onlySize) return !sizesOf(items).length ? null : doubt ? { unsettled: true } : { rule: typed, clays: false };
  if (doubt || denies(typed)) return null;
  const [byClay, byResearch] = [/\bclay\b/i.test(typed), /\bresearch\b/i.test(typed)];
  const size = sizeIn(asked) ?? sizeIn(`${asked} employees`);
  if (!size) return byClay !== byResearch && !/\d/.test(typed) ? pick(byClay) : null;
  const [a, b] = [sizeIn(clay)!, sizeIn(research)!];
  // "Research's 200-2,000" names one and gives the other's size.
  if (same(size.range, a.range)) return byResearch ? null : pick(true);
  if (same(size.range, b.range)) return byClay ? null : pick(false);
  return byClay || byResearch ? null : { alone: research.replace(b.raw, sizeWords(size.range)) };
}

/** What the question takes, for whoever typed something else. */
export const sizeTakes = (clay: string): string => `Answer 1 or 2, Clay or research, one of the two sizes (${sizeWords(sizeIn(clay)!.range)}), or the whole rule with its company size, such as "HVAC companies with 300–900 employees"`;
