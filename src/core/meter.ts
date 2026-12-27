import { existsSync, readFileSync, statSync } from "node:fs";
import type { Factory } from "./factory.ts";
import { appendJsonl, requireReadable, sha256 } from "./fsutil.ts";
import { edgesContent, nodeContent } from "./graph-diff.ts";
import { canonical } from "./integrity.ts";
import { type HeldData, type JudgedStep, type LeavingStep, ledgerPath } from "./ledger.ts";
import { loadPlay, type PlayRef, refString } from "./play.ts";
import { keepSpent, wholeLines } from "./spent-record.ts";
import type { PlayState } from "./schemas.ts";

/**
 * What a play's Clay runs cost, as Clay metered them (ORCHID-740). Nothing here is a prediction: the one credit limit
 * (`maxCreditsPerPlay`) is checked against these figures, and a later test call is sized from them.
 *
 * It all comes from the client's ledger, which only clayx writes and no stage can read or edit:
 * - a spend call's `started` line says what it was about to start (`starts`), before Clay is called;
 * - its answer says which runs Clay named (`started`: run ids, null when Clay didn't say) and how many rows started
 *   nothing (`notStarted`);
 * - a `metered` line records a run's status and cost each time either changes, or what a page of `runs list` added.
 *
 * Several `gw` processes read runs at once, so nothing here is read, changed and written back: each appends only what it
 * learned, and every total is summed anew.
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
  kind: SpendKind;
  /** The draft's cost shape when the call was made (costShape); null when it couldn't be read. */
  shape: string | null;
  /** `test-data seed`: it may charge credits, but starts no run. */
  seed?: true;
  /** The steps a test could run that may leave Clay (made-guard.ts, stepsThatLeave). */
  leaves?: LeavingStep[];
  /** What the test guard found of the draft's steps (test-guard.ts). */
  judged?: JudgedStep[];
  /** On the approval of a held test: what it runs on. */
  held?: HeldData;
}

/** How long Clay may take to list a run after the call that started it; `runs list` can miss one a few seconds old. */
export const UNLISTED_RUN_MS = 60_000;
/** How long after a run finished Clay may still correct its cost. */
export const SETTLE_MS = 60_000;
/** How far apart Clay may date runs made in the other order: one dated this much before the newest run listed ahead of a call can still be its. */
export const CREATED_SLACK_MS = 60_000;
/** Each `runs list` goes back this far past the newest run seen, for one Clay listed late. */
export const RELIST_MS = 600_000;
/** How long a run that stays `waiting`, with the same cost, holds the next call. */
export const WAITING_HOLD_MS = 600_000;
/** Every status a run can have, by Clay's own error for `runs list --status`. */
export const RUN_STATUSES: readonly string[] = ["pending", "running", "paused", "waiting", "completed", "failed", "cancelled"];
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
  /** The draft's when that call was made; null when it couldn't be read, or the call ran only part of it. */
  shape?: string | null;
  /** Clay never named it: it was found after this call, which didn't say what all of its rows started. It may be somebody else's. */
  found?: string;
  /** That call can't have started this many runs with no known cost, so none is assumed for this one. */
  extra?: true;
  /** When it was first seen, the ledger line that was on, and when Clay says it was created. */
  seenAt: number;
  line: number;
  createdAt?: number;
  /** When its status or cost last changed, as far as was read. */
  changedAt: number;
  /** When it was first seen finished. */
  settledAt?: number;
  /** Clay's figure was read again SETTLE_MS after the run finished: it stands. */
  final?: true;
  /** It finished since `cost` was read, so that may be only a part. */
  stale?: true;
  /** When Clay was asked for what is known of it, and when the answer was written down. */
  read?: { from: number; to: number };
  /** Clay refused to pause it. */
  pauseRefused?: true;
}

/** A spend call that Clay hasn't named every run of (killed, timed out, a partial answer, or a command that returns no run ids). */
export interface UnlistedCall extends SpendStart {
  /** The call's own id in the ledger. */
  id?: string;
  ids: string[];
  /** Rows that started nothing: Clay refused them. */
  notStarted: number;
  /** Clay's answer accounted for some of its rows. */
  answered: boolean;
  /** When a run it started must be in `runs list` by. */
  until: number;
  missing: number;
  /** Its runs may still appear, so nothing new starts, whatever else is listed. */
  holds: boolean;
}

