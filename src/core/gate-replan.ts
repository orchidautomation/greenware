import { existsSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../version.ts";
import type { Factory } from "./factory.ts";
import { gateAArtifactProblem } from "./gates.ts";
import { goLiveEdits } from "./golive.ts";
import { stageDef } from "./pipeline.ts";
import { assertionsWithoutPathNode, goLiveNeedsReplan } from "./upgrade.ts";
import { playDir, readEvents, refString } from "./play.ts";
import type { PlayState, StageId } from "./schemas.ts";

/**
 * A play waiting at a gate that the gate's approval would refuse on its artifacts alone: typically a play planned
 * under an older gw whose checks have since tightened (ORCHID-565). Only a replan fixes it, so views lead with the
 * rejection instead of asking the person to review something they can't approve.
 */
export interface GateReplan {
  gate: "A" | "B";
  /** The failing checks, as the approval words them. */
  checks: string[];
  /** The stage the rejection sends the play back to. */
  to: "spec" | "plan";
  /** The gw version the stage that wrote the failing artifacts ran under, when on record and not this one. */
  plannedUnder: string | null;
  /** True when that stage ran before gw recorded its version on every stage (so it predates this gw too). */
  olderUnknown: boolean;
  /** The exact command; `<their …>` is the person's words. */
  command: string;
}

/**
 * The replan a play at a gate needs before it can be approved, or null when the gate can be decided as it stands.
 * Gate A: the approval's artifact checks (gateAArtifactProblem, the same function `gw approve` runs). Gate B
 * (workflows): golive.md must read as edits Publish can apply, which Gate B's approval also refuses. Read-only.
 */
export function gateReplan(f: Factory, play: PlayState): GateReplan | null {
  if (play.status !== "gate") return null;
  const ref = refString(play);
  if (play.stage === "gate_a") {
    // Spec writes contract.json: without it no stage has planned this play, so there's nothing a version made stale
    // (the same test next.ts applies before naming missing gold data). Approval still refuses it on its own terms.
    if (!existsSync(join(playDir(f, play), "contract.json"))) return null;
    const problem = gateAArtifactProblem(f, play, play);
    if (!problem) return null;
    const to = play.deliverable === "workflow" ? ` --to ${problem.to}` : "";
    return { gate: "A", checks: problem.checks, to: problem.to, ...plannedUnder(f, play, problem.to), command: `gw reject ${ref} --gate A${to} --comment "<their rulings for the replan>"` };
  }
  if (play.stage === "gate_b" && play.deliverable === "workflow") {
    const edits = goLiveEdits(f, play);
    if (typeof edits !== "string") return null;
    return { gate: "B", checks: [edits], to: "plan", ...plannedUnder(f, play, "plan"), command: `gw reject ${ref} --gate B --to plan --comment "rewrite golive.md as edits Publish can apply"` };
  }
  return null;
}

/**
 * The gw version the artifacts were written under: the latest attempt of the stage the replan goes back to, or a later
 * one (Plan rewrites what Spec wrote). Attempts record `engine` since ORCHID-569; before that the `stage.started`
 * event carries it (since v0.16.0); older plays have neither.
 */
function plannedUnder(f: Factory, play: PlayState, from: StageId): { plannedUnder: string | null; olderUnknown: boolean } {
  const stages = new Set<StageId>(from === "spec" ? ["spec", "plan"] : ["plan"]);
  // The signed attempt record names it since ORCHID-569; older attempts fall back to their stage.started event.
  const attempt = play.attempts.filter((a) => stages.has(a.stage)).at(-1);
  if (attempt?.engine) return { plannedUnder: attempt.engine === VERSION ? null : attempt.engine, olderUnknown: false };
  let events;
  try {
    events = readEvents(f, play);
  } catch {
    return { plannedUnder: null, olderUnknown: false };
  }
  const started = events.filter((e) => e.type === "stage.started" && e.stage && stages.has(e.stage)).at(-1);
  if (!started) return { plannedUnder: null, olderUnknown: false };
  const engine = typeof started.data.engine === "string" ? started.data.engine : null;
  if (!engine) return { plannedUnder: null, olderUnknown: true };
  return { plannedUnder: engine === VERSION ? null : engine, olderUnknown: false };
}

/** `replan needed (planned under 0.16.2)`: the status words for a play at a gate that needs a replan. */
export function replanSummary(r: GateReplan): string {
  return r.plannedUnder ? `replan needed (planned under ${r.plannedUnder})` : r.olderUnknown ? "replan needed (planned under an older gw)" : "replan needed";
}

/** A play in flight this gw can't take forward as it stands, and the one command that fixes it (`gw recheck`). */
export interface InFlightReplan {
  ref: string;
  /** Where it is, in the board's words: `at Gate A`, `blocked at Verify`. */
  where: string;
  /** `replan needed (planned under 0.16.2)`. */
  summary: string;
  /** The checks it fails, as the refusal words them. */
  checks: string[];
  command: string;
}

/**
 * Every play this gw would refuse to take forward on its artifacts alone: a gate its approval refuses (gateReplan),
 * or a play past Gate A whose contract or golive.md predates what Verify and Publish need (upgrade.ts). What
 * `gw recheck` reports, and what `gw update` runs from the new code once it has replaced the old (ORCHID-569).
 * Read-only: it never migrates or rewrites a play.
 */
export function inFlightReplans(f: Factory, plays: PlayState[]): InFlightReplan[] {
  const out: InFlightReplan[] = [];
  for (const play of plays) {
    if (play.status === "done" || play.status === "retired") continue;
    const ref = refString(play);
    const where = play.status === "gate" ? `at Gate ${play.stage === "gate_b" ? "B" : "A"}` : `${play.status} at ${stageDef(play.stage, play.deliverable).title}`;
    const gate = gateReplan(f, play);
    if (gate) {
      out.push({ ref, where, summary: replanSummary(gate), checks: gate.checks, command: gate.command });
      continue;
    }
    const noPathNode = assertionsWithoutPathNode(f, play);
    if (noPathNode) {
      out.push({ ref, where, summary: "replan needed (specced before v0.10.0)", checks: [`contract.json names no pathNode for ${noPathNode.join(", ")}`], command: `gw reopen ${ref} --gate A --comment "<why>"` });
      continue;
    }
    const golive = goLiveNeedsReplan(f, play);
    if (golive) out.push({ ref, where, summary: "replan needed (planned before v0.15.0)", checks: [golive], command: `gw reopen ${ref} --gate A --comment "rewrite golive.md as edits"` });
  }
  return out;
}
