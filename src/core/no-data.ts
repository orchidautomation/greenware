import { WITHOUT_RESULTS } from "./own-reason.ts";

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
  ].flatMap((x) => [x, `${x} yet`]).concat(WITHOUT_RESULTS.toLowerCase()),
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
