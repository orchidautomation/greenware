/**
 * All a gate shows besides the files its approval is bound to (ORCHID-766): the open questions, the warnings and
 * waivers, the client's other plays, the numbers of records, the limits; and the client's decisions, which every stage
 * goes by. The signed approval keeps each number, and a hash of the rest, so gw finishes one that a kill cut short only
 * while a person looking at the gate again would see nothing new.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { countMoved } from "./audience-recipes.ts";
import { decidedNow } from "./decided.ts";
import { type Factory, loadClient } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { PLANNER_FILE } from "./gate-decisions.ts";
import { gateAList } from "./gate-asks.ts";
import { NO_STEPS } from "./gate-steps.ts";
import { savedLists } from "./list-checks.ts";
import { NEEDS_RULING, pendingRulings } from "./gates.ts";
import { canonical } from "./integrity.ts";
import { recordedAudiences } from "./live-audience.ts";
import { overlapFacts, SHARED, UNKNOWN, UNKNOWN_BUT_LISTED } from "./overlap.ts";
import { audienceNumbers, mostExpected, numbersAtGateB, records } from "./plan-audiences.ts";
import { playDir } from "./play.ts";
import { repsBasis, usesReps, withoutReps } from "./play-reps.ts";
import { loadReps } from "./reps.ts";
import { audienceMapAtGate, gateReviewFiles, gateReviewLines, NO_MAP_PRINT } from "./review.ts";
import type { PlayState } from "./schemas.ts";

const DECISION = "the client decision ";
const OTHERS = "the client's other plays";
const ASKS = "the questions it asks";
export const LINES = "its warnings, to-dos and costs";
export const COVERS = "what your yes to the plan covers";
/** Who gets whose work. Every other part leaves out what only follows from it, so a changed rep is named once. */
export const REP_LIST = "the client's rep list";
export const SAVED_LISTS = "the client's saved opt-out lists";
/**
 * Every client decision in force (`gw client decide`), field mappings included. A stage reads all of them and a new one
 * can rule out what the play does without a word in common with it, so any that is added, changed or gone counts.
 */
const clientDecisions = (f: Factory, client: string): [string, unknown][] => Object.entries(decidedNow(f, client)).map(([key, value]) => [DECISION + key, value]);
/** The keys of those among the parts that changed. */
export const changedDecisions = (changed: readonly string[]): string[] => changed.filter((k) => k.startsWith(DECISION)).map((k) => k.slice(DECISION.length));

/** What a gate says of the client's audience map (ORCHID-746), kept with the numbers as one hash of what a yes is to. */
export const MAP_SAYS = "what the client's audience map says of this play";
/** The numbers a gate goes by, each as the person reads it, so that one that moved is named with both. `map`: the hash of the map's lines that were shown. */
export function numbersAtGate(f: Factory, play: PlayState, gate: "A" | "B", shared = overlapFacts(f, play).shared, map = audienceMapAtGate(f, play, gate).print): Record<string, string> {
  const dir = playDir(f, play);
  const run = gate === "B" ? recordedAudiences(dir)?.audiences ?? [] : [];
  return { ...(gate === "B" ? numbersAtGateB(f, play) : audienceNumbers(dir)), ...Object.fromEntries(run.map((a) => [`records in the audience trigger ${a.triggerId} runs on`, records(a.count)])), ...shared, ...(map ? { [MAP_SAYS]: map } : {}) };
}

/**
 * Whether the map says something else of whom this play leaves out than the Gate B approval was given on: Publish asks
 * before anything is sent. The words hold nothing of the map, because git takes the play's status; the gate has its lines.
 */
export function mapMoved(f: Factory, play: PlayState, shown: Record<string, string> | undefined): string | null {
  const [then, now] = [shown?.[MAP_SAYS] ?? null, audienceMapAtGate(f, play, "B").print];
  if (then === now) return null;
  if (now === NO_MAP_PRINT && then) return "the client's audience map is gone, so nothing shows whom this play fails to leave out.";
  if (!then) return "what the client's audience map says of whom this play leaves out. An earlier Greenware recorded your approval without it, so look at Gate B once more.";
  return "what the client's audience map says now of whom this play leaves out. Gate B lists it.";
}

