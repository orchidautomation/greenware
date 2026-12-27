/**
 * All a gate shows besides the files its approval is bound to (ORCHID-766): the open questions, the warnings and
 * waivers, the client's other plays, the numbers of records, the limits; and the client's decisions, which every stage
 * goes by. The signed approval keeps each number, and a hash of the rest, so gw finishes one that a kill cut short only
 * while a person looking at the gate again would see nothing new.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadCutCounts } from "./cuts.ts";
import { currentDecisions } from "./decisions.ts";
import { type Factory, loadClient } from "./factory.ts";
import { fieldMapFingerprint, loadFieldMap } from "./fields.ts";
import { sha256 } from "./fsutil.ts";
import { PLANNER_FILE } from "./gate-decisions.ts";
import { gateAList } from "./gate-asks.ts";
import { NEEDS_RULING, pendingRulings } from "./gates.ts";
import { canonical } from "./integrity.ts";
import { recordedAudiences } from "./live-audience.ts";
import { overlapFacts } from "./overlap.ts";
import { playDir } from "./play.ts";
import { loadReps } from "./reps.ts";
import { gateReviewFiles, gateReviewLines } from "./review.ts";
import type { PlayState } from "./schemas.ts";

const DECISION = "the client decision ";
/**
 * Every client decision in force (`gw client decide`), field mappings included. A stage reads all of them and a new one
 * can rule out what the play does without a word in common with it, so any that is added, changed or gone counts.
 */
function clientDecisions(f: Factory, client: string): [string, unknown][] {
  return [
    ...currentDecisions(f, client).map((d): [string, unknown] => [d.key, [d.value, d.note ?? null]]),
    ...fieldMapFingerprint(loadFieldMap(f, client)).map((e): [string, unknown] => [`fields.${String(e.concept)}`, e]),
  ].map(([key, value]) => [`${DECISION}${key}`, value]);
}

const records = (n: number | null): string => (n === null ? "not known" : `${n} record${n === 1 ? "" : "s"}`);

/** The numbers a gate goes by, each as the person reads it, so that one that moved is named with both. */
function numbers(f: Factory, play: PlayState, gate: "A" | "B", shared: Record<string, string>): Record<string, string> {
  const dir = playDir(f, play);
  const cuts = loadCutCounts(dir).map((c) => [`records in ${c.role} audience ${c.name}`, c.error ? `not counted (${c.error})` : c.origin === "new" && c.dsl !== c.ast ? `${records(c.dsl)} by its query, ${records(c.ast)} by its filter` : records(c.dsl)]);
  const run = gate === "B" ? recordedAudiences(dir)?.audiences ?? [] : [];
  return { ...Object.fromEntries([...cuts, ...run.map((a) => [`records in the audience trigger ${a.triggerId} runs on`, records(a.count)])]), ...shared };
}

/** Each part under the words that name it to the person: a number as it is, a hash of anything else. */
export function shownAtGate(f: Factory, play: PlayState, gate: "A" | "B"): Record<string, string> {
  const dir = playDir(f, play);
  const text = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
  const { clayWorkspaceId } = loadClient(f, play.client);
  const others = overlapFacts(f, play);
  const parts: Record<string, unknown> = {
    "the questions it asks": [pendingRulings(f, play), text(NEEDS_RULING), text(PLANNER_FILE), play.planAsks ?? null],
    ...Object.fromEntries([...gateReviewFiles(f, play, gate), "questions.json"].map((name) => [name, text(name)])),
    "the audiences its triggers run on": gate === "B" ? recordedAudiences(dir)?.audiences.map(({ count: _, ...a }) => a) : null,
    ...Object.fromEntries(clientDecisions(f, play.client)),
    "the limits in factory.yaml, or the workspace": [f.config.clay, clayWorkspaceId ?? null, Object.entries(f.config).filter(([k]) => /^(?:max|min)[A-Z]/.test(k))],
    "the client's other plays": others.plays,
    "what your yes to the plan covers": gate === "A" ? gateAList(f, play) : null,
    "the client's rep list": loadReps(f, play.client).reps,
    "your rulings on findings": [play.accepted ?? null, play.fixed ?? null, play.unruled ?? null, play.replanned ?? null],
    "its warnings, to-dos and costs": gateReviewLines(f, play, gate, null, { others: false }).map((l) => l.text.replace(/(Audience in Clay: .*) · [^·]*$/, "$1")),
  };
  return { ...Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, sha256([canonical(JSON.parse(JSON.stringify(value ?? null)))])])), ...numbers(f, play, gate, others.shared) };
}

const HASH = /^[0-9a-f]{64}$/;

/** The parts that differ, in words: a number with what it was and what it is. */
export const changedParts = (then: Record<string, string>, now: Record<string, string>): string[] =>
  Object.keys({ ...then, ...now }).filter((k) => then[k] !== now[k]).map((k) => (HASH.test(then[k] ?? now[k]!) ? k : `${k}: ${then[k] ?? "not listed"} → ${now[k] ?? "not listed"}`));

/** The client's decisions that were added, changed or taken back since an approval, by name. Gate B shows them nowhere else. */
export function decidedSinceApproval(f: Factory, play: PlayState, then: Record<string, string> | undefined): string[] {
  if (!then) return [];
  const now = shownAtGate(f, play, "B");
  return changedParts(then, now).filter((name) => name.startsWith(DECISION));
}

/** What differs now from what the approval was given on, in words, or null when nothing does. */
export function shownChanged(then: Record<string, string> | undefined, now: Record<string, string>): string | null {
  if (!then) return "an earlier gw recorded it, without what the gate showed you, so nobody can tell whether that changed";
  const names = changedParts(then, now);
  return names.length ? `it no longer shows what you approved. Changed: ${names.join("; ")}` : null;
}
