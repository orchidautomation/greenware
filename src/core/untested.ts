import { answerOf, clayx } from "../clay/clayx.ts";
import { draftFacts, draftWrites, inATest, leavesClay, allOf, type WriteStep } from "./draft-reach.ts";
import { type Factory, loadClient } from "./factory.ts";
import { goLiveEdits } from "./golive.ts";
import { listensToSignal, ungatedWrites } from "./made-guard.ts";
import { oneLine } from "./reasons.ts";
import type { PlayState } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";
import { stepFieldErrors } from "./step-fields.ts";

/**
 * Why no test could take a real record through a draft (ORCHID-796): the steps a run of it would reach that may leave
 * Clay, and which of the causes Build can put right.
 */
export interface Untested {
  snapshotId: string;
  /** Each step that stands in the way, with what it is, as the refusal of a test says it. */
  steps: string[];
  /** What Build can fix, in the words of its own checks; empty when nothing Build does would let a test run. */
  causes: string[];
  fixes: ("field" | "gate")[];
}

const MAX_STEPS = 3;

/** Null when a test of the draft as it is now is allowed, or when Clay didn't show the draft: Gate B says that itself. */
export function untestedBecause(f: Factory, play: PlayState): Untested | null {
  const snap = play.deliverable === "workflow" ? snapshotOf(f, play) : null;
  if (!snap) return null;
  const read = (args: string[]) => answerOf(clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play, mode: f.config.clay }));
  const graph = read(["workflows", "graph", "get", snap.workflowId, "--mode", "full"]);
  if (graph === undefined) return null;
  const facts = draftFacts(f, play, read);
  const byStep = new Map<string, WriteStep[]>();
  for (const w of inATest(draftWrites(graph, null, facts), facts).filter(leavesClay)) byStep.set(w.id ?? "", [...(byStep.get(w.id ?? "") ?? []), w]);
  if (!byStep.size) return null;
  const steps = [...byStep.values()].map((w) => `"${oneLine(w[0]!.name).replaceAll('"', "'")}" ${allOf(w)}`);
  const edits = goLiveEdits(f, play);
  const fields = stepFieldErrors(graph);
  const gates = ungatedWrites(graph, facts, listensToSignal(f, play), typeof edits === "string" ? [] : edits);
  return {
    snapshotId: snap.snapshotId,
    steps: [...steps.slice(0, MAX_STEPS), ...(steps.length > MAX_STEPS ? [`${steps.length - MAX_STEPS} more`] : [])],
    causes: [...fields, ...gates],
    fixes: [...(fields.length ? ["field" as const] : []), ...(gates.length ? ["gate" as const] : [])],
  };
}

const SAY = {
  field: "Correct the wrongly named field of each step Greenware can't read",
  gate: "In the tested draft, put every write behind a rules route on run_mode = live, with run_mode fixed at test in a merge step",
};
/** What a person at Gate B types to have Build put it right. */
export function sendBackCommand(ref: string, fixes: readonly ("field" | "gate")[]): string {
  const words = fixes.length > 1 ? `${SAY.field}. ${SAY.gate}` : SAY[fixes[0] ?? "gate"];
  return `gw reject ${ref} --gate B --to build --comment "${words}"`;
}
