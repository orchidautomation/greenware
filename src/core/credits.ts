import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { currentApproval } from "./gates.ts";
import { type PlayRef, playDir } from "./play.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * What a play costs per run, in the one shape every view prints: data credits, action credits and their sum,
 * with a fan-out graph marked "at least" (its estimate is a per-item floor). The numbers come from the
 * engine-signed snapshot once Build has priced the draft, and from plan.md's `Estimate:` line before that.
 */

/** The plan's `Estimate: N credits/run; M credits/month` line as numbers, or null when it is missing, unknown or malformed. */
export function planEstimate(f: Factory, ref: PlayRef): { perRun: number; perMonth: number } | null {
  const path = join(playDir(f, ref), "plan.md");
  const cost = existsSync(path) ? readFileSync(path, "utf8").split(/^## Cost estimate[ \t]*\r?$/m)[1]?.split(/^## /m)[0] : undefined;
  const totals = cost?.trimStart().split("\n", 1)[0]?.match(/^Estimate: (\d+(?:\.\d+)?) credits\/run; (\d+(?:\.\d+)?) credits\/month[ \t]*\r?$/);
  if (!totals || !totals.slice(1).every((value) => Number.isFinite(Number(value)))) return null;
  return { perRun: Number(totals[1]), perMonth: Number(totals[2]) };
}

/** True when plan.md says the graph fans out (fan-out, or a repeat, map or fork node): its estimate is then a per-item floor. */
export function planFansOut(f: Factory, ref: PlayRef): boolean {
  const path = join(playDir(f, ref), "plan.md");
  return existsSync(path) && /\bfan[- ]?out\b|\b(?:repeat|map|fork)\s+nodes?\b|\bnodeType\W{1,3}(?:repeat|map|fork)\b/i.test(readFileSync(path, "utf8"));
}

export interface CreditEstimate {
  /** "draft": Clay priced the built draft (snapshot.json). "plan": the planner's own figure (plan.md). */
  source: "draft" | "plan";
  data: number | null;
  action: number | null;
  /** data + action (Clay prices no action credits as null, which counts as 0, as the credit ceiling does), or the plan's single figure; null when the data part is unknown (an unknown is never zero). */
  total: number | null;
  /** A fan-out graph: the figures are a per-item floor, not what a run costs. */
  atLeast: boolean;
  perMonth: number | null;
  /** The person-stated most items one input fans out to, signed into the Gate A approval. */
  maxFanout: number | null;
  /** floor × maxFanout: what a run is priced at against the hard ceiling. */
  worstCase: number | null;
}

const round = (n: number) => Math.round(n * 10) / 10;

export function creditEstimate(f: Factory, ref: PlayRef): CreditEstimate | null {
  // The signed Gate A approval is only read when the graph fans out: the board asks for every play every second.
  const fanOut = (total: number | null, atLeast: boolean) => {
    const maxFanout = atLeast ? (currentApproval(f, ref, "A")?.maxFanout ?? null) : null;
    return { maxFanout, worstCase: maxFanout !== null && total !== null ? round(total * maxFanout) : null };
  };
  const snap = snapshotOf(f, ref)?.estimatedCredits;
  if (snap) {
    const total = snap.data !== null ? round(snap.data + (snap.action ?? 0)) : null;
    return { source: "draft", data: snap.data, action: snap.action, total, atLeast: snap.hasFanOut, perMonth: planEstimate(f, ref)?.perMonth ?? null, ...fanOut(total, snap.hasFanOut) };
  }
  const plan = planEstimate(f, ref);
  if (!plan) return null;
  const atLeast = planFansOut(f, ref);
  return { source: "plan", data: null, action: null, total: plan.perRun, atLeast, perMonth: plan.perMonth, ...fanOut(plan.perRun, atLeast) };
}

/** `~18/run (7 data + 11 action)`, `at least ~18/run (… per-item floor)` or `~320/run planned`; "?" for an unknown part. */
export function creditsShort(e: CreditEstimate | null): string {
  if (!e) return "~?/run";
  const lead = `${e.atLeast ? "at least " : ""}~${e.total ?? "?"}/run`;
  if (e.source === "plan") return `${lead} planned`;
  return `${lead} (${e.data ?? "?"} data + ${e.action === null ? "no" : e.action} action${e.atLeast ? "; per-item floor, the graph fans out" : ""})`;
}

/** The full cost block for a gate: the estimate, what fan-out does to it, and the hard ceiling it is checked against. */
export function creditLines(f: Factory, ref: PlayRef, gate: "A" | "B"): string[] {
  const e = creditEstimate(f, ref);
  const cap = f.config.maxCreditsPerPlay;
  if (!e) return gate === "B" ? [`cost: no draft estimate; the hard ceiling is ${cap} credits for the whole play`] : [];
  const lines = [`cost: ${creditsShort(e)}${e.perMonth !== null ? ` · ${e.perMonth}/month planned` : ""} · hard ceiling ${cap} credits for the whole play`];
  if (!e.atLeast) return lines;
  if (e.maxFanout !== null && e.worstCase !== null) {
    lines.push(`fan-out: at most ${e.maxFanout} per item, as the person stated at Gate A; Verify test runs are priced at ${e.total} × ${e.maxFanout} = ${e.worstCase} credits each${e.worstCase > cap ? `, above the ${cap}-credit ceiling, so they will be refused` : ""}`);
  } else if (e.maxFanout === null) {
    lines.push(`fan-out: that figure is a per-item floor, not a total. Without a stated maximum, Verify test runs are refused; to price them, approve Gate A with --max-fanout <N> (the most items one input fans out to): each run is then priced at ${e.total ?? "the floor"} × N against the ${cap}-credit ceiling`);
  }
  return lines;
}
