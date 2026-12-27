import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type ClayCallOptions, clayx } from "../clay/clayx.ts";
import { cellText, spreadsheetText } from "./csv-cells.ts";
import { FactoryError, type Factory, loadClient } from "./factory.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { BuildRecord, type SnapshotRecord } from "./schemas.ts";
import { RESULT_NODE } from "./validate.ts";
import { currentApproval } from "./gates.ts";
import { snapshotOf } from "./snapshot.ts";
import { UsageError, writeAtomic, writeJson } from "./fsutil.ts";
import { RUN_STATUSES } from "./meter.ts";
import { parseCsv } from "./suppression.ts";
import { type SortedRuns, sortedRuns } from "./run-sorting.ts";
import { readmeColumns } from "./result-columns.ts";

/** The column --test-runs adds: whether a row came from a test, "yes", "no" or "unknown". No result field may have its name. */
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

/**
 * One column per field, in the order the results give them. A list or an object inside a result stays JSON in its cell.
 * `toOpen`: a person opens the file in a spreadsheet, so no cell or header may run there. Clay imports the other kind as it is.
 */
function columnsCsv(records: Record<string, unknown>[], toOpen: boolean): { csv: string; columns: string[]; escaped: number } {
  const columns = [...new Set(records.flatMap((r) => Object.keys(r)))];
  let escaped = 0;
  const text = (v: unknown) => {
    const plain = cellText(v);
    const shown = toOpen ? spreadsheetText(v) : plain;
    if (shown !== plain) escaped++;
    return shown;
  };
  const line = (cells: unknown[]) => cells.map((v) => `"${text(v).replaceAll('"', '""')}"`).join(",");
  const csv = `${[line(columns), ...records.map((r) => line(columns.map((c) => (Object.hasOwn(r, c) ? r[c] : null))))].join("\r\n")}\r\n`;
  return { columns, csv, escaped };
}

const hash = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
/** What `gw export` last wrote for this play: a hash per file. Anything else in a file's place is somebody's own. */
const writtenPath = (f: Factory, ref: PlayRef): string => join(f.root, ".greenware", "exports", ref.client, `${ref.id}.json`);
function lastWritten(f: Factory, ref: PlayRef): Record<string, unknown> {
  try {
    const held: unknown = JSON.parse(readFileSync(writtenPath(f, ref), "utf8"));
    return isRecord(held) ? held : {};
  } catch {
    // Without the record every file counts as somebody's, so it is kept.
    return {};
  }
}

/**
 * Writes the CSV. A file in its place that isn't as Greenware last wrote it is kept beside it first, under its own date:
 * `kept` is that copy. `unnoted`: the CSV is there, and why Greenware couldn't note that it wrote it.
 */
