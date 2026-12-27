import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { closest } from "../core/fsutil.ts";
import { InvalidScope, UnmodelledScope } from "./twin-records.ts";
import { compileRunQuery } from "./twin-run-views.ts";
import type { Step } from "./twin-runs.ts";

/**
 * `workflows runs export start` / `get` / `cancel` on simulated Clay (ORCHID-744), from the help Clay CLI 1.39.0 prints.
 *
 * Recorded there: which runs each option picks and which options refuse each other, the answer's fields and statuses,
 * one row per run, "its status, credits, inputs, and each node's output", a node named with --node labeled by its id and
 * holding its full output as JSON, `<nodeId>:<path>` for one field of it, and a finished file that can be downloaded for
 * 24 hours.
 *
 * Not recorded, so nothing in Greenware may rest on it: what Clay calls its own columns and their order (here each is
 * headed `unrecorded:<what the help calls it>`), whether a row names its run, and whether a test run is marked. What is
 * ASSUMED below is said where it is.
 */
export const RUN_EXPORT_COMMANDS = ["workflows runs export start", "workflows runs export get", "workflows runs export cancel"] as const;

export const RunExport = z.object({
  runIds: z.array(z.string()),
  columns: z.array(z.object({ header: z.string(), nodeId: z.string(), path: z.string().optional() })),
  createdAt: z.string(),
  status: z.enum(["active", "finished", "cancelled"]),
});
type RunExport = z.infer<typeof RunExport>;

export interface ExportedRun {
  id: string;
  status: string;
  createdAt: number;
  batchId?: string;
  data: number | undefined;
  action: number | undefined;
  /** What the run did; undefined for one made before simulated Clay recorded steps. */
  record?: { input: Record<string, unknown>; steps: readonly z.infer<typeof Step>[] };
}

interface Answer { exitCode: number; stdout: string; stderr: string }
export interface ExportHost {
  exports: Record<string, RunExport>;
  /** A workflow's steps in its current graph and its runs, newest first; an answer when there is no such workflow. */
  workflow(id: string): { nodes: { id: string; name: string }[]; runs: ExportedRun[] } | Answer;
  run(id: string): ExportedRun;
  newId(): string;
  save(): void;
  ok(body: object): Answer;
  statuses: readonly string[];
  invalid(flag: string, value: string, why: string): string;
  cwd: string;
}

const DAY = 24 * 3600_000;
const fail = (exitCode: number, code: string, message: string, exportId?: string): Answer => ({ exitCode, stdout: "", stderr: `${JSON.stringify({ error: { code, message, ...(exportId ? { details: { exportId } } : {}) } })}\n` });
const bad = (message: string) => fail(2, "validation_error", message);
const unrecorded = (message: string) => fail(80, "twin_unsupported", `Simulated Clay does not model ${message}`);

/** Every value of a repeatable flag, in order. */
function values(args: readonly string[], name: string): string[] {
  return args.flatMap((a, i) => (a === name ? [args[i + 1]!] : a.startsWith(`${name}=`) ? [a.slice(name.length + 1)] : []));
}

