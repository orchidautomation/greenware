import { oneLine } from "./reasons.ts";
import type { Question } from "./schemas.ts";

/** An id as a system stores it: `0125g000000QkXtAAK`, `t_0abc123`, `701…`, a UUID. A person sees the name on screen, never this. */
const ID_ALONE = /^["'`]?(?:0[0-9A-Za-z]{14}(?:[0-9A-Za-z]{3})?|(?=[0-9A-Za-z]{18}\b)(?=\S*\d)(?=\S*[A-Z])\S{18}|(?:t|wf|f|audf|audseg|ds)_[0-9A-Za-z]{6,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[CGU]0[0-9A-Z]{7,10})["'`]?$/;
/** `ID`, `record type IDs`, `RecordTypeId`; not `idea` or `valid`. */
const ID_WORD = "(?:\\b(?:IDs?|Ids?|GUIDs?|UUIDs?)\\b|\\b[A-Z][a-z]+(?:[A-Z][a-z]+)*Ids?\\b)";
/** Words between the ask and the id that still are about it. `Which record wins when two share an ID?` is about something else. */
const WORDS = "(?:(?!\\b(?:when|if|with|without|share|has|have|where|whose|and)\\b)[^?.;:]){0,60}?";
/** What wants an id as the answer. */
const WANTS_ID = [
  new RegExp(`\\b(?:[Ww]hat(?:'s|’s| is| are)|[Ww]hich)\\b${WORDS}${ID_WORD}`),
  new RegExp(`(?:^|[.?!:;,]\\s*|\\b(?:[Pp]lease|you|and)\\s+)(?:[Gg]ive|[Pp]rovide|[Pp]aste|[Ss]hare|[Ee]nter|[Ss]end|[Tt]ell|[Ss]upply|[Ll]ist)\\b${WORDS}${ID_WORD}`),
];
/** Another answer is as good, or the question is about ids and not for one: `Which field holds the account ID?`, `the CRM ID or the domain?`. */
const TAKES_MORE = /\b(?:names?|labels?|links?|urls?|called|titles?|fields?|columns?|propert(?:y|ies)|attributes?|keys?|domains?|emails?|match(?:es|ed|ing)?|join(?:ed)?|dedupe[ds]?|format)\b/i;

/** Whether only an id would answer this question: it asks for one, or its default is one and nothing else. */
export function wantsRawId(q: Pick<Question, "question" | "default">): boolean {
  if (ID_ALONE.test(q.default.trim())) return true;
  return !TAKES_MORE.test(q.question) && WANTS_ID.some((r) => r.test(q.question));
}

const SENT_BACK = "asks the person for an id";

/** One error per open question to a person that only an id would answer. */
export const rawIdErrors = (questions: readonly Question[]): string[] =>
  questions
    .filter((q) => q.source === "human" && q.status === "open" && wantsRawId(q))
    .map((q) => `questions.json: ${q.id} ${SENT_BACK} ("${oneLine(q.question).slice(0, 160)}"), which nobody knows by heart. Ask for the name they see on screen, say where they see it, and give a name as the default; look the id up in Clay yourself.`);

/** Whether these errors already sent a question back for that. It is done once: the person can still answer in their own words. */
export const sentBackForIds = (errors: readonly string[]): boolean => errors.some((e) => e.startsWith("questions.json: ") && e.includes(` ${SENT_BACK} (`));
