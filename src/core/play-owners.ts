import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ClayCallResult, clayxReads } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { appendEvent, type PlayRef, playDir, readEvents } from "./play.ts";
import { oneLine } from "./reasons.ts";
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
  /** The audiences they are of, as a person knows them. */
  audiences: string[];
  /** The owners who were on Clay's list then, by `ownerKey`: nothing is known of one who came later. */
  of: string[];
  /** The field the owners were read from (`fieldSpec`): another one makes the counts say nothing. */
  field: string;
  /** All records in those audiences, those with no owner, and those that match no owner Clay listed, of whom nobody knows who gets them. A list that was complete leaves none. */
  total: number;
  noOwner: number;
  beyond: number;
  /** People with no company in Clay, whom nobody owns. */
  noCompany: number;
  /** The audiences of people that also ask something of their company: Clay judges that and the owner on one company, so these counts say nothing of a person's others. */
  oneCompany?: string[];
  /** People whose companies have different owners: `[GREENWARE] who gets this` holds them. One whose second owner isn't among those Clay listed isn't in here. */
  several: number;
  /** How many of them each owner has alone, by `ownerKey`. Owners with none are left out. With the three above, that is every record once. */
  owners: Record<string, number>;
}
type Counted = PlayOwners | { unknown: string };
/** Whether some of the play's records are people, who can have several companies: kept with every count, also one that failed. */
type Note = { playOwners: Counted | null; ownersOfPeople?: true };

/** Owners counted one by one. With more, those who have none are ruled out together first. */
const SINGLY = 100;
const TOGETHER = 25;

const sum = (all: readonly number[]) => all.reduce((a, b) => a + b, 0);
const group = (combinationMode: "And" | "Or", items: unknown[]) => ({ type: "GroupOp", combinationMode, items });
/** A field of the company, in a companies filter and in a people one, which matches when any company of the person fits. Clay took both, inside an And group with an audience's own filter, on 2026-12-27. */
const ofCompany = (field: string, operator: string, value?: string) => ({ type: "BinOp", key: field, dataPath: ["account_entity_field_values", "field", field], operator, ...(value === undefined ? {} : { value }), entityType: "ACCOUNT" });

