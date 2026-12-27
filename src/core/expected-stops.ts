import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { playDir, type PlayRef } from "./play.ts";
import { oneLine } from "./reasons.ts";
import type { Contract, Verification } from "./schemas.ts";
import type { Factory } from "./factory.ts";
import { errorShown } from "./secrets.ts";

/**
 * A test Verify meant to stop (ORCHID-796): a step fed a failed lookup, say, that must end the run. Verify declares the
 * run, the words the step had to stop with, and the line of the approved plan or contract that asks for it. The engine
 * checks all three. A stop that holds isn't counted against the step, and never stands in for a test in which it works.
 */
type Declared = NonNullable<Verification["expectedStops"]>[number];
interface Node { nodeId?: string; status?: string; errors?: unknown }

const plain = (s: string) => oneLine(s).replace(/[*`_"“”]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
/** The words a line that asks for a stop has in it. */
const ASKS = /\b(?:stops?|stopped|stopping|halts?|halted|fails?|failed|failing|errors?|raises?|throws?|refuses?|refused|aborts?|aborted|ends? (?:the|that|this|its) run)\b/;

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
  if (!ASKS.test(said)) return null;
  const check = contract.assertions.find((a) => a.pathNode && plain(a.pathNode) === plain(step) && plain(a.statement).includes(said));
  if (check) return `contract.json ${check.id}`;
  return piecesOf(plan).some((p) => plain(p).includes(said) && plain(p).includes(plain(step))) ? "plan.md" : null;
}

const saidBy = (errors: unknown): string => {
  const all = Array.isArray(errors) ? errors : [errors];
  return plain(all.map((e) => (typeof e === "string" ? e : String((e as { message?: unknown } | null | undefined)?.message ?? ""))).join(" "));
};

export interface CheckedStops {
  /** The runs that stopped as declared, by step id. */
  byStep: ReadonlyMap<string, ReadonlySet<string>>;
  errors: string[];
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
  const file = join(playDir(f, ref), "plan.md");
  const plan = existsSync(file) ? readFileSync(file, "utf8") : "";
  const why = (x: Declared): string | null => {
    const step = o.names.get(x.nodeId);
    if (step === undefined) return `the draft has no step ${x.nodeId}`;
    if (o.rowRuns.has(x.runId)) return "that run took a test row through the draft, and only a test of the step alone, on inputs you made up, can be meant to stop. A record that stops is reported as it is";
    if (!o.onDraft.has(x.runId)) return "that run isn't one of this draft's";
    if (!lineThatAsks(x.line, step, plan, o.contract)) return `"line" must quote, word for word, the part of plan.md about "${step}", or the contract's check of it, that says it stops or fails. It isn't there`;
    const node = o.read(x.runId).find((n) => n.nodeId === x.nodeId);
    if (node?.status !== "failed") return `"${step}" didn't stop in that run${node?.status === "completed" ? ": it finished, so what the line asks for didn't happen" : ""}`;
    // Its error can hold a value the test typed in, so it is named by its run and never repeated.
    return plain(x.says).length >= 8 && saidBy(node.errors).includes(plain(x.says)) ? null : `"${step}" stopped with another error than "says" gives (gw clay workflows runs get ${x.runId} --nodes has it), so it counts against the step`;
  };
  for (const x of declared ?? []) {
    const wrong = why(x);
    if (wrong) errors.push(`verification.json: expectedStops for run ${x.runId} doesn't hold: ${wrong}. Correct it or leave it out`);
    else byStep.set(x.nodeId, (byStep.get(x.nodeId) ?? new Set()).add(x.runId));
  }
  return { byStep, errors };
}

/** For Gate B: each step that was meant to stop in a test, and did, with the line that asks for it. */
export function expectedStopLines(report: Pick<Verification, "expectedStops">, names: ReadonlyMap<string, string>): string[] {
  const steps = new Map<string, Declared[]>();
  for (const x of report.expectedStops ?? []) steps.set(x.nodeId, [...(steps.get(x.nodeId) ?? []), x]);
  return [...steps].map(([id, stops]) => {
    const line = errorShown(stops[0]!.line).slice(0, 200);
    return `"${oneLine(names.get(id) ?? id)}" was meant to stop in ${stops.length} test${stops.length === 1 ? "" : "s"} on made-up inputs, and did, as the approved plan asks: "${line}".`;
  });
}