/** Each part under the words that name it to the person: a number as it is, a hash of anything else. `printed`: the numbers a review gave, in place of today's; `draft`: false leaves out what Clay showed last of the draft's steps. */
export function shownAtGate(f: Factory, play: PlayState, gate: "A" | "B", printed?: Record<string, string>, draft = true): Record<string, string> {
  const dir = playDir(f, play);
  const text = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
  const { clayWorkspaceId } = loadClient(f, play.client);
  const others = overlapFacts(f, play);
  const lists = savedLists(f, play.client);
  const reps = gate === "A" ? repsBasis(f, play) : null;
  const parts: Record<string, unknown> = {
    [ASKS]: [pendingRulings(f, play), text(NEEDS_RULING), text(PLANNER_FILE), play.planAsks ?? null],
    ...Object.fromEntries([...gateReviewFiles(f, play, gate), "questions.json"].map((name) => { const t = text(name); return [name, reps && t !== null ? withoutReps(name, t) : t]; })),
    "the audiences its triggers run on": gate === "B" ? recordedAudiences(dir)?.audiences.map(({ count: _, ...a }) => a) : null,
    ...Object.fromEntries(clientDecisions(f, play.client)),
    "the limits in factory.yaml, or the workspace": [f.config.clay, clayWorkspaceId ?? null, Object.entries(f.config).filter(([k]) => /^(?:max|min)[A-Z]/.test(k))],
    [OTHERS]: others.plays,
    [COVERS]: gate === "A" ? { ...gateAList(f, play), reps: undefined, repsSeen: undefined } : null,
    ...(Object.keys(lists).length ? { [SAVED_LISTS]: lists } : {}),
    // What Gate A says of the reps rests on more than the list: the question about them, and the field that says who owns a record.
    [REP_LIST]: reps ? [loadReps(f, play.client).reps, reps] : loadReps(f, play.client).reps,
    "your rulings on findings": [play.accepted ?? null, play.fixed ?? null, play.unruled ?? null, play.replanned ?? null],
    // How old the client's notes are grows by itself.
    [LINES]: gateReviewLines(f, play, gate, draft ? null : { steps: NO_STEPS, draft }, { others: false, planLines: Infinity }).map((l) => l.text.replace(/(Audience in Clay: .*) · [^·]*$/, "$1").replace(/\b\d+ days? old\b/g, "some days old")),
  };
  return { ...Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, sha256([canonical(JSON.parse(JSON.stringify(value ?? null)))])])), ...(printed ?? numbersAtGate(f, play, gate, others.shared)) };
}

const NONE = "0 records";
const HASH = /^[0-9a-f]{64}$/;

/**
 * The same for a review a person is shown, to hold their yes against (gates.ts, reviewToRead): all of it, whatever a
 * later gw adds, but for what other plays do by themselves. A play that turns out to share people with this one, or
 * more or fewer of them, counts. A play that hands nothing to a rep shows nothing of the client's rep list. A gate that can't be read in full is the same one while the reason is. What the draft's
 * steps do is held against Clay itself (gate-steps.ts, comparedSteps), never against what another window read last.
 * `counted`: the numbers there were before the approval itself counted again, in place of today's.
 */
export function seenAtGate(f: Factory, play: PlayState, gate: "A" | "B", counted?: Record<string, string>): Record<string, string> {
  try {
    return Object.fromEntries(Object.entries(shownAtGate(f, play, gate, counted, false)).filter(([k, v]) => k !== OTHERS && !(k === REP_LIST && !usesReps(f, play)) && !(k.startsWith(SHARED) && [UNKNOWN, NONE].includes(v))));
  } catch (e) {
    return { "what it shows": sha256([(e as Error).message]) };
  }
}