/** A workflow's runs are listed up to `through`. A list cut short goes on from `cursor`; `newest` is the newest run on it. */
export interface RunsListed { workflowId: string; through?: number; cursor?: string; newest?: number }

export interface PlayMeter {
  runs: Map<string, MeteredRun>;
  unlisted: UnlistedCall[];
  listed: Map<string, RunsListed>;
  /** Workflows a call may have started runs in. */
  called: Set<string>;
  /** Credits `test-data seed` calls charged. */
  charged?: number;
  /** Build's own test calls, in order: the run Clay named for each, or `lost` when it may have run and named none. */
  buildTests?: { ts: number; runId?: string; lost?: true }[];
}

/** The most the play's tests may cost: the factory's limit, and what a person added to this play with `gw test-more --credits`. */
export const creditLimit = (f: Factory, play: Pick<PlayState, "testCredits">): number =>
  f.config.maxCreditsPerPlay + (play.testCredits ?? []).reduce((n, x) => n + x.credits, 0);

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

export interface MeterLine {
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
  buildTest?: true;
  exitCode?: number;
  /** What a seed charged. */
  charged?: number;
  /** What was read of runs, how long before `ts` Clay was asked, and how far their workflow's list has come. */
  runs?: (Omit<RunReading, "runId"> & { id: string })[];
  took?: number;
  listed?: RunsListed;
  /** A person's answer about a call that never answered. */
  outcome?: unknown;
}

const cache = new Map<string, { file: string; lines: MeterLine[] }>();
/** A file changed this recently may change again without its times showing it. */
const QUIET_MS = 2_000;

/**
 * The ledger's metering lines. The board asks for every play every second, so an unchanged file is parsed once. An edit,
 * a git checkout or a restored backup can keep a file's size and modification time, so the lines are kept only for a file
 * that has been quiet for a moment, and while it has the same change time, which no tool can set.
 */
export function meterLines(path: string): MeterLine[] {
  if (!existsSync(path)) {
    requireReadable(path); // a link whose file is gone is no empty ledger
    return [];
  }
  const { ino, size, mtimeMs, ctimeMs } = statSync(path);
  const file = [ino, size, mtimeMs, ctimeMs].join(" ");
  const quiet = Date.now() - Math.max(mtimeMs, ctimeMs) > QUIET_MS;
  const hit = cache.get(path);
  if (hit?.file === file) return hit.lines;
  const lines = meterLinesOf(readFileSync(path, "utf8"));
  if (quiet) cache.set(path, { file, lines });
  else cache.delete(path);
  return lines;
}

/** The same for the text of a ledger, or of its first part. */
export function meterLinesOf(ledger: string): MeterLine[] {
  const lines: MeterLine[] = [];
  for (const text of ledger.split("\n")) {
    if (!text.includes('"callId":') && !text.includes('"starts":') && !text.includes('"started":') && !text.includes('"phase":"metered"') && !text.includes('"phase":"resolved"') && !text.includes('"class":"spend"')) continue;
    try {
      const line: unknown = JSON.parse(text);
      if (line && typeof line === "object") lines.push(line as MeterLine);
    } catch {
      /* a line cut short by a killed process */
    }
  }
  return lines;
}

/**
 * Where a play's own lines begin: what an earlier play of the same name spent isn't this one's. By position, so a clock
 * set back later hides nothing.
 */
export function firstLine(lines: readonly MeterLine[], createdAt: string): number {
  const born = Date.parse(createdAt);
  const at = born > Date.now() ? 0 : lines.findIndex((l) => Date.parse(String(l.ts)) >= born);
  return at < 0 ? lines.length : at;
}

/** The calls that start runs. Up to v0.20.1 the ledger has them without `starts`. */
const STARTS_RUNS = /^(?:workflows (?:test-data run|runs test|nodes test) (\S+)|approvals approve )/;

