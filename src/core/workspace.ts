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
  /**
   * False when the client's Clay plan doesn't include Audiences from the CLI (`plan_upgrade_required`):
   * counts, audiences and fields are then empty because they couldn't be read, not because there are none.
   */
  audiencesAvailable: boolean;
  /** Clay's reason, when audiencesAvailable is false. */
  audiencesUnavailable?: string;
}

/** Clay's error code from a failed call's stderr envelope ({"error":{"code",...}}), if any. */
function errorCode(stderr: string): { code?: string; message?: string } {
  try {
    const e = (JSON.parse(stderr.trim()) as { error?: { code?: unknown; message?: unknown } }).error;
    return { code: typeof e?.code === "string" ? e.code : undefined, message: typeof e?.message === "string" ? e.message : undefined };
  } catch {
    return {};
  }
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
  const path = join(clientDir(f, clientId), "workspace.json");
  if (reads.every((r) => r.exitCode !== 0)) {
    // The plan doesn't include Audiences: a fact about the workspace, not a failed read. Anything else
    // (auth, network, a mix of errors) still fails.
    const errors = reads.map((r) => errorCode(r.stderr));
    if (!errors.every((e) => e.code === "plan_upgrade_required")) {
      throw new FactoryError(`Couldn't read ${clientId}'s Audiences: ${reads[0]?.stderr.trim().slice(0, 200)}`);
    }
    const facts: WorkspaceFacts = {
      collectedAt: nowIso(),
      workspaceId: client.clayWorkspaceId,
      recordCounts: Object.fromEntries(counts.map((t) => [t, null])),
      audiences: {},
      fields: {},
      audiencesAvailable: false,
      audiencesUnavailable: errors[0]?.message ?? "plan_upgrade_required",
    };
    writeJson(path, facts);
    return facts;
  }
  const facts: WorkspaceFacts = { collectedAt: nowIso(), workspaceId: client.clayWorkspaceId, recordCounts: {}, audiences: {}, fields: {}, audiencesAvailable: true };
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
  writeJson(path, facts);
  return facts;
}

/** The one-line note when a refresh found Audiences unavailable on the client's plan, else null. */
export function audiencesNote(w: Pick<WorkspaceFacts, "audiencesAvailable" | "audiencesUnavailable">): string | null {
  return w.audiencesAvailable === false ? `Audiences unavailable on this Clay plan, so audience lists, record counts and field ids were skipped (${w.audiencesUnavailable ?? "plan_upgrade_required"})` : null;
}