/** Whether an audience's filter asks anything of the company. */
const asksOfCompany = (x: unknown): boolean => { const n = x as { dataPath?: unknown; entityType?: unknown; items?: unknown } | null; return !!n && ((Array.isArray(n.dataPath) && n.dataPath[0] === "account_entity_field_values") || n.entityType === "ACCOUNT" || (Array.isArray(n.items) && n.items.some(asksOfCompany))); };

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
async function count(f: Factory, play: PlayState, r: RepsRecord, met: (entity: unknown) => void): Promise<Counted | null> {
  const from = ownersFrom(r);
  if (from?.on !== "companies" || !r.found?.owners.length) return null;
  const dir = playDir(f, play);
  const names = named(dir);
  if (!names.length) return { unknown: "the plan doesn't say which audiences hold them" };
  const read = (calls: string[][]): Promise<ClayCallResult[]> => clayxReads(calls, { factory: f, client: loadClient(f, play.client), play, stage: "gate_a", mode: f.config.clay });
  const filters = new Map<string, unknown[]>();
  const audiences: string[] = [];
  const oneCompany: string[] = [];
  let problem: string | null = null;
  for (const name of names) {
    const planned = loadPrereqs(dir)?.audiences.find((a) => a.name === name || a.id === name);
    let [entity, filter]: [unknown, unknown] = [planned?.entityType, planned?.filter];
    if (!planned) {
      const [got] = await read([["audiences", "get", name]]);
      const body = got?.exitCode === 0 ? (got.json as { name?: unknown; entityType?: unknown; filter?: unknown } | undefined) : undefined;
      [entity, filter] = [body?.entityType, body?.filter];
      audiences.push(typeof body?.name === "string" ? `"${oneLine(body.name)}" (${name})` : name);
    } else audiences.push(`"${oneLine(planned.name)}"`);
    met(entity);
    if (entity === "people" && asksOfCompany(filter)) oneCompany.push(audiences.at(-1)!);
    if ((entity !== "companies" && entity !== "people") || (filter as { type?: unknown } | null)?.type !== "GroupOp") problem ??= `Clay gives no filter for the audience ${name}`;
    else filters.set(entity, [...(filters.get(entity) ?? []), filter]);
  }
  if (problem) return { unknown: problem };
  const out: PlayOwners = { audiences, of: r.found.owners.map((o) => ownerKey(o.ownerId)), field: fieldSpec(from), total: 0, noOwner: 0, beyond: 0, several: 0, noCompany: 0, ...(oneCompany.length ? { oneCompany } : {}), owners: {} };
  const blank = ofCompany(from.field, "Empty");
  const has = (ids: readonly string[], ...or: unknown[]) => group("Or", [...ids.flatMap(ownerSpellings).map((id) => ofCompany(from.field, "Equal", id)), ...or]);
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
      const some = await counts(parts.map((x) => has(x)));
      ids = some && parts.filter((_, i) => some[i]! > 0).flat();
    }
    const n = ids && (await counts([null, blank, ...ids.map((id) => has([id]))]));
    if (!ids || !n) return { unknown: "Clay couldn't count them" };
    const [total, empty, ...each] = n as [number, number, ...number[]];
    let [noOwner, theirs, several, alone, noCompany] = [empty, sum(each), 0, each, 0];
    if (entity === "people") {
      // A person counts for each of their companies, so nothing adds up by itself. Every count from here is of people with any of some owners, each once.
      const here = ids.filter((_, i) => each[i]);
      // Someone with no company matches neither Empty nor NotEmpty.
      const all = await counts([group("Or", [blank, ofCompany(from.field, "NotEmpty")]), has(here, blank), ...(here.length ? [has(here)] : [])]);
      if (!all) return { unknown: "Clay couldn't count them" };
      const [linked, known, listed = 0] = all as [number, number, number?];
      noCompany = total - linked;
      if (theirs > listed) {
        // Whoever isn't found by the other owners has this one alone.
        const others = here.length > 1 ? await counts(here.map((id) => has(here.filter((x) => x !== id)))) : [0];
        if (!others) return { unknown: "Clay couldn't count them" };
        alone = ids.map((id) => (here.includes(id) ? listed - others[here.indexOf(id)]! : 0));
      }
      [noOwner, theirs, several] = [known - listed, listed, listed - sum(alone)];
      if (alone.some((x, i) => x < 0 || x > each[i]!)) return { unknown: "Clay's counts don't add up" };
    }
    // Each record is in one of these. Anything else means that Clay read a filter another way, or that the records changed in between.
    if (noOwner < 0 || several < 0 || noCompany < 0 || sum(each) < theirs || theirs + noOwner + noCompany > total) return { unknown: "Clay's counts don't add up" };
    ids.forEach((id, i) => { if (alone[i]) out.owners[ownerKey(id)] = (out.owners[ownerKey(id)] ?? 0) + alone[i]!; });
    out.total += total;
    out.noOwner += noOwner;
    out.several += several;
    out.noCompany += noCompany;
    out.beyond += total - theirs - noOwner - noCompany;
  }
  if (!out.total) return { unknown: "those audiences were empty" };
  // Clay said that its list of owners is all of them, so whoever these belong to, the counts missed somebody.
  if (out.beyond && !r.found.partial) return { unknown: `${n(out.beyond, "record matches", "records match")} no owner on Clay's list, which should have all of them` };
  if (!Object.keys(out.owners).length) return { unknown: out.several ? "those with an owner are people whose companies have different owners" : out.noCompany && !out.noOwner && !out.beyond ? "they are people with no company in Clay" : out.beyond ? "none of them has an owner Clay listed" : "none of them has an owner" };
  return out;
}

/** Count them once Plan has passed, and keep the answer in the play's log. */
export async function notePlayOwners(f: Factory, play: PlayState, r: RepsRecord): Promise<void> {
  let people = false;
  const playOwners = await count(f, play, r, (entity) => { people ||= entity === "people"; });
  appendEvent(f, play, "note", { playOwners, ...(people ? { ownersOfPeople: true as const } : {}) } satisfies Note, play.stage);
}

