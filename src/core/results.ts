import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type ClayCallOptions, clayx } from "../clay/clayx.ts";
import { FactoryError, type Factory, loadClient } from "./factory.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { BuildRecord, type PlayState, type SnapshotRecord } from "./schemas.ts";
import { RESULT_NODE } from "./validate.ts";
import { currentApproval } from "./gates.ts";
import { snapshotOf } from "./snapshot.ts";
import { writeAtomic } from "./fsutil.ts";
import { parseCsv } from "./suppression.ts";
import { isUnread, livePlay } from "./live-plays.ts";
import { readLedger } from "./ledger.ts";
import { readmeColumns } from "./result-columns.ts";

/** The column --test-runs adds: which rows came from a test. */
export const TEST_COLUMN = "greenware_test_run";
/** Clay takes at most 10000 run ids in one export; fewer keep the command line short. */
const RUNS_PER_EXPORT = 2000;
/** How many times an export that is still going is waited for, `waitSeconds` each. */
const WAITS = 4;

/** What each run's result step returned, from Clay's CSV: one row per run, null where the run never reached the step. */
function resultCells(raw: string, nodeId: string, runs: number): unknown[] {
  const [header, ...rows] = parseCsv(raw);
  const column = header?.indexOf(nodeId) ?? -1;
  if (column < 0) throw new FactoryError(`Clay's CSV is missing the result column ${nodeId}. No CSV was written.`);
  // One row per run, says Clay's help. Any other count means the file isn't the runs asked for, tests included.
  if (rows.length !== runs) throw new FactoryError(`Clay's CSV has ${rows.length} rows for the ${runs} runs asked for, so Greenware can't tell what is in it. No CSV was written.`);
  return rows.map((row) => {
    if (!row[column]) return null;
    try {
      return JSON.parse(row[column]!) as unknown;
    } catch {
      throw new FactoryError(`Clay's result column ${nodeId} contains invalid JSON; no CSV was written.`);
    }
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One column per field, in the order the results give them. A list or an object inside a result stays JSON in its cell. */
function columnsCsv(records: Record<string, unknown>[]): { csv: string; columns: string[] } {
  const columns = [...new Set(records.flatMap((r) => Object.keys(r)))];
  const line = (cells: unknown[]) => cells.map((v) => `"${(typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "")).replaceAll('"', '""')}"`).join(",");
  return { columns, csv: `${[line(columns), ...records.map((r) => line(columns.map((c) => (Object.hasOwn(r, c) ? r[c] : null))))].join("\r\n")}\r\n` };
}

interface SortedRuns {
  live: string[];
  tests: string[];
  published: boolean;
  /** Test calls since it went live whose answer never named their runs: some may be among the live ones. */
  unnamed: number;
}

/** Starts a run to test a draft. `triggers csv run` isn't one: it runs the published workflow on real rows. */
const TESTS = ["test-data run", "runs test", "nodes test"];

/**
 * The workflow's runs with this status, tests apart. Clay's help names nothing that marks a test run, so Greenware's
 * own records tell: a run from before the workflow went live is a test, and so is one a test through gw started.
 */
function sortedRuns(f: Factory, play: PlayState, workflowId: string, status: string, options: ClayCallOptions): SortedRuns {
  const found = livePlay(f, play);
  if (found && isUnread(found)) throw new FactoryError(`${refString(play)}: ${found.problem}, so its test runs can't be told from live ones. No CSV was written.`);
  if (found && found.workflowId !== workflowId) throw new FactoryError(`${refString(play)} published ${found.workflowId}, and its signed snapshot names ${workflowId}, so its test runs can't be told from live ones. No CSV was written.`);
  const since = found ? Date.parse(found.publishedAt) : Infinity;

  const { calls, interrupted } = readLedger(f, play.client);
  const isTest = (args: string[]) => args[0] === "workflows" && TESTS.includes(args.slice(1, 3).join(" "));
  const ours = (e: { play: string | null; mode: string; args: string[] }) => e.mode === f.config.clay && (e.play === refString(play) || e.args.includes(workflowId));
  const started = new Set<string>();
  let unnamed = 0;
  for (const e of calls.filter(ours)) {
    if (!isTest(e.args) && !e.held) continue;
    for (const id of [...(e.started ?? []), ...(e.testRuns ?? []).map((r) => r.runId)]) started.add(id);
    if (e.started === null && Date.parse(e.ts) >= since) unnamed++;
  }
  unnamed += interrupted.filter((e) => ours(e) && isTest(e.args) && Date.parse(e.ts) >= since).length;

  const out: SortedRuns = { live: [], tests: [], published: !!found, unnamed };
  const seen = new Set<string>();
  for (let cursor: string | undefined; ; ) {
    const r = clayx(["workflows", "runs", "list", workflowId, "--status", status, "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])], options);
    if (r.exitCode !== 0) throw new FactoryError(`clay workflows runs list failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 300)}`);
    const page = r.json as { data?: { runId?: string; createdAt?: string }[]; cursor?: string | null } | undefined;
    if (!Array.isArray(page?.data)) throw new FactoryError(`Clay listed no runs of ${workflowId}. No CSV was written.`);
    for (const run of page.data) {
      const at = Date.parse(run.createdAt ?? "");
      if (!run.runId || Number.isNaN(at)) throw new FactoryError(`Clay listed a run of ${workflowId} without its id or when it started, so test runs can't be told from live ones. No CSV was written.`);
      if (!seen.has(run.runId)) (at < since || started.has(run.runId) ? out.tests : out.live).push(run.runId);
      seen.add(run.runId);
    }
    if (!page.cursor || !page.data.length) return out;
    if (page.cursor === cursor) throw new FactoryError(`Clay repeated a page of the runs of ${workflowId}, so they can't all be exported. No CSV was written.`);
    cursor = page.cursor;
  }
}

/**
 * The workflow this play's results are read from (ORCHID-799): the one in the snapshot the engine signed, never
 * build.json's. That file is an ordinary one any process can change, and Gate B doesn't compare it.
 */
function signedWorkflow(f: Factory, ref: PlayRef, build: BuildRecord): SnapshotRecord {
  const none = "so Greenware can't tell which workflow holds its results. No CSV was written.";
  const snap = snapshotOf(f, ref);
  if (!snap) throw new FactoryError(`${refString(ref)} ${existsSync(join(playDir(f, ref), "snapshot.json")) ? "has a snapshot.json that isn't as this factory signed it" : "has no signed snapshot (snapshot.json) of what Build made"}, ${none}`);
  if (snap.play !== undefined && snap.play !== refString(ref)) throw new FactoryError(`${refString(ref)}'s snapshot.json is ${snap.play}'s, not its own, ${none}`);
  if (snap.workflowId !== build.workflowId) throw new FactoryError(`${refString(ref)}: build.json names the workflow ${build.workflowId}, and the signed snapshot names ${snap.workflowId}, ${none}`);
  return snap;
}

export interface Exported {
  path: string;
  workflowId: string;
  nodeId: string;
  rows: number;
  columns: string[];
  /** Test runs with this status: in the file and marked with --test-runs, left out without it. */
  tests: number;
  /** Runs that ended before the result step, so they have no row. */
  withoutResult: number;
  /** Test calls since it went live that never named their runs. */
  unnamed: number;
  /** Columns the README names and the file doesn't have. */
  missing: string[];
}

/**
 * `gw export <play>`: the play's results as a CSV. On a workspace without Audiences this is where a play's
 * output lands: one row per live run, one column per field the `[GREENWARE] result` node returned, from Clay's own run
 * export (a read). Test runs are left out, or marked with `testRuns`. Written to deliverables/results.csv in the play
 * folder.
 */
export function exportResults(f: Factory, ref: PlayRef, opts: { status?: string; waitSeconds?: number; table?: string; testRuns?: boolean } = {}): Exported {
  const play = loadPlay(f, ref);
  const dir = playDir(f, ref);
  const buildFile = join(dir, "build.json");
  if (!existsSync(buildFile)) throw new FactoryError(`${refString(ref)} has no build yet; results come from its built workflow.`);
  const build = BuildRecord.parse(JSON.parse(readFileSync(buildFile, "utf8")));
  const snap = signedWorkflow(f, ref, build);
  const { workflowId } = snap;
  const table = opts.table;
  if (table !== undefined) {
    if (!currentApproval(f, ref, "A")?.tableConsent?.uses.includes(`destination:${table}`)) throw new FactoryError("This table is not a Gate A-approved destination of the current plan.");
    if (opts.status && opts.status !== "completed") throw new FactoryError("Table handoffs export completed runs only.");
    if (opts.testRuns) throw new FactoryError("Table handoffs export live runs only: a test row would end up in the client's table.");
  }
  const name = table === undefined ? RESULT_NODE : `${RESULT_NODE} ${table}`;
  const node = table === undefined
    ? build.nodes.find((n) => n.name === name) ?? build.nodes.find((n) => n.name.startsWith(name))
    : build.nodes.find((n) => n.name === name && n.nodeType === "code");
  if (!node) throw new FactoryError(`${refString(ref)}'s workflow has no "${name}" node to export; it writes its results elsewhere (see deliverables/README.md).`);
  // Which step holds the results is build.json's word too. A snapshot from before the draft freeze lists no steps.
  const signed = snap.draftNodes;
  if (signed && signed[node.id]?.name !== node.name) throw new FactoryError(`${refString(ref)}: build.json says the step ${node.id} is "${node.name}", and the signed snapshot ${signed[node.id] ? `says it is "${signed[node.id]!.name}"` : "has no such step"}, so Greenware can't tell which step holds the results. No CSV was written.`);
  const options = { factory: f, client: loadClient(f, play.client), stage: "human" as const, play: ref, mode: f.config.clay };
  if (table !== undefined) {
    const r = clayx(["workflows", "nodes", "get", workflowId, node.id], options);
    const actual = (r.json as { node?: { id?: string; nodeType?: string; name?: string } } | undefined)?.node;
    if (r.exitCode || !actual || actual.id !== node.id || actual.name !== name || actual.nodeType !== "code") {
      throw new FactoryError(`Clay did not confirm the code node "${name}" in this play's recorded workflow.`);
    }
  }
  const status = opts.status ?? "completed";
  const runs = sortedRuns(f, play, workflowId, status, options);
  const tests = runs.tests.length;
  if (!runs.live.length && !(opts.testRuns && tests)) {
    const why = runs.published ? `${refString(ref)} has no ${status} live run yet` : `${refString(ref)} isn't published, so it has no live runs`;
    const left = tests ? ` Its ${tests} ${status} test run${tests === 1 ? " was" : "s were"} left out${table === undefined ? `: to see ${tests === 1 ? "it" : "them"}, marked, gw export ${refString(ref)} --test-runs` : ""}.` : "";
    throw new FactoryError(`${why}. No CSV was written.${left}`);
  }

  mkdirSync(join(dir, "deliverables"), { recursive: true });
  const path = join(dir, "deliverables", table === undefined ? "results.csv" : `${table}.csv`);
  const scratch = mkdtempSync(join(dir, ".table-export-"));
  const read = (ids: string[]): unknown[] => {
    const out: unknown[] = [];
    for (let i = 0; i < ids.length; i += RUNS_PER_EXPORT) {
      const some = ids.slice(i, i + RUNS_PER_EXPORT);
      const file = join(scratch, "runs.csv");
      rmSync(file, { force: true });
      runExport(workflowId, node.id, some, file, opts.waitSeconds ?? 240, options);
      out.push(...resultCells(readFileSync(file, "utf8"), node.id, some.length));
    }
    return out;
  };
  try {
    const records: Record<string, unknown>[] = [];
    let withoutResult = 0;
    for (const [ids, test] of [[runs.live, false], ...(opts.testRuns ? [[runs.tests, true] as const] : [])] as const) {
      for (const result of read([...ids])) {
        if (result === null) {
          withoutResult++;
          continue;
        }
        if (table !== undefined && (!isRecord(result) || !Object.keys(result).length || Object.values(result).some((v) => v !== null && typeof v === "object"))) {
          throw new FactoryError(`Table import needs flat result objects from ${node.id}; no CSV was written.`);
        }
        records.push({ ...(opts.testRuns ? { [TEST_COLUMN]: test ? "yes" : "no" } : {}), ...(isRecord(result) ? result : { result }) });
      }
    }
    if (!records.length) throw new FactoryError(table === undefined ? `None of the ${withoutResult} ${status} runs reached "${name}", so there are no results. No CSV was written.` : "No completed runs have a table result to import.");
    const { csv, columns } = columnsCsv(records);
    writeAtomic(path, csv);
    const readme = join(dir, "deliverables", "README.md");
    const promised = table === undefined && existsSync(readme) ? (readmeColumns(readFileSync(readme, "utf8")) ?? []) : [];
    return { path, workflowId, nodeId: node.id, rows: records.length, columns, tests, withoutResult, unnamed: runs.unnamed, missing: promised.filter((c) => !columns.includes(c)) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Has Clay write these runs' results to `file`, waiting until the export says it finished. */
function runExport(workflowId: string, nodeId: string, runIds: string[], file: string, waitSeconds: number, options: ClayCallOptions): void {
  const wait = ["--wait", String(waitSeconds), "--output", file];
  let args = ["workflows", "runs", "export", "start", workflowId, "--node", nodeId, ...runIds.flatMap((id) => ["--run-id", id]), ...wait];
  for (let tries = 1; ; tries++) {
    const r = clayx(args, options);
    if (r.exitCode !== 0) throw new FactoryError(`clay workflows runs export failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 300)}`);
    // Exit 0 only means Clay answered: the wait can run out first, and an export can fail or be cancelled.
    const { status, exportId, error } = (r.json ?? {}) as { status?: string; exportId?: string; error?: string };
    if (status === "finished") {
      if (!existsSync(file)) throw new FactoryError(`Clay finished the export but wrote no file at ${file}`);
      return;
    }
    if (status !== "active" || !exportId) throw new FactoryError(`Clay's export ${exportId ?? ""} ended "${status ?? "without a status"}"${error ? `: ${error}` : ""}. No CSV was written.`);
    if (tries === WAITS) throw new FactoryError(`Clay was still writing export ${exportId} after ${tries * waitSeconds} seconds. No CSV was written: run gw export again later.`);
    args = ["workflows", "runs", "export", "get", exportId, ...wait];
  }
}