type Call = Omit<UnlistedCall, "missing" | "holds"> & {
  id: string; line: number; ts: number; answeredAt?: number; old?: true;
  /** When the newest run listed right before it was created, by Clay's clock. */
  after?: number;
  /** The ledger line where a person recorded that it did not happen. */
  cleared?: number;
};

/**
 * Whether a call that never named all of its runs may have started this one: it was first seen after the call (what was
 * there before had just been listed), isn't clearly older than the newest run listed then, and nothing shows it was created after
 * every run of the call had to exist. `ahead` is the most Clay's clock can be ahead of this machine's: Infinity, which
 * settles nothing, while no run shows that. For a call a person says did not happen, only a run that turns up later.
 */
function mayHaveStarted(c: Call, r: MeteredRun, ahead: number): boolean {
  if (c.workflowId !== r.workflowId || (c.cleared ?? c.line) > r.line) return false;
  if (r.createdAt === undefined) return true;
  // Both times are Clay's.
  if (c.after !== undefined && r.createdAt < c.after - CREATED_SLACK_MS) return false;
  // Nothing was listed right before a call from v0.20.1, so a much older run can turn up after it.
  if (c.old && r.createdAt < c.ts - RELIST_MS) return false;
  // Created after it was seen: a clock has been changed since `ahead` was measured.
  const created = r.createdAt - ahead;
  return created <= c.until || created > r.seenAt;
}

/**
 * What is known of a run once `next` is read too. Several processes may read one run at once, so the order of the lines
 * says nothing: a finished run never starts again, whatever a slower read says; of two other reads the one Clay was asked
 * for after the other was written down is the later; and of two at the same time the higher cost stands until the next.
 */
function merged(prior: MeteredRun | undefined, next: Omit<RunReading, "runId" | "workflowId">, from: number, to: number): Pick<MeteredRun, "status" | "cost" | "stale" | "final" | "read"> {
  const status = next.status ?? prior?.status ?? "unknown";
  const done = SETTLED_RUN.includes(status);
  const taken = {
    status, cost: next.cost ?? prior?.cost ?? null, read: { from, to },
    ...(done && !next.cost && !next.final && prior?.cost && (prior.stale || !SETTLED_RUN.includes(prior.status)) ? { stale: true as const } : { stale: undefined }),
    final: (done && (next.final || prior?.final)) || undefined,
  };
  if (!prior?.read) return taken;
  const was = SETTLED_RUN.includes(prior.status);
  if (was !== done) return was ? prior : taken;
  if (from >= prior.read.to) return taken;
  if (prior.read.from >= to) return prior;
  const higher = !prior.stale && costOf(prior.cost) > costOf(taken.cost) ? prior.cost : taken.cost;
  return { ...taken, cost: higher, read: { from: Math.min(from, prior.read.from), to: Math.max(to, prior.read.to) } };
}

/**
 * What is known of the play's runs: from the ledger, and from the play's own signed copy (src/core/spent-record.ts) where
 * the ledger has lost some of it. `ledgerOnly` leaves the copy out, to say what the ledger alone holds.
 */
