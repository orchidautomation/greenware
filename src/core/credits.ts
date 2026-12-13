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

const planText = (f: Factory, ref: PlayRef): string => {
  const path = join(playDir(f, ref), "plan.md");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};

/** The body of plan.md's `## Cost estimate` section, or undefined when it has none. */
const costSection = (plan: string): string | undefined => plan.split(/^## Cost estimate[ \t]*\r?$/m)[1]?.split(/^## /m)[0];

/** The plan's `Estimate: N credits/run; M credits/month` line as numbers, or null when it is missing, unknown or malformed. */
export function planEstimate(f: Factory, ref: PlayRef): { perRun: number; perMonth: number } | null {
  const cost = costSection(planText(f, ref));
  const totals = cost?.trimStart().split("\n", 1)[0]?.match(/^Estimate: (\d+(?:\.\d+)?) credits\/run; (\d+(?:\.\d+)?) credits\/month[ \t]*\r?$/);
  if (!totals || !totals.slice(1).every((value) => Number.isFinite(Number(value)))) return null;
  return { perRun: Number(totals[1]), perMonth: Number(totals[2]) };
}

/**
 * The types `clay signals create --type` takes (clay 1.23.0, `clay signals create --help`). A signal is a separate
 * Clay trigger definition, not a workflow node, so `workflows estimate-credits` never prices it, and no read-only
 * command (signals get/list, audiences signals summary, the command catalog) shows a signal's price before it exists.
 */
const SIGNAL_TYPES = ["JobChange", "Promotion", "NewHire", "JobPost", "News", "PersonTopicIntent", "CompanyTopicIntent"] as const;
const SIGNAL_LINE = /^\s*(?:[-*]\s*)?Signal:\s*(\S+?)(?=[\s,;:.\u2014-]|$)/i;

/**
 * The signals a plan creates, in order: each `Signal: <Type> …` line under `## Cost estimate` and each
 * `signals create … --type <Type>` it names. Only known types; signalPriceErrors rejects the rest at Plan.
 */
export function planSignals(plan: string): string[] {
  const named = (costSection(plan) ?? "").split("\n").map((l) => SIGNAL_LINE.exec(l)?.[1]);
  const created = [...plan.matchAll(/signals create\b[^\n`]*?--type[ =]+["']?([A-Za-z]+)/g)].map((m) => m[1]);
  const known = (t: string | undefined): t is string => SIGNAL_TYPES.some((k) => k === t);
  return [...new Set([...named, ...created].filter(known))];
}

const SIGNAL_EXAMPLE = "Signal: News \u2014 price per result unknown until the signal is created";
// "signal-triggered run" names what starts a run, whose price is the workflow's, not the signal's (ORCHID-604).
const NAMES_SIGNAL = /\bsignals?\b(?![- ](?:triggered|driven|based|initiated)\s+(?:workflow\s+)?(?:runs?|workflows?|executions?|plays?)\b)/i;
const CREDIT_FIGURE = /\d+(?:\.\d+)?\s*(?:credits?\b|cr\b|(?:\/|per\b|each\b|a\b)\s*(?:result|event|article|record|hit|match)s?\b)/i;

/**
 * Plan validation: a signal's price is unknown until Clay creates the signal, so `## Cost estimate` may not state
 * one as fact (a line naming a signal with a credit figure and no "unknown"), and a `Signal:` line must name a type
 * `clay signals create` takes. Either way Gate A would otherwise show a figure no Clay source backs.
 */
export function signalPriceErrors(plan: string): string[] {
  const errors: string[] = [];
  for (const raw of (costSection(plan) ?? "").split("\n")) {
    const line = raw.trim();
    const type = SIGNAL_LINE.exec(line)?.[1];
    if (type !== undefined && type.toLowerCase() !== "none" && !SIGNAL_TYPES.some((k) => k === type)) {
      errors.push(`plan.md "## Cost estimate": "${line.slice(0, 80)}" names signal type "${type}", which clay signals create doesn't take (${SIGNAL_TYPES.join(", ")}); types are case-sensitive, e.g. "${SIGNAL_EXAMPLE}"`);
    }
    if ((type !== undefined || NAMES_SIGNAL.test(line)) && CREDIT_FIGURE.test(line) && !/\bunknown\b/i.test(line)) {
      errors.push(`plan.md "## Cost estimate": "${line.slice(0, 80)}" states a signal's price as fact, but Clay shows no signal price until the signal is created (no read-only command returns one). Write "${SIGNAL_EXAMPLE}" on its own line, and keep signal charges out of the Estimate line`);
    }
  }
  return errors;
}

/** One Gate A/B line per signal: its price is unknown, outside the per-run figure and outside the play's ceiling. */
function signalLine(type: string, cap: number): string {
  return `signal: ${type}, price per result unknown until the signal is created (Clay shows no signal price before then). ` +
    `It is not in the per-run cost, and the ${cap}-credit ceiling doesn't meter it (the ceiling caps the play's workflow test runs); ` +
    `create the signal paused, read its price in Clay, then decide whether to resume it`;
}

/** A plan saying it has no fan-out. "No fan-out above 5" bounds one, so it still counts as fanning out. */
const NO_FAN_OUT = /(?:\b(?:no|without|zero|never|avoids?|does not|doesn['\u2019]t|is not|isn['\u2019]t)\s+(?:(?:a|any)\s+)?fan[- ]?out\b|\bfan[- ]?out\s*:\s*(?:none|no)\b|\b(?:no|without)\s+(?:(?:repeat|map|fork)(?:\s*(?:,\s*(?:(?:or|and)\s+)?|\/|or\s+|and\s+|nor\s+)|\s+))+nodes?\b)(?!\s+(?:above|beyond|over|past|larger|greater|wider|higher|more than))/gi;

/** True when plan.md says the graph fans out (fan-out, or a repeat, map or fork node): its estimate is then a per-item floor. */
export function planFansOut(f: Factory, ref: PlayRef): boolean {
  const path = join(playDir(f, ref), "plan.md");
  return existsSync(path) && /\bfan[- ]?out\b|\b(?:repeat|map|fork)\s+nodes?\b|\bnodeType\W{1,3}(?:repeat|map|fork)\b/i.test(readFileSync(path, "utf8").replace(NO_FAN_OUT, " "));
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

/** `~18/run (7 data + 11 action)`, `at least ~18/run (… per-item floor)` or `~40/run planned`; "?" for an unknown part. */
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
  const signals = planSignals(planText(f, ref)).map((type) => signalLine(type, cap));
  if (!e) return gate === "B" ? [`cost: no draft estimate; the hard ceiling is ${cap} credits for the whole play`, ...signals] : signals;
  const lines = [`cost: ${creditsShort(e)}${e.perMonth !== null ? ` · ${e.perMonth}/month planned` : ""} · hard ceiling ${cap} credits for the whole play`];
  if (!e.atLeast) return [...lines, ...signals];
  if (e.maxFanout !== null && e.worstCase !== null) {
    lines.push(`fan-out: at most ${e.maxFanout} per item, as the person stated at Gate A; Verify test runs are priced at ${e.total} × ${e.maxFanout} = ${e.worstCase} credits each${e.worstCase > cap ? `, above the ${cap}-credit ceiling, so they will be refused` : ""}`);
  } else if (e.maxFanout === null) {
    lines.push(`fan-out: that figure is a per-item floor, not a total. Without a stated maximum, Verify test runs are refused; to price them, approve Gate A with --max-fanout <N> (the most items one input fans out to): each run is then priced at ${e.total ?? "the floor"} × N against the ${cap}-credit ceiling`);
  }
  return [...lines, ...signals];
}
