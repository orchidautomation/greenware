/**
 * How many records the plan's audiences hold, as a person reads it at a gate (ORCHID-766). Gate B counts them again, so
 * its review says which moved since the person approved the plan, with both numbers.
 */
import { type CutCount, loadCutCounts } from "./cuts.ts";
import type { Factory } from "./factory.ts";
import { loadApproval } from "./gates.ts";
import { UNKNOWN } from "./overlap.ts";
import { playDir } from "./play.ts";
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

/** A plan audience at Gate B. `atGateA` is null when the approval of the plan doesn't say what it held then. */
export interface PlanAudience { role: string; name: string; expected: string; now: string; atGateA: string | null; moved: boolean }

export function planAudiencesSinceGateA(f: Factory, play: PlayState): PlanAudience[] {
  const a = loadApproval(f, play, "A");
  return loadCutCounts(playDir(f, play)).map((c) => {
    const [now, atGateA] = [sizeOf(c), (a?.decision === "approved" && a.shown?.[partOf(c)]) || null];
    return { role: c.role, name: c.name, expected: c.expected, now, atGateA, moved: now !== atGateA };
  });
}

const plan = (x: PlanAudience): string => (x.expected ? ` (plan expected ${x.expected})` : "");
export const movedText = (x: PlanAudience): string => `${x.role} audience ${x.name}: ${x.now} now, ${x.atGateA === null ? "and the approval of the plan doesn't say how many at Gate A" : `${x.atGateA.replace(/^([\d,]+) records?$/, "$1")} at Gate A`}${plan(x)}`;

/** Gate B: the plan's audiences that moved since Gate A, each with both numbers. */
export const movedAudienceLines = (f: Factory, play: PlayState): ReviewLine[] => planAudiencesSinceGateA(f, play).filter((x) => x.moved).map((x) => ({ text: `Counted again: ${movedText(x)}`, tone: "warn" }));

/** Gate B: the ones that didn't, on one line, so that every number the approval records was printed. */
export function heldAudienceLines(f: Factory, play: PlayState): ReviewLine[] {
  const same = planAudiencesSinceGateA(f, play).filter((x) => !x.moved);
  return same.length ? [{ text: `Counted again, and as at Gate A: ${same.map((x) => `${x.role} audience ${x.name}: ${x.now}${plan(x)}`).join("; ")}`, tone: "dim" }] : [];
}