export function readMeter(f: Factory, ref: PlayRef, mode: string, { ledgerOnly = false } = {}): PlayMeter {
  const play = refString(ref);
  const state = loadPlay(f, ref);
  const runs = new Map<string, MeteredRun>();
  const calls = new Map<string, Call>();
  const listed = new Map<string, RunsListed>();
  const lines = ledgerOnly ? meterLines(ledgerPath(f, ref.client)) : wholeLines(f, state);
  const first = firstLine(lines, state.createdAt);
  let charged = 0;
  const buildTests = new Map<string, NonNullable<PlayMeter["buildTests"]>[number]>();
  for (const [at, line] of lines.entries()) {
    if (at < first) continue;
    const call = typeof line.callId === "string" ? calls.get(line.callId) : undefined;
    // It names the call, not the play. Only one that named no runs has it (ledger.ts, resolveInterruptedCall).
    if (line.phase === "resolved" && line.outcome === "did-not-happen" && call && !call.answered) call.cleared = at;
    if (line.play !== play) continue;
    const ts = Date.parse(String(line.ts));
    // Build's allowance is one for the play: a test in the other mode uses one credit of it.
    if (line.phase === "started" && line.buildTest && typeof line.callId === "string") buildTests.set(line.callId, { ts });
    if (line.mode !== mode) continue;
    const test = typeof line.callId === "string" ? buildTests.get(line.callId) : undefined;
    if (test && line.started?.[0]) test.runId = line.started[0];
    // An error (1) or a network failure (5) used one try; an answer or a timeout with no run may have run the whole test.
    else if (test && line.started === null && line.exitCode !== 1 && line.exitCode !== 5) test.lost = true;
    if (line.phase === "started" && typeof line.callId === "string") {
      const old = line.starts ? null : STARTS_RUNS.exec(Array.isArray(line.args) ? line.args.join(" ") : "");
      if (!line.starts && !old) continue;
      calls.set(line.callId, {
        ...(line.starts ?? { workflowId: old?.[1] ?? "", runs: Infinity, kind: "part", shape: null }),
        ...(old ? { old: true as const } : { after: listed.get(line.starts!.workflowId)?.through }),
        id: line.callId, line: at, ts, ids: [], notStarted: 0, answered: false,
        // With no answer, the `clay` it started may still be working until the call's own deadline.
        until: Date.parse(String(line.deadline)) || ts + UNLISTED_RUN_MS,
      });
    } else if (line.phase === "metered") {
      if (line.listed) listed.set(line.listed.workflowId, line.listed);
      for (const { id, ...run } of line.runs ?? []) {
        const prior = runs.get(id);
        const now = merged(prior, run, ts - (line.took ?? 0), ts);
        const same = prior?.status === now.status && canonical(prior.cost) === canonical(now.cost);
        runs.set(id, {
          seenAt: ts, line: at, ...prior, ...run, ...now, runId: id,
          changedAt: same ? prior.changedAt : ts,
          settledAt: SETTLED_RUN.includes(now.status) ? (prior?.settledAt ?? ts) : undefined,
        });
      }
    } else if (call && (line.started !== undefined || call.old)) {
      const ids = line.started ?? line.testRuns?.map((r) => r.runId) ?? [];
      call.answeredAt = ts;
      if (typeof line.charged === "number") charged += line.charged;
      call.until = ts + UNLISTED_RUN_MS;
      call.notStarted = line.notStarted ?? 0;
      call.answered = Array.isArray(line.started);
      if (call.old && ids.length) call.runs = ids.length;
      for (const id of ids) {
        const prior = runs.get(id);
        call.ids.push(id);
        const by = prior?.kind ? {} : { kind: call.kind, shape: call.shape };
        runs.set(id, { status: "started", cost: null, seenAt: ts, changedAt: ts, line: at, ...prior, ...by, runId: id, workflowId: call.workflowId });
      }
    }
  }
  // v0.20.1 kept what a finished run cost only in the play's state.
  const old = [...calls.values()].filter((c) => c.old).flatMap((c) => c.ids).filter((id) => runs.get(id)?.status === "started");
  for (const id of state.spend.countedRuns) if (old.includes(id)) runs.delete(id);

  // A run Clay named was created during its call, so it shows how far apart the clocks can be. A resumed one is older.
  const apart = [...calls.values()].flatMap((c) => c.ids.map((id) => runs.get(id)).flatMap((x) => (x?.createdAt && x.line > c.line ? [x.createdAt - c.ts] : [])));
  const ahead = apart.length ? Math.max(...apart) : Infinity;

  const unlisted: UnlistedCall[] = [];
  const unnamed = [...calls.values()].filter((c) => c.runs > c.ids.length + c.notStarted).reverse();
  const found = new Map<Call, MeteredRun[]>(unnamed.map((c) => [c, []]));
  for (const run of runs.values()) {
    // Every such run counts, not just as many as the call has rows: which of them are its own can't be told.
    const call = run.kind ? undefined : unnamed.find((c) => !c.seed && mayHaveStarted(c, run, ahead));
    if (!call) continue;
    Object.assign(run, { kind: "part", shape: call.shape, found: call.id } satisfies Partial<MeteredRun>);
    found.get(call)!.push(run);
  }
  for (const [call, its] of found) {
    const owed = call.runs - call.ids.length - call.notStarted;
    for (const run of its.filter(unknownCost).slice(Math.min(owed, its.length))) run.extra = true;
    if (call.old || call.cleared !== undefined) continue;
    const from = call.answeredAt ?? call.ts;
    const holds = !call.seed && since(from) < call.until - from;
    // Past `until`, a partial answer still owes its other rows. A lost one owes one, so that repeating it has a limit.
    const missing = Math.max(0, (holds || call.answered ? call.runs : 1) - call.ids.length - call.notStarted - its.length);
    if (missing || holds) unlisted.push({ ...call, missing, holds });
  }
  return { runs, unlisted: unlisted.reverse(), listed, called: new Set([...calls.values()].map((c) => c.workflowId)), charged, buildTests: [...buildTests.values()] };
}