/**
 * A number nobody had, now that Clay gave it: the person said yes without it, and nothing moved. News all the same are
 * two plays that turn out to share people and weren't listed as overlapping, and more records than the plan expected
 * (`most`; null when the plan says no such number).
 */
function onlyLearned(what: string, then: string | undefined, now: string | undefined, most: number | null): boolean {
  if (then !== UNKNOWN && then !== UNKNOWN_BUT_LISTED) return false;
  const n = /^(?:at least )?([\d,]+) record/.exec(now ?? (what.startsWith(SHARED) ? NONE : ""))?.[1];
  if (n === undefined) return false;
  const many = Number(n.replace(/,/g, ""));
  return many === 0 || (most !== null && many <= most && (then === UNKNOWN_BUT_LISTED || !what.startsWith(SHARED)));
}

/** A play that has no line because it is known to share nothing, and one that says 0, are the same to a reader. */
const noneShared = (what: string, a: string | undefined, b: string | undefined): boolean => what.startsWith(SHARED) && [a, b].every((x) => (x ?? NONE) === NONE);

/** The most records the plan let the person expect: what a number learned after their yes is held against. */
export const mostAtGate = (f: Factory, play: PlayState): number | null => mostExpected(playDir(f, play));

/** The parts that differ, in words, the client's decisions first: a number with what it was and what it is. */
export const changedParts = (then: Record<string, string>, now: Record<string, string>, most: number | null): string[] =>
  Object.keys({ ...then, ...now }).filter((k) => then[k] !== now[k] && !onlyLearned(k, then[k], now[k], most) && !noneShared(k, then[k], now[k]))
    .sort((a, b) => Number(b.startsWith(DECISION)) - Number(a.startsWith(DECISION)))
    .map((k) => (HASH.test(then[k] ?? now[k]!) ? k : `${k}: ${then[k] ?? "not listed"} → ${now[k] ?? "not listed"}`));

/** What a review shows otherwise than the one a person read: the files by name, and the rest in words. What only follows from a file or a decision isn't named beside it. */
export function seenChanged(then: Record<string, string>, now: Record<string, string>): { files: string[]; rest: string[] } {
  const changed = changedParts(then, now, null);
  const files = changed.filter((k) => /^[\w.-]+\.\w+$/.test(k));
  const rest = changed.filter((k) => !files.includes(k));
  const own = rest.filter((k) => ![ASKS, COVERS, LINES].includes(k));
  return { files, rest: own.length || files.length ? own : rest };
}

/**
 * Whether an approval's own recount of the plan's audiences changed no more than a live list does by itself: a number that
 * drifted, or one Clay gave or didn't give this time. A list that grows by the minute would otherwise ask for the same yes
 * over and over. More than that is news.
 */
export function onlyRecounted(then: Record<string, string>, now: Record<string, string>): boolean {
  const many = (x: string | undefined) => (/^[\d,]+(?= record)/.test(x ?? "") ? Number(/^[\d,]+/.exec(x!)![0].replace(/,/g, "")) : null);
  return Object.keys({ ...then, ...now }).filter((k) => then[k] !== now[k]).every((k) => !HASH.test(then[k] ?? now[k]!) && !countMoved(many(then[k]), many(now[k])));
}

/** The client's decisions that were added, changed or taken back since an approval, by name. */
export function decidedSinceApproval(f: Factory, play: PlayState, then: Record<string, string> | undefined): string[] {
  if (!then) return [];
  const now = shownAtGate(f, play, "B");
  return changedParts(then, now, null).filter((name) => name.startsWith(DECISION));
}

/** What differs now from what the approval was given on, in words, or null when nothing does. */
export function shownChanged(then: Record<string, string> | undefined, now: Record<string, string>, most: number | null): string | null {
  if (!then) return "an earlier gw recorded it, without what the gate showed you, so nobody can tell whether that changed";
  const names = changedParts(then, now, most);
  return names.length ? `it no longer shows what you approved. Changed: ${names.join("; ")}` : null;
}
