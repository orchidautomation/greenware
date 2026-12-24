import { existsSync, readFileSync, statSync } from "node:fs";
import type { Factory } from "./factory.ts";
import { appendJsonl, nowIso, sha256 } from "./fsutil.ts";
import { edgesContent, nodeContent } from "./graph-diff.ts";
import { canonical } from "./integrity.ts";
import { ledgerPath } from "./ledger.ts";
import { type PlayRef, refString } from "./play.ts";

/**
 * What a play's Clay runs cost, as Clay metered them (ORCHID-740). Nothing here is a prediction: the one credit limit
 * (`maxCreditsPerPlay`) is checked against these figures, and a later test call is sized from them.
 *
 * It all comes from the client's ledger, which only clayx writes and no stage can read or edit:
 * - a spend call's `started` line says what it was about to start (`starts`), before Clay is called;
 * - its answer says which runs Clay named (`started`: run ids, null when Clay didn't say) and how many rows started
 *   nothing (`notStarted`);
 * - a `metered` line records a run's status and cost each time either changes.
 *
 * A run whose cost Clay hasn't settled counts as an assumed cost (`assumedCost`), so spend always has a limit and a
 * play never waits on a figure that may never come. An assumed cost is never used to size a call.
 */

/** "full": whole runs of the draft, which later calls are sized from. "part": anything else, billed but never a measurement. */
export type SpendKind = "full" | "part";

export interface SpendStart {
  workflowId: string;
  /** How many runs the call was to start, one per row. */
  runs: number;
  /** `runs` is only the most it may start (`--limit`), so fewer is a whole answer too. */
  atMost?: true;
  kind: SpendKind;
  /** The draft's cost shape when the call was made (costShape); null when it couldn't be read. */
  shape: string | null;
}

/** How long Clay may take to list a run after the call that started it; `runs list` can miss one a few seconds old. */
export const UNLISTED_RUN_MS = 60_000;
/** How long after a run finished Clay may still correct its cost. */
export const SETTLE_MS = 60_000;
/** Statuses that spend nothing more. */
export const SETTLED_RUN: readonly string[] = ["completed", "failed", "cancelled"];
/** Our own status for a run Clay no longer has: its workflow was deleted, or the run archived. */
export const GONE = "gone";
/** Not going on by itself. A paused run could be resumed, but only a person or a new spend call does that. */
export const STOPPED_RUN: readonly string[] = [...SETTLED_RUN, "paused", GONE];

export interface RunCost {
  data: number;
  /** null: Clay bills this plan no action credits. */
  action: number | null;
}

export interface MeteredRun {
  runId: string;
  workflowId: string;
  status: string;
  /** The latest figure Clay gave; null when it never gave a usable one, which is unknown and never zero. */
  cost: RunCost | null;
  /** Set when a guarded call started it. Without it the run is a person's, or the client's own automation's. */
  kind?: SpendKind;
  shape?: string | null;
  /** Clay's answer to that call named it. Unset on a run only found later, which may be somebody else's. */
  named?: true;
  /** When it was first seen, and when it was first seen finished. */
  seenAt: number;
  settledAt?: number;
  /** Clay's figure was read again SETTLE_MS after the run finished: it stands. */
  final?: true;
  /** Clay refused to pause it. */
  pauseRefused?: true;
}

/** A spend call that Clay hasn't named every run of (killed, timed out, a partial answer, or a command that returns no run ids). */
export interface UnlistedCall extends SpendStart {
  callId: string;
  ids: string[];
  /** Rows that started nothing: Clay refused them. */
  notStarted: number;
  /** Clay's answer named some of its runs. */
  answered: boolean;
  /** When a run it started must be in `runs list` by. */
  until: number;
  /** Rows with no run so far. */
  missing: number;
}

export interface PlayMeter {
  runs: Map<string, MeteredRun>;
  unlisted: UnlistedCall[];
}

export const costOf = (c: RunCost | null): number => (c ? c.data + (c.action ?? 0) : 0);

/**
 * The credits in a run as Clay returned it, or null when a figure is missing, negative or not a number. While a run is
 * going, its repeat, map and reduce nodes report their own `creditsUsed`; when those add up to more than the run's
 * total says so far, they count. A finished run's cost is always its total.
 */