/** What one answer from Clay says of a run. What it doesn't say is left out, never filled in from what was known. */
export type RunReading = Pick<MeteredRun, "runId" | "workflowId" | "createdAt" | "final" | "pauseRefused"> & { status?: string; cost?: RunCost };

/**
 * Appends what Clay, asked at `asked`, said of runs, and how far their list has come, where it differs from what the
 * ledger has. A line only adds what one process read, so processes reading at the same time lose nothing.
 */
export function recordRuns(f: Factory, ref: PlayRef, mode: string, asked: number, read: RunReading[], listed?: RunsListed): void {
  const known = readMeter(f, ref, mode);
  const now = Date.now();
  const facts = ({ status, cost, final, stale }: Pick<MeteredRun, "status" | "cost" | "final" | "stale">) => canonical({ status, cost, final: !!final, stale: !!stale });
  const runs = read.flatMap(({ runId: id, workflowId, ...run }) => {
    const prior = known.runs.get(id);
    const news = !prior || facts(prior) !== facts(merged(prior, run, asked, now)) || (run.createdAt && !prior.createdAt) || run.pauseRefused;
    return news ? [{ id, workflowId, ...run }] : [];
  });
  const further = listed && canonical(listed) !== canonical(known.listed.get(listed.workflowId) ?? { workflowId: listed.workflowId });
  if (!runs.length && !further) return;
  appendJsonl(ledgerPath(f, ref.client), { phase: "metered", ts: new Date(now).toISOString(), took: Math.max(0, now - asked), play: refString(ref), mode, args: [], runs, ...(further ? { listed } : {}) });
  keepSpent(f, ref);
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
  if (r.kind === undefined || r.extra) return false;
  if (unfinished(r)) return stalled(r);
  return r.cost === null || r.stale === true || !SETTLED_RUN.includes(r.status) || (costOf(r.cost) === 0 && !r.final);
}

const measured = (r: MeteredRun): boolean => r.kind !== undefined && SETTLED_RUN.includes(r.status) && r.cost !== null && !unknownCost(r);

/**
 * What a run with no known cost counts as: the costliest measured run of the play, or a tenth of `maxCreditsPerPlay` while no run
 * of its own kind and draft is measured (so at most ten such runs), and never less than Clay already reports for it.
 */
function assumedCost(meter: Pick<PlayMeter, "runs">, run: Pick<MeteredRun, "kind" | "shape" | "cost">, base: number): number {
  const known = [...meter.runs.values()].filter(measured);
  const alike = known.some((r) => r.kind === run.kind && r.shape === run.shape);
  return Math.max(costOf(run.cost), ...known.map((r) => costOf(r.cost)), alike ? 0 : base / 10);
}

export interface PlaySpend {
  /** Everything that counts against the limit, `assumed` included. */
  total: number;
  /** The part of `total` Clay hasn't reported. */
  assumed: number;
  /** The same by what it is assumed for: a run's id, or the id of a call whose runs Clay never named. */
  assumedFor: Map<string, number>;
  /** The runs it is assumed for, and how many more rows whose runs Clay never named. */
  runs: MeteredRun[];
  unnamed: number;
  /** The part of `total` from runs Clay never named, which may be a person's. */
  found: { credits: number; runs: MeteredRun[] };
  /** Runs no guarded call can have started, and what Clay says they cost. Not in `total`. */
  others: { credits: number; runs: number };
}

