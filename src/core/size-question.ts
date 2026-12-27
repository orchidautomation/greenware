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

const same = (a: SizeRange, b: SizeRange) => a.min === b.min && a.max === b.max;

/** The question about both, or null when they don't give two sizes that differ. `shown`: a text as the page may show it. */
export function sizeQuestion(clay: string, research: string, shown: (s: string) => string): NonNullable<SheetFact["ask"]> | null {
  const [a, b] = [sizeIn(clay), sizeIn(research)];
  if (!a || !b || same(a.range, b.range)) return null;
  return {
    question: `Which company size is right? Clay's business context says ${sizeWords(a.range)}, and research proposes ${sizeWords(b.range)}.`,
    options: [`Clay's business context: ${shown(clay)}`, `Research: ${shown(research)}`],
  };
}

/**
 * The answer as the rule it stands for: one of the two texts, picked by its option or by its size alone, or the person's
 * own whole rule. `alone`: words that say only a third size, which is no rule by itself, with the rule they would make.
 */
export function answeredSize(typed: string, options: readonly string[], clay: string, research: string): { rule: string; clays: boolean } | { alone: string } {
  if (typed === options[0]) return { rule: clay, clays: true };
  if (typed === options[1]) return { rule: research, clays: false };
  const said = sizeIn(typed) ?? sizeIn(`${typed} employees`);
  if (!said || tokens(new Masked(typed.includes(said.raw) ? typed : `${typed} employees`, []).text).some((w) => !isKnownWord(w))) return { rule: typed, clays: false };
  const [a, b] = [sizeIn(clay)!, sizeIn(research)!];
  if (same(said.range, a.range)) return { rule: clay, clays: true };
  if (same(said.range, b.range)) return { rule: research, clays: false };
  return { alone: research.replace(b.raw, sizeWords(said.range)) };
}
