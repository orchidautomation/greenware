import type { Factory } from "./factory.ts";
import { loadPlay, loadReading, type PlayRef, type Reading } from "./play.ts";
import { loadQuestions, openQuestions } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import type { Question } from "./schemas.ts";

const NOT_YET = "not (?:yet )?(?:confirmed|decided|known|specified|stated|given|named|clear)";
/** How Decompose writes that something is open: `channel to confirm`, `form tool unknown`. */
const OPEN = new RegExp(`\\b(?:to (?:be )?(?:confirm|decide|agree|define|determine|choose|chosen)(?:e?d)?|tb[acd]|unconfirmed|undecided|unresolved|unspecified|unstated|unknown|unclear|${NOT_YET})\\b`, "i");
/** The same at the end of a part, where it is about the part itself. `accounts with an unknown owner go to ops` describes the work. */
const ENDS_OPEN = new RegExp(`(?:${OPEN.source})(?:\\s+(?:yet|later|(?:by|with) the (?:client|person|user)))?[\\s.]*$`, "i");
const ID = /\bU\d+\b/g;
/** Only ids: `U6`, `see U6 and U7`. */
const ONLY_IDS = /^\s*(?:(?:see|cf\.?)\s+)?U\d+(?:\s*(?:,|and|\/|&)\s*U\d+)*\s*$/i;

/** A long answer is cut: gw questions has all of it, right under the reading. */
const short = (text: string, max = 100) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * One line of Decompose's reading with the answers given since. Decompose wrote it before anyone was asked, so it can still
 * say `(channel to confirm, U7)` when U7 is answered: what an answer settled is left out, and the answer is put in its
 * place. An open item that names no unknown is left out once any question is settled, because nothing tells which one it is
 * and the questions still open are listed themselves.
 */
function settledLine(text: string, questions: readonly Question[], job = false): string {
  const asks = (u: string) => questions.filter((q) => q.unknowns?.includes(u));
  const settled = (u: string) => asks(u).length > 0 && asks(u).every((q) => q.status !== "open");
  const started = questions.some((q) => q.status !== "open");
  const by = new Map<string, Question>();
  /** A part without what is settled, or null when nothing of it is left. */
  const part = (words: string): string | null => {
    const ids = words.match(ID) ?? [];
    const done = ids.filter(settled);
    for (const u of done) for (const q of asks(u)) by.set(q.id, q);
    if (!ids.length) return !job && started && ENDS_OPEN.test(words) ? null : words;
    // One of several still open: the words stay, with the number of what is still asked.
    if (done.length === ids.length && (OPEN.test(words) || ONLY_IDS.test(words))) return null;
    return done.reduce((left, u) => left.replace(new RegExp(`[\\s,]*\\b${u}\\b`, "g"), ""), words).replace(/^\s*,/, "");
  };
  /** The parts of `words` between commas, where a bare id belongs to the part before it: `channel to confirm, U7`. */
  const parts = (words: string): string => {
    const list: string[] = [];
    for (const x of words.split(/,(?=\s)/)) if (list.length && ONLY_IDS.test(x)) list[list.length - 1] += `,${x}`; else list.push(x);
    const kept = list.map(part);
    return kept.every((x, i) => x === list[i]) ? words : kept.filter((x): x is string => Boolean(x?.trim())).join(",").replace(/^\s*(?:and|or|but)\s+/i, "");
  };
  /** Every clause of `words`, each with the mark that ends it. */
  const clauses = (words: string): string => {
    const out = words.split(/((?:;|\.)(?=\s|$)\s*)/);
    let said = "";
    for (let i = 0; i < out.length; i += 2) {
      const kept = parts(out[i]!);
      if (kept.trim()) said += kept + (out[i + 1] ?? "");
    }
    return said.replace(/;\s*$/, "");
  };
  // A bare `(U7)` is about the words before it; any other bracket is read by itself.
  const lifted = text.replace(/\s*[([]\s*((?:see\s+)?U\d+(?:\s*(?:,|and|\/|&)\s*U\d+)*)\s*[)\]]/gi, (whole, ids: string) => ((ids.match(ID) ?? []).every(settled) ? `, ${ids}` : whole));
  const brackets: string[] = [];
  const outside = lifted.replace(/\s*([([])([^()[\]]*)([)\]])/g, (whole, open: string, inner: string, close: string) => {
    const kept = clauses(inner);
    if (kept === inner) brackets.push(whole);
    else if (kept.trim()) brackets.push(` ${open}${kept.trim()}${close}`);
    else return "";
    return `\u0000${brackets.length - 1}\u0000`;
  });
  const said = clauses(outside).replace(/\u0000(\d+)\u0000/g, (_, i: string) => brackets[Number(i)]!).replace(/\s+([.;,])/g, "$1").trim();
  const answers = [...by.values()].map((q) => `${q.id}: ${short(oneLine(q.answer ?? q.default))}`).join("; ");
  if (said === text.trim() && !answers) return text;
  return said ? `${said}${answers ? ` (${answers})` : ""}` : answers;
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
  const line = (text: string, job = false) => settledLine(text, questions, job);
  const left = openQuestions({ round: 1, questions }).length ? "asked in the questions" : "settled by your answers";
  const destinations = reading.destinations.map((d) => line(d)).filter(Boolean);
  return { ...reading, job: line(reading.job, true) || reading.job, trigger: line(reading.trigger) || left, destinations: destinations.length ? destinations : [left] };
}
