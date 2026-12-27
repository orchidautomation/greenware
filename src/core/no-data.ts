import { isPlaceholder } from "./reasons.ts";

/**
 * "We have no past results", read by code (ORCHID-756). A Gate A play can ask for past results to check itself against,
 * and most people have none. Like YESES, this is a closed list of whole sentences, and never a pattern: "I don't want
 * this" and "we can't share it" look much like it and are an objection. A sentence that isn't on the list is no reason;
 * the refusal prints the command that makes it one, so nobody has to find the right words.
 */

const WHO = ["i have", "we have", "the client has"];
const LACK = ["i do not have", "we do not have", "the client does not have", "i have not got", "we have not got"];
const RESULTS = ["past results", "previous results", "historical results", "historical data"];
const LISTS = ["list of past results", "checked list of past results"];

const SENTENCES: ReadonlySet<string> = new Set(
  [
    ...["", "there are ", "there is ", ...WHO.map((x) => `${x} `)].flatMap((x) => [...RESULTS, ...LISTS].map((what) => `${x}no ${what}`)),
    ...LACK.flatMap((x) => [...RESULTS.flatMap((what) => [`${x} ${what}`, `${x} any ${what}`]), ...LISTS.map((what) => `${x} a ${what}`)]),
  ].flatMap((x) => [x, `${x} yet`]),
);
/** All that can stand beside one of them. */
const GO: ReadonlySet<string> = new Set(["yes", "approve", "go ahead"]);

const plain = (text: string): string =>
  text.normalize("NFKC").toLowerCase().replace(/[’‘ʼ`]/g, "'").replace(/[“”"]/g, "").replace(/\bcan(?:'t|not|t)\b/g, "can not").replace(/n't\b/g, " not").replace(/\b(do|does|have)nt\b/g, "$1 not").replace(/\s+/g, " ").trim();

/** Whether one line says, in one of the sentences above and with nothing else but "yes", "approve" or "go ahead", that the person has no past results. */
export function saysNoPastResults(line: string): boolean {
  if (line.length > 200) return false;
  const parts = plain(line)
    .replace(/^(yes|approve|go ahead) (?=\S)/, "$1, ")
    .replace(/ (?:so|and) (approve|go ahead)(?=[.!]*$)/, ", $1")
    .split(/[.,:!]+/).map((x) => x.trim()).filter(Boolean);
  return parts.filter((x) => SENTENCES.has(x)).length === 1 && parts.every((x) => SENTENCES.has(x) || GO.has(x));
}

const ASKS = /^(?:(?:ok|sorry|wait|hm+|um|and|so|but)[ ,]+)*(?:what|which|where|who|why|how|when|is there|are there|do (?:we|i|you)|does|did|can (?:we|i|you)|could|should|would|must)\b/;
/** Whether the words ask something, with or without the question mark. */
const isQuestion = (text: string): boolean => /[?？]/.test(text) || ASKS.test(plain(text));

const NOT_WITHOUT = /^(?:no|nope|nah|never|cancel|reject(?:ed)?|not yet|do not)$|^(?:please )?(?:wait|stop|pause|hold (?:on|off|it|this|up))\b|\b(?:do not|never|can not|must not) (?:\w+ )?(?:go|proceed|continue|carry|move|start|build|run|approve|skip)\b|\bnot without\b/;
/** Whether a reason given with --waive-gold is a question, or a no or a wait to going on without the data. Everything else is a reason, kept as typed. */
export const isNoReason = (text: string): "question" | "no" | null => (isPlaceholder(text) ? null : isQuestion(text) ? "question" : NOT_WITHOUT.test(plain(text).replace(/[.!]+$/, "")) ? "no" : null);
