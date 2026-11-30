import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readJson } from "./fsutil.ts";
import type { Prereqs } from "./schemas.ts";

/**
 * The five fields every play reuses as a last-write receipt (cross-play cooldown, latest mode and run id).
 * They are shared and created once per workspace, so they never count against a play's field budget. Clay
 * fields hold one value per record and `upsert-audiences-record` overwrites it, so another play's write
 * replaces this one's: a held or review audience must filter on the play's own status field instead.
 */
export const SHARED_LEDGER_FIELDS: ReadonlyMap<string, string> = new Map([
  ["[GREENWARE] Play", "text"],
  ["[GREENWARE] Play Status", "text"],
  ["[GREENWARE] Play At", "date"],
  ["[GREENWARE] Play Mode", "text"],
  ["[GREENWARE] Play Receipt", "text"],
]);

export function isSharedLedgerField(name: string): boolean {
  return SHARED_LEDGER_FIELDS.has(name);
}

export function fieldKey(entityType: string, name: string): string {
  return `${entityType}:${name}`;
}

/** The name of a play's own status field, the one its held and review audiences filter on. */
export function playStatusField(play: string): string {
  return `[GREENWARE] ${play.split("/").at(-1)}: Status`;
}

type FieldResource = { kind: string; entityType?: string; name: string; play: string | null };

/** Audiences whose symbolic filter reads a shared ledger field, which any other play's write would overwrite. */
export function sharedFilterErrors(prereqs: Pick<Prereqs, "audiences">, play?: string): string[] {
  return prereqs.audiences.flatMap((a) => {
    if (typeof a.filter !== "string") return [];
    const field = /^field:(.+?)=/.exec(a.filter)?.[1];
    if (!field || !isSharedLedgerField(field)) return [];
    const own = play ? `\`${playStatusField(play)}\`` : "the play's own status field `[GREENWARE] <play>: Status`";
    return [`prereqs.json: audience "${a.name}" filters on the shared field "${field}", which any other play of this client overwrites, so records would silently leave this list. Declare ${own} (text, value <outcome>:<reason-code>) in fields, write it from the workflow, and filter on it.`];
  });
}

export function assessFieldBudget(fields: Prereqs["fields"], existing: Set<string>, resources: FieldResource[], play: string | undefined) {
  const counted = fields.filter((f) => !isSharedLedgerField(f.name));
  const fresh = [...new Set(counted.map((f) => fieldKey(f.entityType, f.name)).filter((k) => !existing.has(k)))].sort();
  const prior = resources.flatMap((r) => r.kind === "field" && r.entityType && r.play === play && !isSharedLedgerField(r.name) ? [fieldKey(r.entityType, r.name)] : []);
  return { fresh, total: [...new Set([...prior, ...fresh])].sort() };
}

export function planFieldBudget(dir: string, fields: Prereqs["fields"], play?: string) {
  const context = join(dir, ".greenware", "context", "client");
  const ws = join(context, "workspace.json");
  const reg = join(context, "resources.json");
  const list = z.array(z.object({ name: z.string(), id: z.string().min(1), dataType: z.string().optional() }));
  const known = new Map<string, string | undefined>();
  if (existsSync(ws)) {
    const w = readJson(ws, z.object({ fields: z.record(z.string(), list).optional() }));
    for (const [type, items] of Object.entries(w.fields ?? {})) for (const item of items) known.set(fieldKey(type, item.name), item.dataType);
  }
  const entry = z.object({ kind: z.string(), entityType: z.string().optional(), name: z.string(), dataType: z.string().optional(), play: z.string().nullable() });
  const resources = existsSync(reg) ? readJson(reg, z.object({ resources: z.array(entry) })).resources : [];
  for (const r of resources) if (r.kind === "field" && r.entityType && !known.get(fieldKey(r.entityType, r.name))) known.set(fieldKey(r.entityType, r.name), r.dataType);
  const clashes = [...new Map(fields.map((f) => [fieldKey(f.entityType, f.name), f])).entries()].flatMap(([k, f]) => {
    const have = known.get(k);
    return have && have !== "unknown" && have !== f.dataType ? [`${k} already exists as ${have}, not ${f.dataType}`] : [];
  });
  return { ...assessFieldBudget(fields, new Set(known.keys()), resources, play), clashes };
}