/**
 * Everything the play has spent, summed anew from the ledger: what Clay says each of its runs cost, what its seeds
 * charged, and an assumed cost for each run whose cost isn't known and each row whose run Clay never named. No total is
 * kept, so none can be overwritten. `spend` is what v0.20.1 had counted in the play's state; nothing adds to it now.
 * `base` is the factory's `maxCreditsPerPlay`, which an assumed cost is a tenth of. Credits a person adds to one play
 * never raise it: more room would then make every unknown run cost more, and nothing would be gained.
 */
export function creditsSpent(meter: Pick<PlayMeter, "runs" | "unlisted" | "charged">, spend: { actualCredits: number; countedRuns: string[] }, base: number): PlaySpend {
  const counted = new Set(spend.countedRuns);
  const all = [...meter.runs.values()];
  const others = all.filter((r) => !r.kind);
  const sum = (list: MeteredRun[]) => list.reduce((n, r) => n + costOf(r.cost), 0);
  const open = all.filter((r) => r.kind && !counted.has(r.runId));
  const reported = spend.actualCredits + (meter.charged ?? 0) - sum(others.filter((r) => counted.has(r.runId))) + sum(open);
  const extra = (r: MeteredRun) => assumedCost(meter, r, base) - costOf(r.cost);
  const runs = open.filter(unknownCost);
  const late = meter.unlisted.filter((c) => !c.holds);
  const assumedFor = new Map([
    ...runs.map((r) => [r.runId, extra(r)] as const),
    ...late.map((c, i) => [c.id ?? `call ${i}`, c.missing * assumedCost(meter, { ...c, cost: null }, base)] as const),
  ]);
  const assumed = [...assumedFor.values()].reduce((a, b) => a + b, 0);
  const found = all.filter((r) => r.found);
  return {
    total: reported + assumed, assumed, assumedFor, runs, unnamed: late.reduce((n, c) => n + c.missing, 0),
    found: { runs: found, credits: sum(found) + runs.filter((r) => r.found).reduce((n, r) => n + extra(r), 0) },
    others: { runs: others.length, credits: sum(others) },
  };
}

/** What Build may spend on its own tests of a play. */
export const BUILD_TEST_ALLOWANCE = 10;

/**
 * What Build's own tests have used of their allowance (at least 1 each), and the run the next one waits for: this
 * attempt's last test, while it is going. One that waits counts as stopped, because Build can't resume it.
 */
export function buildTestSpend(meter: PlayMeter, play: Pick<PlayState, "spend" | "attempts">): { credits: number; pending?: string } {
  const stopped = (r?: MeteredRun) => !!r && (r.status === "waiting" || !unfinished(r));
  const since = Date.parse(play.attempts.filter((a) => a.stage === "build").at(-1)?.startedAt ?? "") || 0;
  let { buildTestCredits: credits, buildTestPending } = play.spend;
  // v0.20.1 kept it in the play's state, with its first credit already counted.
  const old = buildTestPending && meter.runs.get(buildTestPending.runId);
  if (stopped(old)) credits += Math.max(0, costOf(old!.cost) - 1);
  let pending = stopped(old) ? undefined : buildTestPending?.runId;
  for (const { ts, runId, lost } of meter.buildTests ?? []) {
    const run = runId ? meter.runs.get(runId) : undefined;
    if (lost) credits = Math.max(credits + 1, BUILD_TEST_ALLOWANCE);
    else credits += stopped(run) ? Math.max(1, costOf(run!.cost)) : 1;
    if (runId && !stopped(run) && ts >= since) pending = runId;
  }
  return { credits, ...(pending ? { pending } : {}) };
}

/** Rows one call may start for each finished run of the draft: a first row that took a cheap branch says little about a hundred. */
export const RUNS_PER_FINISHED = 10;

/**
 * How many whole runs of this draft the next call may start with `room` credits left. One until a run of the same shape
 * has completed at a known cost; then what the costliest run of it says, and never more than RUNS_PER_FINISHED for each
 * completed one. A run Clay never named is no measurement, but one that cost more than any of them raises that figure.
 * A run that cost under one credit is sized as one credit.
 */
