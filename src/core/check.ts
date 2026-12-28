/**
 * The post-publish check (ORCHID-280, ORCHID-762): `gw check` reads everything a client has live in Clay, whatever its
 * play's status, and records what needs a person (broken, off, drift, spend, overlap, quiet) in a cache, so `gw inbox`
 * lists it without calling Clay.
 *
 * Read-only by construction: every call goes through clayx as a person's read (stage "human", which clayx only
 * lets read), and live-state.ts refuses any command that does not classify as `read` before it is sent. Each call
 * lands in the client's ledger like any other. No play is named on the call, so a check every few minutes never
 * grows a play's event log.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { creditEstimate, planEstimate, planVolume } from "./credits.ts";
import { approvedCosts, liveCostsOf } from "./gate-block.ts";
import { creditWords } from "./live-cost.ts";
import { calledFunctions, checkWorkflowFunction, driftSummary, REFRESH_FIX } from "./function-contracts.ts";
import { currentFunction, loadFunctionRecord, type RecordedFunction, recordedChange } from "./function-records.ts";
import { type Factory, listClients } from "./factory.ts";
import { writeJson } from "./fsutil.ts";
import type { InboxItem } from "./inbox.ts";
import { activeAck, itemFacts, loadAcks } from "./inbox-acks.ts";
import { damageFrom } from "./gate-replan.ts";
import { overlapItems, type Writes, writesOf } from "./live-overlap.ts";
import type { StepLists } from "./held-lists.ts";
import { heldNow, liveNow } from "./live-lists.ts";
import { isUnread, livePlay, type LivePlay, livePlays } from "./live-plays.ts";
import { aboutSource, checkSource } from "./live-source.ts";
import { clean, sharedMap, startName, startsNow } from "./live-starts.ts";
import { approvedState, graphChanges, liveReader, type ReadJson, readLiveState, readSnapshotGraph, stateChanges } from "./live-state.ts";
import { type LiveState, type PauseRecord, provenPause, standingPause } from "./pause-record.ts";
import { listPlaysWithProblems, playDir, refString } from "./play.ts";
import { quoted, shellArg } from "./printable.ts";
import { visible } from "./reasons.ts";
import { noteDraftValues } from "./draft-values.ts";
import { givenValues, loadSetup, missingValues } from "./setup.ts";
import { shownSnapshot } from "./snapshot.ts";
import type { PlayState } from "./schemas.ts";

/** Pages of the workspace's runs read for their credits (100 runs each). Past that, a play's other runs are priced at the mean of its own. */
const CREDIT_PAGES = 100;
/** How many recent runs decide broken and spend. */
const RECENT = 5;
/** Spend is flagged at this multiple of the estimate. */
export const SPEND_RATIO = 1.5;
/** A schedule is quiet when nothing ran for this many periods. */
const QUIET_PERIODS = 2;
/** Days ahead from which a schedule's start date is named: it may be a typing mistake. */
const FAR_START = 30;
const HOUR = 3_600_000;

/** One play's result: the items it raised, or why it could not be checked (never read as "all clear"). */
export interface PlayCheck {
  play: string;
  workflowId: string;
  items: InboxItem[];
  error?: string;
  /** What the check couldn't compare (a called function's contract, say), so silence is never read as "fine". */
  notes?: string[];
  /** The notes that are a read that failed: it is said on a schedule too, and `gw check` exits 1. */
  unread?: string[];
  /** Who stopped it with gw pause, and when. It raises nothing while it stays stopped. */
  paused?: string;
  /** The function ids the play's live graph calls, for `gw client callers`. */
  functions?: string[];
  /** The versions that ran, and the opt-out lists their steps hold when Build's record doesn't answer for them. */
  versions?: string[];
  lists?: StepLists;
  /** Clay had no such workflow. */
  deleted?: true;
}

export interface ClientCheck {
  client: string;
  checkedAt: string;
  plays: PlayCheck[];
  /** When a check first found each item it still finds, by key: how long it has waited for a person. */
  found?: Record<string, string>;
  /** Since when some play of the client couldn't be checked, without a check in between that could. */
  unreadSince?: string;
}

const CacheFile = z.object({
  client: z.string(),
  checkedAt: z.string(),
  found: z.record(z.string(), z.string()).optional(),
  unreadSince: z.string().optional(),
  plays: z.array(z.object({ play: z.string(), workflowId: z.string(), items: z.array(z.looseObject({ key: z.string(), kind: z.string(), client: z.string(), title: z.string() })), error: z.string().optional(), notes: z.array(z.string()).optional(), unread: z.array(z.string()).optional(), paused: z.string().optional(), functions: z.array(z.string()).optional(), versions: z.array(z.string()).optional(), lists: z.object({ hashes: z.record(z.string(), z.string()), unknown: z.array(z.string()), unnamed: z.literal(true).optional(), each: z.array(z.object({ version: z.string().nullable(), lists: z.array(z.string()), whole: z.boolean() })).optional() }).optional(), deleted: z.literal(true).optional() })),
});

/** Everything of one play that couldn't be read: the whole check, or a part of it. */
export const couldNotCheck = (p: PlayCheck): string[] => [...(p.error ? [p.error] : []), ...(p.unread ?? [])];

export const checkCachePath = (f: Factory, client: string) => join(f.root, ".greenware", "check", `${client}.json`);

/** The last check of a client, or null when it was never checked (or the cache can't be read). */
export function loadCheck(f: Factory, client: string): ClientCheck | null {
  const path = checkCachePath(f, client);
  if (!existsSync(path)) return null;
  try {
    return CacheFile.parse(JSON.parse(readFileSync(path, "utf8"))) as ClientCheck;
  } catch {
    return null;
  }
}

