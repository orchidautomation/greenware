import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { writeSignedRecord } from "./artifacts.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { bareId } from "./function-contracts.ts";
import { nowIso } from "./fsutil.ts";
import { verifyRecord } from "./integrity.ts";
import { playDir, type PlayRef } from "./play.ts";
import { refuseInStage } from "./questions.ts";

/**
 * Table functions and Claygents a person says only read (ORCHID-739, ORCHID-752). Where Clay doesn't show what one does,
 * Greenware counts it as a write, and no test runs through it. A person who knows it says so once, and every later play
 * of the client uses the answer. What Clay does show always wins (draft-reach.ts).
 *
 * The record is signed and only a person can write it: a stage agent that could would switch off the check on its own
 * draft. One that is missing, edited or unsigned declares nothing.
 */

export const READ_ONLY_FILE = "read-only-functions.json";

/** A table function's bare id, or a Claygent's. A workflow function's steps are read in Clay, never declared. */
const DECLARABLE = /^(?!wf_)[A-Za-z0-9][A-Za-z0-9_-]*$/;

export const ReadOnlyFunctions = z.object({
  functions: z.array(z.object({ id: z.string().regex(DECLARABLE), name: z.string().optional(), note: z.string().optional(), by: z.string().min(1), at: z.string().min(1) })),
  mac: z.string().optional(),
});
export type ReadOnlyFunction = z.infer<typeof ReadOnlyFunctions>["functions"][number];

const pathOf = (f: Factory, clientId: string) => join(clientDir(f, clientId), READ_ONLY_FILE);

/** The declared functions, or why the record can't be used. */
export function loadReadOnly(f: Factory, clientId: string): { functions: ReadOnlyFunction[]; problem: string | null } {
  const p = pathOf(f, clientId);
  if (!existsSync(p)) return { functions: [], problem: null };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    const parsed = ReadOnlyFunctions.safeParse(raw);
    if (parsed.success && verifyRecord(f.root, raw)) return { functions: parsed.data.functions, problem: null };
  } catch {
    /* not JSON: the same answer */
  }
  return { functions: [], problem: `${READ_ONLY_FILE} was edited by hand or isn't this factory's, so it declares nothing. Restore it, or delete it and declare each function again` };
}

/** The ids of the client's table functions a person says only read. */
export const readOnlyIds = (f: Factory, clientId: string): ReadonlySet<string> => new Set(loadReadOnly(f, clientId).functions.map((x) => x.id));

/** The client's function catalog as id → name, or null when there is none to check against. */
function catalogNames(f: Factory, clientId: string): Map<string, string> | null {
  try {
    const raw = JSON.parse(readFileSync(join(clientDir(f, clientId), "functions.json"), "utf8")) as { functions?: { id?: unknown; name?: unknown }[] };
    return new Map((raw.functions ?? []).flatMap((x) => (typeof x.id === "string" ? [[bareId(x.id), typeof x.name === "string" ? x.name : bareId(x.id)] as const] : [])));
  } catch {
    return null;
  }
}

/** The command that declares one. */
export const readOnlyCommand = (clientId: string, id: string) => `gw client read-only ${clientId} ${id}`;

/** Record that a table function or a Claygent only reads, or with `revoke` take that back. Refused inside a stage. */
export function declareReadOnly(f: Factory, clientId: string, given: string, o: { note?: string; revoke?: boolean; by?: string } = {}): { id: string; name?: string; changed: boolean } {
  refuseInStage("Saying that a function only reads");
  loadClient(f, clientId);
  const id = bareId(given.trim());
  if (id.startsWith("wf_")) throw new FactoryError(`${id} is a workflow function: Greenware reads its steps itself, so there is nothing to declare`);
  if (!DECLARABLE.test(id)) throw new FactoryError(`"${given}" isn't a table function's id. It looks like t_abc123: gw client functions ${clientId} lists them. For a Claygent, use the id the refusal names`);
  const { functions, problem } = loadReadOnly(f, clientId);
  if (problem) throw new FactoryError(problem);
  const catalog = catalogNames(f, clientId);
  const name = catalog?.get(id);
  const had = functions.find((x) => x.id === id);
  if (o.revoke) {
    if (!had) return { id, changed: false };
  } else {
    // The catalog lists functions, not Claygents.
    if (id.startsWith("t_") && catalog && name === undefined) throw new FactoryError(`${id} isn't in ${clientId}'s function catalog. If it is new in Clay: gw client functions ${clientId}`);
    if (had) return { id, ...(had.name ? { name: had.name } : {}), changed: false };
  }
  const rest = functions.filter((x) => x.id !== id);
  const entry: ReadOnlyFunction = { id, ...(name ? { name } : {}), ...(o.note?.trim() ? { note: o.note.trim() } : {}), by: o.by ?? userInfo().username, at: nowIso() };
  writeSignedRecord(f, pathOf(f, clientId), READ_ONLY_FILE, { functions: (o.revoke ? rest : [...rest, entry]).sort((a, b) => a.id.localeCompare(b.id)) });
  return { id, ...(name ?? had?.name ? { name: name ?? had?.name } : {}), changed: true };
}

/** The table functions a plan reuses that nobody has declared, by id and catalog name. */
export function undeclaredFunctions(f: Factory, play: PlayRef): { id: string; name: string }[] {
  const plan = join(playDir(f, play), "plan.md");
  if (!existsSync(plan)) return [];
  const declared = readOnlyIds(f, play.client);
  const names = catalogNames(f, play.client);
  const reuse = readFileSync(plan, "utf8").split(/^## /m).find((x) => x.startsWith("Function reuse")) ?? "";
  const ids = new Set([...reuse.matchAll(/(?<![A-Za-z0-9_])t_[A-Za-z0-9][A-Za-z0-9_-]*/g)].map((m) => m[0]));
  return [...ids].filter((id) => !declared.has(id)).map((id) => ({ id, name: names?.get(id) ?? id }));
}
