/**
 * Blueprint usage across a factory's clients (ORCHID-256): which plays used each blueprint, which version, how
 * each turned out and how its plan departed from the blueprint. Read from play files only (state.json, the
 * signed Gate B approval, plan.md); nothing here is stored a second time.
 *
 * The version is recorded on the play at Decompose (`blueprintVersion`, see engine.ts). The outcome is derived
 * from the play's signed status and stage, which the engine already records at every gate and at publish, so
 * it can never disagree with them.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { blueprintHash, type BlueprintVersion, resolveBlueprints } from "./blueprints.ts";
import type { Factory } from "./factory.ts";
import { loadApproval } from "./gates.ts";
import { listPlays, playDir, refString } from "./play.ts";
import type { PlayState, StageId } from "./schemas.ts";

/**
 * How a play ended, or where it is:
 * - `done`: every stage finished (for a workflow, published and documented).
 * - `manual` / `blocked`: stopped for a person at `stage`.
 * - `abandoned`: stopped (`gw stop`) at `stage`.
 * - `retired`: its Clay resources were cleaned up (`gw retire`).
 * - `at_gate`: waiting on a gate decision at `stage`.
 * - `in_progress`: still moving (ready, running or waiting on answers) at `stage`.
 */
export type BlueprintOutcome = "done" | "manual" | "blocked" | "abandoned" | "retired" | "at_gate" | "in_progress";

export interface BlueprintUse {
  /** `<client>/<play>`. */
  play: string;
  client: string;
  /** What Decompose matched; null on a play recorded before versions were (no hash is made up for it). */
  version: BlueprintVersion | null;
  /** The version is the blueprint as it stands now (false when edited since; null when either is unknown). */
  current: boolean | null;
  /** The blueprint as it stands now (null when it's gone): same hash, other source means copied, not edited. */
  now: BlueprintVersion | null;
  outcome: BlueprintOutcome;
  stage: StageId;
  /** The person approved Gate B (publishing), whatever happened after. */
  gateBApproved: boolean;
  statusMessage: string | null;
  createdAt: string;
  updatedAt: string;
  /** The first line of plan.md's `## Blueprint` section: the blueprint the plan used and its declared deviations. */
  deviation: string | null;
}

export function playOutcome(play: PlayState): BlueprintOutcome {
  switch (play.status) {
    case "done":
      return "done";
    case "manual":
      return "manual";
    case "blocked":
      return "blocked";
    case "stopped":
      return "abandoned";
    case "retired":
      return "retired";
    case "gate":
      return "at_gate";
    default:
      return "in_progress";
  }
}

/** The first non-empty line of plan.md's `## Blueprint` section, or null when there is no plan or no section. */
export function planDeviation(dir: string): string | null {
  const path = join(dir, "plan.md");
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, "utf8").split("\n");
  const at = lines.findIndex((l) => /^##\s+Blueprint\s*$/.test(l));
  if (at < 0) return null;
  for (const line of lines.slice(at + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    const text = line.trim();
    if (text) return text.length > 200 ? `${text.slice(0, 199)}…` : text;
  }
  return null;
}

/** Every play in the factory that used blueprint `id`, oldest first. */
export function blueprintUsage(f: Factory, id: string): BlueprintUse[] {
  const now = resolveBlueprints(f.root).find((b) => b.id === id);
  const hashNow = now ? blueprintHash(now.dir) : null;
  return listPlays(f)
    .filter((p) => p.blueprint === id)
    .map((p) => {
      const version = p.blueprintVersion ?? null;
      return {
        play: refString(p),
        client: p.client,
        version,
        current: version && now ? version.source === now.source && version.hash === hashNow : null,
        now: now && hashNow ? { source: now.source, hash: hashNow } : null,
        outcome: playOutcome(p),
        stage: p.stage,
        gateBApproved: loadApproval(f, p, "B")?.decision === "approved",
        statusMessage: p.statusMessage ?? null,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        deviation: planDeviation(playDir(f, p)),
      };
    });
}

/** How many plays used each blueprint id (ids no play used are absent). */
export function blueprintUseCounts(f: Factory): Map<string, number> {
  const counts = new Map<string, number>();
  for (const p of listPlays(f)) if (p.blueprint) counts.set(p.blueprint, (counts.get(p.blueprint) ?? 0) + 1);
  return counts;
}

const OUTCOME_LABEL: Record<BlueprintOutcome, string> = { done: "done", manual: "manual", blocked: "blocked", abandoned: "abandoned", retired: "retired", at_gate: "waiting", in_progress: "in progress" };

/** How the blueprint changed since the play used it. Copying a shipped blueprint into the factory keeps its text. */
function changeNote(u: BlueprintUse): string {
  if (u.current !== false) return "";
  if (u.now && u.version && u.now.hash === u.version.hash) return ` (same text, now the ${u.now.source === "factory" ? "factory's" : "shipped"} copy)`;
  return " (since edited)";
}

/** One line of `gw blueprint show`: the play, its version, outcome (with the stage where it stopped) and date. */
export function usageLine(u: BlueprintUse): string {
  const version = u.version ? `${u.version.source}@${u.version.hash}${changeNote(u)}` : "version unknown";
  const outcome = u.outcome === "done" || u.outcome === "retired" ? u.outcome : `${OUTCOME_LABEL[u.outcome]} at ${u.stage}`;
  const gateB = u.gateBApproved && u.outcome !== "done" ? " (Gate B approved)" : "";
  return `${u.play}  ${version}  ${outcome}${gateB}  ${u.updatedAt.slice(0, 10)}`;
}
