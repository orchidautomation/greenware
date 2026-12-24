import { existsSync, readFileSync, statSync } from "node:fs";
import type { Factory } from "./factory.ts";
import { appendJsonl, nowIso, sha256 } from "./fsutil.ts";
import { edgesContent, nodeContent } from "./graph-diff.ts";
import { canonical } from "./integrity.ts";
import { ledgerPath } from "./ledger.ts";
import { loadPlay, type PlayRef, refString } from "./play.ts";

/**
 * What a play's Clay runs cost, as Clay metered them (ORCHID-740). Nothing here is a prediction: the one credit limit
 * (`maxCreditsPerPlay`) is checked against these figures, and a later test call is sized from them.
 *
 * It all comes from the client's ledger, which only clayx writes and no stage can read or edit:
 * - a spend call's `started` line says what it was about to start (`starts`), before Clay is called;
 * - its answer says which runs Clay named (`started`: run ids, null when Clay didn't say) and how many rows started
 *   nothing (`notStarted`);
 * - a `metered` line records a run's status and cost each time either changes, and when Clay created it.
 *
 * Whose a run is follows from that (`readMeter`): one Clay named belongs to the call it answered; one that could have
 * been started by a call that never named all of its runs counts as that call's; any other is a person's, or the
 * client's own automation's, and stays out of the limit.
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
  /** `test-data seed`: it may charge credits, but starts no run. */
  seed?: true;
}

/** How long Clay may take to list a run after the call that started it; `runs list` can miss one a few seconds old. */
export const UNLISTED_RUN_MS = 60_000;
/** How long after a run finished Clay may still correct its cost. */
export const SETTLE_MS = 60_000;
/** How long a run that stays `waiting`, with the same cost, holds the next call. */
export const WAITING_HOLD_MS = 600_000;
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
  /** Set when a guarded call started it, or may have. Without it the run is a person's, or the client's own automation's. */
  kind?: SpendKind;
  shape?: string | null;
  /** Clay's answer to that call named it. */
  named?: true;
  /** Clay didn't: it was found after a call that never named all of its runs, so it may be somebody else's. */
  found?: {
    /** The draft's shape when that call was made. */
    shape: string | null;
    /** The call can't have started this many runs with no known cost, so none is assumed for this one. */
    extra?: true;
  };
  /** When it was first seen, and the ledger line that was on. */
  seenAt: number;
  line: number;
  /** When Clay says it was created. */
  createdAt?: number;
  /** When its status or cost last changed, as far as was read. */
  changedAt: number;
  /** When it was first seen finished. */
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
  /** Clay's answer accounted for some of its rows. */
  answered: boolean;
  /** When a run it started must exist, and be in `runs list`, by. */
  until: number;
  /** Rows with no run so far. */
  missing: number;
  /** They may still appear, so nothing new starts. */
  holds: boolean;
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

/** Milliseconds since a ledger time. One over a minute ahead means the clock was set back since: any wait from it is over. */
export const since = (ts: number): number => (ts - Date.now() > 60_000 ? Infinity : Date.now() - ts);

interface MeterLine {
  phase?: string;
  callId?: unknown;
  play?: unknown;
  mode?: unknown;
  ts?: unknown;
  deadline?: unknown;
  args?: unknown;
  /** Up to v0.20.1: the rows' runs a test call named, on a line with no `started`. */
  testRuns?: { runId: string }[];
  starts?: SpendStart;
  started?: string[] | null;
  notStarted?: number;
  run?: { id: string; workflowId: string; status: string; cost: RunCost | null; createdAt?: string; final?: true; pauseRefused?: true };
}

const cache = new Map<string, { file: string; lines: MeterLine[] }>();
/** A file changed this recently may change again without its times showing it. */
const QUIET_MS = 2_000;

/**
 * The ledger's metering lines. The board asks for every play every second, so an unchanged file is parsed once. gw only
 * appends, but a person's edit, a git checkout or a restored backup replaces it, maybe at the same size and with its old
 * modification time. So the lines are kept only for a file that has been quiet for a moment, and only while it is the
 * same file with the same change time, which no tool can set.
 */
