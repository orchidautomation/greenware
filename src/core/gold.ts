import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { parseCsv } from "./suppression.ts";

/**
 * `gw client gold`: export a saved audience's records into the client's gold/ folder, the labeled holdouts
 * only the Verify stage can read. Replaces "export closed-won from the CRM as a CSV": the CRM sync already
 * lives in Clay Audiences, so a saved segment is the export.
 */

export interface GoldOptions {
  audienceId: string;
  /** Most records to export (default 1000). Holdouts are samples, not the whole store. */
  limit?: number;
  /** Keep email and phone fields. Off by default: verification matches on company, name and LinkedIn. */
  keepContact?: boolean;
}

export interface GoldResult {
  path: string;
  records: number;
  entityType: string;
  audience: string;
  total: number | null;
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CONTACT_KEY = /email|phone/i;
const EMAIL_VALUE = /\S+@\S+\.\S+/;

function call(f: Factory, clientId: string, args: string[]): unknown {
  const r = clayx(args, { factory: f, client: loadClient(f, clientId), stage: "human", mode: f.config.clay });
  if (r.exitCode !== 0) {
    let msg = r.stderr.trim();
    try {
      msg = (JSON.parse(msg.split("\n").at(-1)!) as { error: { message: string } }).error.message;
    } catch {}
    throw new FactoryError(`clay ${args.slice(0, 3).join(" ")} failed (exit ${r.exitCode}): ${msg}`);
  }
  return r.json;
}

/** Drop contact details unless asked to keep them. */
export function stripContact(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).filter(([k, v]) => !CONTACT_KEY.test(k) && !(typeof v === "string" && EMAIL_VALUE.test(v))),
  );
}

export function exportGold(f: Factory, clientId: string, name: string, o: GoldOptions): GoldResult {
  if (!NAME.test(name)) throw new FactoryError(`gold name ${JSON.stringify(name)} must be lowercase letters, digits, - or _ (it becomes gold/<name>.jsonl)`);
  const limit = Math.max(1, Math.min(o.limit ?? 1000, 10_000));
  const audience = call(f, clientId, ["audiences", "get", o.audienceId]) as { name?: string; entityType?: string };
  const entityType = audience.entityType;
  if (entityType !== "companies" && entityType !== "people") throw new FactoryError(`audience ${o.audienceId} has entity type ${entityType ?? "unknown"}; gold supports companies and people`);
  const total = (call(f, clientId, ["audiences", "records", "search-count", "--entity-type", entityType, "--audience-id", o.audienceId]) as { count?: number }).count ?? null;

  const ids: number[] = [];
  let cursor: string | undefined;
  do {
    const page = Math.min(2000, limit - ids.length);
    const args = ["audiences", "records", "search-ids", "--entity-type", entityType, "--audience-id", o.audienceId, "--limit", String(page)];
    if (cursor) args.push("--cursor", cursor);
    const r = call(f, clientId, args) as { data?: number[]; cursor?: string };
    ids.push(...(r.data ?? []));
    cursor = r.data?.length ? r.cursor : undefined;
  } while (cursor && ids.length < limit);

  const wanted = ids.slice(0, limit);
  const lines: string[] = [];
  for (let i = 0; i < wanted.length; i += 100) {
    const batch = wanted.slice(i, i + 100);
    const asked = new Set(batch);
    const r = call(f, clientId, ["audiences", "records", "get", "--entity-type", entityType, "--ids", batch.join(",")]) as {
      data?: Array<{ recordId: number; fields: Record<string, unknown>; relatedRecords?: { items?: Array<{ relationship: string; entityType: string; recordId: number }> } }>;
    };
    for (const rec of (r.data ?? []).filter((x) => asked.has(x.recordId))) {
      const related = rec.relatedRecords?.items ?? [];
      lines.push(JSON.stringify({ recordId: rec.recordId, ...(o.keepContact ? rec.fields : stripContact(rec.fields)), ...(related.length ? { related } : {}) }));
    }
  }

  const dir = join(clientDir(f, clientId), "gold");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, lines.length ? `${lines.join("\n")}\n` : "");
  writeJson(join(dir, `${name}.source.json`), {
    audienceId: o.audienceId,
    audience: audience.name ?? null,
    entityType,
    exportedAt: nowIso(),
    records: lines.length,
    total,
    contactFields: o.keepContact ? "kept" : "removed",
  });
  return { path, records: lines.length, entityType, audience: audience.name ?? o.audienceId, total };
}

/**
 * `gw client gold <id> <name> --csv <file>`: holdouts from a CRM export, for workspaces whose Clay plan
 * has no Audiences to export a segment from. One JSON line per row, keyed by the CSV's headers; contact
 * details are dropped unless asked to keep them, the same as an audience export.
 */
export function importGoldCsv(f: Factory, clientId: string, name: string, file: string, o: { keepContact?: boolean; limit?: number } = {}): GoldResult {
  if (!NAME.test(name)) throw new FactoryError(`gold name ${JSON.stringify(name)} must be lowercase letters, digits, - or _ (it becomes gold/<name>.jsonl)`);
  if (!existsSync(file)) throw new FactoryError(`No such file: ${file}`);
  const [header, ...rows] = parseCsv(readFileSync(file, "utf8"));
  if (!header || !rows.length) throw new FactoryError(`${file} has no rows under a header.`);
  const limit = Math.max(1, Math.min(o.limit ?? 1000, 10_000));
  const lines = rows.slice(0, limit).map((r) => {
    const fields = Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? "").trim()]).filter(([h]) => h));
    return JSON.stringify(o.keepContact ? fields : stripContact(fields));
  });
  loadClient(f, clientId);
  const dir = join(clientDir(f, clientId), "gold");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  writeJson(join(dir, `${name}.source.json`), { csv: basename(file), exportedAt: nowIso(), records: lines.length, total: rows.length, contactFields: o.keepContact ? "kept" : "removed" });
  return { path, records: lines.length, entityType: "rows", audience: basename(file), total: rows.length };
}

export interface GoldSet {
  name: string;
  /** The client-relative file a holdout assertion names in its evidence. */
  file: string;
  records: number;
  /** people or companies for an audience export; "rows" for a CSV import. */
  entityType: string;
}

/**
 * The client's gold sets by name, entity type and record count, never a row: Spec names the gold files its
 * holdouts need, but the holdouts themselves stay hidden from every stage but Verify.
 */
export function goldIndex(clientPath: string): GoldSet[] {
  const dir = join(clientPath, "gold");
  if (!existsSync(dir)) return [];
  const sets: GoldSet[] = [];
  for (const file of readdirSync(dir).sort()) {
    const m = /^([a-z0-9][a-z0-9_-]{0,63})\.jsonl$/.exec(file);
    if (!m) continue;
    let entityType = "rows";
    try {
      const source = JSON.parse(readFileSync(join(dir, `${m[1]}.source.json`), "utf8")) as { entityType?: unknown };
      if (typeof source.entityType === "string") entityType = source.entityType;
    } catch {}
    const records = readFileSync(join(dir, file), "utf8").split("\n").filter((l) => l.trim()).length;
    sets.push({ name: m[1]!, file: `gold/${file}`, records, entityType });
  }
  return sets;
}
