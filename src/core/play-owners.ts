import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ClayCallResult, clayxReads } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { appendEvent, type PlayRef, playDir, readEvents } from "./play.ts";
import { fieldSpec, ownerKey, ownersFrom, ownerSpellings, ownerWord, type RepsRecord } from "./reps.ts";
import type { PlayState } from "./schemas.ts";
import { loadPrereqs } from "./setup.ts";
import { planExistingAudiences } from "./validate.ts";

/**
 * Whose records one play hands over (ORCHID-793). A client whose owners come from its companies can have a hundred of
 * them, and a play meets a few. Plan names the audiences whose records go to their owners (`repRecords`), Clay counts each
 * owner's records in them (free), and Gate A asks about those owners alone. What nobody can count is said, and then the
 * question is about every owner. The play's log keeps the counts, by owner ID.
 */

/** The counts of one play, when Plan finished. */
export interface PlayOwners {
  /** The field the owners were read from (`fieldSpec`): another one makes the counts say nothing. */
  field: string;
  /** All records in those audiences, those with no owner, and those whose owner isn't among the ones Clay listed. */
  total: number;
  noOwner: number;
  beyond: number;
  /** How many of them each owner has, by `ownerKey`. Owners with none are left out. */
  owners: Record<string, number>;
}
type Counted = PlayOwners | { unknown: string };

/** Owners counted one by one. With more, those who have none are ruled out together first. */
const SINGLY = 100;
const TOGETHER = 25;

const group = (combinationMode: "And" | "Or", items: unknown[]) => ({ type: "GroupOp", combinationMode, items });
/** A field of the company, in a companies filter and (ASSUMED) in a people one. */
const ofCompany = (field: string, operator: string, value?: string) => ({ type: "BinOp", key: field, dataPath: ["account_entity_field_values", "field", field], operator, ...(value === undefined ? {} : { value }), entityType: "ACCOUNT" });

/** The audiences a plan says it hands over from: those it creates or has a filter for by name, the client's own by ID. */
const named = (dir: string): string[] => { try { return loadPrereqs(dir)?.repRecords ?? []; } catch { return []; } };
const saved = (dir: string): string[] => { const plan = join(dir, "plan.md"); return existsSync(plan) ? planExistingAudiences(readFileSync(plan, "utf8")).map((x) => x.id) : []; };

/** What a plan gets wrong in `repRecords`: a name that is none of its audiences. */
export function playOwnersErrors(dir: string): string[] {
  if (!named(dir).length) return [];
  const has = new Set([...saved(dir), ...(loadPrereqs(dir)?.audiences ?? []).flatMap((a) => [a.name, ...(a.id ? [a.id] : [])])]);
  const stray = named(dir).filter((x) => !has.has(x));
  return stray.length ? [`prereqs.json: repRecords names ${stray.map((x) => `"${x}"`).join(", ")}, which ${stray.length === 1 ? "is no audience" : "are no audiences"} of this plan. Give the name of one in "audiences", or the audseg_ ID of an existing one in plan.md's "## Audiences". Leave repRecords out when the records come from anywhere else`] : [];
}

