/**
 * What a play costs once it is live (ORCHID-784, ORCHID-799). One rule, for every cost line, for the line beside a prompt
 * and for every limit a person set, so that no two of them can say different things and none reads too low:
 *
 * - The most a record can cost is the higher of the costliest run of this draft, whether or not it finished, and Clay's
 *   estimate of the whole draft.
 * - How many records one start takes is the highest number known: what the audience that the draft names holds today and,
 *   when that audience is the plan's, the plan's runs and the records it expects there. Then the batch size.
 * - How often is the schedule that goes live.
 * - Whatever of this isn't known for sure is a reason in `atLeast`, and the figure is then only the least it can come to.
 *   A figure and its reasons are one record: a text made from it can't leave out that there are any (`creditWords`).
 * - A limit is kept only when nothing is unsure and the most it can cost is within it.
 *
 * Pure: figures in, figures out. gate-block.ts gathers them and words the reasons.
 */

/** Credits, from what the tests cost on average to the most that is known. */
export interface Cost {
  low: number;
  high: number;
  /** Why it can be more than `high`, a sentence each. Empty when `high` is the most. */
  atLeast: string[];
}

export type Estimate = { total: number | null; atLeast: boolean } | null | undefined;
/** The tests: what a completed one cost on average, and the costliest run of the same draft. `part`: that one didn't finish. */
export interface Tested { mean: number; highest?: number; part?: boolean }

/** What one record through the workflow costs. `reasons`: why the tests and the estimate together may miss some of it. */
export function recordCost(tests: Tested, estimate: Estimate, reasons: readonly string[] = []): Cost {
  const highest = Math.max(tests.mean, tests.highest ?? 0);
  const high = Math.max(highest, estimate?.total ?? 0);
  // What a run had cost when it stopped is no more than a part of it. One that had cost more than the others may have gone
  // past any estimate by its end, also when it stopped just under it.
  const cut = !!tests.part && highest > tests.mean;
  return { low: tests.mean, high, atLeast: [...reasons, ...(cut ? ["The costliest test run didn't finish, so it shows only a part of its cost"] : [])] };
}

/** Whether Clay's estimate can be the most a record costs. */
export const usable = (estimate: Estimate): estimate is { total: number; atLeast: false } =>
  !!estimate && estimate.total !== null && !estimate.atLeast;

export interface Volume {
  /** The plan's runs a month, the hours between two starts it counted on, and the records it expects in the audience. Null where the plan doesn't say, or speaks of another audience. */
  plan: { runs: number | null; hours: number | null; expects: number | null };
  /** How many records the audience the draft names holds today. Null when that isn't known. */
  today: number | null;
  /** How many records one start takes at most. */
  batch?: number;
  /** The hours between two starts of the schedule that goes live. Null when it can't be read. */
  hours: number | null;
  /** Why more records may come than these numbers say. A batch size holds them back; what is in `beside` it doesn't. */
  unsure: string[];
  beside: string[];
}
/** So many runs, one for each record. `by`: which number decided it. */
export interface Runs { runs: number; by: "plan" | "expects" | "today" | "batch"; atLeast: string[] }

const MONTH_HOURS = 730;

/** The runs of one start of the schedule. Null when no number says how many, and nobody there today says nothing of tomorrow. */
export function runsAStart(v: Volume): Runs | null {
  const { runs, hours, expects } = v.plan;
  const planned = runs !== null && hours ? runs * (hours / MONTH_HOURS) : 0;
  const most = Math.max(planned, expects ?? 0, v.today ?? 0);
  if (!(most > 0)) return null;
  if (v.batch && v.batch <= most) return { runs: v.batch, by: v.batch === v.today ? "today" : "batch", atLeast: v.beside };
  // The plan's runs a month are rounded to a whole one, so a number within that of another is that number.
  const rounding = planned ? 0.5 * (hours! / MONTH_HOURS) : 0;
  const [by, found]: [Runs["by"], number] = v.today !== null && most <= v.today + rounding ? ["today", v.today] : expects !== null && most <= expects + rounding ? ["expects", expects] : ["plan", planned];
  return { runs: found, by, atLeast: [...v.unsure, ...v.beside] };
}

/** The runs of a month of the schedule that goes live. Null when how often it starts, or how many it takes, isn't known. */
export function runsAMonth(v: Volume): Runs | null {
  const start = v.hours ? runsAStart(v) : null;
  return start && { ...start, runs: start.runs * (MONTH_HOURS / v.hours!) };
}

export const costOf = (r: Pick<Runs, "runs" | "atLeast">, record: Cost): Cost => ({ low: r.runs * record.low, high: r.runs * record.high, atLeast: [...record.atLeast, ...r.atLeast] });

/** A cost in words, the only way to write one: `about 42 to 87 credits`, or `at least 87 credits` when anything is unsure. */
export const creditWords = ({ low, high, atLeast }: Cost, per: string, n: (x: number) => string): string =>
  atLeast.length ? `at least ${n(high)} credits${per}` : `about ${n(low) === n(high) ? "" : `${n(low)} to `}${n(high)} credits${per}`;

/**
 * What a cost says of a limit a person set: `over` when what the tests cost on average is above it, `may` when only the
 * most that is known is, `unknown` when that isn't above it but can be more, and `within` when it can't.
 */
export const againstLimit = (cost: Cost, limit: number): "over" | "may" | "unknown" | "within" =>
  cost.low > limit ? "over" : cost.high > limit ? "may" : cost.atLeast.length ? "unknown" : "within";
