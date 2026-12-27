import { type CreditEstimate, creditsShort } from "./credits.ts";

/**
 * What one run costs, for a screen. Null when nobody knows yet, which a screen says in words and never as "?" (ORCHID-799).
 * What was measured is what the tests cost on average, and says so: what a run costs once live is Gate B's to say (live-cost.ts).
 */
export const runCost = (e: CreditEstimate | null): string | null =>
  e === null || e.total === null ? null
  : e.source === "measured" ? creditsShort(e).replace(/\/run measured \(/, "/run, the average of the tests (")
  : creditsShort(e);