const cell = (v: unknown): string => {
  // ASSUMED: a step that didn't run leaves its cell empty, and a text field asked for by path is written bare.
  const text = v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

function at(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((v, key) => (typeof v === "object" && v !== null && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined), value);
}

function csv(job: RunExport, runs: readonly ExportedRun[]): string {
  const header = ["unrecorded:status", "unrecorded:credits", "unrecorded:inputs", ...job.columns.map((c) => c.header)];
  const rows = runs.map((r) => [
    r.status, { data: r.data, action: r.action }, r.record!.input,
    ...job.columns.map((c) => {
      const output = r.record!.steps.find((s) => s.nodeId === c.nodeId && s.status === "completed")?.output;
      return output === undefined || output === null ? undefined : c.path === undefined ? JSON.stringify(output) : at(output, c.path);
    }),
  ]);
  return `${[header, ...rows].map((row) => row.map(cell).join(",")).join("\n")}\n`;
}

/** The answer about an export, with its file written when it finished and --output asks for one. */
function shown(host: ExportHost, id: string, output?: string): Answer {
  const job = host.exports[id]!;
  if (job.status !== "finished") return host.ok({ exportId: id, status: job.status, recordsExported: 0 });
  const total = job.runIds.length;
  const body = { exportId: id, status: "finished", recordsExported: total, totalRecords: total, percentage: 100 };
  if (Date.now() - Date.parse(job.createdAt) >= DAY) {
    return output === undefined ? host.ok(body) : fail(6, "not_found", `Export ${id} finished but can no longer be downloaded; start a new export`, id);
  }
  const link = { ...body, downloadUrl: `https://twin.clay.invalid/exports/${id}.csv` };
  if (output === undefined) return host.ok(link);
  const runs = job.runIds.map((run) => host.run(run));
  const old = runs.find((r) => !r.record);
  if (old) return unrecorded(`exporting ${old.id}: it was made before runs recorded their steps`);
  try {
    writeFileSync(resolve(host.cwd, output), csv(job, runs));
  } catch (e) {
    return fail(2, "validation_error", `--output: could not write ${output} (${(e as Error).message})`, id);
  }
  return host.ok({ ...link, file: output });
}

/** Which of the workflow's runs `start` exports, or its refusal. */
function chosen(args: readonly string[], flags: ReadonlyMap<string, string | true>, runs: ExportedRun[], host: ExportHost): ExportedRun[] | Answer {
  const query = flags.get("--query") as string | undefined;
  const filters = ["--status", "--created-after", "--created-before", "--batch-id"].filter((x) => flags.has(x));
  const given = values(args, "--run-id");
  if (given.length && (filters.length || query !== undefined)) return bad("--run-id cannot be combined with other filters");
  if (query !== undefined && filters.length) return bad("--query cannot be combined with other filters");
  if (given.length) {
    const ids = given.flatMap((id) => (id === "-" ? readFileSync(0, "utf8").split(/\s+/).filter(Boolean) : [id]));
    if (ids.length > 10_000) return bad("--run-id accepts at most 10000 ids");
    if (!ids.length) return bad("--run-id - read no ids from stdin");
    const wanted = new Set(ids);
    const found = runs.filter((r) => wanted.has(r.id));
    if (found.length < wanted.size) return unrecorded(`an export that names a run the workflow doesn't have (${[...wanted].find((id) => !found.some((r) => r.id === id))}): its help doesn't say what Clay answers`);
    return found;
  }
  if (query !== undefined) {
    try {
      const compiled = compileRunQuery(query, host.statuses);
      if (compiled.mode === "count") return bad("--query must be a select query, not a count");
      return runs.filter((r) => compiled.test(r));
    } catch (e) {
      if (e instanceof UnmodelledScope) return unrecorded(e.message);
      if (e instanceof InvalidScope) return bad(`--query: ${e.message}`);
      throw e;
    }
  }
  const statuses = values(args, "--status");
  const odd = statuses.find((x) => !host.statuses.includes(x));
  if (odd !== undefined) return bad(host.invalid("--status", odd, `--status must be one of: ${host.statuses.join(", ")}`));
  const when = (flag: string): number | undefined => (flags.has(flag) ? Date.parse(String(flags.get(flag))) : undefined);
  const after = when("--created-after");
  const before = when("--created-before");
  for (const [flag, v] of [["--created-after", after], ["--created-before", before]] as const) if (Number.isNaN(v)) return bad(host.invalid(flag, String(flags.get(flag)), `${flag} must be a datetime`));
  const batch = flags.get("--batch-id");
  return runs.filter((r) => (!statuses.length || statuses.includes(r.status)) && (after === undefined || r.createdAt >= after) && (before === undefined || r.createdAt < before) && (batch === undefined || r.batchId === batch));
}

export function runExport(key: string, args: readonly string[], parsed: { flags: ReadonlyMap<string, string | true>; positionals: readonly string[] }, host: ExportHost): Answer {
  const id = parsed.positionals[0]!;
  if (!id) return bad(`command-argument value '' is invalid for argument '${key.endsWith("start") ? "workflowId" : "exportId"}'. It must not be empty`);
  const output = parsed.flags.get("--output") as string | undefined;
  const wait = parsed.flags.get("--wait");
  if (typeof wait === "string" && (!/^[1-9]\d*$/.test(wait) || Number(wait) > 3600)) return bad(host.invalid("--wait", wait, "--wait must be a positive integer no more than 3600"));

  if (!key.endsWith("start")) {
    const job = Object.hasOwn(host.exports, id) ? host.exports[id]! : undefined;
    if (!job) return fail(6, "not_found", `No export ${id} was started by you`);
    if (key.endsWith("cancel")) {
      if (job.status === "active") {
        job.status = "cancelled";
        host.save();
      }
      const total = job.runIds.length;
      return host.ok({ exportId: id, status: job.status, recordsExported: job.status === "finished" ? total : 0, ...(job.status === "finished" ? { totalRecords: total, percentage: 100 } : {}) });
    }
    // ASSUMED: an export still going has finished by the next time anyone looks. Its help says only that it takes a while.
    if (job.status === "active") {
      job.status = "finished";
      host.save();
    }
    return shown(host, id, output);
  }

  if (output !== undefined && wait === undefined) return bad("--output requires --wait");
  const w = host.workflow(id);
  if ("exitCode" in w) return w;
  const runs = chosen(args, parsed.flags, w.runs, host);
  if (!Array.isArray(runs)) return runs;
  const columns: RunExport["columns"] = [];
  for (const raw of values(args, "--node")) {
    const [nodeId, ...rest] = raw.split(":") as [string, ...string[]];
    if (!w.nodes.some((n) => n.id === nodeId)) {
      const near = closest(nodeId, w.nodes.map((n) => n.id));
      return unrecorded(`a column for ${nodeId}, which is not a step of ${id}${near ? ` (${near} is)` : ""}: its help doesn't say what Clay answers`);
    }
    // ASSUMED: a column for one field is headed as it was asked for. The help says "labeled by node id" of both forms.
    columns.push({ header: raw, nodeId, ...(rest.length ? { path: rest.join(":") } : {}) });
  }
  if (!columns.length) columns.push(...w.nodes.map((n) => ({ header: n.name, nodeId: n.id })));
  const exportId = host.newId();
  host.exports[exportId] = { runIds: runs.map((r) => r.id), columns, createdAt: new Date().toISOString(), status: wait === undefined ? "active" : "finished" };
  host.save();
  return shown(host, exportId, output);
}
