/**
 * How many records the plan's audiences hold, as a person reads it at a gate (ORCHID-766). Gate B counts them again, so
 * its review says which moved since the person approved the plan, with both numbers.
 */
import { type CutCount, loadCounts, loadCutCounts, utc } from "./cuts.ts";
import type { Factory } from "./factory.ts";
import { loadApproval } from "./gates.ts";
import { UNKNOWN } from "./overlap.ts";
import { playDir, refString } from "./play.ts";
import type { ReviewLine } from "./review.ts";
import type { PlayState } from "./schemas.ts";

export const records = (n: number | null): string => (n === null ? UNKNOWN : `${n.toLocaleString("en-US")} record${n === 1 ? "" : "s"}`);

const sizeOf = (c: CutCount): string => (c.error ? `not counted (${c.error})` : c.origin === "new" && c.dsl !== c.ast ? `${records(c.dsl)} by its query, ${records(c.ast)} by its filter` : records(c.dsl));
const partOf = (c: Pick<CutCount, "role" | "name">): string => `records in ${c.role} audience ${c.name}`;

/** Each audience's count, under the words an approval keeps it by. */
export const audienceNumbers = (dir: string): Record<string, string> => Object.fromEntries(loadCutCounts(dir).map((c) => [partOf(c), sizeOf(c)]));

/** The most records a plan's own words allow ("~40 seeds", "40-60", "under 1,200"), or null when they name no such number. */
export function expectedMost(words: string): number | null {
  if (/\+|→|->|\bor (?:more|above)\b|\band (?:up|more)\b|\bat least\b|\bgrow/i.test(words)) return null;
  const m = /^\s*(?:~|≈|≤|<=?|about|around|roughly|approximately|approx\.?|up to|at most|under|fewer than|less than)?\s*(\d[\d,]*(?:\.\d+)?)\s*([km]\b)?(?:\s*(?:-|–|—|to)\s*~?(\d[\d,]*(?:\.\d+)?)\s*([km]\b)?)?(?![\d%])/i.exec(words);
  if (!m) return null;
  const [n, unit] = m[3] ? [m[3], m[4]] : [m[1]!, m[2]];
  return Number(n.replace(/,/g, "")) * (unit ? (unit.toLowerCase() === "k" ? 1e3 : 1e6) : 1);
}

/** The most records the plan expected this play to start from, or null when it doesn't say for each of its source audiences. */
export function mostExpected(dir: string): number | null {
  const most = loadCutCounts(dir).filter((c) => c.role === "source").map((c) => expectedMost(c.expected));
  return most.length && !most.includes(null) ? most.reduce<number>((sum, n) => sum + n!, 0) : null;
}

/** With more audiences than this, Gate B counts the ones that held instead of listing them. */
const LISTED = 3;
/** What the approval says of an audience the review didn't list: no number, because the person wasn't given one. */
const HELD = "as at Gate A";

/**
 * A plan audience at Gate B. `now`: what it held when Clay last counted it, at `countedAt`. `counted`: Gate B counted it
 * again; without that nobody knows whether it moved, and `now` is from before. `atGateA` is null when the approval of the
 * plan doesn't say what it held then. `listed`: the review gives its numbers, not only that it held.
 */
export interface PlanAudience { role: string; name: string; expected: string; now: string; countedAt: string | null; atGateA: string | null; approvedAt: string | null; counted: boolean; moved: boolean; listed: boolean }

export function planAudiencesSinceGateA(f: Factory, play: PlayState): PlanAudience[] {
  const a = loadApproval(f, play, "A");
  const given = a?.decision === "approved" ? a : null;
  const counts = loadCounts(playDir(f, play));
  return (counts?.cuts ?? []).map((c) => {
    const [now, atGateA] = [sizeOf(c), given?.shown?.[partOf(c)] ?? null];
    const counted = !!counts!.again && !counts!.again.failed && !c.error;
    return { role: c.role, name: c.name, expected: c.expected, now, countedAt: counts!.at ?? null, atGateA, approvedAt: given?.at ?? null, counted, moved: counted && now !== atGateA, listed: now !== atGateA || !!c.error || counts!.cuts.length <= LISTED };
  });
}

