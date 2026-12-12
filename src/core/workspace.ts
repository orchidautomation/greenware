import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { allPages, clayx, clayxReads } from "../clay/clayx.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { type WorkspaceFacts, WorkspaceFactsSchema } from "./schemas.ts";

/**
 * Workspace facts (`gw client refresh` → clients/<id>/workspace.json): saved audiences, record counts and
 * field definitions, collected read-only by the engine. Agents read the snapshot instead of hand-copied ids
 * in CLAUDE.md, and the numbers are as fresh as the last refresh (its date is in the file).
 */

export type { WorkspaceFacts };

/** Clay's error code from a failed call's stderr envelope ({"error":{"code",...}}), if any. */
function errorCode(stderr: string): { code?: string; message?: string } {
  try {
    const e = (JSON.parse(stderr.trim()) as { error?: { code?: unknown; message?: unknown } }).error;
    return { code: typeof e?.code === "string" ? e.code : undefined, message: typeof e?.message === "string" ? e.message : undefined };
  } catch {
    return {};
  }
}

/** What the Clay CLI can't tell us: unknown (null), never guessed. Workflows can't write table rows is a fixed Clay fact. */
const UNKNOWN_CAPABILITIES = { findLeadsEnabled: null, workflowsCanWriteTableRows: false, planTier: null } as const;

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
      ...UNKNOWN_CAPABILITIES,
    };
    writeJson(path, facts);
    return facts;
  }
  const facts: WorkspaceFacts = { collectedAt: nowIso(), workspaceId: client.clayWorkspaceId, recordCounts: {}, audiences: {}, fields: {}, audiencesAvailable: true, ...UNKNOWN_CAPABILITIES };
  counts.forEach((t, i) => {
    const n = (reads[i]!.json as { count?: unknown } | undefined)?.count;
    facts.recordCounts[t] = reads[i]!.exitCode === 0 && typeof n === "number" ? n : null;
  });
  lists.forEach((t, i) => {
    // Clay pages audiences 50 at a time. A walk that can't finish leaves this type unknown, never cut short.
    const data = allPages<{ id: string; name: string; description?: string | null }>((cursor) => {
      const r = cursor.length ? clayx(["audiences", "list", "--entity-type", t, ...cursor], o) : reads[counts.length + i]!;
      return r.exitCode === 0 ? r.json : undefined;
    });
    if (data) facts.audiences[t] = data.map((a) => ({ id: a.id, name: a.name, description: a.description ?? null }));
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

/** Why a workspace.json can't be trusted, or null when it is missing or valid. A missing file is "not collected yet", not a fault. */
export function workspaceFileProblem(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    WorkspaceFactsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return null;
  } catch (e) {
    const issue = (e as { issues?: Array<{ code?: string; keys?: string[]; path?: unknown[]; message?: string }> }).issues?.[0];
    if (issue?.code === "unrecognized_keys") return `it has keys gw doesn't write (${issue.keys?.join(", ")}); it was edited by hand`;
    if (issue) return `it doesn't match what gw writes (${issue.path?.join(".") || "root"}: ${issue.message})`;
    return "it isn't valid JSON";
  }
}

/** The client's workspace facts, or null when the file is missing or fails the schema. The one reader every consumer uses. */
export function readWorkspaceFacts(path: string): WorkspaceFacts | null {
  if (!existsSync(path)) return null;
  const parsed = WorkspaceFactsSchema.safeParse((() => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } })());
  return parsed.success ? parsed.data : null;
}

/**
 * Before a stage reads the client's facts: a workspace.json that is missing, or fails the schema (hand-written,
 * stale format), is collected from Clay. A bad file with Clay unreachable stops the stage with one plain
 * sentence; a missing one lets the stage run with the facts unknown (the rules say so and name the command).
 */
export async function ensureWorkspaceFacts(f: Factory, clientId: string): Promise<void> {
  const path = join(clientDir(f, clientId), "workspace.json");
  const problem = workspaceFileProblem(path);
  if (!problem && existsSync(path)) return;
  try {
    await refreshWorkspace(f, clientId);
  } catch (e) {
    if (!problem) return;
    throw new FactoryError(`${clientId}'s workspace.json can't be used (${problem}) and Clay couldn't be reached to collect it again (${(e as Error).message.slice(0, 120)}). Run gw client refresh ${clientId}, then continue the play.`);
  }
}

/**
 * The short imperative lines every stage gets from the client's workspace facts. The validator reads the same
 * facts through readWorkspaceFacts, so the prompt and the checks can't disagree. Unknown (null) says so.
 */
export function workspaceRules(w: WorkspaceFacts | null, clientId?: string): string[] {
  if (!w) return [`Workspace facts haven't been collected for this client (no workspace.json; a person runs gw client refresh ${clientId ?? "<client>"}): treat Audiences, Find leads and the plan as unknown, and don't assume any of them.`];
  const rules: string[] = [];
  if (!w.audiencesAvailable) {
    rules.push("This plan has no Audiences: describe the play's data in ## Audiences with csv / webhook / schedule / search / list / export rows, and use no audseg_ ids or `gw clay audiences …` calls.");
  }
  if (w.workflowsCanWriteTableRows === false) {
    rules.push("Clay workflows can't write table rows: results go to the run export deliverables/results.csv; a [GREENWARE] Clay table is a manual import a person does.");
  }
  if (w.findLeadsEnabled === false) rules.push("Find leads is not enabled on this plan: start the play from a csv, webhook, schedule or an existing audience, not a Find leads trigger.");
  else if (w.findLeadsEnabled === null) rules.push("Whether Find leads is enabled is unknown: name it as an assumption for Gate A to confirm, and prefer a csv, webhook or schedule start.");
  if (w.planTier) rules.push(`Clay plan: ${w.planTier}.`);
  return rules;
}

/** The generated .greenware/context/client/workspace-rules.md a stage reads. */
export function workspaceRulesMarkdown(w: WorkspaceFacts | null, clientId?: string): string {
  return `# Workspace rules (generated by gw from workspace.json; never edit)\n\n${workspaceRules(w, clientId).map((r) => `- ${r}`).join("\n")}\n`;
}