function replaceCsv(f: Factory, ref: PlayRef, path: string, csv: string): { kept?: string; unnoted?: string } {
  const name = basename(path);
  const written = lastWritten(f, ref);
  let kept: string | undefined;
  const old = statSync(path, { throwIfNoEntry: false });
  if (old && ![written[name], hash(csv)].includes(hash(readFileSync(path)))) {
    const dated = `${path.slice(0, -".csv".length)}-${old.mtime.toISOString().slice(0, 16).replace("T", "-").replace(":", "")}`;
    for (let n = 1; !kept; n++) {
      const to = `${dated}${n === 1 ? "" : `-${n}`}.csv`;
      try {
        copyFileSync(path, to, constants.COPYFILE_EXCL);
        kept = to;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
  }
  const held = kept === undefined ? {} : { kept };
  try {
    writeAtomic(path, csv);
  } catch (e) {
    throw new FactoryError(`The new ${name} couldn't be written (${(e as Error).message}).${kept ? ` The one that was there is as it was, and a copy of it is ${kept}.` : ""}`);
  }
  try {
    writeJson(writtenPath(f, ref), { ...written, [name]: hash(csv) });
  } catch (e) {
    return { ...held, unnoted: (e as Error).message };
  }
  return held;
}

/** The runs a file of `status` runs lacks for their status, by status: "2 failed live runs (wfr_1, wfr_2)". */
function notIn(runs: SortedRuns, withTests: boolean): string[] {
  return [...runs.others].flatMap(([status, r]) => {
    const ids = [...r.live, ...r.unknown, ...(withTests ? r.tests : [])];
    if (!ids.length) return [];
    const maybe = withTests ? 0 : r.unknown.length;
    const doubt = maybe ? `, ${maybe === ids.length ? "" : `${maybe} of them `}maybe ${maybe === 1 ? "a test" : "tests"}` : "";
    return [`${ids.length} ${status}${withTests || maybe === ids.length ? "" : " live"} run${ids.length === 1 ? "" : "s"}${doubt} (${ids.slice(0, 5).join(", ")}${ids.length > 5 ? `, and ${ids.length - 5} more` : ""})`];
  });
}

/**
 * The workflow this play's results are read from (ORCHID-799): the one in the snapshot the engine signed, never
 * build.json's. That file is an ordinary one any process can change, and Gate B doesn't compare it.
 */
function signedWorkflow(f: Factory, ref: PlayRef, build: BuildRecord): SnapshotRecord {
  const none = "so Greenware can't tell which workflow holds its results. No CSV was written.";
  const snap = snapshotOf(f, ref);
  if (!snap) throw new FactoryError(`${refString(ref)} ${existsSync(join(playDir(f, ref), "snapshot.json")) ? "has a snapshot.json that isn't as this factory signed it" : "has no signed snapshot (snapshot.json) of what Build made"}, ${none}`);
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
  /** Runs that may be tests, marked as unknown. Only with --test-runs: without it, one is enough to write no file. */
  unknown: number;
  /** Runs that ended before the result step, so they have no row. */
  withoutResult: number;
  /** Runs the file lacks because they have another status (failed, running, …), counted and named per status. */
  others: string[];
  /** Cells and column names that got a ' in front, as a spreadsheet could read them as a formula. */
  escaped: number;
  /** Where the older file is kept, when it wasn't as Greenware last wrote it. */
  kept?: string;
  /** Why Greenware couldn't note what it wrote, so that the next export keeps this file too. */
  unnoted?: string;
  /** Columns the README names and the file doesn't have. */
  missing: string[];
}

interface ExportOptions { status?: string; waitSeconds?: number; table?: string; testRuns?: boolean }

/**
 * `gw export <play>`: the play's results as a CSV. On a workspace without Audiences this is where a play's
 * output lands: one row per live run, one column per field the `[GREENWARE] result` node returned, from Clay's own run
 * export (a read). Written to deliverables/results.csv in the play folder, and only when every run in it is known to be
 * live. With `testRuns`, every run goes into results-with-tests.csv, each marked.
 */
export function exportResults(f: Factory, ref: PlayRef, opts: ExportOptions = {}): Exported {
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) {
    throw new FactoryError("gw export writes the file a client gets, so a person runs it, outside a play stage: run it from your own shell, with GW_STAGE, GW_PLAY and GW_STAGE_PROOF unset.");
  }
  if (opts.status !== undefined && !RUN_STATUSES.includes(opts.status)) throw new UsageError(`--status must be one of ${RUN_STATUSES.join(", ")} (got "${opts.status}")`);
  const folder = join(playDir(f, ref), "deliverables");
  if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) throw new FactoryError(`${folder} is a link, so the results would land wherever it points. No CSV was written: replace it with a folder.`);
  const path = join(folder, opts.table !== undefined ? `${opts.table}.csv` : opts.testRuns ? "results-with-tests.csv" : "results.csv");
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new FactoryError(`${path} is a folder, and the results go into a file with that name. No CSV was written: move the folder away or rename it, then export again.`);
  try {
    return writeResults(f, ref, opts, path);
  } catch (e) {
    const old = e instanceof FactoryError && !(opts.table !== undefined && !/^t_\w+$/.test(opts.table)) ? statSync(path, { throwIfNoEntry: false }) : undefined;
    if (!old) throw e;
    throw new FactoryError(`${(e as Error).message}\nThe older ${basename(path)} is still there, from ${old.mtime.toISOString().slice(0, 16).replace("T", " ")} UTC.`);
  }
}

