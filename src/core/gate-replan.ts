import { existsSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../version.ts";
import type { Factory } from "./factory.ts";
import { gateAArtifactProblem } from "./gates.ts";
import { goLiveEdits } from "./golive.ts";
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
 * The gw version the artifacts were written under: the latest start of the stage the replan goes back to, or a later
 * one (Plan rewrites what Spec wrote). Each `stage.started` event carries `engine` since v0.16.0; older ones don't.
 */
function plannedUnder(f: Factory, play: PlayState, from: StageId): { plannedUnder: string | null; olderUnknown: boolean } {
  const stages = new Set<StageId>(from === "spec" ? ["spec", "plan"] : ["plan"]);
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
