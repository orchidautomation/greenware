import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { readJson } from "./fsutil.ts";
import { costOf, creditLimit, creditsSpent, type MeasuredCredits, measuredRuns, readMeter } from "./meter.ts";
import { pipelineFor } from "./pipeline.ts";
import { loadPlay, type PlayRef, playDir } from "./play.ts";
import { type AuditRecord, Contract } from "./schemas.ts";
import { readSnapshot } from "./snapshot.ts";

/**
 * What a play costs per run, in the one shape every view prints: data credits, action credits and their sum. Once a
 * test run of the draft has completed it is what Clay metered (src/core/meter.ts). Before that it is a guess for a person
 * to read, Clay's estimate of the draft or the planner's own figure, and nothing is ever refused, sized or failed on it:
 * the one credit limit is on metered spend (ORCHID-740).
 */

const planText = (f: Factory, ref: PlayRef): string => {
  const path = join(playDir(f, ref), "plan.md");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};

/** The body of plan.md's `## Cost estimate` section, or undefined when it has none. */
const costSection = (plan: string): string | undefined => plan.split(/^## Cost estimate[ \t]*\r?$/m)[1]?.split(/^## /m)[0];

/** The plan's optional `Estimate: N credits/run; M credits/month` line as numbers, or null when it has none. */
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
 * `signals create … --type <Type>` it names. Only known types.
 */
export function planSignals(plan: string): string[] {
  const named = (costSection(plan) ?? "").split("\n").map((l) => SIGNAL_LINE.exec(l)?.[1]);
  const created = [...plan.matchAll(/signals create\b[^\n`]*?--type[ =]+["']?([A-Za-z]+)/g)].map((m) => m[1]);
  const known = (t: string | undefined): t is string => SIGNAL_TYPES.some((k) => k === t);
  return [...new Set([...named, ...created].filter(known))];
}

/** One Gate A/B line per signal: its price is unknown, outside the per-run figure and outside the play's ceiling. */
function signalLine(type: string, cap: number): string {
  return `signal: ${type}, price per result unknown until the signal is created (Clay shows no signal price before then). ` +
    `It is not in the per-run cost, and the ${cap}-credit ceiling doesn't meter it (the ceiling caps the play's workflow test runs); ` +
    `create the signal paused, read its price in Clay, then decide whether to resume it`;
}

/** Runs a month, when the plan gives them: its `Volume: N runs/month` line, else what its estimate line implies. */
export function planVolume(f: Factory, ref: PlayRef): number | null {
  const stated = /^\s*(?:[-*]\s*)?Volume:\s*~?(\d[\d,]*(?:\.\d+)?)\s*runs?\s*(?:\/|per|a)\s*month\b/im.exec(costSection(planText(f, ref)) ?? "")?.[1];
  if (stated) return Number(stated.replaceAll(",", ""));
  const plan = planEstimate(f, ref);
  return plan && plan.perRun > 0 ? plan.perMonth / plan.perRun : null;
}

export interface Measured extends MeasuredCredits {
  /** The mean run times the plan's volume; null when the plan gives no volume. */
  perMonth: number | null;
  volume: number | null;
}

/** What Clay metered for the draft's completed test runs, or null when none has completed: "not measured", never zero. */
export function measuredCredits(f: Factory, ref: PlayRef): Measured | null {
  const m = measuredRuns(readMeter(f, ref, f.config.clay));
  if (!m) return null;
  const volume = planVolume(f, ref);
  return { ...m, volume: volume === null ? null : Math.round(volume), perMonth: volume === null ? null : Math.round(m.total * volume) };
}

export interface CreditEstimate {
  /** "measured": completed test runs of the draft. "draft": Clay's estimate of it (snapshot.json). "plan": the planner's figure (plan.md). */
  source: "measured" | "draft" | "plan";
  data: number | null;
  action: number | null;
  /** data + action (Clay prices no action credits as null, which counts as 0), or the plan's single figure; null when the data part is unknown (an unknown is never zero). */
  total: number | null;
  /** Clay's estimate of a fan-out graph is a per-item floor, not what a run costs. Never set on a measured figure. */
  atLeast: boolean;
  perMonth: number | null;
  /** How many completed runs a measured figure is the mean of. */
  runs?: number;
  /** The draft's snapshot.json can't be used, so nothing here is known. */
  problem?: string;
}

const round = (n: number) => Math.round(n * 10) / 10;

/** Clay's own estimate of the built draft, for display only. */
export function draftEstimate(f: Factory, ref: PlayRef): CreditEstimate | null {
  const own = readSnapshot(f, ref);
  // Said as unknown, never swapped for the plan's figure: gw show and gw next say what is wrong with the file.
  if (own.problem) return { source: "draft", data: null, action: null, total: null, atLeast: false, perMonth: null, problem: own.problem };
  const snap = own.snap?.estimatedCredits;
  if (!snap) return null;
  return { source: "draft", data: snap.data, action: snap.action, total: snap.data !== null ? round(snap.data + (snap.action ?? 0)) : null, atLeast: snap.hasFanOut, perMonth: planEstimate(f, ref)?.perMonth ?? null };
}

/** The best figure there is for a run: measured, else Clay's estimate of the draft, else the planner's. */
export function creditEstimate(f: Factory, ref: PlayRef): CreditEstimate | null {
  const m = measuredCredits(f, ref);
  if (m) return { source: "measured", data: m.data, action: m.action, total: m.total, atLeast: false, perMonth: m.perMonth, runs: m.runs };
  const draft = draftEstimate(f, ref);
  if (draft) return draft;
  const plan = planEstimate(f, ref);
  return plan && { source: "plan", data: null, action: null, total: plan.perRun, atLeast: false, perMonth: plan.perMonth };
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** That nobody knows what a run costs, and why: each place gw looks for a figure, and what it found there. */
export function unknownCost(f: Factory, ref: PlayRef, e: CreditEstimate | null = creditEstimate(f, ref)): string {
  if (e?.problem) return creditsShort(e);
  const why = [
    "no whole test run has finished",
    readSnapshot(f, ref).snap ? (e?.source === "draft" ? "Clay's estimate of the draft leaves out its data credits" : "Clay gave no estimate of the draft") : "there is no draft yet for Clay to estimate",
    planText(f, ref).trim() ? "the plan gives no figure" : "there is no plan yet",
  ];
  return `cost per run not known: ${why.slice(0, -1).join(", ")}, and ${why.at(-1)}`;
}

/** `18.2/run measured (7.2 data + 11 action, 5 runs)`, `~18/run (7 data + 11 action)` or `~40/run planned`; "?" for an unknown part. */
export function creditsShort(e: CreditEstimate | null): string {
  if (!e) return "cost per run not known";
  if (e.problem) return `cost per run not known (${e.problem})`;
  const parts = `${e.data ?? "?"} data + ${e.action === null ? "no" : e.action} action`;
  if (e.source === "measured") return `${e.total}/run measured (${parts}, ${plural(e.runs ?? 0, "run")})`;
  if (e.total === null) return `cost per run not known (${parts})`;
  const lead = `${e.atLeast ? "at least " : ""}~${e.total}/run`;
  if (e.source === "plan") return `${lead} planned`;
  return `${lead} (${parts}${e.atLeast ? "; per-item floor, the graph fans out" : ""})`;
}

/** What the play's tests have spent against the limit, and how much of that is assumed because Clay hasn't shown it. */
export function spentCredits(f: Factory, ref: PlayRef): { total: number; assumed: number; runs: number; others: { runs: number; credits: number }; metered: number } {
  const meter = readMeter(f, ref, f.config.clay);
  const play = loadPlay(f, ref);
  const { spend } = play;
  const s = creditsSpent(meter, spend, f.config.maxCreditsPerPlay);
  const metered = new Set([...spend.countedRuns, ...[...meter.runs.values()].filter((r) => r.kind && costOf(r.cost) > 0).map((r) => r.runId)]).size;
  return { metered, total: round(s.total), assumed: round(s.assumed), runs: s.runs.length + s.unnamed, others: { runs: s.others.runs, credits: round(s.others.credits) } };
}

/** `8 of 500 credits`, plus `, 4 of them assumed for 1 run whose cost Clay hasn't shown` when any is. */
export function spentLine(f: Factory, ref: PlayRef): string {
  const s = spentCredits(f, ref);
  return `${s.total} of ${creditLimit(f, loadPlay(f, ref))} credits${s.assumed ? `, ${s.assumed} of them assumed for ${plural(s.runs, "run")} whose cost Clay hasn't shown` : ""}`;
}

/** What runs no test call of the play started have cost, which the limit leaves out; null when there are none. */
export function othersLine(f: Factory, ref: PlayRef): string | null {
  const { runs, credits } = spentCredits(f, ref).others;
  return runs ? `${credits} credits in ${plural(runs, "other run")} of this workflow that no test call of the play started` : null;
}

/** What Gate B and ops.md say a run costs. */
export function measuredLine(f: Factory, ref: PlayRef): string {
  const m = measuredCredits(f, ref);
  if (!m) return "not measured (no whole test run of this draft has completed)";
  const month = m.perMonth === null ? "no monthly figure, because the plan gives no volume" : `about ${m.perMonth} credits a month at the plan's ${plural(m.volume!, "run")} a month`;
  return `${m.total} credits (${m.data} data + ${m.action ?? "no"} action), the mean of ${plural(m.runs, "completed test run")}${m.highest > m.total ? `, the costliest ${m.highest}` : ""}; ${month}`;
}

/** The full cost block for a gate: what is known about a run's cost, and, for a deliverable that Verify tests, the one limit on what tests may spend. */
export function creditLines(f: Factory, ref: PlayRef, gate: "A" | "B"): string[] {
  const cap = creditLimit(f, loadPlay(f, ref));
  const signals = planSignals(planText(f, ref)).map((type) => signalLine(type, cap));
  const others = gate === "B" && othersLine(f, ref);
  if (gate === "B") return [`cost: measured credits per run: ${measuredLine(f, ref)}`, `spent in tests: ${spentLine(f, ref)}`, ...(others ? [`not counted: ${others}`] : []), ...signals];
  const plan = planEstimate(f, ref);
  const tested = pipelineFor(loadPlay(f, ref).deliverable).some((s) => s.id === "verify");
  return [
    ...(plan ? [`cost: ~${plan.perRun}/run · ${plan.perMonth}/month planned, a guess: nothing is refused on it`] : []),
    ...(tested ? [`test limit: ${cap} metered credits for the whole play, one row first. Clay may not report a run's cost until it ends, so tests can go over by one run (more if rows run together cost more than any run before them)`] : []),
    ...signals,
  ];
}

/** A cost cap a person set, as Spec writes it in contract.json: the whole statement is `cost:<credits>/run` or `cost:<credits>/month`. */
const COST_CAP = /^cost:\s*(\d+(?:\.\d+)?)\/(run|month)$/;

export function costCap(statement: string): { credits: number; per: "run" | "month" } | null {
  const m = COST_CAP.exec(statement.trim());
  return m ? { credits: Number(m[1]), per: m[2] as "run" | "month" } : null;
}

/** The play's cost-cap assertions. Gate B shows one that is exceeded; its verdict never stops the play or sends it to Build. */
export function costCaps(f: Factory, ref: PlayRef): { id: string; credits: number; per: "run" | "month" }[] {
  const path = join(playDir(f, ref), "contract.json");
  if (!existsSync(path)) return [];
  return readJson(path, Contract).assertions.flatMap((a) => {
    const cap = costCap(a.statement);
    return cap ? [{ id: a.id, ...cap }] : [];
  });
}

/** `verdicts` without those of cost-cap assertions. */
export function withoutCostCaps<T extends { id: string }>(f: Factory, ref: PlayRef, verdicts: readonly T[]): T[] {
  const caps = new Set(costCaps(f, ref).map((c) => c.id));
  return verdicts.filter((v) => !caps.has(v.id));
}

/** What the measured cost says about each cap a person set, for Gate B: one line per cap it is above. */
export function costCapWarnings(f: Factory, ref: PlayRef): string[] {
  const caps = costCaps(f, ref);
  const m = caps.length ? measuredCredits(f, ref) : null;
  if (!m) return [];
  return caps.flatMap((c) => {
    const measured = c.per === "run" ? m.total : m.perMonth;
    return measured !== null && measured > c.credits
      ? [`${c.id}: measured ${c.per === "run" ? "" : "about "}${measured} credits a ${c.per} (from ${plural(m.runs, "run")}), above the ${c.credits} a person set`]
      : [];
  });
}

/**
 * An audit with its findings about credits made suggestions: cost is measured and shown at Gate B, and never a reason to
 * stop or rebuild (ORCHID-740). A verdict that asked for changes only because of them becomes a pass.
 */
export function adviseOnCredits(audit: AuditRecord): { audit: AuditRecord; downgraded: string[] } {
  const over = (x: AuditRecord["findings"][number]) => x.area === "credits" && x.severity !== "suggestion";
  const downgraded = audit.findings.filter(over).map((x) => x.finding);
  if (!downgraded.length) return { audit, downgraded };
  const findings = audit.findings.map((x) => (over(x) ? { ...x, severity: "suggestion" as const } : x));
  return { audit: { verdict: findings.some((x) => x.severity !== "suggestion") ? audit.verdict : "pass", findings }, downgraded };
}