/** Whether this play hands over people by their companies' owners: one of them can have several. Also said by a plan that names no audience for its owners, when its source holds people. */
export function handsOverPeople(f: Factory, play: PlayRef): boolean {
  const dir = playDir(f, play);
  const last = readEvents(f, play).flatMap((e) => ("playOwners" in e.data ? [e.data as unknown as Note] : [])).at(-1);
  if (last?.ownersOfPeople) return true;
  const names = named(dir);
  let planned: NonNullable<ReturnType<typeof loadPrereqs>>["audiences"] = [];
  try { planned = loadPrereqs(dir)?.audiences ?? []; } catch { /* its own validation says so */ }
  return planned.some((a) => a.entityType === "people" && (names.length ? names.includes(a.name) || names.includes(a.id ?? "") : a.role === "source"));
}

/** The last count of a play, or why there is none; null where none was made, and for one of another field than the list's owners come from now. */
function counted(f: Factory, play: PlayRef, r: RepsRecord): (PlayOwners & { on: string }) | { unknown: string } | null {
  const last = readEvents(f, play).flatMap((e) => { if (!("playOwners" in e.data)) return []; const c = e.data.playOwners as Counted | null; return [c && "field" in c ? { ...c, on: e.ts.slice(0, 10) } : c]; }).at(-1) ?? null;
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

/** Owners who came on Clay's list after this play's were counted, and the day of that count. Nobody knows whether the play has records of theirs. */
export function sinceCount(f: Factory, play: PlayRef, r: RepsRecord): { on: string; owners: Set<string> } | null {
  const c = counted(f, play, r);
  if (!c || "unknown" in c) return null;
  const then = new Set(c.of);
  return { on: c.on, owners: new Set((r.found?.owners ?? []).map((o) => ownerKey(o.ownerId)).filter((id) => !then.has(id))) };
}

const and = (x: readonly string[]) => [x.slice(0, -1).join(", "), x.at(-1)].filter(Boolean).join(" and ");
const n = (x: number, one: string, many = `${one}s`) => `${x.toLocaleString("en-US")} ${x === 1 ? one : many}`;
/** What Gate A says of the owners it doesn't ask about, or of why it asks about all. `asks`: whether it asks about any. */
export function playOwnersLine(f: Factory, play: PlayRef, r: RepsRecord, asks: boolean): string | null {
  const c = counted(f, play, r);
  if (!c) return null;
  const word = ownerWord(r.found);
  if ("unknown" in c) return asks ? `Greenware can't tell which ${word}s this play's records have (${c.unknown}), so it asks about all of them` : null;
  const has = Object.keys(c.owners).length;
  const none = c.noOwner ? `. ${n(c.noOwner, "has", "have")} no owner: ${c.noOwner === 1 ? "it is" : "they are"} held` : "";
  const beyond = c.beyond ? `. ${n(c.beyond, "matches", "match")} no owner Clay listed, and its list isn't complete, so Greenware can't say who gets ${c.beyond === 1 ? "it" : "them"}` : "";
  const noCompany = c.noCompany ? `. ${n(c.noCompany, "person has", "people have")} no company in Clay, so nobody owns them: held` : "";
  const other = c.oneCompany ? `. ${and(c.oneCompany)} also ${c.oneCompany.length === 1 ? "asks" : "ask"} something of the company, and only the companies that meet it are counted here. A person can have others: if one of those has a different owner, the run holds the person` : "";
  const several = c.several ? `. ${n(c.several, "is a person", "are people")} whose companies have different owners: ${c.several === 1 ? "it is" : "they are"} held, because nobody says which owner counts` : "";
  return `${n(c.total, "record")} in ${and(c.audiences)} ${c.total === 1 ? "has" : "have"} ${n(has, word)} (counted ${c.on})${none}${noCompany}${several}${beyond}${other}. An owner who isn't among ${has === 1 ? "them" : "those"} isn't asked about: what they own is held if a later record is theirs, until they're on the list (gw client reps ${play.client})`;
}