/** Count whose records the play's audiences hold today, or say why nobody can. Null where the owners aren't read from companies: the deals already name few. */
async function count(f: Factory, play: PlayState, r: RepsRecord): Promise<Counted | null> {
  const from = ownersFrom(r);
  if (from?.on !== "companies" || !r.found?.owners.length) return null;
  const dir = playDir(f, play);
  const names = named(dir);
  if (!names.length) return { unknown: "the plan doesn't say which audiences hold them" };
  const read = (calls: string[][]): Promise<ClayCallResult[]> => clayxReads(calls, { factory: f, client: loadClient(f, play.client), play, stage: "gate_a", mode: f.config.clay });
  const filters = new Map<string, unknown[]>();
  for (const name of names) {
    const planned = loadPrereqs(dir)?.audiences.find((a) => a.name === name || a.id === name);
    let [entity, filter]: [unknown, unknown] = [planned?.entityType, planned?.filter];
    if (!planned) {
      const [got] = await read([["audiences", "get", name]]);
      const body = got?.exitCode === 0 ? (got.json as { entityType?: unknown; filter?: unknown } | undefined) : undefined;
      [entity, filter] = [body?.entityType, body?.filter];
    }
    if ((entity !== "companies" && entity !== "people") || (filter as { type?: unknown } | null)?.type !== "GroupOp") return { unknown: `Clay gives no filter for the audience ${name}` };
    filters.set(entity, [...(filters.get(entity) ?? []), filter]);
  }
  const out: PlayOwners = { field: fieldSpec(from), total: 0, noOwner: 0, beyond: 0, owners: {} };
  const has = (ids: readonly string[]) => group("Or", ids.flatMap(ownerSpellings).map((id) => ofCompany(from.field, "Equal", id)));
  for (const [entity, all] of filters) {
    // A record in two of the audiences is one record.
    const cut = all.length === 1 ? all[0] : group("Or", all);
    const counts = async (more: readonly unknown[]): Promise<number[] | null> => {
      const answers = await read(more.map((x) => ["audiences", "records", "search-count", "--entity-type", entity, "--filter", JSON.stringify(x ? group("And", [cut, x]) : cut)]));
      const n = answers.map((a) => (a.exitCode === 0 ? (a.json as { count?: unknown } | undefined)?.count : undefined));
      return n.every((x): x is number => Number.isSafeInteger(x) && (x as number) >= 0) ? n : null;
    };
    const every = r.found.owners.map((o) => o.ownerId);
    let ids: string[] | null = every;
    if (every.length > SINGLY) {
      const parts = Array.from({ length: Math.ceil(every.length / TOGETHER) }, (_, i) => every.slice(i * TOGETHER, (i + 1) * TOGETHER));
      const some = await counts(parts.map(has));
      ids = some && parts.filter((_, i) => some[i]! > 0).flat();
    }
    const n = ids && (await counts([null, ofCompany(from.field, "Empty"), ...ids.map((id) => has([id]))]));
    if (!ids || !n) return { unknown: "Clay couldn't count them" };
    const [total, noOwner, ...each] = n as [number, number, ...number[]];
    const theirs = each.reduce((sum, x) => sum + x, 0);
    // Each record has one owner or none. More than all of them means that Clay read the filter another way.
    if (theirs + noOwner > total) return { unknown: "Clay's counts don't add up" };
    ids.forEach((id, i) => { if (each[i]) out.owners[ownerKey(id)] = (out.owners[ownerKey(id)] ?? 0) + each[i]!; });
    out.total += total;
    out.noOwner += noOwner;
    out.beyond += total - theirs - noOwner;
  }
  if (!out.total) return { unknown: "those audiences are empty today" };
  if (!Object.keys(out.owners).length) return { unknown: out.beyond ? "none of them has an owner Clay listed" : "none of them has an owner" };
  return out;
}

/** Count them once Plan has passed, and keep the answer in the play's log. */
export async function notePlayOwners(f: Factory, play: PlayState, r: RepsRecord): Promise<void> {
  appendEvent(f, play, "note", { playOwners: await count(f, play, r) }, play.stage);
}

/** The last count of a play, or why there is none; null where none was made, and for one of another field than the list's owners come from now. */
function counted(f: Factory, play: PlayRef, r: RepsRecord): Counted | null {
  const last = readEvents(f, play).flatMap((e) => ("playOwners" in e.data ? [e.data.playOwners as Counted | null] : [])).at(-1) ?? null;
  const from = ownersFrom(r);
  return last && "field" in last && (!from || fieldSpec(from) !== last.field) ? { unknown: "they were counted by another field than the rep list's owners come from now" } : last;
}

/** The client's list with the owners this play's records have, those with the most first, or all of them where that isn't known. Who is on the list stays whole. */
export function ofPlay(f: Factory, play: PlayRef, r: RepsRecord): RepsRecord {
  const c = counted(f, play, r);
  if (!r.found || !c || "unknown" in c) return r;
  const owners = r.found.owners.flatMap((o) => { const here = c.owners[ownerKey(o.ownerId)]; return here ? [{ ...o, here }] : []; }).sort((a, b) => b.here - a.here);
  return { ...r, found: { ...r.found, owners } };
}

const n = (x: number, one: string, many = `${one}s`) => `${x.toLocaleString("en-US")} ${x === 1 ? one : many}`;
/** What Gate A says of the owners it doesn't ask about, or of why it asks about all. `asks`: whether it asks about any. */
export function playOwnersLine(f: Factory, play: PlayRef, r: RepsRecord, asks: boolean): string | null {
  const c = counted(f, play, r);
  if (!c) return null;
  const word = ownerWord(r.found);
  if ("unknown" in c) return asks ? `Greenware can't tell which ${word}s this play's records have (${c.unknown}), so it asks about all of them` : null;
  const has = Object.keys(c.owners).length;
  const held = [c.noOwner ? `${n(c.noOwner, "has", "have")} no owner` : "", c.beyond ? `${n(c.beyond, "has", "have")} an owner Clay didn't list` : ""].filter(Boolean);
  return `${n(c.total, "record")} in this play's audiences ${c.total === 1 ? "has" : "have"} ${n(has, word)} today${held.length ? `. ${held.join(" and ")}: ${c.noOwner + c.beyond === 1 ? "it is" : "they are"} held` : ""}. An owner who isn't among ${has === 1 ? "them" : "those"} isn't asked about: what they own is held if a later record is theirs, until they're on the list (gw client reps ${play.client})`;
}