/** The numbers Gate B's review gives for the plan's audiences, as it gives them. */
export const numbersAtGateB = (f: Factory, play: PlayState): Record<string, string> => Object.fromEntries(planAudiencesSinceGateA(f, play).map((x) => [partOf(x), x.listed ? x.now : HELD]));

const plan = (x: PlanAudience): string => (x.expected ? ` (plan expected ${x.expected})` : "");
const when = (at: string | null, did = "counted"): string => (at ? `, ${did} ${utc(at)}` : "");
/** What it held at Gate A, and when that was approved. */
const before = (x: PlanAudience, short = false): string => (x.atGateA === null ? "and the approval of the plan doesn't say how many at Gate A" : `${short ? x.atGateA.replace(/^([\d,]+) records?$/, "$1") : x.atGateA} at Gate A${when(x.approvedAt, "approved")}`);

/** One audience with every number there is and when each was read. */
export const audienceText = (x: PlanAudience): string => {
  const it = `${x.role} audience ${x.name}: `;
  if (x.counted) return `${it}${x.now}${when(x.countedAt)}${x.moved ? `; ${before(x, true)}` : ""}${plan(x)}`;
  const failed = x.now.startsWith("not counted");
  const last = failed || x.now === x.atGateA ? "" : `${x.now} when last counted${when(x.countedAt, "on")}; `;
  return `${it}${failed ? `${x.now}; ` : ""}${last}${before(x)}${plan(x)}`;
};

const again = (f: Factory, play: PlayState) => loadCounts(playDir(f, play))?.again;
/** Why the numbers are from before Gate B: Clay didn't answer, or an older gw brought the play here and never asked. */
const notCounted = (f: Factory, play: PlayState): string => {
  const at = again(f, play)?.at;
  return at ? `Couldn't be counted again at Gate B${when(at, "tried")}` : "Not counted again since Gate A";
};
const each = (play: PlayState): string => `Each with its number: gw show ${refString(play)} --json`;
const some = (n: number): string => `${n} audience${n === 1 ? "" : "s"}`;

/** Gate B: the plan's audiences that moved since Gate A, each with both numbers, and the ones nobody could count again. */
export function movedAudienceLines(f: Factory, play: PlayState): ReviewLine[] {
  const all = planAudiencesSinceGateA(f, play);
  const unknown = all.filter((x) => !x.counted);
  const rest = unknown.filter((x) => !x.listed).length;
  if (!all.length && again(f, play)?.failed) return [{ text: `${notCounted(f, play)}: the plan's audiences, and there is no count of them from before`, tone: "warn" }];
  return [
    ...all.filter((x) => x.moved).map((x): ReviewLine => ({ text: `Counted again: ${audienceText(x)}`, tone: "warn" })),
    ...unknown.filter((x) => x.listed).map((x): ReviewLine => ({ text: `${notCounted(f, play)}: ${audienceText(x)}`, tone: "warn" })),
    ...(rest ? [{ text: `${notCounted(f, play)}: ${some(rest)}, so nobody can say whether they hold what they did at Gate A. ${each(play)}`, tone: "warn" as const }] : []),
  ];
}

/** Gate B: the ones that didn't move, a line for each. With more than a few audiences it says how many there are, and the approval then records no number for them. */
export function heldAudienceLines(f: Factory, play: PlayState): ReviewLine[] {
  const same = planAudiencesSinceGateA(f, play).filter((x) => x.counted && !x.moved);
  const rest = same.filter((x) => !x.listed);
  return [
    ...same.filter((x) => x.listed).map((x): ReviewLine => ({ text: `Counted again, and as at Gate A: ${audienceText(x)}`, tone: "dim" })),
    ...(rest.length ? [{ text: `Counted again, and as at Gate A: ${some(rest.length)}${when(rest[0]!.countedAt)}. ${each(play)}`, tone: "dim" as const }] : []),
  ];
}
