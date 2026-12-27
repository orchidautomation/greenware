import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Factory } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { canonical, signRecord, verifyRecord } from "./integrity.ts";
import { suppressionListHash, suppressionLists } from "./suppression.ts";

/**
 * A person's yes about opt-out lists Greenware can't check (ORCHID-762), so it is asked once and not at every start. It
 * is about one live version of one workflow and the saved lists as they were: another version, or a list saved again,
 * asks again. Signed, and kept in the factory's private folder, where no stage may read or write.
 */
const ListCheck = z.object({
  client: z.string(),
  workflowId: z.string(),
  /** The versions that ran, joined when a trigger was pinned to an older one. */
  version: z.string().min(1),
  /** Every saved list, with its hash: which one a step holds is what nobody could tell. */
  lists: z.record(z.string(), z.string()),
  /** What the person was told. */
  why: z.string(),
  by: z.string(),
  at: z.string(),
});
export type ListCheck = z.infer<typeof ListCheck>;

/** What a yes is about. */
export type Vouched = Pick<ListCheck, "workflowId" | "version" | "lists">;

/** The client's lists as they are saved now. */
export const savedLists = (f: Factory, client: string): Record<string, string> => Object.fromEntries(suppressionLists(f, client).map((x) => [x, suppressionListHash(f, client, x) ?? "missing"]));
export const versionOf = (versions: readonly string[]) => [...new Set(versions)].sort().join(",");

const safe = (id: string) => /^[A-Za-z0-9_-]+$/.test(id);
const path = (f: Factory, client: string, workflowId: string) => join(f.root, ".greenware", "list-checks", client, `${workflowId}.json`);

export function rememberListCheck(f: Factory, client: string, x: Vouched, why: string, by = process.env.USER ?? "unknown", at = nowIso()): void {
  if (!safe(x.workflowId) || !x.version) return;
  writeJson(path(f, client, x.workflowId), signRecord(f.root, ListCheck.parse({ client, workflowId: x.workflowId, version: x.version, lists: x.lists, why, by, at })));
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
