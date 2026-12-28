import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asWords, type Lines, linesOf, namesStep, numbersOf, quotedOf, sectionOf, sentencesWith } from "./plan-steps.ts";
import { playDir, type PlayRef, refString } from "./play.ts";
import { oneLine } from "./reasons.ts";
import type { Contract, Verification } from "./schemas.ts";
import type { Factory } from "./factory.ts";
import { masked, planTexts } from "./plan-text.ts";
import { HIDDEN } from "./secrets.ts";

/**
 * A test Verify says was meant to stop (ORCHID-796): a step fed a failed lookup, say, that must end the run. Verify
 * declares the run, words of the error the step stopped with, and words of the approved plan or contract that ask for
 * it. The engine checks that the run stopped there with those words, and that the quoted ones stand in the step's own
 * text. Whether the plan asks for that stop it can't judge: a label, an exception or a later paragraph can turn any line
 * round. So Gate B asks the person, and shows the plan's whole section, never a passage the engine or Verify picked.
 * Such a stop never stands in for a test in which the step works.
 */
type Declared = NonNullable<Verification["expectedStops"]>[number];
interface Node { nodeId?: string; status?: string; errors?: unknown }

/**
 * What plainly asks for the opposite, in the very sentence quoted: "must never stop the run", "leave it blank and go
 * on". It only spares a person the plain cases, in English; what it misses is in the section the person reads.
 */