function meterLines(path: string): MeterLine[] {
  if (!existsSync(path)) return [];
  const { ino, size, mtimeMs, ctimeMs } = statSync(path);
  const file = [ino, size, mtimeMs, ctimeMs].join(" ");
  const quiet = Date.now() - Math.max(mtimeMs, ctimeMs) > QUIET_MS;
  const hit = cache.get(path);
  if (hit?.file === file) return hit.lines;
  const lines: MeterLine[] = [];
  for (const text of readFileSync(path, "utf8").split("\n")) {
    if (!text.includes('"starts":') && !text.includes('"started":') && !text.includes('"phase":"metered"') && !text.includes('"class":"spend"')) continue;
    try {
      const line: unknown = JSON.parse(text);
      if (line && typeof line === "object") lines.push(line as MeterLine);
    } catch {
      /* a line cut short by a killed process */
    }
  }
  if (quiet) cache.set(path, { file, lines });
  else cache.delete(path);
  return lines;
}

/** The calls that start runs. Up to v0.20.1 the ledger has them without `starts`. */
const STARTS_RUNS = /^(?:workflows (?:test-data run|runs test|nodes test) (\S+)|approvals approve )/;

type Call = Omit<UnlistedCall, "missing" | "holds"> & { line: number; ts: number; answeredAt?: number; old?: true };

/**
 * Whether a call that never named all of its runs may have started this one. It was first seen after the call (the runs
 * there were before it had just been listed), and Clay created it before every run of the call had to exist. A creation
 * time after the run was first seen means the two clocks disagree, so it settles nothing.
 */
function mayHaveStarted(c: Call, r: MeteredRun): boolean {
  if (c.workflowId !== r.workflowId || c.line > r.line) return false;
  if (r.createdAt === undefined || r.createdAt > r.seenAt) return true;
  // Nothing was listed right before a call from v0.20.1, so an older run can turn up after it.
  return r.createdAt <= c.until && (!c.old || r.createdAt >= c.ts - UNLISTED_RUN_MS);
}