interface Run {
  runId: string;
  status: string;
  createdAt?: string;
}

/** A schedule's period in hours, or null when the trigger doesn't run on a clock. */
export function schedulePeriodHours(config: unknown): number | null {
  const c = config as { recurrenceType?: string; value?: Record<string, unknown> } | null | undefined;
  const v = c?.value;
  if (!v) return null;
  if (c.recurrenceType === "simple") {
    const unit = { "fifteen-minutes": 0.25, hourly: 1, daily: 24, weekly: 168, monthly: 720, quarterly: 2160 }[String(v.periodUnit)];
    return unit ?? null;
  }
  if (c.recurrenceType === "custom") {
    const unit = { hours: 1, days: 24, weeks: 168, months: 720 }[String(v.customPeriodType)];
    const n = Number(v.customPeriodInterval);
    return unit && n > 0 ? unit * n : null;
  }
  return null;
}

function periodWords(hours: number): string {
  if (hours < 1) return "every 15 minutes";
  if (hours === 1) return "hourly";
  if (hours === 24) return "daily";
  if (hours === 168) return "weekly";
  if (hours === 720) return "monthly";
  return hours % 24 === 0 ? `every ${hours / 24} days` : `every ${hours} hours`;
}

const day = (iso: string) => iso.slice(0, 10);

