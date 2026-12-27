import type { Factory } from "./factory.ts";
import { loadPlay, loadReading, type PlayRef, type Reading } from "./play.ts";
import { loadQuestions } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import type { Question } from "./schemas.ts";

/** How Decompose writes, right before an unknown's number, that something is still to be told: `channel to confirm, U7`. */
const OPEN = /(?:^|\s+)(?:(?<!\b(?:has|have|needs?|wants?)\s+)to (?:be )?(?:confirm|decide|agree|define|determine|choose|chosen)(?:e?d)?|tb[acd]|unconfirmed|undecided)[\s,:]*$/i;
/** The same as a remark in brackets, of a few words: `(form tool unknown, U1)`, `(which CRM is unknown, U2)`. */
const REMARK = /^\s*(?:(?:which|what|who|where)\b.*\s(?:is|are)|(?:(?!(?:is|are|whose|who|that|for|of|in|with|has|have|needs?)\b)[^\s,]+\s+){0,3}?)\s*(?:to (?:be )?(?:confirm|decide|agree|define|determine|choose|chosen)(?:e?d)?|tb[acd]|unconfirmed|undecided|unknown|unclear|unspecified)[\s,:]*$/i;
const ID = /\bU\d+\b/g;
/** Only ids: `U6`, `see U6 and U7`. */
const ONLY_IDS = /^\s*(?:(?:see|cf\.?)\s+)?U\d+(?:\s*(?:,|and|\/|&)\s*U\d+)*\s*$/i;

/** A long answer is cut: gw questions has all of it, right under the reading. */
const short = (text: string, max = 100) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * One line of Decompose's reading with the answers given since. Decompose wrote it before anyone was asked, so it can still
 * say `(channel to confirm, U7)` when U7 is answered. The number gives way to the answer, and with it only the words that
 * say it is open: any other word may be a part of the work. Words that name no unknown stay exactly as they are, because
 * nothing tells whether an answer settled them.
 */
function settledLine(text: string, questions: readonly Question[]): string {
  const asks = (u: string) => questions.filter((q) => q.unknowns?.includes(u));
  const settled = (u: string) => asks(u).length > 0 && asks(u).every((q) => q.status !== "open");
  const done = [...new Set(text.match(ID) ?? [])].filter(settled);
  if (!done.length) return text;
  /** A part without the numbers that are settled; one still open keeps its words and its number. */
  const part = (words: string, remark: boolean): string => {
    const ids = words.match(ID) ?? [];
    if (!ids.some(settled)) return words;
    if (ONLY_IDS.test(words) && ids.every(settled)) return "";
    const left = done.reduce((x, u) => x.replace(new RegExp(`(?:[\\s,]*\\b(?:see|and))?[\\s,]*\\b${u}\\b`, "gi"), ""), words).replace(/^\s*,/, "");
    if (!ids.every(settled) || !/\bU\d+\s*$/.test(words)) return left;
    return remark && REMARK.test(left) ? "" : left.replace(OPEN, "");
  };
  /** Its parts between commas, where a bare number belongs to the part before it: `channel to confirm, U7`. */
  const parts = (words: string, remark: boolean): string => {
    const list: string[] = [];
    for (const x of words.split(/,(?=\s)/)) if (list.length && ONLY_IDS.test(x)) list[list.length - 1] += `,${x}`; else list.push(x);
    return list.map((x) => part(x, remark)).filter((x, i) => x.trim() || !list[i]!.trim()).join(",");
  };
  /** Every clause of `words`, each with the mark that ends it. */
  const clauses = (words: string, remark = false): string => {
    const out = words.split(/((?:;|\.)(?=\s|$)\s*)/);
    let said = "";
    for (let i = 0; i < out.length; i += 2) {
      const kept = parts(out[i]!, remark);
      if (kept.trim() || !out[i]!.trim()) said += kept + (out[i + 1] ?? "");
    }
    return said === words ? words : said.replace(/;\s*$/, "");
  };
  // A bare `(U7)` is about the words before it; any other bracket is read by itself.
  const lifted = text.replace(/\s*[([]\s*((?:see\s+)?U\d+(?:\s*(?:,|and|\/|&)\s*U\d+)*)\s*[)\]]/gi, (whole, ids: string) => ((ids.match(ID) ?? []).every(settled) ? `, ${ids}` : whole));
  const brackets: string[] = [];
  const outside = lifted.replace(/\s*([([])([^()[\]]*)([)\]])/g, (whole, open: string, inner: string, close: string) => {
    const kept = clauses(inner, true);
    if (kept !== inner && !kept.trim()) return "";
    brackets.push(kept === inner ? whole : ` ${open}${kept.trim()}${close}`);
    return `\u0000${brackets.length - 1}\u0000`;
  });
  const said = clauses(outside).replace(/\u0000(\d+)\u0000/g, (_, i: string) => brackets[Number(i)]!).trim();
  const answers = [...new Map(done.flatMap(asks).map((q) => [q.id, `${q.id}: ${short(oneLine(q.answer ?? q.default))}`])).values()].join("; ");
  return said ? `${said} (${answers})` : answers;
}

/**
 * How Decompose read the idea, with every answer given so far. Before Clarify has asked (and while the idea is read
 * again), questions.json is still about an earlier reading, so the reading stands as written.
 */
export function currentReading(f: Factory, ref: PlayRef): Reading | null {
  const reading = loadReading(f, ref);
  if (!reading || !loadPlay(f, ref).clarifyRounds) return reading;
  let questions: Question[];
  try {
    questions = loadQuestions(f, ref)?.questions ?? [];
  } catch {
    return reading; // an unreadable questions.json is reported where the questions are shown
  }
  const line = (text: string) => settledLine(text, questions);
  return { ...reading, job: line(reading.job), trigger: line(reading.trigger), destinations: reading.destinations.map(line) };
}
