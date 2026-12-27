/**
 * What a play costs once it is live (ORCHID-784, ORCHID-799). One rule, for every cost line, for the line beside a prompt
 * and for every limit a person set, so that no two of them can say different things and none reads too low:
 *
 * - The most a record can cost is the higher of the costliest test and Clay's estimate of the whole draft. How much more
 *   it can be is unknown when Clay gives no estimate that can be the most, or when go-live changes any setting of a step
 *   but the run mode, because no test ran it that way. Whether the tests skipped steps makes no other rule.
 * - How many records: the higher of the plan's number and what the audience holds today.
 * - How often: the schedule that goes live.
 * - A limit is kept only when the most it can cost is known and within it.
 *
 * Pure: figures in, figures out. gate-block.ts gathers them and words the result.
 */

/** Credits, from what the tests cost on average to the most that is known. `open`: it can be more, and nobody knows how much. */
export interface Cost { low: number; high: number; open: boolean }

type Estimate = { total: number | null; atLeast: boolean } | null | undefined;

/** What one record through the workflow costs. */
export function recordCost(
  tests: { mean: number; highest?: number },
  estimate: Estimate,
  { changed = false, skipped = false }: { /** Go-live changes a setting of a step besides the run mode. */ changed?: boolean; /** Go-live turns on steps that the tests skipped. */ skipped?: boolean } = {},
): Cost {
  const highest = Math.max(tests.mean, tests.highest ?? 0);
  // An estimate of all steps that is below what some of them cost already isn't the most either.
  return { low: tests.mean, high: Math.max(highest, estimate?.total ?? 0), open: changed || !usable(estimate) || (skipped && estimate.total < highest) };
}

/** Whether Clay's estimate can be the most a record costs. One of a graph that fans out is only the least. */
export const usable = (estimate: Estimate): estimate is { total: number; atLeast: false } =>
  !!estimate && estimate.total !== null && !estimate.atLeast;

export interface Volume {
  /** Runs a month by the plan, and the hours between two starts it counted on. Null where the plan doesn't say. */
  plan: { runs: number | null; hours: number | null };
  /** How many records the audience holds today. Null when that isn't known. */
  today: number | null;
  /** How many records one start takes at most. */
  batch?: number;
  /** The hours between two starts of the schedule that goes live. Null when it can't be read. */
  hours: number | null;
}
/** So many runs, one for each record. `by`: which number decided it. */
export interface Runs { runs: number; by: "plan" | "today" | "batch" }

const MONTH_HOURS = 730;
const higher = (plan: number | null, today: number | null, most: number | null): Runs | null => {
  if (plan === null && today === null) return null;
  // The plan's runs a month are rounded, so a hair above today's number is today's number.
  const found: Runs = plan !== null && plan > (today ?? -1) * 1.01 ? { runs: plan, by: "plan" } : { runs: Math.max(today ?? 0, plan ?? 0), by: "today" };
  return most !== null && most < found.runs ? { runs: most, by: "batch" } : found;
};
const planned = (v: Volume): number | null => (v.plan.runs !== null && v.plan.hours ? v.plan.runs * (v.plan.hours / MONTH_HOURS) : null);

/** The runs of one start of the schedule. Null when neither the plan nor the audience says how many. */
export const runsAStart = (v: Volume): Runs | null => higher(planned(v), v.today, v.batch ?? null);

/** The runs of a month of the schedule that goes live. Null when how often it starts, or how many it takes, isn't known. */
export function runsAMonth(v: Volume): Runs | null {
  const start = v.hours ? runsAStart(v) : null;
  return start && { ...start, runs: start.runs * (MONTH_HOURS / v.hours!) };
}

export const costOf = (runs: number, record: Cost): Cost => ({ low: runs * record.low, high: runs * record.high, open: record.open });

/**
 * What a cost says of a limit a person set: `over` when what the tests cost on average is above it, `may` when only the
 * most it can be is, `unknown` when nobody knows the most, and `within` when that is known and not above it.
 * `sure`: whether the number of runs is known too.
 */
export const againstLimit = (cost: Cost, limit: number, sure = true): "over" | "may" | "unknown" | "within" =>
  cost.low > limit ? "over" : cost.high > limit ? "may" : cost.open || !sure ? "unknown" : "within";
