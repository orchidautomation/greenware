/**
 * The post-publish check (ORCHID-280): `gw check` reads each published workflow in Clay and records what needs a
 * person (broken, off, drift, spend, quiet) in a cache, so `gw inbox` lists it without calling Clay.
 *
 * Read-only by construction: every call goes through clayx as a person's read (stage "human", which clayx only
 * lets read), and this module refuses any command that does not classify as `read` before it is sent. Each call
 * lands in the client's ledger like any other. No play is named on the call, so a check every few minutes never
 * grows a play's event log.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { classify } from "../clay/classes.ts";
import { clayx } from "../clay/clayx.ts";
import { creditEstimate } from "./credits.ts";
import { calledFunctions, checkWorkflowFunction, driftSummary, REFRESH_FIX } from "./function-contracts.ts";
import { currentFunction, loadFunctionRecord, type RecordedFunction, recordedChange } from "./function-records.ts";
import { type Factory, listClients, loadClient } from "./factory.ts";
import { writeJson } from "./fsutil.ts";
import type { InboxItem } from "./inbox.ts";
import { listPlays, playDir, refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";

/** How many recent runs decide broken and spend. */
const RECENT = 5;
/** Spend is flagged at this multiple of the estimate. */
export const SPEND_RATIO = 1.5;
/** A schedule is quiet when nothing ran for this many periods. */
const QUIET_PERIODS = 2;
const HOUR = 3_600_000;

const PublishedWorkflow = z.looseObject({ workflowId: z.string().min(1), publishedSnapshotId: z.string().nullable(), publishedAt: z.string() });
type Published = z.infer<typeof PublishedWorkflow>;

/** One play's result: the items it raised, or why it could not be checked (never read as "all clear"). */
export interface PlayCheck {
  play: string;
  workflowId: string;
  items: InboxItem[];
  error?: string;
  /** What the check couldn't compare (a called function's contract, say), so silence is never read as "fine". */
  notes?: string[];
  /** The function ids the play's live graph calls, for `gw client callers`. */
  functions?: string[];
}

export interface ClientCheck {
  client: string;
  checkedAt: string;
  plays: PlayCheck[];
}

const CacheFile = z.object({
  client: z.string(),
  checkedAt: z.string(),
  plays: z.array(z.object({ play: z.string(), workflowId: z.string(), items: z.array(z.looseObject({ key: z.string(), kind: z.string(), client: z.string(), title: z.string() })), error: z.string().optional(), notes: z.array(z.string()).optional(), functions: z.array(z.string()).optional() })),
});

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

