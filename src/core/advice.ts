import { FactoryError } from "./factory.ts";

/**
 * The note an assistant puts after a person's words when they agreed to a change it had advised: `yes, let's do that
 * (they agreed to this advice: add a task for the AE)`. What is in it are the assistant's words. Only a rejection carries
 * it, because only a rejection asks for a change; nothing in it answers a question, gives a reason or approves anything.
 */
/** Characters nobody sees: one of them inside the note must not turn the assistant's words into the person's. */
const UNSEEN = "(?:[\\p{Default_Ignorable_Code_Point}\\p{Cf}\\u2800]|(?!\\s)\\p{Cc})";
const GAP = "[\\s\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Cc}\\u2800]";
const NOTE = new RegExp(`\\(?${GAP}*${["they", "agreed", "to", "this", "advice"].map((w) => [...w].join(`${UNSEEN}*`)).join(`${GAP}+`)}(?!(?!${UNSEEN})[\\p{L}\\p{N}_])${GAP}*[:：–—-]?`, "iu");

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** What stands beside the note's words wherever they are shown. */
export const ADVISED = "the assistant's words, not theirs, which they agreed to";

export interface Said {
  /** The person's own words. */
  words: string;
  /** What the assistant had advised, in its words, or null when the text has no such note. */
  advice: string | null;
}

/** A text split into the person's words and the assistant's. Everything from the note on is the assistant's, whatever is in it. */
export function splitAdvice(text: string): Said {
  const at = NOTE.exec(text);
  return at ? { words: text.slice(0, at.index).trim(), advice: oneLine(text.slice(at.index + at[0].length)).replace(/\)$/, "").trim() } : { words: text, advice: null };
}

/** The person's own part of a text. */
export const ownWords = (text: string): string => splitAdvice(text).words;

/** A comment for one line of a view: the person's words in quotes, and beside them the assistant's, called that. */
export function quotedSaid(text: string): string {
  const { words, advice } = splitAdvice(text);
  return advice === null ? `"${words}"` : `"${words}" · ${ADVISED}: "${advice}"`;
}

/** Refuses the note where only a person's own words count: an approval, a reason, an acceptance or an answer. */
export function refuseAdvice(text: string | undefined | null, what: string): void {
  if (text && splitAdvice(text).advice !== null) {
    throw new FactoryError(`Nothing was recorded: ${what} holds advice they agreed to, and that is the assistant's words, not theirs. Ask the person for their own, and pass only what they say. The note goes only with gw reject, which sends a play back to be changed.`);
  }
}

/** The note's closing bracket: the one that matches its first. -1 when there is none. */
function closing(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && !--depth) return i;
  }
  return -1;
}

/**
 * Refuses a rejection whose note can't be told from the person's words around it. The note comes last and ends at its own
 * bracket, so an answer typed after it is never taken for advice, and nothing in it for an answer.
 */
export function checkAdvice(text: string | undefined): void {
  const at = text === undefined ? null : NOTE.exec(text);
  if (!text || !at) return;
  const why = !ownWords(text)
    ? "it has none of the person's own words before the advice"
    : !at[0].startsWith("(") || closing(text, at.index) !== text.trimEnd().length - 1
      ? "the advice they agreed to must come last, in one pair of brackets: '<their words> (they agreed to this advice: <the change>)'"
      : !splitAdvice(text).advice ? "it doesn't say what the advice was" : "";
  if (why) throw new FactoryError(`Nothing was recorded: ${why}.`);
}