export function runCost(run: { status?: unknown; dataCreditsUsed?: unknown; actionCreditsUsed?: unknown; nodes?: unknown }): RunCost | null {
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const { dataCreditsUsed: data, actionCreditsUsed: action } = run;
  if (!valid(data) || !(action === null || valid(action))) return null;
  if (SETTLED_RUN.includes(String(run.status)) || !Array.isArray(run.nodes)) return { data, action };
  const byNode = run.nodes.reduce<number>((sum, n) => {
    const used = (n as { mapReduce?: { creditsUsed?: unknown } } | null)?.mapReduce?.creditsUsed;
    return valid(used) ? sum + used : sum;
  }, 0);
  return { data: Math.max(data, byNode - (action ?? 0)), action };
}

/** What can change on any node or trigger without changing what a run costs. */
const NO_COST = new Set(["name", "description", "position"]);
/** Trigger fields Clay recomputes or rotates (the ones src/core/freeze.ts ignores). */
const TRIGGER_VOLATILE = new Set(["updatedAt", "createdAt", "lastRunAt", "lastTriggeredAt", "webhookUrl", "outputSchema"]);

/**
 * What a run of this draft costs depends on: every node's settings, prompts and code included, the wiring, the triggers'
 * settings, and what a failed node does. Two drafts with the same shape share their measurements; any other change makes
 * the next test call one row again. Only names, descriptions and positions never count. `triggers` and `workflow` are
 * the `triggers get` and `workflows get` answers.
 */
export function costShape(graph: unknown, workflowId: string, triggers: readonly unknown[], workflow: unknown): string | null {
  const g = graph as { summary?: { workflowId?: unknown; edges?: unknown }; nodes?: unknown } | undefined;
  const objects = (list: unknown): list is Record<string, unknown>[] => Array.isArray(list) && list.every((n) => n && typeof n === "object" && !Array.isArray(n));
  if (g?.summary?.workflowId !== workflowId || !objects(g.nodes) || !objects(triggers) || !objects([workflow])) return null;
  const without = (body: Record<string, unknown>, ...skip: ReadonlySet<string>[]) => canonical(Object.fromEntries(Object.entries(body).filter(([k]) => !skip.some((s) => s.has(k)))));
  return sha256([
    ...g.nodes.map((n) => without(nodeContent(n), NO_COST)).sort(),
    ...triggers.map((x) => without(x, NO_COST, TRIGGER_VOLATILE)).sort(),
    canonical(edgesContent(g.summary.edges) ?? null),
    canonical((workflow as { onNodeFailure?: unknown }).onNodeFailure ?? null),
  ]);
}

interface MeterLine {
  phase?: string;
  callId?: unknown;
  play?: unknown;
  mode?: unknown;
  ts?: unknown;
  deadline?: unknown;
  starts?: SpendStart;
  started?: string[] | null;
  notStarted?: number;
  run?: { id: string; workflowId: string; status: string; cost: RunCost | null; callId?: string; final?: true; pauseRefused?: true };
}

const cache = new Map<string, { size: number; mtimeMs: number; lines: MeterLine[] }>();

/** The ledger's metering lines. The board asks for every play every second, so an unchanged file is parsed once. */
function meterLines(path: string): MeterLine[] {
  if (!existsSync(path)) return [];
  const { size, mtimeMs } = statSync(path);
  const hit = cache.get(path);
  if (hit?.size === size && hit.mtimeMs === mtimeMs) return hit.lines;
  const lines: MeterLine[] = [];
  for (const text of readFileSync(path, "utf8").split("\n")) {
    if (!text.includes('"starts":') && !text.includes('"started":') && !text.includes('"phase":"metered"')) continue;
    try {
      const line: unknown = JSON.parse(text);
      if (line && typeof line === "object") lines.push(line as MeterLine);
    } catch {
      /* a line cut short by a killed process */
    }
  }
  cache.set(path, { size, mtimeMs, lines });
  return lines;
}

