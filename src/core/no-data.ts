import { isPlaceholder, oneLine, unsettled } from "./reasons.ts";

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

const PUBLISH = "(?:publish|go live|launch|ship)(?: (?:it|this|that))?";
/** Opens by saying what has to happen first, or tells gw when, where or for whom to publish, or not to. */
const TELLS_WHEN = new RegExp(`^(?:only )?(?:once|until|unless|if|when|after|as soon as|not (?:yet|before|until))\\b|\\b(?:do not|never|can not|must not|only|just) (?:\\w+ )?${PUBLISH}\\b|\\b${PUBLISH} (?:only|just|on|in|to|for|after|once|when|if|until|next|tomorrow|later)\\b`);
/** Is a no or a "not now" and nothing else, or ends on one. */
const NO_OR_WAIT = /^(?:no,? (?:thanks|thank you)|denied|i disagree|hold|tomorrow|tonight|next \w+)$|(?:, |\bbut |\bplease )(?:hold|stop|wait)$/;

/**
 * Whether a reason given with --accept-unverified or --accept-failed tells gw not to publish, or not yet, instead of
 * saying why (ORCHID-793). The flag asks for one thing, a reason, so what a person writes there is their reason, is
 * recorded word for word and read back. Only words about the publishing itself, a question, or a script gw can't read
 * are shown back for one more yes. Never judge the rest word by word: ordinary reasons hold "not", "yet" and "only".
 */
export function reasonInDoubt(reason: string): boolean {
  const said = oneLine(reason.normalize("NFKC"));
  const text = plain(said).replace(/[.!]+$/, "");
  return unsettled(said) !== null || isNoReason(said) !== null || TELLS_WHEN.test(text) || NO_OR_WAIT.test(text);
}
