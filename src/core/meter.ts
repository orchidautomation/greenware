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
 * - its answer says which runs Clay named (`started`: run ids, [] when nothing started, null when Clay didn't say);
 * - a `metered` line records a run's status and cost each time either changes.
 */

/** "full": whole runs of the draft, which later calls are sized from. "part": one node, a downstream path or a resumed run. */
export type SpendKind = "full" | "part";

export interface SpendStart {
  workflowId: string;
  runs: number;
  kind: SpendKind;
  /** The draft's cost shape when the call was made (costShape); null when it couldn't be read. */
  shape: string | null;
}

/** How long Clay may take to list a run after the call that started it; `runs list` can miss one a few seconds old. */
export const UNLISTED_RUN_MS = 60_000;
/** Statuses that spend nothing more. A paused run could be resumed, but only a person or a new spend call does that. */
export const SETTLED_RUN: readonly string[] = ["completed", "failed", "cancelled"];
export const STOPPED_RUN: readonly string[] = [...SETTLED_RUN, "paused"];

export interface RunCost {
  data: number;
  /** null: Clay bills this plan no action credits. */
  action: number | null;
}

export interface MeteredRun {
  runId: string;
  workflowId: string;
  status: string;
  /** null: Clay's answer had no usable cost, which is unknown and never zero. */
  cost: RunCost | null;
  kind?: SpendKind;
  shape?: string | null;
}

/** A spend call whose runs Clay never named (killed, timed out, or a command that returns no run ids). */
export interface UnlistedCall extends SpendStart {
  callId: string;
  /** When Clay last could have started them. */
  since: number;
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

/** Node types that run their downstream nodes once per item, so code and prompts can change how much a run does. */
const FANS_OUT = new Set(["repeat", "map", "fork"]);
/** What can change on any node without changing what a run costs. */
const NO_COST = new Set(["name", "description", "position"]);
/** Text that can't change what a run costs either, on a graph with no fan-out. */
const TEXT = new Set(["agentPrompt", "code"]);

/**
 * What a run of this draft costs depends on: every node's settings and the wiring. Two drafts with the same shape share
 * their measurements; any other change makes the next test call one row again. Names, descriptions and positions never
 * count, and on a graph with no repeat, map or fork node neither does prompt or code text (a copy fix stays measured).
 */
export function costShape(graph: unknown, workflowId: string): string | null {
  const g = graph as { summary?: { workflowId?: unknown; edges?: unknown }; nodes?: unknown } | undefined;
  if (g?.summary?.workflowId !== workflowId || !Array.isArray(g.nodes) || !g.nodes.every((n) => n && typeof n === "object" && !Array.isArray(n))) return null;
  const nodes = g.nodes as Record<string, unknown>[];
  const fansOut = nodes.some((n) => typeof n.nodeType !== "string" || FANS_OUT.has(n.nodeType));
  const parts = nodes.map((n) => canonical(Object.fromEntries(Object.entries(nodeContent(n)).filter(([k]) => !NO_COST.has(k) && (fansOut || !TEXT.has(k))))));
  return sha256([...parts.sort(), canonical(edgesContent(g.summary.edges) ?? null)]);
}

interface MeterLine {
  phase?: string;
  callId?: unknown;
  play?: unknown;
  mode?: unknown;
  ts?: unknown;
  starts?: SpendStart;
  started?: string[] | null;
  run?: { id: string; workflowId: string; status: string; cost: RunCost | null; callId?: string };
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
  const calls = new Map<string, UnlistedCall & { ids?: string[] }>();
  for (const line of meterLines(ledgerPath(f, ref.client))) {
    if (line.play !== play || line.mode !== mode) continue;
    if (line.phase === "started" && line.starts && typeof line.callId === "string") {
      calls.set(line.callId, { ...line.starts, callId: line.callId, since: Date.parse(String(line.ts)) });
    } else if (line.phase === "metered" && line.run) {
      const { id, workflowId, status, cost, callId } = line.run;
      const call = callId ? calls.get(callId) : [...calls.values()].find((c) => c.ids?.includes(id));
      const prior = runs.get(id);
      runs.set(id, { runId: id, workflowId, status, cost, kind: call?.kind ?? prior?.kind, shape: call ? call.shape : prior?.shape });
      if (callId && call && !call.ids?.includes(id)) call.ids = [...(call.ids ?? []), id];
    } else if (line.started !== undefined && typeof line.callId === "string") {
      const call = calls.get(line.callId);
      if (!call) continue;
      if (line.started) {
        call.ids = [...(call.ids ?? []), ...line.started];
        call.runs = 0; // Clay named them all.
      } else call.since = Date.parse(String(line.ts));
    }
  }
  return { runs, unlisted: [...calls.values()].filter((c) => (c.ids?.length ?? 0) < c.runs) };
}

/** Appends a run's status and cost, when either differs from what the ledger has. `callId`: the call it is attributed to. */
export function recordRun(f: Factory, ref: PlayRef, mode: string, run: Pick<MeteredRun, "runId" | "workflowId" | "status" | "cost">, callId?: string): void {
  const prior = readMeter(f, ref, mode).runs.get(run.runId);
  if (prior && prior.status === run.status && canonical(prior.cost) === canonical(run.cost) && (!callId || prior.kind)) return;
  appendJsonl(ledgerPath(f, ref.client), {
    phase: "metered",
    ts: nowIso(),
    play: refString(ref),
    mode,
    args: [],
    run: { id: run.runId, workflowId: run.workflowId, status: run.status, cost: run.cost, ...(callId ? { callId } : {}) },
  });
}

/** Everything the play has spent: what is settled in its state, plus what paused and unfinished runs have used so far. */
export function creditsSpent(meter: PlayMeter, spend: { actualCredits: number; countedRuns: string[] }): number {
  const counted = new Set(spend.countedRuns);
  return [...meter.runs.values()].reduce((sum, r) => (counted.has(r.runId) ? sum : sum + costOf(r.cost)), spend.actualCredits);
}

/** Rows one call may start for each finished run of the draft: a first row that took a cheap branch says little about a hundred. */
export const RUNS_PER_FINISHED = 10;

/**
 * How many whole runs of this draft the next call may start with `room` credits left. One until a run of the same shape
 * has completed; then what the costliest measured run of it says, and never more than RUNS_PER_FINISHED for each
 * completed one. A run that cost under one credit is sized as one credit.
 */
export function runsThatFit(meter: PlayMeter, shape: string | null, room: number): { fit: number; highest: number | null; completed: number } {
  const same = shape === null ? [] : [...meter.runs.values()].filter((r) => r.kind === "full" && r.shape === shape && r.cost);
  const completed = same.filter((r) => r.status === "completed").length;
  if (!completed) return { fit: 1, highest: null, completed };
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
  const done = [...meter.runs.values()].filter((r): r is MeteredRun & { cost: RunCost } => r.kind === "full" && r.status === "completed" && r.cost !== null);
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
