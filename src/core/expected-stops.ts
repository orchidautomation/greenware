import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asWords, quotedOf, sentencesWith } from "./plan-steps.ts";
import { playDir, type PlayRef } from "./play.ts";
import { oneLine } from "./reasons.ts";
import type { Contract, Verification } from "./schemas.ts";
import type { Factory } from "./factory.ts";
import { HIDDEN, hideSecrets, masked } from "./secrets.ts";

/**
 * A test Verify says was meant to stop (ORCHID-796): a step fed a failed lookup, say, that must end the run. Verify
 * declares the run, words of the error the step stopped with, and words of the approved plan or contract that ask for
 * it. The engine checks that the run stopped there with those words, and finds the quoted ones in the step's own text.
 * Whether that error is the stop the plan means, only a person can tell: the engine takes the whole passage and the real
 * error itself, and Gate B shows both side by side as Verify's claim. What Verify quoted is never shown by itself, since
 * part of a sentence can say the opposite of the whole. Such a stop never stands in for a test in which the step works.
 */
type Declared = NonNullable<Verification["expectedStops"]>[number];
interface Node { nodeId?: string; status?: string; errors?: unknown }

/** The words a line that asks for a stop has in it. */
const ASKS = /\b(?:stops?|stopped|stopping|halts?|halted|fails?|failed|failing|errors?|raises?|throws?|refuses?|refused|aborts?|aborted|ends? (?:the|that|this|its) run)\b/;

/**
 * What plainly asks for the opposite: "must never stop the run", "leave it blank and go on". It only spares a person the
 * plain cases, and reads whole sentences. What it misses is still shown whole at Gate B, beside the real error.
 */
const FORBIDS = /(?:\b(?:never|not|cannot|without|no longer)|n['’]t)\s+(?:(?:be|ever|to|let|a|an|the|this|its)\s+)*(?:stop|halt|fail|end(?:s|ed|ing)?\s+(?:the|that|this|its)\s+run|abort|raise|throw|refus|error)/;
const GOES_ON = /(?<!\b(?:nothing|nobody|none|never|not|no one)\s)(?<!n['’]t\s)\b(?:go(?:es)?\s+on|carr(?:y|ies)\s+on|continues?|keeps?\s+going)\b/;

/** One place in the approved files that these words stand in: which file, and the whole of what it says there. */
export type Asked = NonNullable<Declared["asked"]>[number];

/**
 * What the approved plan says of this step, or the contract's check of exactly this step, where the quoted words stand:
 * whole, however little of it was quoted. Null when they stand in neither, ask for no stop, or, read whole, ask for the
 * opposite in any of those places.
 */
export function lineThatAsks(line: string, step: string, plan: string, contract: Pick<Contract, "assertions">, names: Iterable<string> = []): Asked[] | null {
  const said = asWords(line);
  const name = (s: string) => oneLine(s).toLowerCase();
  const places = [
    ...contract.assertions.filter((a) => a.pathNode && name(a.pathNode) === name(step)).flatMap((a) => {
      const sentence = sentencesWith(a.statement, said);
      return sentence === null ? [] : [{ sentence, asked: { file: "contract.json" as const, check: a.id, text: oneLine(a.statement) } }];
    }),
    ...quotedOf(plan, line, step, names).map(({ sentence, text }) => ({ sentence, asked: { file: "plan.md" as const, text } })),
  ];
  return places.length && places.every(({ sentence: x }) => ASKS.test(x) && !FORBIDS.test(x) && !GOES_ON.test(x)) ? places.map((x) => x.asked) : null;
}

const saidBy = (errors: unknown): string => (Array.isArray(errors) ? errors : [errors]).flatMap((e: unknown) => {
  if (e === undefined || e === null) return [];
  const message = typeof e === "string" ? e : (e as { message?: unknown }).message;
  return [typeof message === "string" ? message : JSON.stringify(e)];
}).join(" ");

/** The most of an error that is kept and shown. A long one keeps its start and its end, where a stack names the cause. */
const MAX_ERROR = 600;
const shortened = (s: string) => (s.length > MAX_ERROR ? `${s.slice(0, MAX_ERROR / 2)} ${HIDDEN} ${s.slice(-MAX_ERROR / 2)}` : s);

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
  const asked = (x: Declared) => lineThatAsks(x.line, o.names.get(x.nodeId) ?? "", plan, o.contract, o.names.values());
  const why = (x: Declared): string | null => {
    const step = o.names.get(x.nodeId);
    if (step === undefined) return `the draft has no step ${x.nodeId}`;
    if (o.rowRuns.has(x.runId)) return "that run took a test row through the draft, and only a test of the step alone, on inputs you made up, can be meant to stop. A record that stops is reported as it is";
    if (!o.onDraft.has(x.runId)) return "that run isn't one of this draft's";
    if (!asked(x)) return `"line" must quote, word for word, what plan.md says of "${step}" in its own list item, section or table row, or the contract's check of exactly that step, where it says that it stops or fails. It isn't there, or the whole sentence says the opposite`;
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
      kept.push({ ...rest, asked: asked(x)!, ...(error === null ? { hidden: true as const } : { error: shortened(error) }) });
    }
  }
  return { byStep, errors, kept };
}

/** Text from the plan or from Clay, for between two quotes in a line whose parts are joined by " · ". */
const inQuotes = (s: string) => `"${oneLine(s).replaceAll(" · ", ", ").replaceAll('"', "'")}"`;

/** What the approved files say there, whole. */
function askedLine({ file, check, text }: Asked, step: string): string {
  const where = file === "contract.json" ? `The approved contract's check ${check} of ${step}` : `The approved plan, under ${step},`;
  const shown = hideSecrets([oneLine(text)])[0];
  return shown ? `${where} says: ${inQuotes(shown)}.` : `${where} holds what looks like a secret, so it isn't shown here.`;
}

/**
 * For the person at Gate B: each stop Verify says was meant, with everything the approved plan or contract says there,
 * and the error the step really stopped with. Never as something proven: that the two belong together is the agent's word.
 */
export function expectedStopLines(report: Pick<Verification, "expectedStops">, names: ReadonlyMap<string, string>): string[] {
  const same = new Map<string, Declared[]>();
  for (const x of report.expectedStops ?? []) {
    const key = JSON.stringify([x.nodeId, x.asked, x.error, x.hidden]);
    same.set(key, [...(same.get(key) ?? []), x]);
  }
  return [...same.values()].map((stops) => {
    const { nodeId, runId, asked, error, hidden } = stops[0]!;
    const step = inQuotes(names.get(nodeId) ?? nodeId);
    const run = `gw clay workflows runs get ${runId} --nodes`;
    return [
      `To check: ${step} stopped in ${stops.length} test${stops.length === 1 ? "" : "s"} on made-up inputs, and Verify says it was meant to.`,
      ...(asked?.length ? asked.map((x) => askedLine(x, step)) : ["Greenware kept nothing of what the approved plan or contract says there."]),
      hidden ? `The error it stopped with holds what looks like a secret, so it isn't shown here: ${run} shows the run.`
        : error ? `The error it stopped with: ${inQuotes(error)}.${error.includes(HIDDEN) ? ` Part of it is left out ("${HIDDEN}"): ${run} shows the run.` : ""}` : `Greenware kept no error of it: ${run} shows it.`,
      "That the two belong together is the agent's claim: Greenware can't tell whether this error is the stop the plan means.",
    ].join(" ");
  });
}