const DAY = 24 * HOUR;
/** Runs whose credits are read one by one when Clay won't list them together; the rest of the window is priced at their mean. */
const PRICED_RUNS = 20;
const times = (r: number) => (r < 10 ? r.toFixed(1) : String(Math.round(r)));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Every run of the workflow since `from`, newest first: whole pages until one is older. */
function runsSince(read: ReadJson, workflowId: string, from: number): Run[] {
  const out: Run[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = read(["workflows", "runs", "list", workflowId, "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])]) as { data?: Run[]; cursor?: string } | undefined;
    if (!Array.isArray(page?.data)) throw new Error(`Clay listed no runs of ${workflowId}`);
    out.push(...page.data);
    const next = page.cursor;
    if (!next || !page.data.length || page.data.every((r) => r.createdAt && Date.parse(r.createdAt) < from)) return out;
    if (seen.has(next)) throw new Error(`Clay repeated a page of the runs of ${workflowId}, so they can't be counted`);
    seen.add(next);
    cursor = next;
  }
}

/** What each run of the workspace cost, by run id: one walk for all of a client's plays. */
export type RunCredits = () => ReadonlyMap<string, number> | null;

/** Lazy, and once per check: a client whose plays have no estimate never walks its runs. Null when Clay won't answer the query. */
export function runCredits(read: ReadJson, from: number): RunCredits {
  let known: ReadonlyMap<string, number> | null | undefined;
  return () => {
    if (known !== undefined) return known;
    const out = new Map<string, number>();
    try {
      let cursor: string | undefined;
      for (let page = 0; page < CREDIT_PAGES; page++) {
        const body = read(["workflows", "runs", "query", "run", "--query", "select from runs where created_at >= today() - interval 31 day", "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])]) as { data?: Array<{ id?: string; createdAt?: string; dataCreditsUsed?: number; actionCreditsUsed?: number }>; cursor?: string } | undefined;
        if (!Array.isArray(body?.data)) return (known = null);
        for (const r of body.data) if (r.id) out.set(r.id, (r.dataCreditsUsed ?? 0) + (r.actionCreditsUsed ?? 0));
        if (!body.cursor || body.cursor === cursor || !body.data.length || body.data.every((r) => r.createdAt && Date.parse(r.createdAt) < from)) break;
        cursor = body.cursor;
      }
    } catch {
      // The runs are still counted, and priced one by one: the item's detail says how.
      return (known = null);
    }
    return (known = out);
  };
}

/**
 * Spend against what Gate B said it would be, as its approval keeps it (`approvedCosts`). For an approval made before gw
 * kept that, against what the tests and the last count of the audience come to now, which the text then says; and for a
 * play that no run was measured for, against the estimate. A run
 * is one workflow run for one input record, so two comparisons: what the runs since publish cost against the most a
 * record was said to cost, times the runs observed, and that total against the most a month was, prorated over the
 * window (at least a week, so one early batch isn't read as a month's overspend). Where Gate B couldn't tell what a month
 * costs, the number of runs is held against the plan's; with neither, once it has run, a note says that a month can't be
 * compared, whatever else is known of it. The worse of the two is reported. The estimate of a fan-out graph is a per-item floor, so there is nothing to
 * compare a run with until one was measured. Every run in the window counts; the detail says how many had their own
 * credits read.
 */
function spendItem(f: Factory, read: ReadJson, live: LivePlay, runs: Run[], credits: RunCredits, now: Date): { item?: Pick<InboxItem, "title" | "facts" | "detail">; notes: string[] } {
  const est = creditEstimate(f, live.play);
  const n = (x: number) => (Math.round(x * 10) / 10).toLocaleString("en-US");
  const kept = approvedCosts(f, live.play);
  const costs = kept ?? (est?.source === "measured" ? liveCostsOf(f, live.play) : null);
  const told = costs?.record ? { run: costs.record, month: "why" in costs.month ? null : costs.month.cost } : null;
  const [perRun, runSaid] = told ? [told.run.high, `${kept ? "what Gate B said" : "what its tests come to"}: ${creditWords(told.run, " a run", n)}`] : [!est || est.atLeast ? null : est.total, `the ~${est?.total}/run estimate`];
  const planned = told ? null : planEstimate(f, live.play)?.perMonth ?? null;
  const [perMonth, monthSaid] = told ? [told.month?.high ?? null, told.month && `${kept ? "what Gate B said" : "what its tests and the last count of its audience come to"}: ${creditWords(told.month, " a month", (x) => n(Math.round(x)))}`] : [planned, `the ~${planned}/month estimate`];
  const volume = perMonth ? null : planVolume(f, live.play);
  const from = windowStart(live, now);
  const window = runs.filter((r) => r.status !== "cancelled" && (!r.createdAt || Date.parse(r.createdAt) >= from));
  if (!window.length) return { notes: [] };
  // A figure of 0 is one to compare with; only null is none. Until it has run it has spent nothing, so there is nothing to say.
  // A function's month is its callers' to say, and none of theirs is read here.
  const notes = perMonth !== null || volume !== null || live.kind === "function" ? [] : [`what it spends in a month can't be compared: ${told ? `what a month costs wasn't known${kept ? " at Gate B" : ""}` : "there is no figure of what a month costs"}, and the plan doesn't say how many runs a month it counts on`];
  if (perRun === null && perMonth === null && volume === null) return { notes };
  const known = credits();
  let priced = window.flatMap((r) => known?.get(r.runId) ?? []);
  if (!priced.length) {
    priced = window.slice(0, PRICED_RUNS).map((r) => {
      const got = read(["workflows", "runs", "get", r.runId]) as { dataCreditsUsed?: number; actionCreditsUsed?: number } | undefined;
      return (got?.dataCreditsUsed ?? 0) + (got?.actionCreditsUsed ?? 0);
    });
  }
  const spent = Math.round((priced.reduce((a, b) => a + b, 0) / priced.length) * window.length);
  const days = Math.max(7, (now.getTime() - from) / DAY);
  const share = Math.min(days, 30) / 30;
  const since = `since ${day(new Date(from).toISOString())}`;
  // Nothing is a number of times 0: whatever it spent is over that, and spending nothing is not.
  const over = (is: number, said: number) => (said > 0 ? is / said : spent > 0 ? Infinity : 0);
  const by = (r: number) => (r === Infinity ? "over" : `${times(r)}×`);
  const checks = [
    perRun !== null ? { ratio: over(spent, perRun * window.length), title: (r: number) => `${plural(window.length, "run")} cost ~${spent} credits, ${by(r)} ${runSaid}` } : null,
    perMonth !== null ? { ratio: over(spent, perMonth * share), title: (r: number) => `~${spent} credits ${since}, ${by(r)} ${monthSaid}` } : null,
    volume !== null ? { ratio: over(window.length, volume * share), title: (r: number) => `${plural(window.length, "run")} for ~${spent} credits ${since}, ${by(r)} the plan's ${plural(Math.round(volume), "run")} a month` } : null,
  ].filter((c): c is NonNullable<typeof c> => !!c && !Number.isNaN(c.ratio));
  const worst = checks.sort((a, b) => (a.ratio === b.ratio ? 0 : b.ratio - a.ratio))[0];
  if (!worst || worst.ratio < SPEND_RATIO) return { notes };
  return { notes, item: {
    title: worst.title(worst.ratio),
    // Acknowledged spend comes back when it doubles again, not on every new run.
    facts: worst.ratio === Infinity ? `over0:${Math.floor(Math.log2(spent))}` : `x${Math.floor(Math.log2(worst.ratio))}`,
    detail: `${priced.length} of ${plural(window.length, "run")} since ${day(new Date(from).toISOString())} read for credits${window.length > priced.length ? "; the rest priced at their mean" : ""}.`,
  } };
}

const windowStart = (live: LivePlay, now: Date) => Math.max(Date.parse(live.publishedAt), now.getTime() - 30 * DAY);

interface Reads {
  read: ReadJson;
  tryRead: ReadJson;
  credits: RunCredits;
  /** The client's live workflows and what each calls, read once and only when a paused play needs it. */
  map: ReturnType<typeof sharedMap>;
}

/** What one play's check found, with the version it serves when it is running (what the overlap check reads). */
interface Checked {
  items: InboxItem[];
  notes: string[];
  /** The ones of `notes` that are a failed read. */
  unread: string[];
  running: string | null;
  paused?: string;
}

/**
 * A play `gw pause` stopped, against everything that can start it, read now: its own triggers, the live workflows that
 * call it and the schedules that name it. Only that read says "paused"; what couldn't be read is an error.
 */
function pausedItem(f: Factory, live: LivePlay, record: PauseRecord, map: Reads["map"]): { item?: InboxItem; paused?: string } {
  const { ref, play } = live;
  const base = { client: play.client, play: ref, kind: "drift" as const, next: `gw pause ${ref}` };
  const now = startsNow(f, live, map, "gw check");
  if (now.live.length) {
    const back = now.live.some((x) => x.own || record.starts.some((y) => y.id === x.id && y.ours));
    return { item: {
      ...base, key: `drift:${ref}:unpaused`, facts: now.live.map((x) => x.id).sort().join(","),
      title: back ? `running again in Clay, though gw pause stopped it on ${day(record.pausedAt)}` : `still started by something else, though gw pause stopped its own triggers on ${day(record.pausedAt)}`,
      detail: `Live now: ${now.live.map(startName).join("; ")}. ${back ? `To keep it running, gw resume ${ref} clears the pause.` : "You are asked before any of them is stopped."}`,
    } };
  }
  if (now.unread.length) throw new Error(`gw pause stopped it, and whether it is still stopped couldn't be read: ${now.unread[0]}`);
  if (now.problems.length) return { item: { ...base, key: `drift:${ref}:unproven`, facts: now.problems.join("|"), title: `not proven stopped: ${plural(now.problems.length, "thing")} could still start it`, detail: now.problems.join("; ") } };
  return { paused: `paused by ${record.by} on ${day(record.pausedAt)}; gw resume ${ref} starts it again` };
}

/** Check one live play: what's wrong with what runs in Clay, worst first. Throws when Clay can't be read. */
export function checkPlay(f: Factory, live: LivePlay, now: Date = new Date(), reads?: Reads): Checked {
  const { play, ref, workflowId: wf } = live;
  const own = reads ? null : liveReader(f, play.client);
  const { read, tryRead, credits } = reads ?? { read: own!.read, tryRead: own!.tryRead, credits: runCredits(own!.read, windowStart(live, now)) };
  const map = reads?.map ?? sharedMap(f, play, "gw check");
  const clay = `gw clay --client ${play.client}`;
  const base = { client: play.client, play: ref };
  const items: InboxItem[] = [];
  const done = (running: string | null, notes: string[] = [], unread: string[] = []): Checked => ({ items, notes, unread, running });

  const record = standingPause(f, play);
  if (!tryRead(["workflows", "get", wf])) {
    items.push({ ...base, key: `off:${ref}`, kind: "off", title: "off in Clay: its workflow no longer exists", facts: "deleted", stopped: true, next: `gw inbox ack off:${ref} --reason "<why it was deleted>"`, detail: `Clay has no ${wf}.` });
    return done(null);
  }
  const state = readLiveState(read, tryRead, wf);
  // Clay keeps a companion next to a trigger that works by hand: it starts nothing by itself.
  const triggers = state.triggers.filter((t) => t.type !== "audience_manual");
  const paused = triggers.filter((t) => t.status === "paused");
  const pausedAll = triggers.length > 0 && paused.length === triggers.length;

  if (record) {
    const { item, paused: stopped } = pausedItem(f, live, record, map);
    if (stopped) return { ...done(null), paused: stopped };
    items.push(item!);
    if (item!.key.endsWith(":unproven")) return done(null);
  }

  // off: nothing published, or every trigger paused. A workflow that's off can't be broken, quiet or overspending.
  const others = !state.publishedSnapshotId || (pausedAll && !record) ? startsNow(f, live, map, "gw check") : null;
  if (others?.unread.length) throw new Error(`its own triggers are off in Clay, and whether something else still starts it couldn't be read: ${others.unread[0]}`);
  const still = others ? [...others.live.map((x) => `the ${startName(x)} is live`), ...others.problems] : [];
  // gw pause stops what it can and names the rest; a person who knows better acknowledges it.
  const told = (what: string, ack: string) => ({ next: still.length ? `gw pause ${ref}` : ack, detail: `${what}${still.length ? ` It could still be started: ${still.join("; ")}. If you know it can't: ${ack}` : ""}`, ...(still.length ? {} : { stopped: true as const }) });
  if (!state.publishedSnapshotId) {
    if (play.status === "retired" && !still.length) return done(null);
    items.push({ ...base, key: `off:${ref}`, kind: "off", title: `off in Clay: unpublished since Greenware published it on ${day(live.publishedAt)}${still.length ? "; not confirmed that nothing can start it" : ""}`, facts: still.length ? `unpublished|${still.join("|")}` : "unpublished",
      ...told("Confirm it was meant to be turned off, or publish it again in Clay.", `gw inbox ack off:${ref} --reason "<why it is off>"`) });
    return done(null);
  }
  // Its own triggers aren't all that starts it: one a caller still starts does run, and what its runs do is checked below.
  if (others && !others.live.length) {
    if (play.status === "retired" && !still.length) return done(null);
    items.push({ ...base, key: `off:${ref}`, kind: "off", title: `off in Clay: ${paused.length === 1 ? "its trigger is" : `all ${paused.length} triggers are`} paused${still.length ? "; not confirmed that nothing else can start it" : ""}`, facts: `paused:${paused.map((t) => t.id).sort().join(",")}`,
      ...told("Confirm it was meant to be paused, or resume the trigger in Clay.", `gw inbox ack off:${ref} --reason "<why it is paused>"`) });
    return done(null);
  }
  if (play.status === "retired") {
    items.push({ ...base, key: `drift:${ref}:retired`, kind: "drift", facts: state.publishedSnapshotId, title: "retired, but still published and running in Clay", next: `gw pause ${ref}`, detail: "Clay has no command to unpublish a workflow: a person does that in Clay." });
    return done(state.publishedSnapshotId);
  }

  // Runs since publish: the draft's Verify test runs came before it and say nothing about the live workflow.
  const runs = runsSince(read, wf, windowStart(live, now)).filter((r) => !r.createdAt || r.createdAt >= live.publishedAt).sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  const settled = runs.filter((r) => ["completed", "failed", "cancelled"].includes(r.status)).slice(0, RECENT);
  const failed = settled.filter((r) => r.status === "failed");
  if (settled.length && (settled[0]!.status === "failed" || failed.length * 2 >= settled.length) && failed.length) {
    items.push({ ...base, key: `broken:${ref}`, kind: "broken", since: failed.at(-1)?.createdAt, facts: `${failed.length}/${settled.length}:${failed[0]!.runId}`,
      title: `${failed.length} of the last ${plural(settled.length, "run")} failed`, next: `${clay} workflows runs get ${shellArg(failed[0]!.runId)}` });
  }

  const drift = driftItems(f, live, state, read, new Set(record?.starts.map((x) => x.id)));
  items.push(...drift.items);

  const spend = spendItem(f, read, live, runs, credits, now);
  if (spend.item) items.push({ ...base, key: `spend:${ref}`, kind: "spend", ...spend.item, next: `${clay} workflows analysis runs ${wf}` });

  const quiet = quietItem(live, state, runs, now);
  if (quiet) items.push({ ...base, ...quiet, key: `quiet:${ref}`, kind: "quiet", next: `${clay} workflows triggers list --workflow-id ${wf}` });
  return done(state.publishedSnapshotId, [...drift.notes, ...spend.notes, ...drift.unread], drift.unread);
}

/** When a schedule starts, or null without a date. One with no offset is in the schedule's own zone, so it counts from when that hour has come everywhere. */
function scheduleStart(config: unknown): number | null {
  const start = (config as { value?: { startDate?: unknown } } | null)?.value?.startDate;
  if (typeof start !== "string") return null;
  const zoned = /(?:Z|[+-]\d\d:?\d\d)$/i.test(start) && start.includes("T");
  const at = Date.parse(zoned ? start : `${start.includes("T") ? start : `${start}T00:00:00`}Z`);
  return Number.isNaN(at) ? null : zoned ? at : at + 12 * HOUR;
}

/** A schedule that should have run and didn't, or one that has ended. */
function quietItem(live: LivePlay, state: LiveState, runs: Run[], now: Date): Pick<InboxItem, "title" | "facts" | "since"> | null {
  const scheduled = state.triggers.filter((t) => t.status === "live" && schedulePeriodHours(t.settings.scheduleConfig) !== null);
  if (!scheduled.length) return null;
  const endOf = (t: LiveState["triggers"][number]) => (t.settings.scheduleConfig as { value?: { endDate?: unknown } }).value?.endDate;
  // An end date is a day, and that day still runs wherever the schedule's clock is.
  const ended = scheduled.filter((t) => typeof endOf(t) === "string" && Date.parse(String(endOf(t))) + 2 * DAY < now.getTime());
  if (ended.length === scheduled.length) {
    const end = ended.map((t) => String(endOf(t))).sort().at(-1)!;
    return { title: `its schedule ended on ${day(end)}, so nothing starts it on time any more`, facts: `ended:${end}`, since: end };
  }
  const last = runs[0]?.createdAt ?? null;
  // Each schedule is late by its own clock: from its last run, or from its start date when that is later (ORCHID-793).
  const [late] = scheduled.filter((t) => !ended.includes(t)).map((t) => {
    const period = schedulePeriodHours(t.settings.scheduleConfig)!;
    const start = scheduleStart(t.settings.scheduleConfig);
    const from = last ?? live.publishedAt;
    const starts = start !== null && start > Date.parse(from);
    return { period, from: starts ? new Date(start).toISOString() : from, starts };
  }).filter((x) => now.getTime() - Date.parse(x.from) > x.period * HOUR * QUIET_PERIODS + HOUR).sort((x, y) => x.period - y.period);
  if (!late) {
    // Nothing is late before a schedule starts, so a mistyped year would never be said: a far start is, with its date.
    const far = scheduled.map((t) => scheduleStart(t.settings.scheduleConfig)).filter((x) => x !== null && x > now.getTime() + FAR_START * DAY).sort((x, y) => x! - y!).at(-1);
    if (!far) return null;
    const on = new Date(far).toISOString();
    return { since: live.publishedAt, facts: `starts:${on}`, title: `its schedule starts only on ${day(on)}, in ${Math.round((far - now.getTime()) / DAY)} days; until then nothing starts it on time` };
  }
  const { period, from, starts } = late;
  return {
    since: from, facts: runs[0]?.runId ?? "none",
    title: `no run since ${starts ? `its schedule started on ${day(from)}` : last ? day(last) : `it was published on ${day(live.publishedAt)}`}; it runs ${periodWords(period)}`,
  };
}

/**
 * The whole live workflow against what Gate B approved: its steps (another published version), its triggers and their
 * settings, the filters of the audiences it runs on, its budget and failure handling. What no record covers is a note.
 */
function driftItems(f: Factory, live: LivePlay, state: LiveState, read: ReadJson, byPause: ReadonlySet<string>): { items: InboxItem[]; notes: string[]; unread: string[] } {
  const { play, ref } = live;
  const base = { client: play.client, play: ref, kind: "drift" as const, next: `gw idea ${play.client} "change ${ref}: bring in what was edited in Clay"` };
  const items: InboxItem[] = [];
  const unread: string[] = [];
  if (state.publishedSnapshotId !== live.publishedSnapshotId) {
    let steps: string[] = [];
    let detail: string;
    try {
      if (!live.publishedSnapshotId) throw new Error("the publish record names no version");
      steps = graphChanges(readSnapshotGraph(read, live.workflowId, live.publishedSnapshotId), readSnapshotGraph(read, live.workflowId, state.publishedSnapshotId!));
      detail = steps.length ? `${steps.join("; ")}.` : "No step differs between the two versions.";
    } catch (e) {
      detail = `What changed in it couldn't be read: ${(e as Error).message}.`;
      unread.push(`what changed in the version Clay runs now couldn't be read: ${(e as Error).message}`);
    }
    items.push({ ...base, key: `drift:${ref}`, facts: state.publishedSnapshotId!,
      title: `edited in Clay since Gate B${steps.length ? `: ${steps[0]}${steps.length > 1 ? ` and ${plural(steps.length - 1, "more change")}` : ""}` : ""}; its contract no longer covers it`,
      detail: `${detail} published.json names ${live.publishedSnapshotId ?? "no version"}; Clay runs ${state.publishedSnapshotId}.` });
  }
  // A function has no approved triggers of its own: its steps are what was approved.
  if (live.kind === "function") return { items, notes: [], unread };
  // A setting Clay didn't show is not a setting that stayed the same.
  for (const t of state.triggers) if (t.unread) unread.push(`Clay didn't show ${t.unread.join(" and ")} of its ${t.type} trigger ${t.id}, so a change to it can't be seen`);
  const approved = approvedState(f, live);
  const gaps = "state" in approved ? approved.gaps : "gap" in approved ? [approved.gap] : [];
  if (gaps.length) {
    items.push({ ...base, key: `drift:${ref}:uncompared`, facts: gaps.join("|"), title: `${gaps.length === 1 ? "part of it" : `${gaps.length} parts of it`} can't be compared with what Gate B approved: ${gaps[0]}`, detail: `${gaps.join("; ")}.`,
      next: `gw inbox ack drift:${ref}:uncompared --reason "<why that is fine>"` });
  }
  if (!("state" in approved)) return { items, notes: [], unread: "broken" in approved ? [...unread, approved.broken] : unread };
  for (const x of stateChanges(approved.state, state)) items.push({ ...base, key: `drift:${ref}:${x.key}`, facts: x.facts, title: `${x.text}; nobody approved that` });
  for (const t of state.triggers) {
    if (t.status === "paused" && !byPause.has(t.id) && approved.state.triggers.some((x) => x.id === t.id)) items.push({ ...base, key: `drift:${ref}:paused:${t.id}`, facts: "paused", title: `its ${t.type} trigger is paused in Clay, and something else still starts it`, next: `gw inbox ack drift:${ref}:paused:${t.id} --reason "<why it is paused>"` });
  }
  return { items, notes: [], unread };
}

/**
 * The functions a published play's workflow calls. For each workflow function, whether its published contract still
 * matches what its workflow returns (ORCHID-293); for every function, whether its contract or version changed since
 * Gate B recorded it (ORCHID-294). Each finding is a `drift` item; what can't be compared is a note, never a pass.
 */
export function checkPlayFunctions(f: Factory, { play, workflowId }: LivePlay): { items: InboxItem[]; notes: string[]; unread: string[]; functions: string[] } {
  const ref = refString(play);
  const { read } = liveReader(f, play.client);
  let graph: unknown;
  try {
    graph = read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  } catch (e) {
    const why = `couldn't read ${workflowId}'s graph to compare the functions it calls: ${(e as Error).message}`;
    return { items: [], notes: [why], unread: [why], functions: [] };
  }
  // The live workflow's steps, just read: whether they hold the values a person gave (gw show and gw recheck say it).
  const built = shownSnapshot(f, play);
  if (built && missingValues(f, play).length) noteDraftValues(f, play, built.snapshotId, graph, givenValues(f, play));
  const called = calledFunctions(graph);
  const items: InboxItem[] = [];
  const notes: string[] = [];
  const unread: string[] = [];
  const couldNot = (why: string) => {
    notes.push(why);
    unread.push(why);
  };
  const record = loadFunctionRecord(f, play);
  if (called.length && !record) {
    notes.push(`no recorded contract for the ${called.length === 1 ? "function" : `${called.length} functions`} it calls (${called.map((x) => x.id).join(", ")}): it passed Gate B before Greenware recorded them, so a re-published function can't be detected`);
  } else if (record?.error) {
    notes.push(`its Gate B record of the functions it calls is incomplete (${record.error}), so a re-published function can't be detected`);
  }
  for (const fn of called) {
    let now: RecordedFunction;
    try {
      now = currentFunction(read, fn);
    } catch (e) {
      couldNot(`couldn't compare the function ${fn.id} (node "${fn.node}"): it couldn't be read: ${(e as Error).message}`);
      continue;
    }
    const was = record?.functions.find((x) => x.id === fn.id);
    const change = was ? recordedChange(was, now) : null;
    if (change) {
      items.push({
        client: play.client, play: ref, key: `drift:${ref}:fn-changed:${fn.id}`, kind: "drift",
        title: `calls ${now.name}, which changed since Gate B: ${change.summary}; re-run Verify`,
        facts: change.facts,
        next: `gw idea ${play.client} ${quoted(visible(`re-verify ${ref} against ${now.name}'s new version`))}`,
        detail: `A function call always runs the latest published version, so this play now runs it. Gate B recorded it on ${day(record!.recordedAt)}; see it now with gw clay --client ${play.client} functions get ${fn.kind === "workflow_function" ? "workflow:" : ""}${fn.id}.`,
      });
    }
    if (fn.kind !== "workflow_function") continue;
    const c = checkWorkflowFunction(read, fn.id, now.outputs);
    if (c.status === "unknown") couldNot(`couldn't compare the function ${now.name} (${fn.id}) with its workflow: ${c.reason}`);
    if (c.status !== "drift") continue;
    items.push({
      client: play.client, play: ref, key: `drift:${ref}:fn:${fn.id}`, kind: "drift",
      title: `calls ${now.name}, whose published contract drifted: ${driftSummary(c)}; ${REFRESH_FIX}`,
      facts: `+${c.returnedNotInContract.join(",")}|-${c.inContractNotReturned.join(",")}`,
      next: `gw clay --client ${play.client} functions get workflow:${fn.id}`,
      detail: `A play can only map outputs the contract lists, and Clay won't update it on publish. Compared with ${c.comparedWith}.`,
    });
  }
  return { items, notes, unread, functions: called.map((x) => x.id) };
}

/** The version of a play that is live, and the opt-out lists its steps hold when Build's record doesn't answer for that version: the inbox compares them with the saved lists (opt-outs.ts). */
function heldInClay(f: Factory, live: LivePlay, { read, map }: Reads): { held: Pick<PlayCheck, "versions" | "lists" | "deleted">; unread: string[] } {
  const now = liveNow(f, live.play.client, read, live.workflowId, map().map);
  if (!now) return { held: {}, unread: heldNow(f, live.play, live.workflowId, null).unsure.length ? ["couldn't read its live steps, so nobody can tell which opt-out lists it holds"] : [] };
  if (now.deleted) return { held: { versions: [], deleted: true }, unread: [] };
  let lists: StepLists | null = null;
  let looked = false;
  const { undated, unsure, settled } = heldNow(f, live.play, live.workflowId, { ...now, steps: () => ((looked = true), (lists = now.steps())) });
  // Build's record answers for the version that is live, as it does when nobody looked: there is nothing to add to it.
  if (!looked && !undated.length && !unsure.length && !settled) return { held: {}, unread: [] };
  return { held: { versions: now.versions, ...(lists ? { lists } : {}) }, unread: [] };
}

/** Check everything one client has live and cache the result. A play that can't be read is recorded with why. */
export function checkClient(f: Factory, client: string, opts: { now?: Date } = {}): ClientCheck {
  const now = opts.now ?? new Date();
  const plays: PlayCheck[] = [];
  const lives = livePlays(f, client);
  const { read, tryRead } = liveReader(f, client);
  const since = Math.min(now.getTime(), ...lives.flatMap((x) => (isUnread(x) ? [] : [windowStart(x, now)])));
  const reads: Reads = { read, tryRead, credits: runCredits(read, since), map: sharedMap(f, { client, id: lives[0]?.ref.split("/")[1] ?? "" }, "gw check") };
  const running: Array<{ live: LivePlay; snapshotId: string; check: PlayCheck }> = [];
  for (const live of lives) {
    // Whatever is wrong with the function, and also when gw pause stopped it: its source runs on its own.
    const source = checkSource(f, live.play, reads);
    const besides = { items: source.items, ...(source.unread.length ? { notes: source.unread, unread: source.unread } : {}) };
    if (isUnread(live)) {
      plays.push({ play: live.ref, workflowId: "", ...besides, error: live.problem });
      continue;
    }
    try {
      const got = checkPlay(f, live, now, reads);
      // A workflow that's off runs nothing, so what its functions return doesn't matter until it's back on.
      const fns = got.running ? checkPlayFunctions(f, live) : { items: [], notes: [], unread: [], functions: [] };
      const held = heldInClay(f, live, reads);
      const notes = [...got.notes, ...fns.notes, ...held.unread, ...source.unread];
      const unread = [...got.unread, ...fns.unread, ...held.unread, ...source.unread];
      const check: PlayCheck = { play: live.ref, workflowId: live.workflowId, items: [...got.items, ...fns.items, ...source.items], ...(notes.length ? { notes } : {}), ...(unread.length ? { unread } : {}), ...(got.paused ? { paused: got.paused } : {}), ...(fns.functions.length ? { functions: fns.functions } : {}), ...held.held };
      plays.push(check);
      if (got.running) running.push({ live, snapshotId: got.running, check });
    } catch (e) {
      const lost = setupLoss(f, live);
      // Left out of the comparison below, where silence would read as "writes nowhere another play does".
      const error = (e as Error).message.replaceAll(`${f.root}/`, "");
      const unread = [...source.unread, ...(lost && lives.length > 1 ? [error.includes(lost.problem) ? `its ${NO_OVERLAPS} either` : lost.line] : [])];
      plays.push({ play: live.ref, workflowId: live.workflowId, ...besides, error, ...(unread.length ? { unread } : {}) });
    }
  }
  // A play whose own state can't be read may still run in Clay: named here, or nobody would know it isn't watched.
  for (const { ref } of listPlaysWithProblems(f, client).problems) {
    if (existsSync(join(playDir(f, ref), "published.json"))) plays.push({ play: refString(ref), workflowId: "", items: [], error: "its state.json can't be read, and it published to Clay: run gw doctor" });
  }
  addOverlaps(f, read, running);
  // Names, steps and errors come from Clay, and all of this is printed: nothing in it may act on a terminal.
  const result: ClientCheck = { client, checkedAt: now.toISOString(), ...clean({ plays }), ...waiting(f, client, clean(plays), now) };
  writeJson(checkCachePath(f, client), result);
  return result;
}

/**
 * Since when each item, and a play that can't be checked, has waited. An item keeps its time while every check still
 * finds it; a new edit in Clay, or new facts on one a person had acknowledged, is a new one.
 */
function waiting(f: Factory, client: string, plays: PlayCheck[], now: Date): Pick<ClientCheck, "found" | "unreadSince"> {
  const before = loadCheck(f, client);
  const was = new Map(before?.plays.flatMap((p) => p.items.map((x) => [x.key, x] as const)));
  const acks = loadAcks(f, client);
  const found: Record<string, string> = {};
  for (const x of plays.flatMap((p) => p.items)) {
    const old = was.get(x.key);
    const same = old && (itemFacts(old) === itemFacts(x) || (x.kind !== "drift" && !activeAck(acks, old, now)));
    found[x.key] = (same && before?.found?.[x.key]) || now.toISOString();
  }
  const cannot = plays.some((p) => couldNotCheck(p).length > 0);
  return { ...(Object.keys(found).length ? { found } : {}), ...(cannot ? { unreadSince: before?.unreadSince ?? now.toISOString() } : {}) };
}

const NO_OVERLAPS = "overlaps with the client's other live plays couldn't be checked";

/** That a live play's overlaps can't be told, because its setup.json, which names the fields it writes, can't be read; null when it can, or there is none. The file comes first: a terminal cuts the line. */
function setupLoss(f: Factory, live: LivePlay): { problem: string; line: string } | null {
  try {
    loadSetup(f, live.play);
    return null;
  } catch (e) {
    const { file, problem } = damageFrom(f, live.play, e);
    return { problem, line: `${file} can't be read, so its ${NO_OVERLAPS}: ${problem.replace(`${file} `, "it ")}. Restore it from git` };
  }
}

/** Compare where the plays that are running write. One alone has nothing to overlap with, so nothing is read for it. */
function addOverlaps(f: Factory, read: ReadJson, running: Array<{ live: LivePlay; snapshotId: string; check: PlayCheck }>): void {
  if (running.length < 2) return;
  const lost = new Map(running.map(({ live }) => [live.ref, setupLoss(f, live)]));
  const fields = new Map(running.flatMap(({ live }) => (lost.get(live.ref) ? [] : Object.entries(loadSetup(f, live.play)?.fields ?? {}).map(([name, id]) => [id, name] as const))));
  const writes: Writes[] = [];
  for (const { live, snapshotId, check } of running) {
    const unreadable = lost.get(live.ref)?.line;
    if (unreadable) {
      check.unread = [...(check.unread ?? []), unreadable];
      continue;
    }
    try {
      writes.push({ ref: live.ref, publishedAt: live.publishedAt, to: writesOf(readSnapshotGraph(read, live.workflowId, snapshotId).nodes, fields) });
    } catch (e) {
      const why = `couldn't compare where it writes with the client's other live plays: ${(e as Error).message}`;
      check.notes = [...(check.notes ?? []), why];
      check.unread = [...(check.unread ?? []), why];
    }
  }
  for (const item of overlapItems(writes)) running.find((x) => x.live.ref === item.play)!.check.items.push(item);
}

/** Every client. One whose files can't be read is reported like a play that can't be, and never keeps the others from being checked. */
export function checkAll(f: Factory, opts: { now?: Date } = {}): ClientCheck[] {
  return listClients(f).map((client) => {
    try {
      return checkClient(f, client, opts);
    } catch (e) {
      return { client, checkedAt: (opts.now ?? new Date()).toISOString(), plays: [{ play: client, workflowId: "", items: [], error: (e as Error).message }] };
    }
  });
}

/** The cached items for the inbox (no Clay call). A play gw pause has stopped since that check no longer does what it found. */
export function checkedItems(f: Factory, client?: string): InboxItem[] {
  return (client ? [client] : listClients(f)).flatMap((c) => {
    const cached = loadCheck(f, c);
    const stopped = (id: string) => {
      const at = provenPause(f, { client: c, id })?.verifiedAt;
      return at !== undefined && at > cached!.checkedAt;
    };
    // An overlap names the other play last in its key, and stopping either one ends it.
    return cached?.plays.flatMap((p) => p.items.filter((x) => (aboutSource(x, { client: c, id: p.play.split("/")[1]! }) || !stopped(p.play.split("/")[1]!)) && !(x.kind === "overlap" && stopped(x.key.split(":").at(-1)!)))) ?? [];
  });
}

/** What the last gw check found of this play, for views that never call Clay. Null when none has looked since it went live. */
export function lastCheckOf(f: Factory, play: PlayState): { at: string; found: Pick<InboxItem, "key" | "kind" | "title" | "next">[]; couldNotCheck: string[] } | null {
  const live = livePlay(f, play);
  if (!live) return null;
  const ref = refString(play);
  const last = loadCheck(f, play.client);
  const mine = last?.plays.find((p) => p.play === ref);
  if (!last || !mine || (!isUnread(live) && live.publishedAt > last.checkedAt)) return null;
  const acks = loadAcks(f, play.client);
  const found = checkedItems(f, play.client).filter((x) => x.play === ref && !activeAck(acks, x));
  return { at: last.checkedAt, found: found.map(({ key, kind, title, next }) => ({ key, kind, title, next })), couldNotCheck: couldNotCheck(mine) };
}

/** What is known of a function play's source workflow, and who read it: the last check that could, else Publish. Null when it isn't live, or a person said that it may be. */
export function sourceKnown(f: Factory, play: PlayState): { live: boolean; by: "check" | "publish" } | null {
  const last = lastCheckOf(f, play);
  if (last?.found.some((x) => aboutSource(x, play))) return { live: true, by: "check" };
  if (!play.liveNotes || (last && !last.couldNotCheck.length)) return null;
  return { live: play.liveNotes.lines.length > 0, by: "publish" };
}

/** Since when each item of the last check has waited, and since when a play of the client couldn't be checked. */
export const checkWaits = (f: Factory, client: string): { found: Record<string, string>; unreadSince?: string } => {
  const last = loadCheck(f, client);
  return { found: last?.found ?? {}, ...(last?.unreadSince ? { unreadSince: last.unreadSince } : {}) };
};

/** What the last check could not read, so the inbox never reads silence as "all clear". */
export function checkProblems(f: Factory, client?: string): Array<{ play: string; error: string }> {
  return (client ? [client] : listClients(f)).flatMap((c) => loadCheck(f, c)?.plays.flatMap((p) => couldNotCheck(p).map((error) => ({ play: p.play, error }))) ?? []);
}

/** Published workflows the inbox can't speak for: never checked. */
export function uncheckedPlays(f: Factory, client?: string): string[] {
  return (client ? [client] : listClients(f)).flatMap((c) => {
    const cached = new Set(loadCheck(f, c)?.plays.map((p) => p.play) ?? []);
    return livePlays(f, c).filter((p) => p.play.status !== "retired" && !cached.has(p.ref)).map((p) => p.ref);
  });
}

/** When a client was last checked (ISO), or null. */
export function lastChecked(f: Factory, client?: string): string | null {
  const times = (client ? [client] : listClients(f)).map((c) => loadCheck(f, c)?.checkedAt).filter((x): x is string => !!x).sort();
  return times[0] ?? null;
}