/** A play the check watches: a workflow play that finished publishing and has its publish record. */
function published(f: Factory, play: PlayState): Published | null {
  if (play.status !== "done" || play.deliverable !== "workflow") return null;
  const path = join(playDir(f, play), "published.json");
  if (!existsSync(path)) return null;
  try {
    return PublishedWorkflow.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/** Clay's reads, failing loudly. Anything that is not a `read` is refused here, before clayx sees it. */
function reader(f: Factory, client: string) {
  const o = { factory: f, client: loadClient(f, client), stage: "human" as const, mode: f.config.clay };
  return (args: string[]): unknown => {
    const cls = classify(args).cls;
    if (cls !== "read") throw new Error(`gw check only reads; refused \`clay ${args.join(" ")}\` (${cls})`);
    const r = clayx(args, o);
    if (r.exitCode !== 0) throw new Error(`\`clay ${args.slice(0, 3).join(" ")}\` failed (exit ${r.exitCode}): ${r.stderr.trim().split("\n").at(-1)?.slice(0, 160) ?? ""}`);
    return r.json;
  };
}

interface Run {
  runId: string;
  status: string;
  createdAt?: string;
}
type Trigger = { id: string; triggerType?: string; status?: string; scheduleConfig?: unknown; settings?: { scheduleConfig?: unknown } };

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
/** Runs whose credits are read (one `runs get` each); the rest of the window is priced at their mean. */
const PRICED_RUNS = 20;
const times = (r: number) => (r < 10 ? r.toFixed(1) : String(Math.round(r)));

/**
 * Spend against what the test runs measured (or, for a play none was measured for, Clay's estimate). A run is one
 * workflow run for one input record, so two comparisons: what the runs since publish cost against the per-run figure
 * times the runs observed, and that total against the monthly figure, prorated over the window (at least a week,
 * so one early batch isn't read as a month's overspend). The worse of the two is reported. The estimate of a
 * fan-out graph is a per-item floor, so there is nothing to compare a run with until one was measured.
 */
function spendItem(f: Factory, read: (args: string[]) => unknown, play: PlayState, pub: Published, runs: Run[], now: Date): Pick<InboxItem, "title" | "facts" | "detail"> | null {
  const est = creditEstimate(f, play);
  if (!est) return null;
  const perRun = est.atLeast ? null : est.total;
  const measured = est.source === "measured";
  const from = Math.max(Date.parse(pub.publishedAt), now.getTime() - 30 * DAY);
  const window = runs.filter((r) => r.status !== "cancelled" && (!r.createdAt || Date.parse(r.createdAt) >= from));
  if (!window.length || (!perRun && !est.perMonth)) return null;
  const priced = window.slice(0, PRICED_RUNS).map((r) => {
    const got = read(["workflows", "runs", "get", r.runId]) as { dataCreditsUsed?: number; actionCreditsUsed?: number } | undefined;
    return (got?.dataCreditsUsed ?? 0) + (got?.actionCreditsUsed ?? 0);
  });
  const spent = Math.round((priced.reduce((a, b) => a + b, 0) / priced.length) * window.length);
  const days = Math.max(7, (now.getTime() - from) / DAY);
  const checks = [
    perRun ? { ratio: spent / (perRun * window.length), title: (r: number) => `${window.length} run${window.length === 1 ? "" : "s"} cost ~${spent} credits, ${times(r)}× the ~${perRun}/run ${measured ? "measured in tests" : "estimate"}` } : null,
    est.perMonth ? { ratio: spent / ((est.perMonth * Math.min(days, 30)) / 30), title: (r: number) => `~${spent} credits since ${day(new Date(from).toISOString())}, ${times(r)}× the ~${est.perMonth}/month ${measured ? "projected from tests" : "estimate"}` } : null,
  ].filter((c): c is NonNullable<typeof c> => !!c && Number.isFinite(c.ratio));
  const worst = checks.sort((a, b) => b.ratio - a.ratio)[0];
  if (!worst || worst.ratio < SPEND_RATIO) return null;
  return {
    title: worst.title(worst.ratio),
    // Acknowledged spend comes back when it doubles again, not on every new run.
    facts: `x${Math.floor(Math.log2(worst.ratio))}`,
    detail: `${priced.length} of ${window.length} runs since ${day(new Date(from).toISOString())} read for credits${window.length > priced.length ? "; the rest priced at their mean" : ""}.`,
  };
}

/** Check one published play: what's wrong with its live workflow, worst first. Throws when Clay can't be read. */
export function checkPlay(f: Factory, play: PlayState, pub: Published, now: Date = new Date()): InboxItem[] {
  const ref = refString(play);
  const read = reader(f, play.client);
  const wf = pub.workflowId;
  const clay = `gw clay --client ${play.client}`;
  const base = { client: play.client, play: ref };
  const items: InboxItem[] = [];

  const live = read(["workflows", "get", wf]) as { publishedSnapshotId?: string | null } | undefined;
  const triggers = ((read(["workflows", "triggers", "list", "--workflow-id", wf]) as { data?: Trigger[] } | undefined)?.data ?? []);
  // Runs since publish: the draft's Verify test runs came before it and say nothing about the live workflow.
  const runs = ((read(["workflows", "runs", "list", wf, "--limit", "100"]) as { data?: Run[] } | undefined)?.data ?? [])
    .filter((r) => !r.createdAt || r.createdAt >= pub.publishedAt);
  const settled = runs.filter((r) => ["completed", "failed", "cancelled"].includes(r.status)).slice(0, RECENT);

  // off: nothing published, or every trigger paused. A workflow that's off can't be broken, quiet or overspending.
  const paused = triggers.filter((t) => t.status === "paused");
  if (!live?.publishedSnapshotId) {
    items.push({ ...base, key: `off:${ref}`, kind: "off", title: `off in Clay: unpublished since Greenware published it on ${day(pub.publishedAt)}`, facts: "unpublished",
      next: `gw inbox ack off:${ref} --reason "<why it is off>"`, detail: "Confirm it was meant to be turned off, or publish it again in Clay." });
    return items;
  }
  if (triggers.length && paused.length === triggers.length) {
    items.push({ ...base, key: `off:${ref}`, kind: "off", title: `off in Clay: ${paused.length === 1 ? "its trigger is" : `all ${paused.length} triggers are`} paused`, facts: `paused:${paused.map((t) => t.id).sort().join(",")}`,
      next: `gw inbox ack off:${ref} --reason "<why it is paused>"`, detail: "Confirm it was meant to be paused, or resume the trigger in Clay." });
    return items;
  }

  const failed = settled.filter((r) => r.status === "failed");
  if (settled.length && (settled[0]!.status === "failed" || failed.length * 2 >= settled.length) && failed.length) {
    items.push({ ...base, key: `broken:${ref}`, kind: "broken", since: failed.at(-1)?.createdAt, facts: `${failed.length}/${settled.length}:${failed[0]!.runId}`,
      title: `${failed.length} of the last ${settled.length} run${settled.length === 1 ? "" : "s"} failed`, next: `${clay} workflows runs get ${failed[0]!.runId}` });
  }

  if (live.publishedSnapshotId !== pub.publishedSnapshotId) {
    items.push({ ...base, key: `drift:${ref}`, kind: "drift", facts: live.publishedSnapshotId,
      title: "edited in Clay since Gate B; its contract no longer covers it",
      next: `gw idea ${play.client} "change ${ref}: bring in what was edited in Clay"`, detail: `published.json names ${pub.publishedSnapshotId}; Clay runs ${live.publishedSnapshotId}.` });
  }

  const spend = spendItem(f, read, play, pub, runs, now);
  if (spend) items.push({ ...base, key: `spend:${ref}`, kind: "spend", ...spend, next: `${clay} workflows analysis runs ${wf}` });

  const periods = triggers.filter((t) => t.status !== "paused").map((t) => schedulePeriodHours(t.settings?.scheduleConfig ?? t.scheduleConfig)).filter((h): h is number => h !== null);
  if (periods.length) {
    const period = Math.min(...periods);
    const last = runs[0]?.createdAt ?? null;
    const from = last ?? pub.publishedAt;
    if (now.getTime() - Date.parse(from) > period * HOUR * QUIET_PERIODS + HOUR) {
      items.push({ ...base, key: `quiet:${ref}`, kind: "quiet", since: from, facts: runs[0]?.runId ?? "none",
        title: last ? `no run since ${day(last)}; it runs ${periodWords(period)}` : `no run since it was published on ${day(pub.publishedAt)}; it runs ${periodWords(period)}`,
        next: `${clay} workflows triggers list --workflow-id ${wf}` });
    }
  }
  return items;
}

/**
 * The functions a published play's workflow calls. For each workflow function, whether its published contract still
 * matches what its workflow returns (ORCHID-293); for every function, whether its contract or version changed since
 * Gate B recorded it (ORCHID-294). Each finding is a `drift` item; what can't be compared is a note, never a pass.
 */
export function checkPlayFunctions(f: Factory, play: PlayState, pub: Published): { items: InboxItem[]; notes: string[]; functions: string[] } {
  const ref = refString(play);
  const read = reader(f, play.client);
  let graph: unknown;
  try {
    graph = read(["workflows", "graph", "get", pub.workflowId, "--mode", "full"]);
  } catch (e) {
    return { items: [], notes: [`couldn't read ${pub.workflowId}'s graph to compare the functions it calls: ${(e as Error).message}`], functions: [] };
  }
  const called = calledFunctions(graph);
  const items: InboxItem[] = [];
  const notes: string[] = [];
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
      notes.push(`couldn't compare the function ${fn.id} (node "${fn.node}"): it couldn't be read: ${(e as Error).message}`);
      continue;
    }
    const was = record?.functions.find((x) => x.id === fn.id);
    const change = was ? recordedChange(was, now) : null;
    if (change) {
      items.push({
        client: play.client, play: ref, key: `drift:${ref}:fn-changed:${fn.id}`, kind: "drift",
        title: `calls ${now.name}, which changed since Gate B: ${change.summary}; re-run Verify`,
        facts: change.facts,
        next: `gw idea ${play.client} "re-verify ${ref} against ${now.name}'s new version"`,
        detail: `A function call always runs the latest published version, so this play now runs it. Gate B recorded it on ${day(record!.recordedAt)}; see it now with gw clay --client ${play.client} functions get ${fn.kind === "workflow_function" ? "workflow:" : ""}${fn.id}.`,
      });
    }
    if (fn.kind !== "workflow_function") continue;
    const c = checkWorkflowFunction(read, fn.id, now.outputs);
    if (c.status === "unknown") notes.push(`couldn't compare the function ${now.name} (${fn.id}) with its workflow: ${c.reason}`);
    if (c.status !== "drift") continue;
    items.push({
      client: play.client, play: ref, key: `drift:${ref}:fn:${fn.id}`, kind: "drift",
      title: `calls ${now.name}, whose published contract drifted: ${driftSummary(c)}; ${REFRESH_FIX}`,
      facts: `+${c.returnedNotInContract.join(",")}|-${c.inContractNotReturned.join(",")}`,
      next: `gw clay --client ${play.client} functions get workflow:${fn.id}`,
      detail: `A play can only map outputs the contract lists, and Clay won't update it on publish. Compared with ${c.comparedWith}.`,
    });
  }
  return { items, notes, functions: called.map((x) => x.id) };
}

