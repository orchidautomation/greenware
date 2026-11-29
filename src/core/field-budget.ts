import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readJson } from "./fsutil.ts";
import type { Prereqs } from "./schemas.ts";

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

type FieldResource = { kind: string; entityType?: string; name: string; play: string | null };

export function assessFieldBudget(fields: Prereqs["fields"], existing: Set<string>, resources: FieldResource[], play: string | undefined) {
  const fresh = [...new Set(fields.map((f) => fieldKey(f.entityType, f.name)).filter((k) => !existing.has(k)))].sort();
  const prior = resources.flatMap((r) => r.kind === "field" && r.entityType && r.play === play ? [fieldKey(r.entityType, r.name)] : []);
  return { fresh, total: [...new Set([...prior, ...fresh])].sort() };
}

export function planFieldBudget(dir: string, fields: Prereqs["fields"], play?: string) {
  const context = join(dir, ".greenware", "context", "client");
  const ws = join(context, "workspace.json");
  const reg = join(context, "resources.json");
  const list = z.array(z.object({ name: z.string(), id: z.string().min(1) }));
  const known = new Set<string>();
  if (existsSync(ws)) {
    const w = readJson(ws, z.object({ fields: z.record(z.string(), list).optional() }));
    for (const [type, items] of Object.entries(w.fields ?? {})) for (const item of items) known.add(fieldKey(type, item.name));
  }
  const entry = z.object({ kind: z.string(), entityType: z.string().optional(), name: z.string(), play: z.string().nullable() });
  const resources = existsSync(reg) ? readJson(reg, z.object({ resources: z.array(entry) })).resources : [];
  for (const r of resources) if (r.kind === "field" && r.entityType) known.add(fieldKey(r.entityType, r.name));
  return assessFieldBudget(fields, known, resources, play);
}
