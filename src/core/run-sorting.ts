import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ClayCallOptions, clayx } from "../clay/clayx.ts";
import type { Factory } from "./factory.ts";
import { FactoryError } from "./fsutil.ts";
import { heldPublish, isPublishCall, type LedgerCall, readLedger } from "./ledger.ts";
import { isUnread, livePlay } from "./live-plays.ts";
import { playDir, refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { lostOfClient } from "./spent-record.ts";

/** A workflow's runs of one status. `unknown`: they may be tests. */
export interface RunsByOrigin {
  live: string[];
  tests: string[];
  unknown: string[];
}
/** The runs of the status asked for. `why` says what Greenware is missing to tell the unknown ones; `others` has the runs of every other status. */
export interface SortedRuns extends RunsByOrigin {
  why: string[];
  published: boolean;
  others: Map<string, RunsByOrigin>;
}

/** Starts a run to test a draft. `triggers csv run` isn't one: it runs the published workflow on real rows. */
const TESTS = ["test-data run", "runs test", "nodes test"];
const isTest = (args: string[]) => args[0] === "workflows" && TESTS.includes(args.slice(1, 3).join(" "));
const isApproval = (args: string[]) => args.slice(0, 2).join(" ") === "approvals approve";
const isHelp = (args: string[]) => args.includes("--help") || args.includes("-h");
/** Exit codes after which Clay may have done the work all the same (ledger.ts). */
const MAYBE_DONE = [0, 1, 5, 81];
/** How far from a test call's line in the ledger its runs can have started: no call takes this long, and clocks differ. */
const AROUND_MS = 60 * 60_000;

/** When the play went live: nothing before `maybe` did, and everything from `sure` on had. */
interface WentLive { maybe: number; sure: number; recorded: boolean }

function wentLive(f: Factory, play: PlayState, workflowId: string, ledger: ReturnType<typeof readLedger>, publishedAt: number): WentLive {
  const mine = (e: { play: string | null; mode: string; stage: string; args: string[] }) => e.mode === f.config.clay && e.play === refString(play) && isPublishCall(e) && !isHelp(e.args);
  const holding = new Map(ledger.calls.flatMap((c) => (mine(c) && heldPublish(c) ? [[heldPublish(c)!, c.args[2]]] : [])));
  const ofWorkflow = (args: string[]) => (isApproval(args) ? holding.get(args[2]!) ?? workflowId : args[2]) === workflowId;
  const answered = ledger.calls.filter((c) => mine(c) && ofWorkflow(c.args) && !c.denied && !heldPublish(c) && !c.refused && MAYBE_DONE.includes(c.exitCode) && c.unanswered !== false && c.resolution?.outcome !== "did-not-happen");
  const cut = [...ledger.interrupted, ...ledger.inFlight, ...ledger.resolved.filter((r) => r.resolution.outcome === "happened")].filter((s) => mine(s) && ofWorkflow(s.args));
  const times = (list: string[]) => list.map((x) => Date.parse(x)).filter(Number.isFinite);
  // published.json is a plain file, written after the publish: a time in it from before the publish call is believed of nothing.
  const done = times(answered.filter((c) => c.exitCode === 0).map((c) => c.ts));
  const sure = done.length ? Math.min(...done) : publishedAt;
  const from = [publishedAt, ...times([...answered.map((c) => c.began ?? c.ts), ...cut.map((s) => s.ts)])];
  if (recovered(f, play)) {
    // published.json has the time it was found live. The publish itself came earlier: within a Publish of the signed state.
    const attempts = times(play.attempts.filter((a) => a.stage === "publish").map((a) => a.startedAt));
    from.push(...(attempts.length || (from.length > 1 && !ledger.unread.length) ? attempts : [-Infinity]));
  }
  return { maybe: Math.min(sure, ...from), sure, recorded: answered.length + cut.length > 0 };
}

/** Publish was cut off, and a later run found the workflow live: `publishedAt` is when it was found. */
function recovered(f: Factory, play: PlayState): boolean {
  const path = join(playDir(f, play), "published.json");
  return existsSync(path) && (JSON.parse(readFileSync(path, "utf8")) as { recoveredAfterInterruption?: unknown }).recoveredAfterInterruption === true;
}

/** Test calls that may have started runs nobody named: Clay didn't say, an older gw didn't write it down, or the answer never came. */
function unnamedTests(ledger: ReturnType<typeof readLedger>, ours: (e: { play: string | null; mode: string; args: string[] }) => boolean): { ts: string }[] {
  const mayTest = (c: LedgerCall) => isTest(c.args) || (isApproval(c.args) && !isPublishCall(c));
  const silent = (c: LedgerCall) => !Array.isArray(c.started) && !c.denied && c.resolution?.outcome !== "did-not-happen" && (c.started === null || (c.exitCode === 0 || (c.unanswered ?? MAYBE_DONE.includes(c.exitCode))));
  return [
    ...ledger.calls.filter((c) => ours(c) && !isHelp(c.args) && mayTest(c) && silent(c)),
    ...[...ledger.interrupted, ...ledger.inFlight, ...ledger.resolved.filter((r) => r.resolution.outcome === "happened")].filter((s) => ours(s) && (isTest(s.args) || (isApproval(s.args) && !isPublishCall(s)))),
  ];
}

const s = (n: number) => (n === 1 ? "" : "s");

/**
 * The workflow's runs, the ones with this status first, tests apart. Clay's help names nothing that marks a test run, so Greenware's
 * own records tell: a run from before the workflow went live is a test, and so is one a test through gw started. Where
 * those records have a gap, a run is unknown, never live.
 */
export function sortedRuns(f: Factory, play: PlayState, workflowId: string, status: string, options: ClayCallOptions): SortedRuns {
  const found = livePlay(f, play);
  if (found && isUnread(found)) throw new FactoryError(`${refString(play)}: ${found.problem}, so its test runs can't be told from live ones. No CSV was written.`);
  if (found && found.workflowId !== workflowId) throw new FactoryError(`${refString(play)} published ${found.workflowId}, and its signed snapshot names ${workflowId}, so its test runs can't be told from live ones. No CSV was written.`);
  const ledger = readLedger(f, play.client, Date.now(), lostOfClient(f, play.client));
  const ours = (e: { play: string | null; mode: string; args: string[] }) => e.mode === f.config.clay && Array.isArray(e.args) && (e.play === refString(play) || e.args.includes(workflowId));
  const started = new Set(ledger.calls.filter((c) => ours(c) && !isPublishCall(c) && (isTest(c.args) || isApproval(c.args))).flatMap((c) => [...(c.started ?? []), ...(c.testRuns ?? []).map((r) => r.runId)]));
  const { maybe, sure, recorded } = wentLive(f, play, workflowId, ledger, found ? Date.parse(found.publishedAt) : Infinity);

  const gaps: { from: number; to: number; why: string }[] = [];
  const file = `clients/${play.client}/ledger.jsonl`;
  if (ledger.unread.length) gaps.push({ from: maybe, to: Infinity, why: `line${s(ledger.unread.length)} ${ledger.unread.slice(0, 5).join(", ")}${ledger.unread.length > 5 ? ", …" : ""} of ${file} can't be read, and may be a test's` });
  if (!recorded && maybe < Infinity) gaps.push({ from: maybe, to: Infinity, why: `${file} here has no record of the publish, as in a copy of the factory, so it may lack its tests too` });
  for (const c of unnamedTests(ledger, ours)) {
    const at = Date.parse(c.ts);
    gaps.push(Number.isFinite(at) ? { from: at - AROUND_MS, to: at + AROUND_MS, why: `the answer to a test started around ${c.ts.slice(0, 16).replace("T", " ")} UTC never named its runs` } : { from: maybe, to: Infinity, why: `a test in ${file} has no time, and never named its runs` });
  }

  const out: SortedRuns = { live: [], tests: [], unknown: [], why: [], published: maybe < Infinity, others: new Map() };
  const why = new Set<string>();
  const place = (id: string, at: number, its: string) => {
    const to = its === status ? out : (out.others.get(its) ?? { live: [], tests: [], unknown: [] });
    if (to !== out) out.others.set(its, to);
    if (at < maybe || started.has(id)) return to.tests.push(id);
    const reasons = [...gaps.filter((g) => at >= g.from && at <= g.to).map((g) => g.why), ...(at < sure ? ["it isn't recorded when exactly the workflow went live"] : [])];
    if (to === out) for (const r of reasons) why.add(r);
    return (reasons.length ? to.unknown : to.live).push(id);
  };
  const seen = new Set<string>();
  // Every status in one listing: a run that finishes between two of them would be in neither.
  for (let cursor: string | undefined; ; ) {
    const r = clayx(["workflows", "runs", "list", workflowId, "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])], options);
    if (r.exitCode !== 0) throw new FactoryError(`clay workflows runs list failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 300)}`);
    const page = r.json as { data?: { runId?: string; status?: string; createdAt?: string }[]; cursor?: string | null } | undefined;
    if (!Array.isArray(page?.data)) throw new FactoryError(`Clay listed no runs of ${workflowId}. No CSV was written.`);
    for (const run of page.data) {
      const at = Date.parse(run.createdAt ?? "");
      if (!run.runId || !run.status || Number.isNaN(at)) throw new FactoryError(`Clay listed a run of ${workflowId} without its id, its status or when it started, so Greenware can't tell whether it belongs in the file. No CSV was written.`);
      if (!seen.has(run.runId)) place(run.runId, at, run.status);
      seen.add(run.runId);
    }
    if (!page.cursor || !page.data.length) return { ...out, why: why.size > 3 ? [...[...why].slice(0, 3), `and ${why.size - 3} more like these`] : [...why] };
    if (page.cursor === cursor) throw new FactoryError(`Clay repeated a page of the runs of ${workflowId}, so they can't all be exported. No CSV was written.`);
    cursor = page.cursor;
  }
}