export function readMeter(f: Factory, ref: PlayRef, mode: string): PlayMeter {
  const play = refString(ref);
  const runs = new Map<string, MeteredRun>();
  const calls = new Map<string, Call>();
  for (const [at, line] of meterLines(ledgerPath(f, ref.client)).entries()) {
    if (line.play !== play || line.mode !== mode) continue;
    const ts = Date.parse(String(line.ts));
    const call = typeof line.callId === "string" ? calls.get(line.callId) : undefined;
    if (line.phase === "started" && typeof line.callId === "string") {
      const old = line.starts ? null : STARTS_RUNS.exec(Array.isArray(line.args) ? line.args.join(" ") : "");
      if (!line.starts && !old) continue;
      calls.set(line.callId, {
        ...(line.starts ?? { workflowId: old?.[1] ?? "", runs: Infinity, kind: "part", shape: null }),
        ...(old ? { old: true as const } : {}),
        callId: line.callId, line: at, ts, ids: [], notStarted: 0, answered: false,
        // With no answer, the `clay` it started may still be working until the call's own deadline.
        until: Date.parse(String(line.deadline)) || ts + UNLISTED_RUN_MS,
      });
    } else if (line.phase === "metered" && line.run) {
      const { id, workflowId, status, cost, createdAt, final, pauseRefused } = line.run;
      const prior = runs.get(id);
      const same = prior?.status === status && canonical(prior.cost) === canonical(cost);
      runs.set(id, {
        seenAt: ts,
        line: at,
        ...prior,
        runId: id, workflowId, status, cost, final,
        createdAt: Date.parse(createdAt ?? "") || prior?.createdAt,
        changedAt: same ? prior.changedAt : ts,
        settledAt: SETTLED_RUN.includes(status) ? (prior?.settledAt ?? ts) : undefined,
        ...(pauseRefused ? { pauseRefused } : {}),
      });
    } else if (call && (line.started !== undefined || call.old)) {
      const ids = line.started ?? line.testRuns?.map((r) => r.runId) ?? [];
      call.answeredAt = ts;
      call.until = ts + UNLISTED_RUN_MS;
      call.notStarted = line.notStarted ?? 0;
      call.answered = Array.isArray(line.started);
      if (call.old && ids.length) call.runs = ids.length;
      for (const id of ids) {
        const prior = runs.get(id);
        call.ids.push(id);
        const by = prior?.kind ? {} : { kind: call.kind, shape: call.shape };
        runs.set(id, { status: "started", cost: null, seenAt: ts, changedAt: ts, line: at, ...prior, ...by, named: true, runId: id, workflowId: call.workflowId });
      }
    }
  }
  // v0.20.1 kept what a finished run cost only in the play's state.
  const old = [...calls.values()].filter((c) => c.old).flatMap((c) => c.ids).filter((id) => runs.get(id)?.status === "started");
  if (old.length) for (const id of loadPlay(f, ref).spend.countedRuns) if (old.includes(id)) runs.delete(id);

  const unlisted: UnlistedCall[] = [];
  const unnamed = [...calls.values()].filter((c) => c.runs > c.ids.length + c.notStarted).reverse();
  const found = new Map<Call, MeteredRun[]>(unnamed.map((c) => [c, []]));
  for (const run of runs.values()) {
    // Every such run counts, not just as many as the call has rows: which of them are its own can't be told.
    const call = run.kind ? undefined : unnamed.find((c) => !c.seed && mayHaveStarted(c, run));
    if (!call) continue;
    Object.assign(run, { kind: "part", shape: null, found: { shape: call.shape } } satisfies Partial<MeteredRun>);
    found.get(call)!.push(run);
  }
  for (const [call, its] of found) {
    const owed = call.runs - call.ids.length - call.notStarted;
    for (const run of its.filter(unknownCost).slice(Math.min(owed, its.length))) run.found!.extra = true;
    if (call.old) continue;
    const from = call.answeredAt ?? call.ts;
    const holds = !call.seed && since(from) < call.until - from;
    // Past `until`, Clay lists every run it started. An answer that accounted for only some of its rows still owes the
    // rest; a call with no answer or only an upper bound owes one, so that repeating it has a limit.
    const rows = holds || (call.answered && !call.atMost) ? call.runs : 1;
    const missing = rows - call.ids.length - call.notStarted - its.length;
    if (missing > 0) unlisted.push({ ...call, missing, holds });
  }
  return { runs, unlisted: unlisted.reverse() };
}

/** What a reading of a run says. `cost` null: Clay gave no usable figure. */
export type RunReading = Pick<MeteredRun, "runId" | "workflowId" | "status" | "cost" | "createdAt" | "final" | "pauseRefused">;

/** Appends what was read of a run, when it differs from what the ledger has. */
export function recordRun(f: Factory, ref: PlayRef, mode: string, run: RunReading): void {
  const prior = readMeter(f, ref, mode).runs.get(run.runId);
  const same = prior && prior.status === run.status && canonical(prior.cost) === canonical(run.cost) && !!prior.final === !!run.final && (run.createdAt === undefined || run.createdAt === prior.createdAt);
  if (same && !run.pauseRefused) return;
  appendJsonl(ledgerPath(f, ref.client), {
    phase: "metered",
    ts: nowIso(),
    play: refString(ref),
    mode,
    args: [],
    run: {
      id: run.runId, workflowId: run.workflowId, status: run.status, cost: run.cost,
      ...(run.createdAt ? { createdAt: new Date(run.createdAt).toISOString() } : {}), ...(run.final ? { final: true } : {}), ...(run.pauseRefused ? { pauseRefused: true } : {}),
    },
  });
}

/** Still going, or just started: it can spend more by itself. */
export const unfinished = (r: MeteredRun): boolean => !STOPPED_RUN.includes(r.status);

