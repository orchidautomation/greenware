import type { SheetFact } from "./client-facts.ts";
import { isSizeQuestion } from "./size-question.ts";

/** What a person types at the prompt under the client's page without a line's name (ORCHID-804). */

/** `2`, `2.` and `option 2` as "2", or null when the words are no number of an option. */
export const numberIn = (words: string): string | null => /^(?:option\s*)?#?([1-9]\d?)\s*[.)]?$/i.exec(words.trim())?.[1] ?? null;

/**
 * Words typed without a line's name as the answer to this question, or null when they can't be one. A line that takes
 * any words, as a rule does, takes these only by the name of an option: "help" would be what every play follows.
 */
export function plainAnswer(line: string, ask: NonNullable<SheetFact["ask"]>, words: string): string | null {
  if (!line.startsWith("rules.") || isSizeQuestion(line, ask)) return words; // the part says no to what it can't read
  const typed = words.trim().toLowerCase();
  return ask.options.find((o) => o.toLowerCase() === typed || o.slice(0, Math.max(0, o.indexOf(":"))).toLowerCase() === typed) ?? null;
}
