import { join } from "node:path";
import { clayxReads } from "../clay/clayx.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";

/**
 * Workspace facts (`gw client refresh` → clients/<id>/workspace.json): saved audiences, record counts and
 * field definitions, collected read-only by the engine. Agents read the snapshot instead of hand-copied ids
 * in CLAUDE.md, and the numbers are as fresh as the last refresh (its date is in the file).
 */

export interface WorkspaceFacts {
  collectedAt: string;
  workspaceId: string | null;
  recordCounts: Record<string, number | null>;
  audiences: Record<string, Array<{ id: string; name: string; description: string | null }>>;
  fields: Record<string, Array<{ id: string; name: string; dataType: string }>>;
}

export async function refreshWorkspace(f: Factory, clientId: string): Promise<WorkspaceFacts> {
  const client = loadClient(f, clientId);
  const o = { factory: f, client, stage: "human" as const, mode: f.config.clay };
  const counts = ["companies", "people", "deals"];
  const lists = ["companies", "people"];
  const fieldTypes = ["companies", "people", "deals"];
  const reads = await clayxReads(
    [
      ...counts.map((t) => ["audiences", "records", "search-count", "--entity-type", t]),
      ...lists.map((t) => ["audiences", "list", "--entity-type", t]),
      ...fieldTypes.map((t) => ["audiences", "fields", "list", "--entity-type", t, "--include-system"]),
    ],
    o,
  );
  if (reads.every((r) => r.exitCode !== 0)) throw new FactoryError(`Couldn't read ${clientId}'s Audiences: ${reads[0]?.stderr.trim().slice(0, 200)}`);
  const facts: WorkspaceFacts = { collectedAt: nowIso(), workspaceId: client.clayWorkspaceId, recordCounts: {}, audiences: {}, fields: {} };
  counts.forEach((t, i) => {
    const n = (reads[i]!.json as { count?: unknown } | undefined)?.count;
    facts.recordCounts[t] = reads[i]!.exitCode === 0 && typeof n === "number" ? n : null;
  });
  lists.forEach((t, i) => {
    const r = reads[counts.length + i]!;
    const data = (r.json as { data?: Array<{ id: string; name: string; description?: string | null }> } | undefined)?.data;
    if (r.exitCode === 0 && data) facts.audiences[t] = data.map((a) => ({ id: a.id, name: a.name, description: a.description ?? null }));
  });
  fieldTypes.forEach((t, i) => {
    const r = reads[counts.length + lists.length + i]!;
    const data = (r.json as { data?: Array<{ id: string; name: string; dataType?: string }> } | undefined)?.data;
    if (r.exitCode === 0 && data) facts.fields[t] = data.map((x) => ({ id: x.id, name: x.name, dataType: x.dataType ?? "unknown" }));
  });
  writeJson(join(clientDir(f, clientId), "workspace.json"), facts);
  return facts;
}