/** `waiting` on something for so long, with nothing changed, that it may never go on: a person's step, or a long delay. */
const stalled = (r: MeteredRun): boolean => r.status === "waiting" && since(r.changedAt) >= WAITING_HOLD_MS;

/** A run a guarded call started, or may have, whose cost the next call waits for. */
export const holdsNext = (r: MeteredRun): boolean => r.kind !== undefined && unfinished(r) && !stalled(r);

/**
 * Whether a guarded call's run has a cost that isn't known: it stopped with no usable figure, is paused, gone or stalled,
 * or finished at 0 credits too recently for that to be final. Nobody else's run is ever assumed to cost anything.
 */
export function unknownCost(r: MeteredRun): boolean {
  if (r.kind === undefined || r.found?.extra) return false;
  if (unfinished(r)) return stalled(r);
  return r.cost === null || !SETTLED_RUN.includes(r.status) || (costOf(r.cost) === 0 && !r.final);
}

const measured = (r: MeteredRun): boolean => r.kind !== undefined && SETTLED_RUN.includes(r.status) && r.cost !== null && !unknownCost(r);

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
  /** The part of `total` from runs Clay never named, which may be a person's. */
  found: { credits: number; runs: MeteredRun[] };
  /** Runs no guarded call can have started, and what Clay says they cost. Not in `total`. */
  others: { credits: number; runs: number };
}

/**
 * Everything the play has spent: what is settled in its state, what its other runs have used so far, and an assumed cost
 * for each run whose cost isn't known and each row whose run Clay never named. The state holds every finished run of the
 * play's workflows, so the ones that turned out to be somebody else's are taken out again.
 */
export function creditsSpent(meter: PlayMeter, spend: { actualCredits: number; countedRuns: string[] }, cap: number): PlaySpend {
  const counted = new Set(spend.countedRuns);
  const all = [...meter.runs.values()];
  const others = all.filter((r) => !r.kind);
  const sum = (list: MeteredRun[]) => list.reduce((n, r) => n + costOf(r.cost), 0);
  const open = all.filter((r) => r.kind && !counted.has(r.runId));
  const reported = spend.actualCredits - sum(others.filter((r) => counted.has(r.runId))) + sum(open);
  const extra = (r: MeteredRun) => assumedCost(meter, r, cap) - costOf(r.cost);
  const runs = open.filter(unknownCost);
  const late = meter.unlisted.filter((c) => !c.holds);
  const assumed = runs.reduce((n, r) => n + extra(r), 0) + late.reduce((n, c) => n + c.missing * assumedCost(meter, { ...c, cost: null }, cap), 0);
  const found = all.filter((r) => r.found);
  return {
    total: reported + assumed, assumed, runs, unnamed: late.reduce((n, c) => n + c.missing, 0),
    found: { runs: found, credits: sum(found) + runs.filter((r) => r.found).reduce((n, r) => n + extra(r), 0) },
    others: { runs: others.length, credits: sum(others) },
  };
}

/** Rows one call may start for each finished run of the draft: a first row that took a cheap branch says little about a hundred. */
export const RUNS_PER_FINISHED = 10;

/**
 * How many whole runs of this draft the next call may start with `room` credits left. One until a run of the same shape
 * has completed at a known cost; then what the costliest run of it says, and never more than RUNS_PER_FINISHED for each
 * completed one. A run Clay never named is no measurement, but one that cost more than any of them raises that figure.
 * A run that cost under one credit is sized as one credit.
 */
export function runsThatFit(meter: PlayMeter, shape: string | null, room: number): { fit: number; highest: number | null; completed: number } {
  const all = shape === null ? [] : [...meter.runs.values()];
  const same = all.filter((r) => r.kind === "full" && r.shape === shape);
  const completed = same.filter((r) => r.status === "completed" && !unknownCost(r)).length;
  if (!completed) return { fit: 1, highest: null, completed };
  // What an unfinished or paused run has already cost is a floor, so it can only raise the figure.
  const highest = Math.max(...same.concat(all.filter((r) => r.found?.shape === shape)).map((r) => costOf(r.cost)));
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
