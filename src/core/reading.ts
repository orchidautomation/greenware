import type { Factory } from "./factory.ts";
import { loadPlay, loadReading, type PlayRef, type Reading } from "./play.ts";
import { loadQuestions } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import type { Question } from "./schemas.ts";

const ID = /\bU\d+\b/g;
/** Numbers in a row: `U6`, `U6, U7`, `U6 and U7`. */
const RUN = "\\bU\\d+\\b(?:\\s*(?:,|and|/|&)\\s*U\\d+\\b)*";
/** In brackets of their own: `(U7)`. */
const IN_BRACKETS = new RegExp(`(\\s*[(\\[]\\s*)(${RUN})(\\s*[)\\]])`, "g");
/** At the end of a part: `channel to confirm, U7`. */
const BEHIND = new RegExp(`([,;]\\s*)(${RUN})(?=\\s*(?:$|[,;.)\\]]))`, "g");
/** At the start of one: `(U7, channel to confirm)`. */
const BEFORE = new RegExp(`(^\\s*|[(\\[]\\s*)(${RUN})(\\s*(?:[,;]\\s*|$|(?=[)\\]])))`, "g");

/** A long answer is cut: gw questions has all of it, right under the reading. */
const short = (text: string, max = 100) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * One line of Decompose's reading with the answers given since behind it. Decompose wrote it before anyone was asked, so it
 * can still say `(channel to confirm, U7)` when U7 is answered. Every word stays: nothing here can tell a word that only
 * says "still open" from one that is a part of the work (`ops queue if unknown, U7`). Only the settled number goes, and
 * only where it stands by itself; inside a sentence (`as U7 says`) it stays too.
 */
function settledLine(text: string, questions: readonly Question[]): string {
  const asks = (u: string) => questions.filter((q) => q.unknowns?.includes(u));
  const settled = (u: string) => asks(u).length > 0 && asks(u).every((q) => q.status !== "open");
  const done = [...new Set(text.match(ID) ?? [])].filter(settled);
  if (!done.length) return text;
  /** A row of numbers without the settled ones; `gone` is what stands there when none is left. */
  const without = (gone: string) => (whole: string, before: string, run: string, after: string | number) => {
    const ids = run.match(ID)!;
    const open = ids.filter((u) => !settled(u));
    if (open.length === ids.length) return whole;
    return open.length ? `${before}${open.join(", ")}${typeof after === "string" ? after : ""}` : gone;
  };
  const said = text
    .replace(IN_BRACKETS, without(""))
    .replace(BEHIND, without(""))
    .replace(BEFORE, (whole, before: string, run: string, after: string) => without(before)(whole, before, run, after))
    .trim();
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
