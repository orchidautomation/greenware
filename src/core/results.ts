import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { FactoryError, type Factory, loadClient } from "./factory.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { BuildRecord } from "./schemas.ts";
import { RESULT_NODE } from "./validate.ts";
import { currentApproval } from "./gates.ts";
import { snapshotOf } from "./snapshot.ts";
import { writeAtomic } from "./fsutil.ts";
import { parseCsv } from "./suppression.ts";

function tableImportCsv(raw: string, nodeId: string): string {
  const [header, ...rows] = parseCsv(raw);
  const column = header?.indexOf(nodeId) ?? -1;
  if (column < 0) throw new FactoryError(`Clay's CSV is missing the result column ${nodeId}.`);
  const columns = new Set<string>();
  const records: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!row[column]) continue;
    let record: unknown;
    try {
      record = JSON.parse(row[column]!);
    } catch {
      throw new FactoryError(`Clay's result column ${nodeId} contains invalid JSON; no CSV was written.`);
    }
    if (!record || typeof record !== "object" || Array.isArray(record) || !Object.keys(record).length ||
      Object.values(record).some((v) => v !== null && typeof v === "object")) {
      throw new FactoryError(`Table import needs flat result objects from ${nodeId}; no CSV was written.`);
    }
    for (const key of Object.keys(record)) columns.add(key);
    records.push(record as Record<string, unknown>);
  }
  if (!records.length) throw new FactoryError("No completed runs have a table result to import.");
  const keys = [...columns];
  const line = (cells: unknown[]) => cells.map((v) => `"${String(v ?? "").replaceAll('"', '""')}"`).join(",");
  return [line(keys), ...records.map((r) => line(keys.map((k) => Object.hasOwn(r, k) ? r[k] : null)))].join("\r\n") + "\r\n";
}

/**
 * `gw export <play>`: the play's results as a CSV. On a workspace without Audiences this is where a play's
 * output lands: one row per completed run with the `[GREENWARE] result` node's output, from Clay's own run
 * export (a read). Written to deliverables/results.csv in the play folder.
 */
export function exportResults(f: Factory, ref: PlayRef, opts: { status?: string; waitSeconds?: number; table?: string } = {}): { path: string; workflowId: string; nodeId: string } {
  const play = loadPlay(f, ref);
  const dir = playDir(f, ref);
  const buildFile = join(dir, "build.json");
  if (!existsSync(buildFile)) throw new FactoryError(`${refString(ref)} has no build yet; results come from its built workflow.`);
  const build = BuildRecord.parse(JSON.parse(readFileSync(buildFile, "utf8")));
  const table = opts.table;
  if (table !== undefined) {
    if (!currentApproval(f, ref, "A")?.tableConsent?.uses.includes(`destination:${table}`)) throw new FactoryError("This table is not a Gate A-approved destination of the current plan.");
    if (snapshotOf(f, ref)?.workflowId !== build.workflowId) throw new FactoryError("Table handoff needs this play's engine-recorded workflow.");
    if (opts.status && opts.status !== "completed") throw new FactoryError("Table handoffs export completed runs only.");
  }
  const name = table === undefined ? RESULT_NODE : `${RESULT_NODE} ${table}`;
  const node = table === undefined
    ? build.nodes.find((n) => n.name === name) ?? build.nodes.find((n) => n.name.startsWith(name))
    : build.nodes.find((n) => n.name === name && n.nodeType === "code");
  if (!node) throw new FactoryError(`${refString(ref)}'s workflow has no "${name}" node to export; it writes its results elsewhere (see deliverables/README.md).`);
  const options = { factory: f, client: loadClient(f, play.client), stage: "human" as const, play: ref, mode: f.config.clay };
  if (table !== undefined) {
    const r = clayx(["workflows", "nodes", "get", build.workflowId, node.id], options);
    const actual = (r.json as { node?: { id?: string; nodeType?: string; name?: string } } | undefined)?.node;
    if (r.exitCode || !actual || actual.id !== node.id || actual.name !== name || actual.nodeType !== "code") {
      throw new FactoryError(`Clay did not confirm the code node "${name}" in this play's recorded workflow.`);
    }
  }
  mkdirSync(join(dir, "deliverables"), { recursive: true });
  const path = join(dir, "deliverables", table === undefined ? "results.csv" : `${table}.csv`);
  const scratch = table === undefined ? null : mkdtempSync(join(dir, ".table-export-"));
  try {
    const output = scratch ? join(scratch, "runs.csv") : path;
    const args = ["workflows", "runs", "export", "start", build.workflowId, "--node", node.id, "--status", opts.status ?? "completed", "--wait", String(opts.waitSeconds ?? 240), "--output", output];
    const r = clayx(args, options);
    if (r.exitCode !== 0) throw new FactoryError(`clay workflows runs export failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 300)}`);
    if (!existsSync(output)) throw new FactoryError(`Clay finished the export but wrote no file at ${output}`);
    if (scratch) writeAtomic(path, tableImportCsv(readFileSync(output, "utf8"), node.id));
    return { path, workflowId: build.workflowId, nodeId: node.id };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