function writeResults(f: Factory, ref: PlayRef, opts: ExportOptions, path: string): Exported {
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
  // Which step holds the results is build.json's word too. A snapshot from before the draft freeze lists no steps, so Clay is asked.
  const signed = snap.draftNodes;
  if (signed && signed[node.id]?.name !== node.name) throw new FactoryError(`${refString(ref)}: build.json says the step ${node.id} is "${node.name}", and the signed snapshot ${signed[node.id] ? `says it is "${signed[node.id]!.name}"` : "has no such step"}, so Greenware can't tell which step holds the results. No CSV was written.`);
  const options = { factory: f, client: loadClient(f, play.client), stage: "human" as const, play: ref, mode: f.config.clay };
  if (table !== undefined || !signed) {
    const r = clayx(["workflows", "nodes", "get", workflowId, node.id], options);
    const actual = (r.json as { node?: { id?: string; nodeType?: string; name?: string } } | undefined)?.node;
    if (table !== undefined && (r.exitCode || !actual || actual.id !== node.id || actual.name !== name || actual.nodeType !== "code")) {
      throw new FactoryError(`Clay did not confirm the code node "${name}" in this play's recorded workflow.`);
    }
    if (r.exitCode || actual?.id !== node.id || actual.name !== node.name) {
      const why = !r.exitCode && actual?.id === node.id ? `Clay says it is "${actual.name}"` : `Clay didn't show that step (${r.exitCode ? `exit ${r.exitCode}: ${r.stderr.trim().slice(0, 200)}` : "another answer came back"})`;
      throw new FactoryError(`${refString(ref)}: build.json says the step ${node.id} is "${node.name}", its signed snapshot is from an older Greenware and lists no steps, and ${why}, so Greenware can't tell which step holds the results. No CSV was written. Restore build.json from git (git log -p shows what changed it), then export again.`);
    }
  }
  const status = opts.status ?? "completed";
  const runs = sortedRuns(f, play, workflowId, status, options);
  const tests = runs.tests.length;
  const every = `gw export ${refString(ref)}${opts.status ? ` --status ${status}` : ""} --test-runs`;
  if (runs.unknown.length && !opts.testRuns) {
    const [n, all] = [runs.unknown.length, runs.unknown.length + runs.live.length];
    throw new FactoryError(`Greenware can't tell test runs from live ones for ${n} of the ${all} ${status} run${all === 1 ? "" : "s"} since ${refString(ref)} went live: ${runs.why.join("; ")}. No CSV was written${table === undefined ? "" : " for the table"}. To export every run all the same, each of these marked "unknown" in ${TEST_COLUMN}: ${every}`);
  }
  if (!runs.live.length && !(opts.testRuns && tests + runs.unknown.length)) {
    const why = runs.published ? `${refString(ref)} has no ${status} live run yet` : `${refString(ref)} isn't published, so it has no live runs`;
    const left = tests ? ` Its ${tests} ${status} test run${tests === 1 ? " was" : "s were"} left out${table === undefined ? `: to see ${tests === 1 ? "it" : "them"}, marked, ${every}` : ""}.` : "";
    const others = notIn(runs, Boolean(opts.testRuns));
    throw new FactoryError(`${why}. No CSV was written.${left}${others.length ? ` It has ${others.join(", ")}.` : ""}`);
  }

  mkdirSync(dirname(path), { recursive: true });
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
    for (const [ids, test] of [[runs.live, "no"], ...(opts.testRuns ? [[runs.unknown, "unknown"], [runs.tests, "yes"]] as const : [])] as const) {
      for (const result of read([...ids])) {
        if (result === null) {
          withoutResult++;
          continue;
        }
        if (table !== undefined && (!isRecord(result) || !Object.keys(result).length || Object.values(result).some((v) => v !== null && typeof v === "object"))) {
          throw new FactoryError(`Table import needs flat result objects from ${node.id}; no CSV was written.`);
        }
        const taken = isRecord(result) ? Object.keys(result).find((k) => k.trim().toLowerCase() === TEST_COLUMN) : undefined;
        if (taken !== undefined) throw new FactoryError(`A result has a field named "${taken}", the name of the column that marks test runs. No CSV was written: rename the field in "${name}".`);
        records.push({ ...(opts.testRuns ? { [TEST_COLUMN]: test } : {}), ...(isRecord(result) ? result : { result }) });
      }
    }
    if (!records.length) throw new FactoryError(table === undefined ? `None of the ${withoutResult} ${status} runs reached "${name}", so there are no results. No CSV was written.` : "No completed runs have a table result to import.");
    const { csv, columns, escaped } = columnsCsv(records, table === undefined);
    const replaced = replaceCsv(f, ref, path, csv);
    const readme = join(dir, "deliverables", "README.md");
    const promised = table === undefined && existsSync(readme) ? (readmeColumns(readFileSync(readme, "utf8")) ?? []) : [];
    return { path, workflowId, nodeId: node.id, rows: records.length, columns, tests, unknown: runs.unknown.length, withoutResult, others: notIn(runs, Boolean(opts.testRuns)), escaped, ...replaced, missing: promised.filter((c) => !columns.includes(c)) };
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