export function runsThatFit(meter: Pick<PlayMeter, "runs" | "unlisted">, shape: string | null, room: number): { fit: number; highest: number | null; completed: number } {
  const same = shape === null ? [] : wholeRuns(meter, shape);
  const completed = same.filter((r) => r.status === "completed" && !unknownCost(r)).length;
  if (!completed) return { fit: 1, highest: null, completed };
  const highest = costOf(costliestRun(meter, shape).cost);
  return { fit: Math.min(Math.floor(room / Math.max(1, highest)), completed * RUNS_PER_FINISHED), highest, completed };
}

const wholeRuns = (meter: Pick<PlayMeter, "runs">, shape: MeteredRun["shape"]): MeteredRun[] => [...meter.runs.values()].filter((r) => r.kind === "full" && r.shape === shape);

/**
 * The costliest run of a draft of which one has completed, finished or not, with those Clay never named. What a failed,
 * unfinished or paused run has already cost is a floor, so it can only raise the figure.
 */
function costliestRun(meter: Pick<PlayMeter, "runs">, shape: MeteredRun["shape"]): MeteredRun {
  const all = [...wholeRuns(meter, shape), ...[...meter.runs.values()].filter((r) => r.found && (r.shape ?? shape) === shape)];
  return all.reduce((a, b) => (costOf(b.cost) > costOf(a.cost) ? b : a));
}

/** What the next whole run of this draft counts as before Clay shows its cost: the costliest finished one, else the assumed cost. */
export function nextRunCost(meter: Pick<PlayMeter, "runs" | "unlisted">, shape: string | null, base: number): number {
  return Math.max(1, runsThatFit(meter, shape, 0).highest ?? assumedCost(meter, { kind: "full", shape, cost: null }, base));
}

/** The shape of the draft that ran last; null when none did, or it couldn't be read. */
export const lastShape = (meter: Pick<PlayMeter, "runs">): string | null => [...meter.runs.values()].filter((r) => r.kind === "full").at(-1)?.shape ?? null;

/** Seconds until Clay's figure for a run that just finished at 0 credits stands; 0 when none is waiting for that. */
export function settlesIn(runs: readonly MeteredRun[]): number {
  return Math.max(0, ...runs.filter(settling).map((r) => Math.ceil((SETTLE_MS - since(r.settledAt!)) / 1000)));
}

/** It just finished at 0 credits, which Clay may still correct. */
export const settling = (r: MeteredRun): boolean => !!r.cost && r.settledAt !== undefined && SETTLED_RUN.includes(r.status) && since(r.settledAt) < SETTLE_MS;

export interface MeasuredCredits {
  /** Completed whole runs of the latest draft that ran. Every figure below is their mean, except `highest` and `top`. */
  runs: number;
  data: number;
  action: number | null;
  total: number;
  highest: number;
  /** The costliest run of that draft of any outcome. `part`: it didn't finish, so that is only what it had cost by then. */
  top: { credits: number; part: boolean };
}

/** What a whole run of the draft measured, or null when none has completed. */
export function measuredRuns(meter: PlayMeter): MeasuredCredits | null {
  const done = [...meter.runs.values()].filter((r): r is MeteredRun & { cost: RunCost } => r.kind === "full" && r.status === "completed" && !unknownCost(r));
  const shape = done.at(-1)?.shape;
  const same = done.filter((r) => r.shape === shape);
  if (!same.length) return null;
  const top = costliestRun(meter, shape);
  const mean = (of: (c: RunCost) => number) => Math.round((same.reduce((sum, r) => sum + of(r.cost), 0) / same.length) * 10) / 10;
  return {
    runs: same.length,
    data: mean((c) => c.data),
    action: same.every((r) => r.cost.action === null) ? null : mean((c) => c.action ?? 0),
    total: mean(costOf),
    highest: Math.round(Math.max(...same.map((r) => costOf(r.cost))) * 10) / 10,
    top: { credits: Math.round(costOf(top.cost) * 10) / 10, part: top.status !== "completed" || unknownCost(top) },
  };
}