export function readMeter(f: Factory, ref: PlayRef, mode: string): PlayMeter {
  const play = refString(ref);
  const runs = new Map<string, MeteredRun>();
  const calls = new Map<string, Omit<UnlistedCall, "missing">>();
  for (const line of meterLines(ledgerPath(f, ref.client))) {
    if (line.play !== play || line.mode !== mode) continue;
    const ts = Date.parse(String(line.ts));
    if (line.phase === "started" && line.starts && typeof line.callId === "string") {
      // With no answer, the `clay` it started may still be working until the call's own deadline.
      calls.set(line.callId, { ...line.starts, callId: line.callId, ids: [], notStarted: 0, answered: false, until: Date.parse(String(line.deadline)) || ts + UNLISTED_RUN_MS });
    } else if (line.phase === "metered" && line.run) {
      const { id, workflowId, status, cost, callId, final, pauseRefused } = line.run;
      const prior = runs.get(id);
      const call = callId ? calls.get(callId) : undefined;
      runs.set(id, {
        seenAt: ts,
        ...prior,
        // Matched to a call that lost its answer: it may be anyone's, so it is billed and is no measurement.
        ...(call && !prior?.kind ? { kind: "part" as const, shape: null } : {}),
        runId: id, workflowId, status, cost, final,
        settledAt: SETTLED_RUN.includes(status) ? (prior?.settledAt ?? ts) : undefined,
        ...(pauseRefused ? { pauseRefused } : {}),
      });
      call?.ids.push(id);
    } else if (line.started !== undefined && typeof line.callId === "string") {
      const call = calls.get(line.callId);
      if (!call) continue;
      call.until = ts + UNLISTED_RUN_MS;
      call.notStarted = line.notStarted ?? 0;
      call.answered = !!line.started?.length;
      for (const id of line.started ?? []) {
        const prior = runs.get(id);
        call.ids.push(id);
        runs.set(id, { status: "started", cost: null, seenAt: ts, kind: call.kind, shape: call.shape, ...prior, ...(prior?.kind ? {} : { kind: call.kind, shape: call.shape }), named: true, runId: id, workflowId: call.workflowId });
      }
    }
  }
  const unlisted = [...calls.values()].map((c) => {
    // Past `until`, Clay lists every run it started. An answer that named only some of its rows' runs still owes the rest;
    // a call with no answer or only an upper bound owes one, so that repeating it has a limit.
    const rows = Date.now() < c.until || (c.answered && !c.atMost) ? c.runs : 1;
    return { ...c, missing: rows - c.ids.length - c.notStarted };
  });
  return { runs, unlisted: unlisted.filter((c) => c.missing > 0) };
}

/** What a reading of a run says. `cost` null: Clay gave no usable figure. */
export type RunReading = Pick<MeteredRun, "runId" | "workflowId" | "status" | "cost" | "final" | "pauseRefused">;

/** Appends what was read of a run, when it differs from what the ledger has. `callId`: the call it is attributed to. */
export function recordRun(f: Factory, ref: PlayRef, mode: string, run: RunReading, callId?: string): void {
  const prior = readMeter(f, ref, mode).runs.get(run.runId);
  const same = prior && prior.status === run.status && canonical(prior.cost) === canonical(run.cost) && !!prior.final === !!run.final;
  if (same && !callId && !run.pauseRefused) return;
  appendJsonl(ledgerPath(f, ref.client), {
    phase: "metered",
    ts: nowIso(),
    play: refString(ref),
    mode,
    args: [],
    run: {
      id: run.runId, workflowId: run.workflowId, status: run.status, cost: run.cost,
      ...(callId ? { callId } : {}), ...(run.final ? { final: true } : {}), ...(run.pauseRefused ? { pauseRefused: true } : {}),
    },
  });
}

/** Still going, or just started: it can spend more by itself. */
export const unfinished = (r: MeteredRun): boolean => !STOPPED_RUN.includes(r.status);

/**
 * Whether a run's cost isn't known: it stopped with no usable figure, or a guarded call started it and it is paused, gone,
 * or finished at 0 credits too recently for that to be final. A run nobody here started counts at what Clay reports.
 */
export function unknownCost(r: MeteredRun): boolean {
  if (unfinished(r)) return false;
  return r.cost === null || (r.kind !== undefined && (!SETTLED_RUN.includes(r.status) || (costOf(r.cost) === 0 && !r.final)));
}

const measured = (r: MeteredRun): boolean => SETTLED_RUN.includes(r.status) && !unknownCost(r);

