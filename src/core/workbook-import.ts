/** Reads a Clay workbook's tables and columns for `gw idea --workbook`. Metadata only: no rows, no spend, no writes. */
import { allPages, clayx, type ClayCallResult, clayxReads } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso } from "./fsutil.ts";
import { printable } from "./printable.ts";
import { WorkbookSnapshot } from "./schemas.ts";
import { columnCount, type Hidden, withoutSecrets } from "./workbook.ts";

const WORKBOOK_ID = /^wb_[A-Za-z0-9_-]+$/;
const TABLE_ID = /^t_[A-Za-z0-9_-]+$/;

/** Why a read failed, for a person. A partial workbook is never used, so nothing was started. */
function failure(r: ClayCallResult, what: string, client: string): FactoryError {
  let code = "";
  let message = "";
  try {
    const e = (JSON.parse(r.stderr) as { error?: { code?: unknown; message?: unknown } }).error;
    code = String(e?.code ?? "");
    message = String(e?.message ?? "");
  } catch {
    message = r.stderr.trim().split("\n")[0] ?? "";
  }
  if (code === "auth_forbidden") {
    return new FactoryError(`Clay wouldn't let ${client}'s login read ${what}, so nothing was started. Reading tables from the CLI needs a login that can open them and, for Clay's table API, an Enterprise plan. Without it, describe what the workbook does instead.\nnext: gw idea ${client} -`);
  }
  if (code === "not_found") return new FactoryError(`${client}'s Clay workspace has no ${what}, so nothing was started. Check the id with gw clay --client ${client} workbooks list`);
  return new FactoryError(`Clay couldn't read ${what} (${printable(message || `exit ${r.exitCode}`)}), so nothing was started.${r.denied ? "" : " Run the same command again once Clay answers."}`);
}

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** The workbook as the stages will read it. Throws, with nothing written, unless every table and column could be read. */
export async function readWorkbook(f: Factory, clientId: string, workbookId: string, only: readonly string[] = []): Promise<WorkbookSnapshot> {
  if (!WORKBOOK_ID.test(workbookId)) throw new FactoryError(`--workbook takes a workbook's id, which starts with wb_. List them with gw clay --client ${clientId} workbooks list`);
  for (const t of only) if (!TABLE_ID.test(t)) throw new FactoryError(`--table takes a table's id, which starts with t_. List them with gw clay --client ${clientId} tables list --filter workbook.id=${workbookId}`);
  const client = loadClient(f, clientId);
  if (!client.clayWorkspaceId) throw new FactoryError(`Client ${clientId} has no Clay workspace pinned, so its workbook can't be read.\nnext: gw client login ${clientId}`);
  const o = { factory: f, client, stage: "human" as const, mode: f.config.clay };
  const unclear = (what: string) => new FactoryError(`Clay's answer about ${what} isn't one gw can read, so nothing was started.`);

  const got = clayx(["workbooks", "get", workbookId], o);
  if (got.exitCode !== 0) throw failure(got, `workbook ${workbookId}`, clientId);
  const wb = got.json as { id?: unknown; name?: unknown; description?: unknown } | undefined;
  if (wb?.id !== workbookId || !text(wb.name)) throw unclear(`workbook ${workbookId}`);

  let failed: ClayCallResult | undefined;
  const rows = allPages<{ id?: unknown; name?: unknown; description?: unknown; workbook?: { id?: unknown } | null }>((cursor) => {
    const r = clayx(["tables", "list", "--filter", `workbook.id=${workbookId}`, "--limit", "100", ...cursor], o);
    if (r.exitCode !== 0) failed = r;
    return r.exitCode === 0 ? r.json : undefined;
  });
  if (failed) throw failure(failed, `workbook ${workbookId}'s tables`, clientId);
  if (!rows || rows.some((t) => !text(t?.id) || !TABLE_ID.test(String(t.id)) || !text(t.name) || t.workbook?.id !== workbookId)) throw unclear(`workbook ${workbookId}'s tables`);
  // A page can shift while Clay is being edited, which lists a table twice.
  const listed = [...new Map(rows.map((t) => [String(t.id), { id: String(t.id), name: String(t.name), description: text(t.description) }])).values()];
  const stray = only.filter((id) => !listed.some((t) => t.id === id));
  if (stray.length) throw new FactoryError(`Workbook ${workbookId} has no table ${stray.join(", ")}, so nothing was started. Its tables: ${listed.map((t) => `${t.id} (${printable(t.name)})`).join(", ") || "none"}`);

  const redacted: WorkbookSnapshot["redacted"] = [];
  const hidden: Hidden = new Map();
  const label = (s: string) => String(withoutSecrets(s, new Set(), "", hidden));
  const skipped: WorkbookSnapshot["skipped"] = [];
  const skip = (t: { id: string; name: string }, why: string) => skipped.push({ id: t.id, name: label(t.name), why });
  const chosen = listed.filter((t) => !only.length || only.includes(t.id) || (skip(t, "not named with --table"), false));
  const facts = await clayxReads(chosen.map((t) => ["tables", "get", t.id]), o);
  const live = chosen.flatMap((t, i) => {
    const r = facts[i]!;
    if (r.exitCode !== 0) throw failure(r, `table ${t.id}`, clientId);
    const fact = r.json as { id?: unknown; type?: unknown; rowCount?: unknown } | undefined;
    if (fact?.id !== t.id) throw unclear(`table ${t.id}`);
    if (fact.type !== "regular") return skip(t, fact.type === "archive" ? "an archive table" : "a kind of table gw doesn't know"), [];
    return [{ ...t, rowCount: typeof fact.rowCount === "number" ? fact.rowCount : null }];
  });
  const columns = await clayxReads(live.map((t) => ["tables", "columns", "get", t.id]), o);
  const tables = live.map((t, i): WorkbookSnapshot["tables"][number] => {
    const r = columns[i]!;
    if (r.exitCode !== 0) throw failure(r, `table ${t.id}'s columns`, clientId);
    const data = (r.json as { data?: unknown } | undefined)?.data;
    if (!Array.isArray(data) || data.some((c) => !text(c?.id) || typeof c.name !== "string" || !text(c.type))) throw unclear(`table ${t.id}'s columns`);
    return {
      id: t.id, name: label(t.name), description: t.description && label(t.description), rowCount: t.rowCount,
      columns: data.filter((c) => c.system !== true).map((c) => {
        const found = new Set<string>();
        const clean = {
          id: String(c.id), name: String(withoutSecrets(c.name, found, "", hidden)), type: String(c.type),
          ...(c.settings === undefined ? {} : { settings: withoutSecrets(c.settings, found, c.name, hidden) }),
          ...(c.sources === undefined ? {} : { sources: withoutSecrets(c.sources, found, "", hidden) }),
        };
        if (found.size) redacted.push({ table: t.id, column: clean.id, what: [...found].sort() });
        return clean;
      }),
    };
  });
  const snapshot = WorkbookSnapshot.parse({
    schema: "greenware.workbook/v1", readAt: nowIso(), mode: f.config.clay, workspaceId: client.clayWorkspaceId,
    workbook: { id: workbookId, name: label(String(wb.name)), description: text(wb.description) && label(String(wb.description)) },
    tables, skipped, redacted,
  });
  if (!columnCount(snapshot)) throw new FactoryError(`Workbook ${workbookId} has no columns gw can read, so there is nothing to rebuild and nothing was started.`);
  return snapshot;
}