/** Check every published workflow of one client and cache the result. A play that can't be read is recorded with why. */
export function checkClient(f: Factory, client: string, opts: { now?: Date } = {}): ClientCheck {
  const plays: PlayCheck[] = [];
  for (const play of listPlays(f, client)) {
    const pub = published(f, play);
    if (!pub) continue;
    try {
      const items = checkPlay(f, play, pub, opts.now);
      // A workflow that's off runs nothing, so what its functions return doesn't matter until it's back on.
      const fns = items.some((x) => x.kind === "off") ? { items: [], notes: [], functions: [] } : checkPlayFunctions(f, play, pub);
      plays.push({
        play: refString(play), workflowId: pub.workflowId, items: [...items, ...fns.items],
        ...(fns.notes.length ? { notes: fns.notes } : {}), ...(fns.functions.length ? { functions: fns.functions } : {}),
      });
    } catch (e) {
      plays.push({ play: refString(play), workflowId: pub.workflowId, items: [], error: (e as Error).message });
    }
  }
  const result = { client, checkedAt: (opts.now ?? new Date()).toISOString(), plays };
  writeJson(checkCachePath(f, client), result);
  return result;
}

export function checkAll(f: Factory, opts: { now?: Date } = {}): ClientCheck[] {
  return listClients(f).map((c) => checkClient(f, c, opts));
}