const FORBIDS = /(?:\b(?:never|not|cannot|without|no longer)|n['’]t)\s+(?:(?:be|ever|to|let|a|an|the|this|its)\s+)*(?:stop|halt|fail|end(?:s|ed|ing)?\s+(?:the|that|this|its)\s+run|abort|raise|throw|refus|error)/;
const GOES_ON = /(?<!\b(?:nothing|nobody|none|never|not|no one)\s)(?<!n['’]t\s)\b(?:go(?:es)?\s+on|carr(?:y|ies)\s+on|continues?|keeps?\s+going)\b/;

/** Where the quoted words stand: lines of plan.md, and the contract's checks of exactly this step. */
export interface Quote { plan: Lines[]; checks: string[] }

const sameName = (a: string, b: string) => oneLine(a).toLowerCase() === oneLine(b).toLowerCase();
const checksOf = (contract: Pick<Contract, "assertions">, step: string) => contract.assertions.filter((a) => a.pathNode && sameName(a.pathNode, step));

/** Null when the words stand in neither file's own text about this step, or in a sentence that plainly asks for the opposite. */
export function quoteOf(line: string, step: string, plan: string, contract: Pick<Contract, "assertions">, names: Iterable<string> = []): Quote | null {
  const said = asWords(line);
  const checks = checksOf(contract, step).flatMap((a) => {
    const sentence = sentencesWith(a.statement, said);
    return sentence === null ? [] : [{ id: a.id, sentence }];
  });
  const places = quotedOf(plan, line, step, names);
  const sentences = [...checks, ...places].map((x) => x.sentence);
  if (!sentences.length || sentences.some((x) => FORBIDS.test(x) || GOES_ON.test(x))) return null;
  return { plan: places.map(({ from, to }) => ({ from, to })), checks: checks.map((x) => x.id) };
}

const saidBy = (errors: unknown): string => (Array.isArray(errors) ? errors : [errors]).flatMap((e: unknown) => {
  if (e === undefined || e === null) return [];
  const message = typeof e === "string" ? e : (e as { message?: unknown }).message;
  return [typeof message === "string" ? message : JSON.stringify(e)];
}).join(" ");

/** The most of an error that is kept and shown. A long one keeps its start and its end, where a stack names the cause. */
const MAX_ERROR = 600;
const shortened = (s: string) => (s.length > MAX_ERROR ? `${s.slice(0, MAX_ERROR / 2)} ${HIDDEN} ${s.slice(-MAX_ERROR / 2)}` : s);

const planOf = (f: Factory, ref: PlayRef): string => {
  const file = join(playDir(f, ref), "plan.md");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

export interface CheckedStops {
  /** The runs that stopped as declared, by step id. */
  byStep: ReadonlyMap<string, ReadonlySet<string>>;
  errors: string[];
  /** The declarations that hold, each with the error Clay gave, for verification.json: the engine's to write, never Verify's. */
  kept: Declared[];
}

export function checkExpectedStops(f: Factory, ref: PlayRef, declared: Verification["expectedStops"], o: {
  contract: Pick<Contract, "assertions">;
  /** Each step's name, by id. */
  names: ReadonlyMap<string, string>;
  /** Every run on the tested draft. */
  onDraft: ReadonlySet<string>;
  /** The runs that took a test row through the draft. */
  rowRuns: ReadonlySet<string>;
  read: (runId: string) => readonly Node[];
}): CheckedStops {
  const byStep = new Map<string, Set<string>>();
  const errors: string[] = [];
  const kept: Declared[] = [];
  const plan = planOf(f, ref);
  const why = (x: Declared): string | null => {
    const step = o.names.get(x.nodeId);
    if (step === undefined) return `the draft has no step ${x.nodeId}`;
    if (o.rowRuns.has(x.runId)) return "that run took a test row through the draft, and only a test of the step alone, on inputs you made up, can be meant to stop. A record that stops is reported as it is";
    if (!o.onDraft.has(x.runId)) return "that run isn't one of this draft's";
    if (!quoteOf(x.line, step, plan, o.contract, o.names.values())) return `"line" must quote, word for word, what plan.md says of "${step}" in its own list item, section or table row, or the contract's check of exactly that step, where it asks for the stop. It isn't there, or the whole sentence says the opposite`;
    const node = o.read(x.runId).find((n) => n.nodeId === x.nodeId);
    if (node?.status !== "failed") return `"${step}" didn't stop in that run${node?.status === "completed" ? ": it finished, so what the line asks for didn't happen" : ""}`;
    // This goes to an agent and into the play's log, so the error is named by its run and not repeated.
    return asWords(x.says).length >= 8 && asWords(saidBy(node.errors)).includes(asWords(x.says)) ? null : `"${step}" stopped with another error than "says" gives (gw clay workflows runs get ${x.runId} --nodes has it), so it counts against the step`;
  };
  for (const x of declared ?? []) {
    const wrong = why(x);
    if (wrong) errors.push(`verification.json: expectedStops for run ${x.runId} doesn't hold: ${wrong}. Correct it or leave it out`);
    else {
      byStep.set(x.nodeId, (byStep.get(x.nodeId) ?? new Set()).add(x.runId));
      const error = masked(saidBy(o.read(x.runId).find((n) => n.nodeId === x.nodeId)?.errors));
      const { error: _, hidden: __, ...rest } = x;
      kept.push({ ...rest, ...(error === null ? { hidden: true as const } : { error: shortened(error) }) });
    }
  }
  return { byStep, errors, kept };
}

/** Text from the plan or from Clay, for between two quotes in a line whose parts are joined by " · ". */
const inQuotes = (s: string) => `"${oneLine(s).replaceAll(" · ", ", ").replaceAll('"', "'")}"`;

const lineWords = ({ from, to }: Lines) => (from === to ? `line ${from + 1}` : `lines ${from + 1}-${to + 1}`);
const and = (xs: readonly string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** What the stops of a report are shown with, read from the approved files as they are. */
export interface Approved { play: PlayRef; plan: string; contract: Pick<Contract, "assertions">; names: ReadonlyMap<string, string> }
export const approvedOf = (f: Factory, play: PlayRef, contract: Pick<Contract, "assertions">, names: ReadonlyMap<string, string>): Approved => ({ play, plan: planOf(f, play), contract, names });

/** The quoted words' places, whatever their sentences ask: a report an earlier check accepted is still shown. */
function placesOf(x: Declared, { plan, contract, names }: Approved): Quote {
  const step = names.get(x.nodeId) ?? "";
  return { plan: quotedOf(plan, x.line, step, names.values()).map(({ from, to }) => ({ from, to })), checks: checksOf(contract, step).filter((a) => sentencesWith(a.statement, asWords(x.line)) !== null).map((a) => a.id) };
}

/**
 * For the person at Gate B: each stop Verify says the plan asks for, with the error the step really stopped with, and the
 * question only they can answer. `stopReview` has the text to answer it from. `published`: they have answered it.
 */
export function expectedStopLines(report: Pick<Verification, "expectedStops">, from: Approved, opts: { published?: boolean } = {}): string[] {
  const same = new Map<string, Declared[]>();
  for (const x of report.expectedStops ?? []) {
    const key = JSON.stringify([x.nodeId, x.line, x.error, x.hidden]);
    same.set(key, [...(same.get(key) ?? []), x]);
  }
  return [...same.values()].map((stops) => {
    const { nodeId, runId, error, hidden } = stops[0]!;
    const step = inQuotes(from.names.get(nodeId) ?? nodeId);
    const run = `gw clay workflows runs get ${runId} --nodes`;
    const at = placesOf(stops[0]!, from);
    const where = [...(at.plan.length ? [`plan.md ${and(at.plan.map(lineWords))}`] : []), ...(at.checks.length ? [`the contract's check ${and(at.checks)}`] : [])];
    return [
      `${opts.published ? "" : "To check: "}${step} stopped in ${stops.length} test${stops.length === 1 ? "" : "s"} on made-up inputs. ${opts.published ? "Verify said the plan asks for this stop, and Greenware can't judge that itself." : "Does the plan ask for this stop? Verify says so, and Greenware can't judge that itself."}`,
      hidden ? `The error it stopped with holds what looks like a secret, so it isn't shown here: ${run} shows the run.`
        : error ? `The error it stopped with: ${inQuotes(error)}.${error.includes(HIDDEN) ? ` Part of it is left out ("${HIDDEN}"): ${run} shows the run.` : ""}` : `Greenware kept no error of it: ${run} shows it.`,
      where.length ? `Verify quotes ${and(where)}${opts.published ? "" : `: gw show ${refString(from.play)} has the whole section`}.` : `The words Verify quotes no longer stand in the approved plan or contract${opts.published ? "" : ": ask for a new test"}.`,
    ].join(" ");
  });
}

/** The most lines of the plan the popup and the board show; `gw show` shows any number. */
export const MOST_PLAN_LINES = 40;
/** Deeper than any plan nests. More would push a line's words off the screen, or onto a line of their own. */
const MOST_INDENT = 24;

/** One line of what `stopReview` shows. `lead`: so many of its first characters are its number and its indentation, which a view keeps as they are. */
export interface StopLine { text: string; lead?: number }

/**
 * The text those questions are answered from: each whole section Verify quotes from, word for word with its line numbers
 * and ">" at the quoted lines, the contract's checks of the step, then every other line of the plan that names the step
 * or its number. Over `most` lines, only how many there are and what shows them: never a part of them. Last, how many
 * lines are none of these: gw can't find every line that turns the quoted one round, so it says what it left out.
 */
export function stopReview(report: Pick<Verification, "expectedStops">, from: Approved, most: number): StopLine[] {
  const { plan, contract, names, play } = from;
  const steps = new Map<string, { name: string; checks: Set<string> }>();
  const shown = new Map<number, boolean>();
  for (const x of report.expectedStops ?? []) {
    const name = names.get(x.nodeId) ?? x.nodeId;
    const at = placesOf(x, from);
    const step = steps.get(x.nodeId) ?? { name, checks: new Set<string>() };
    steps.set(x.nodeId, step);
    for (const id of at.checks) step.checks.add(id);
    for (const { from: a, to: b } of at.plan) {
      for (const part of sectionOf(plan, a, name, names.values())) for (let n = part.from; n <= part.to; n++) shown.set(n, shown.get(n) ?? false);
      for (let n = a; n <= b; n++) shown.set(n, true);
    }
  }
  if (!steps.size) return [];
  const file = `plays/${play.client}/${play.id}/plan.md`;
  const out: StopLine[] = [];
  const lines = planTexts(linesOf(plan));
  const written = lines.flatMap((l, n) => (l.text.trim() ? [n] : []));
  const numbers = written.filter((n) => shown.has(n));
  if (numbers.length > most) {
    out.push({ text: `Before you approve, read the plan about ${steps.size === 1 ? "this stop" : "these stops"} in gw show ${refString(play)}: ${numbers.length} lines, too many to show here` });
  } else if (numbers.length) {
    out.push({ text: `The approved plan there, whole (plan.md, ">" is what Verify quotes):` });
    const width = String(numbers.at(-1)! + 1).length;
    for (const n of numbers) {
      const { text, hidden } = lines[n]!;
      const lead = `${shown.get(n) ? ">" : " "} ${String(n + 1).padStart(width)} | ${" ".repeat(Math.min(text.search(/\S/), MOST_INDENT))}`;
      out.push({ text: `${lead}${text.trim()}${hidden ? ` [${HIDDEN} is what looks like a secret: read line ${n + 1} of plan.md]` : ""}`, lead: lead.length });
    }
  }
  const named = new Set<number>();
  for (const { name, checks } of steps.values()) {
    const own = checksOf(contract, name);
    if (own.length) {
      out.push({ text: `The approved contract's checks of ${inQuotes(name)}${checks.size ? ' (">" is what Verify quotes)' : ""}:` });
      const said = planTexts(own.map((a) => oneLine(a.statement)));
      out.push(...own.map((a, i) => ({ text: `${checks.has(a.id) ? ">" : " "} ${a.id} | ${said[i]!.text}${said[i]!.hidden ? ` [${HIDDEN} is what looks like a secret: read ${a.id} in contract.json]` : ""}` })));
    }
    const all = namesStep(plan, name, names.values());
    for (const { line } of all) named.add(line);
    const rest = all.filter((x) => !shown.has(x.line));
    const by = numbersOf(plan, name, names.values());
    const where = ({ line, under }: (typeof rest)[number]) => {
      const heading = under === undefined ? undefined : planTexts([under])[0]!;
      return `line ${line + 1}${heading && !heading.hidden ? ` (${heading.text})` : ""}`;
    };
    if (rest.length) out.push({ text: `The plan also names ${inQuotes(name)}${by.length ? ` or its number (${and(by.map(String))})` : ""} on ${and(rest.map(where))}.` });
  }
  const others = written.filter((n) => !shown.has(n) && !named.has(n)).length;
  const these = steps.size === 1 ? "this step" : "these steps";
  // Too many to show: those lines were left out too, and said above.
  const besides = numbers.length > most ? ` besides those ${numbers.length}` : "";
  if (written.length) out.push({ text: `${others === 0 ? `No other line of plan.md is left${besides}` : others === 1 ? `1 other line of plan.md${besides} isn't shown here and doesn't name ${these}; a rule for every step may stand there` : `${others} other lines of plan.md${besides} aren't shown here and don't name ${these}; a rule for every step may stand there`}. The whole plan: ${file}` });
  return out;
}
