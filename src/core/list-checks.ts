import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { nowIso } from "./fsutil.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { ListCheck } from "./schemas.ts";
import { suppressionListHash, suppressionLists } from "./suppression.ts";

/** A person's yes about lists Greenware can't check (the schema says what it covers), kept in the factory's private folder, where no stage may read or write. */
export type { ListCheck };

/** What a yes is about. */
export type Vouched = Pick<ListCheck, "workflowId" | "version" | "lists">;

/** The client's lists as they are saved now. */
export const savedLists = (f: Factory, client: string): Record<string, string> => Object.fromEntries(suppressionLists(f, client).map((x) => [x, suppressionListHash(f, client, x) ?? "missing"]));
export const versionOf = (versions: readonly string[]) => [...new Set(versions)].sort().join(",");

const safe = (id: string) => /^[A-Za-z0-9_-]+$/.test(id);
const path = (f: Factory, client: string, workflowId: string) => join(f.root, ".greenware", "list-checks", client, `${workflowId}.json`);

export function rememberListCheck(f: Factory, client: string, x: Vouched, why: string, by = process.env.USER ?? "unknown", at = nowIso()): void {
  if (!safe(x.workflowId) || !x.version) return;
  writeSignedRecord(f, path(f, client, x.workflowId), "list check", { client, workflowId: x.workflowId, version: x.version, lists: x.lists, why, by, at });
}

/** The yes that still covers this version and these lists, or null: a record that can't be trusted is no yes. */
export function listCheckOf(f: Factory, client: string, x: Vouched): ListCheck | null {
  if (!safe(x.workflowId) || !x.version) return null;
  const file = path(f, client, x.workflowId);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const got = verifyRecord(f.root, raw) ? ListCheck.parse(raw) : null;
    return got && got.client === client && got.workflowId === x.workflowId && got.version === x.version && canonical(got.lists) === canonical(x.lists) ? got : null;
  } catch {
    return null;
  }
}
