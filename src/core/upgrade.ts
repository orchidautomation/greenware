import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { costCap } from "./credits.ts";
import { goLiveEdits } from "./golive.ts";
import { pipelineFor } from "./pipeline.ts";
import { playDir, refString } from "./play.ts";
import { Contract, type PlayState } from "./schemas.ts";

/**
 * A workflow play specced before v0.10.0 has a contract whose assertions name no `pathNode`, which Verify
 * now requires. Past Gate A nothing can fix that but a new Spec, and every Build or Verify before it spends
 * test credits on a run that cannot pass. Returns the assertion ids with no pathNode, or null when the play
 * is fine (or has not passed Gate A, where Spec's own validator catches it).
 */
export function assertionsWithoutPathNode(f: Factory, play: PlayState): string[] | null {
  if (play.deliverable !== "workflow" || play.status === "done" || play.status === "stopped" || play.status === "running") return null;
  const order = pipelineFor(play.deliverable).map((s) => s.id);
  if (order.indexOf(play.stage) <= order.indexOf("gate_a")) return null;
  const path = join(playDir(f, play), "contract.json");
  if (!existsSync(path)) return null;
  try {
    const missing = Contract.parse(JSON.parse(readFileSync(path, "utf8"))).assertions.filter((a) => !a.pathNode && !costCap(a.statement)).map((a) => a.id);
    return missing.length ? missing : null;
  } catch {
    return null;
  }
}

/** Why a legacy contract stops the play before any spend, and the one step that fixes it. */
export function legacyContractMessage(f: Factory, play: PlayState, ids: string[]): string {
  return `The contract names no pathNode for ${ids.join(", ")} (a play specced before v0.10.0), so Verify can't pass it and no test credits were spent. Rerun Spec so every assertion names the node real rows must reach: gw reopen ${refString(play)} --gate A --comment "<why>"`;
}

/**
 * A workflow play past Gate A whose golive.md can't be read as edits (a free-form golive.md from before v0.15.0, or a
 * hand edit). Publish can't apply it and the post-Build check refuses it, so every stage before then would run for
 * nothing. Returns the parse problem, or null when the play is fine (or hasn't passed Gate A, where Plan's own
 * validator catches it).
 */
export function goLiveNeedsReplan(f: Factory, play: PlayState): string | null {
  if (play.deliverable !== "workflow" || play.status === "done" || play.status === "stopped" || play.status === "running") return null;
  const order = pipelineFor(play.deliverable).map((s) => s.id);
  if (order.indexOf(play.stage) <= order.indexOf("gate_a")) return null;
  const edits = goLiveEdits(f, play);
  return typeof edits === "string" ? edits : null;
}