/** The cached items for the inbox (no Clay call). */
export function checkedItems(f: Factory, client?: string): InboxItem[] {
  return (client ? [client] : listClients(f)).flatMap((c) => loadCheck(f, c)?.plays.flatMap((p) => p.items) ?? []);
}

/** What the last check could not read, so the inbox never reads silence as "all clear". */
export function checkProblems(f: Factory, client?: string): Array<{ play: string; error: string }> {
  return (client ? [client] : listClients(f)).flatMap((c) => loadCheck(f, c)?.plays.flatMap((p) => (p.error ? [{ play: p.play, error: p.error }] : [])) ?? []);
}

/** Published workflows the inbox can't speak for: never checked. */
export function uncheckedPlays(f: Factory, client?: string): string[] {
  return (client ? [client] : listClients(f)).flatMap((c) => {
    const cached = new Set(loadCheck(f, c)?.plays.map((p) => p.play) ?? []);
    return listPlays(f, c).filter((p) => published(f, p) && !cached.has(refString(p))).map(refString);
  });
}

/** When a client was last checked (ISO), or null. */
export function lastChecked(f: Factory, client?: string): string | null {
  const times = (client ? [client] : listClients(f)).map((c) => loadCheck(f, c)?.checkedAt).filter((x): x is string => !!x).sort();
  return times[0] ?? null;
}
