import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { playDir, type PlayRef } from "./play.ts";
import { oneLine } from "./reasons.ts";
import type { Contract, Verification } from "./schemas.ts";
import type { Factory } from "./factory.ts";
import { errorShown, hideSecrets } from "./secrets.ts";

/**
 * A test Verify says was meant to stop (ORCHID-796): a step fed a failed lookup, say, that must end the run. Verify
 * declares the run, words of the error the step stopped with, and the line of the approved plan or contract that asks for
 * it. The engine checks that the run stopped there with those words, and that the line stands there. Whether that error
 * is the stop the line means, only a person can tell: the engine keeps the real error, and Gate B shows both side by side
 * as Verify's claim, for the person to check. Such a stop never stands in for a test in which the step works.
 */
type Declared = NonNullable<Verification["expectedStops"]>[number];
interface Node { nodeId?: string; status?: string; errors?: unknown }

const plain = (s: string) => oneLine(s).replace(/[*`_"“”]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
/** The words a line that asks for a stop has in it. */
const ASKS = /\b(?:stops?|stopped|stopping|halts?|halted|fails?|failed|failing|errors?|raises?|throws?|refuses?|refused|aborts?|aborted|ends? (?:the|that|this|its) run)\b/;

/**
 * What plainly asks for the opposite: "must never stop the run", "leave it blank and go on". It only spares a person the
 * plain cases. A line it misses is still shown whole at Gate B, beside the real error.
 */
const FORBIDS = /(?:\b(?:never|not|cannot|without|no longer)|n['’]t)\s+(?:(?:be|ever|to|let|a|an|the|this|its)\s+)*(?:stop|halt|fail|end(?:s|ed|ing)?\s+(?:the|that|this|its)\s+run|abort|raise|throw|refus|error)/;
const GOES_ON = /(?<!\b(?:nothing|nobody|none|never|not|no one)\s)(?<!n['’]t\s)\b(?:go(?:es)?\s+on|carr(?:y|ies)\s+on|continues?|keeps?\s+going)\b/;

/** The plan's text in the pieces that are about one thing each: a numbered step or a bullet with what is under it, a table row, a paragraph. */
function piecesOf(plan: string): string[] {
  const pieces: string[] = [];
  let open = false;
  let gap = false;
  for (const line of plan.split("\n")) {
    if (!line.trim()) { gap = true; continue; }
    const starts = /^(?:\d+[.)]\s|[-*+]\s|#|\|)/.test(line);
    // After an empty line only what is indented still belongs to the step above it.
    if (open && !starts && (!gap || /^\s/.test(line))) pieces[pieces.length - 1] += `\n${line}`;
    else pieces.push(line);
    open = !/^[#|]/.test(line);
    gap = false;
  }
  return pieces;
}

/** Where the quoted line stands: `plan.md`, or the contract's check. Null when neither has it, about this step, asking for a stop. */
export function lineThatAsks(line: string, step: string, plan: string, contract: Pick<Contract, "assertions">): string | null {
  const said = plain(line);
  if (!ASKS.test(said) || FORBIDS.test(said) || GOES_ON.test(said)) return null;
  const check = contract.assertions.find((a) => a.pathNode && plain(a.pathNode) === plain(step) && plain(a.statement).includes(said));
  if (check) return `contract.json ${check.id}`;
  return piecesOf(plan).some((p) => plain(p).includes(said) && plain(p).includes(plain(step))) ? "plan.md" : null;
}

const saidBy = (errors: unknown): string => (Array.isArray(errors) ? errors : [errors]).flatMap((e: unknown) => {
  if (e === undefined || e === null) return [];
  const message = typeof e === "string" ? e : (e as { message?: unknown }).message;
  return [typeof message === "string" ? message : JSON.stringify(e)];
}).join(" ");

/** The most of an error that is kept and shown. A long one keeps its start and its end, where a stack names the cause. */
const MAX_ERROR = 600;
const shortened = (s: string) => (s.length > MAX_ERROR ? `${s.slice(0, MAX_ERROR / 2)} … ${s.slice(-MAX_ERROR / 2)}` : s);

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
  const file = join(playDir(f, ref), "plan.md");
  const plan = existsSync(file) ? readFileSync(file, "utf8") : "";
  const why = (x: Declared): string | null => {
    const step = o.names.get(x.nodeId);
    if (step === undefined) return `the draft has no step ${x.nodeId}`;
    if (o.rowRuns.has(x.runId)) return "that run took a test row through the draft, and only a test of the step alone, on inputs you made up, can be meant to stop. A record that stops is reported as it is";
    if (!o.onDraft.has(x.runId)) return "that run isn't one of this draft's";
    if (!lineThatAsks(x.line, step, plan, o.contract)) return `"line" must quote, word for word, the part of plan.md about "${step}", or the contract's check of it, that says it stops or fails. It isn't there, or it says the opposite`;
    const node = o.read(x.runId).find((n) => n.nodeId === x.nodeId);
    if (node?.status !== "failed") return `"${step}" didn't stop in that run${node?.status === "completed" ? ": it finished, so what the line asks for didn't happen" : ""}`;
    // This goes to an agent and into the play's log, so the error is named by its run and not repeated.
    return plain(x.says).length >= 8 && plain(saidBy(node.errors)).includes(plain(x.says)) ? null : `"${step}" stopped with another error than "says" gives (gw clay workflows runs get ${x.runId} --nodes has it), so it counts against the step`;
  };
  for (const x of declared ?? []) {
    const wrong = why(x);
    if (wrong) errors.push(`verification.json: expectedStops for run ${x.runId} doesn't hold: ${wrong}. Correct it or leave it out`);
    else {
      byStep.set(x.nodeId, (byStep.get(x.nodeId) ?? new Set()).add(x.runId));
      kept.push({ ...x, error: shortened(errorShown(saidBy(o.read(x.runId).find((n) => n.nodeId === x.nodeId)?.errors))) });
    }
  }
  return { byStep, errors, kept };
}

/** Text from the plan or from Clay, for between two quotes in a line whose parts are joined by " · ". */
const inQuotes = (s: string) => `"${oneLine(s).replaceAll(" · ", ", ").replaceAll('"', "'")}"`;

/**
 * For the person at Gate B: each stop Verify says was meant, with the line it quotes, whole, and the error the step
 * really stopped with. Never as something proven: that the two belong together is the agent's word.
 */
export function expectedStopLines(report: Pick<Verification, "expectedStops">, names: ReadonlyMap<string, string>): string[] {
  const same = new Map<string, Declared[]>();
  for (const x of report.expectedStops ?? []) {
    const key = JSON.stringify([x.nodeId, x.line, x.error]);
    same.set(key, [...(same.get(key) ?? []), x]);
  }
  return [...same.values()].map((stops) => {
    const { nodeId, runId, line, error } = stops[0]!;
    const quoted = hideSecrets([oneLine(line)])[0];
    return [
      `To check: ${inQuotes(names.get(nodeId) ?? nodeId)} stopped in ${stops.length} test${stops.length === 1 ? "" : "s"} on made-up inputs, and Verify says it was meant to.`,
      quoted ? `The line it quotes from the approved plan or contract: ${inQuotes(quoted)}.` : "The line it quotes holds what looks like a secret, so it isn't shown here.",
      error ? `The error it stopped with: ${inQuotes(error)}.` : `Greenware kept no error of it: gw clay workflows runs get ${runId} --nodes shows it.`,
      "That the two belong together is the agent's claim: Greenware can't tell whether this error is the stop the plan means.",
    ].join(" ");
  });
}