/**
 * What a run with no known cost counts as: the costliest measured run of the play, or a tenth of the limit while no run
 * of its own kind and draft is measured (so at most ten such runs), and never less than Clay already reports for it.
 */
function assumedCost(meter: PlayMeter, run: Pick<MeteredRun, "kind" | "shape" | "cost">, cap: number): number {
  const known = [...meter.runs.values()].filter(measured);
  const alike = known.some((r) => r.kind === run.kind && r.shape === run.shape);
  return Math.max(costOf(run.cost), ...known.map((r) => costOf(r.cost)), alike ? 0 : cap / 10);
}

export interface PlaySpend {
  /** Everything that counts against the limit, `assumed` included. */
  total: number;
  /** The part of `total` Clay hasn't reported. */
  assumed: number;
  /** The runs it is assumed for, and how many more rows whose runs Clay never named. */
  runs: MeteredRun[];
  unnamed: number;
}

/**
 * Everything the play has spent: what is settled in its state, what other runs have used so far, and an assumed cost for
 * each run whose cost isn't known and each row whose run Clay never named.
 */
export function creditsSpent(meter: PlayMeter, spend: { actualCredits: number; countedRuns: string[] }, cap: number): PlaySpend {
  const counted = new Set(spend.countedRuns);
  const open = [...meter.runs.values()].filter((r) => !counted.has(r.runId));
  const reported = open.reduce((sum, r) => sum + costOf(r.cost), spend.actualCredits);
  const runs = open.filter(unknownCost);
  const late = meter.unlisted.filter((c) => Date.now() >= c.until);
  const assumed = runs.reduce((sum, r) => sum + assumedCost(meter, r, cap) - costOf(r.cost), 0) +
    late.reduce((sum, c) => sum + c.missing * assumedCost(meter, { ...c, cost: null }, cap), 0);
  return { total: reported + assumed, assumed, runs, unnamed: late.reduce((n, c) => n + c.missing, 0) };
}

/** Rows one call may start for each finished run of the draft: a first row that took a cheap branch says little about a hundred. */
export const RUNS_PER_FINISHED = 10;

/**
 * How many whole runs of this draft the next call may start with `room` credits left. One until a run of the same shape
 * has completed at a known cost; then what the costliest run of it says, and never more than RUNS_PER_FINISHED for each
 * completed one. A run that cost under one credit is sized as one credit.
 */
export function runsThatFit(meter: PlayMeter, shape: string | null, room: number): { fit: number; highest: number | null; completed: number } {
  const same = shape === null ? [] : [...meter.runs.values()].filter((r) => r.kind === "full" && r.shape === shape);
  const completed = same.filter((r) => r.status === "completed" && !unknownCost(r)).length;
  if (!completed) return { fit: 1, highest: null, completed };
  // What an unfinished or paused run has already cost is a floor, so it can only raise the figure.
  const highest = Math.max(...same.map((r) => costOf(r.cost)));
  return { fit: Math.min(Math.floor(room / Math.max(1, highest)), completed * RUNS_PER_FINISHED), highest, completed };
}

export interface MeasuredCredits {
  /** Completed whole runs of the latest draft that ran. Every figure below is their mean, except `highest`. */
  runs: number;
  data: number;
  action: number | null;
  total: number;
  highest: number;
}

/** What a whole run of the draft measured, or null when none has completed. */
export function measuredRuns(meter: PlayMeter): MeasuredCredits | null {
  const done = [...meter.runs.values()].filter((r): r is MeteredRun & { cost: RunCost } => r.kind === "full" && r.status === "completed" && !unknownCost(r));
  const shape = done.at(-1)?.shape;
  const same = done.filter((r) => r.shape === shape);
  if (!same.length) return null;
  const mean = (of: (c: RunCost) => number) => Math.round((same.reduce((sum, r) => sum + of(r.cost), 0) / same.length) * 10) / 10;
  return {
    runs: same.length,
    data: mean((c) => c.data),
    action: same.every((r) => r.cost.action === null) ? null : mean((c) => c.action ?? 0),
    total: mean(costOf),
    highest: Math.round(Math.max(...same.map((r) => costOf(r.cost))) * 10) / 10,
  };
}
