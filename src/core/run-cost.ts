import { type CreditEstimate, creditsShort } from "./credits.ts";

/** What one run costs, for a screen: `18.2/run measured (…)`. Null when nobody knows yet, which a screen says in words and never as "?" (ORCHID-799). */
export const runCost = (e: CreditEstimate | null): string | null => (e && e.total !== null ? creditsShort(e) : null);
