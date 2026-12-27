/**
 * All a gate shows besides the files its approval is bound to (ORCHID-766): the open questions, the warnings and
 * waivers, the client's other plays, the limits. The signed approval keeps a hash of each, so gw finishes one that a
 * kill cut short only while a person looking at the gate again would see nothing new.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadCutCounts } from "./cuts.ts";
import { type Factory, loadClient } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { PLANNER_FILE } from "./gate-decisions.ts";
import { NEEDS_RULING, pendingRulings } from "./gates.ts";
import { canonical } from "./integrity.ts";
import { overlapFacts } from "./overlap.ts";
import { playDir } from "./play.ts";
import { gateReviewFiles, gateReviewLines } from "./review.ts";
import type { PlayState } from "./schemas.ts";

/** A hash of each part, under the words that name it to the person. */
export function shownAtGate(f: Factory, play: PlayState, gate: "A" | "B"): Record<string, string> {
  const dir = playDir(f, play);
  const text = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
  const { clayWorkspaceId } = loadClient(f, play.client);
  const parts: Record<string, unknown> = {
    "the questions it asks": [pendingRulings(f, play), text(NEEDS_RULING), text(PLANNER_FILE), play.planAsks ?? null],
    ...Object.fromEntries([...gateReviewFiles(f, play, gate), "questions.json"].map((name) => [name, text(name)])),
    "the audience counts": loadCutCounts(dir),
    "the limits in factory.yaml, or the workspace": [f.config.clay, clayWorkspaceId ?? null, Object.entries(f.config).filter(([k]) => /^(?:max|min)[A-Z]/.test(k))],
    "the client's other plays": overlapFacts(f, play),
    "your rulings on findings": [play.accepted ?? null, play.fixed ?? null, play.unruled ?? null, play.replanned ?? null],
    "its warnings, to-dos and costs": gateReviewLines(f, play, gate, { others: false }).map((l) => l.text),
  };
  return Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, sha256([canonical(JSON.parse(JSON.stringify(value ?? null)))])]));
}

export const changedParts = (then: Record<string, string>, now: Record<string, string>): string[] => Object.keys({ ...then, ...now }).filter((k) => then[k] !== now[k]);

/** What differs now from what the approval was given on, in words, or null when nothing does. */
export function shownChanged(then: Record<string, string> | undefined, now: Record<string, string>): string | null {
  if (!then) return "an earlier gw recorded it, without what the gate showed you, so nobody can tell whether that changed";
  const names = changedParts(then, now);
  return names.length ? `it no longer shows what you approved. Changed: ${names.join("; ")}` : null;
}
