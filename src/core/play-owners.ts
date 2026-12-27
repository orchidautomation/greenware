import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ClayCallResult, clayxReads } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { appendEvent, type PlayRef, playDir, readEvents } from "./play.ts";
import { oneLine } from "./reasons.ts";
import { fieldSpec, handsTo, ownerKey, ownersFrom, ownerSpellings, ownerWord, repName, repOf, type RepsRecord } from "./reps.ts";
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
  /** People whose companies have different owners, one Clay didn't list among them: `[GREENWARE] who gets this` holds them when it gets them all. */
  several: number;
  /** How many of them each owner has alone, by `ownerKey`. Owners with none are left out. With the three above, that is every record once. */
  owners: Record<string, number>;
}
/** `matched`: the audience picks people by a company of theirs, and the count would be of that company alone. */
type Counted = PlayOwners | { unknown: string; matched?: true };
/** Whether some of the play's records are people, who can have several companies: kept with every count, also one that failed. An audience Clay tells nothing of counts as people. */
type Note = { playOwners: Counted | null; ownersOfPeople: boolean };

/** Owners counted one by one. With more, those who have none are ruled out together first. */
const SINGLY = 100;
const TOGETHER = 25;
/** The longest filter a command is given, in bytes. Linux starts none with an argument over 128 KiB. */
const LONGEST = 100_000;
const TOO_MANY = "too many owners to count";
const NO_ANSWER = "Clay couldn't count them";

const sum = (all: readonly number[]) => all.reduce((a, b) => a + b, 0);
const group = (combinationMode: "And" | "Or", items: unknown[]) => ({ type: "GroupOp", combinationMode, items });
/** A field of the company, in a companies filter and in a people one, which matches when any company of the person fits. Clay took both, inside an And group with an audience's own filter, on 2026-12-27. */
const ofCompany = (field: string, operator: string, value?: string) => ({ type: "BinOp", key: field, dataPath: ["account_entity_field_values", "field", field], operator, ...(value === undefined ? {} : { value }), entityType: "ACCOUNT" });

/** Whether an audience's filter asks anything of the company, however deep it stands. */
const asksOfCompany = (x: unknown): boolean => {
  if (Array.isArray(x)) return x.some(asksOfCompany);
  if (!x || typeof x !== "object") return false;
  const { entityType, dataPath } = x as { entityType?: unknown; dataPath?: unknown };
  return entityType === "ACCOUNT" || (Array.isArray(dataPath) && String(dataPath[0]).startsWith("account")) || Object.values(x).some(asksOfCompany);
};

/** The audiences a plan says it hands over from: those it creates or has a filter for by name, the client's own by ID. */
const named = (dir: string): string[] => { try { return loadPrereqs(dir)?.repRecords ?? []; } catch { return []; } };
const existing = (dir: string) => { const plan = join(dir, "plan.md"); return existsSync(plan) ? planExistingAudiences(readFileSync(plan, "utf8")) : []; };
const saved = (dir: string): string[] => existing(dir).map((x) => x.id);
/** The client's own audiences the play's records can come from: whoever is only kept out, or written to, is handed to nobody. */
const savedSources = (dir: string): string[] => existing(dir).filter((x) => !/^(?:suppression|held|output)\b/.test(x.role)).map((x) => x.id);
const plannedAudiences = (dir: string) => { try { return loadPrereqs(dir)?.audiences ?? []; } catch { return []; /* its own validation says so */ } };

/** What a plan gets wrong in `repRecords`: a name that is none of its audiences. */
export function playOwnersErrors(dir: string): string[] {
  if (!named(dir).length) return [];
  const has = new Set([...saved(dir), ...(loadPrereqs(dir)?.audiences ?? []).flatMap((a) => [a.name, ...(a.id ? [a.id] : [])])]);
  const stray = named(dir).filter((x) => !has.has(x));
  return stray.length ? [`prereqs.json: repRecords names ${stray.map((x) => `"${x}"`).join(", ")}, which ${stray.length === 1 ? "is no audience" : "are no audiences"} of this plan. Give the name of one in "audiences", or the audseg_ ID of an existing one in plan.md's "## Audiences". Leave repRecords out when the records come from anywhere else`] : [];
}

type Read = (calls: string[][]) => Promise<ClayCallResult[]>;
/** What Clay says of an audience of the client's own. */
interface Saved { name?: unknown; entityType?: unknown; filter?: unknown }

/** Count whose records the play's audiences hold today, or say why nobody can. Null where the owners aren't read from companies: the deals already name few. */
async function count(f: Factory, play: PlayState, r: RepsRecord, read: Read, own: ReadonlyMap<string, Saved>): Promise<Counted | null> {
  const from = ownersFrom(r);
  if (from?.on !== "companies" || !r.found?.owners.length) return null;
  const dir = playDir(f, play);
  const names = named(dir);
  if (!names.length) return { unknown: "the plan doesn't say which audiences hold them" };
  const filters = new Map<string, unknown[]>();
  const audiences: string[] = [];
  const matched: string[] = [];
  let problem: string | null = null;
  for (const name of names) {
    const planned = plannedAudiences(dir).find((a) => a.name === name || a.id === name);
    const { entityType: entity, filter, name: called } = planned ?? own.get(name) ?? {};
    audiences.push(planned ? `"${oneLine(planned.name)}"` : typeof called === "string" ? `"${oneLine(called)}" (${name})` : name);
    if (entity === "people" && asksOfCompany(filter)) matched.push(audiences.at(-1)!);
    if ((entity !== "companies" && entity !== "people") || (filter as { type?: unknown } | null)?.type !== "GroupOp") problem ??= `Clay gives no filter for the audience ${name}`;
    else filters.set(entity, [...(filters.get(entity) ?? []), filter]);
  }
  if (problem) return { unknown: problem };
  // Clay judges that and the owner on one and the same company, and the step goes by all of a person's companies.
  if (matched.length) return { unknown: `${and(matched)} ${matched.length === 1 ? "picks" : "pick"} people by something of their company, and Clay would count only the owner of that company`, matched: true };
  const out: PlayOwners = { audiences, of: r.found.owners.map((o) => ownerKey(o.ownerId)), field: fieldSpec(from), total: 0, noOwner: 0, beyond: 0, several: 0, noCompany: 0, owners: {} };
  const blank = ofCompany(from.field, "Empty");
  const owned = ofCompany(from.field, "NotEmpty");
  const has = (ids: readonly string[], ...or: unknown[]) => group("Or", [...ids.flatMap(ownerSpellings).map((id) => ofCompany(from.field, "Equal", id)), ...or]);
  for (const [entity, all] of filters) {
    // A record in two of the audiences is one record.
    const cut = all.length === 1 ? all[0] : group("Or", all);
    /** Clay's answers, or why there are none. */
    const counts = async (more: readonly unknown[]): Promise<number[] | string> => {
      const filters = more.map((x) => JSON.stringify(x ? group("And", [cut, x]) : cut));
      if (filters.some((x) => Buffer.byteLength(x) > LONGEST)) return TOO_MANY;
      const answers = await read(filters.map((x) => ["audiences", "records", "search-count", "--entity-type", entity, "--filter", x]));
      const n = answers.map((a) => (a.exitCode === 0 ? (a.json as { count?: unknown } | undefined)?.count : undefined));
      return n.every((x): x is number => Number.isSafeInteger(x) && (x as number) >= 0) ? n : NO_ANSWER;
    };
    let ids: string[] = r.found.owners.map((o) => o.ownerId);
    if (ids.length > SINGLY) {
      const every = ids;
      const parts = Array.from({ length: Math.ceil(every.length / TOGETHER) }, (_, i) => every.slice(i * TOGETHER, (i + 1) * TOGETHER));
      const some = await counts(parts.map((x) => has(x)));
      if (typeof some === "string") return { unknown: some };
      ids = parts.filter((_, i) => some[i]! > 0).flat();
    }
    const n = await counts([null, blank, ...ids.map((id) => has([id]))]);
    if (typeof n === "string") return { unknown: n };
    const [total, empty, ...each] = n as [number, number, ...number[]];
    let [noOwner, theirs, several, alone, noCompany] = [empty, sum(each), 0, each, 0];
    if (entity === "people") {
      // A person counts for each of their companies, so nothing adds up by itself. Every count from here is of people with any of some owners, each once.
      const here = ids.filter((_, i) => each[i]);
      // A company of somebody Clay didn't list: one company meets a whole And group, and whoever else is listed has nobody here. The sums below show it if Clay reads that another way.
      const beyond = r.found.partial && here.length ? [group("And", [owned, ...here.flatMap(ownerSpellings).map((id) => ofCompany(from.field, "NotEqual", id))])] : [];
      // Someone with no company matches neither Empty nor NotEmpty.
      const all = await counts([group("Or", [blank, owned]), owned, ...(here.length ? [has(here)] : []), ...beyond.map((x) => has(here, x))]);
      if (typeof all === "string") return { unknown: all };
      const [linked, some, listed = 0, every = some] = all as [number, number, number?, number?];
      if (theirs > listed || (beyond.length && some > 0)) {
        // Whoever isn't found by the other owners has this one alone.
        const others = here.length + beyond.length > 1 ? await counts(here.map((id) => has(here.filter((x) => x !== id), ...beyond))) : [0];
        if (typeof others === "string") return { unknown: others };
        alone = ids.map((id) => (here.includes(id) ? (beyond.length ? some : listed) - others[here.indexOf(id)]! : 0));
      }
      [noOwner, theirs, several, noCompany] = [linked - some, listed, listed - sum(alone), total - linked];
      if (every !== some || listed > some || alone.some((x, i) => x < 0 || x > each[i]!)) return { unknown: "Clay's counts don't add up" };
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

/** Count them once Plan has passed, and keep the answer in the play's log, with whether the play hands over people. */
export async function notePlayOwners(f: Factory, play: PlayState, r: RepsRecord): Promise<void> {
  const dir = playDir(f, play);
  const planned = plannedAudiences(dir);
  const read: Read = (calls) => clayxReads(calls, { factory: f, client: loadClient(f, play.client), play, stage: "gate_a", mode: f.config.clay });
  const ids = [...new Set([...named(dir).filter((x) => !planned.some((a) => a.name === x || a.id === x)), ...savedSources(dir)])];
  const got = await read(ids.map((id) => ["audiences", "get", id]));
  const own = new Map(ids.map((id, i): [string, Saved] => [id, (got[i]!.exitCode === 0 ? (got[i]!.json as Saved | undefined) : undefined) ?? {}]));
  // One Clay tells nothing of may well hold people, and then Build has to look.
  const ownersOfPeople = plansPeople(dir) || [...own.values()].some((x) => x.entityType !== "companies");
  appendEvent(f, play, "note", { playOwners: await count(f, play, r, read, own), ownersOfPeople } satisfies Note, play.stage);
}

/** Whether an audience the plan makes itself, and hands over from, holds people. */
const plansPeople = (dir: string): boolean => { const names = named(dir); return plannedAudiences(dir).some((a) => a.entityType === "people" && (a.role === "source" || names.includes(a.name) || names.includes(a.id ?? ""))); };
const lastNote = (f: Factory, play: PlayRef): Note | undefined => readEvents(f, play).flatMap((e) => ("playOwners" in e.data ? [e.data as unknown as Note] : [])).at(-1);

/** Whether this play hands over people by their companies' owners: one of them can have several. Where nobody has read what an audience of the client's own holds, it does. */
export function handsOverPeople(f: Factory, play: PlayRef): boolean {
  const dir = playDir(f, play);
  return plansPeople(dir) || (lastNote(f, play)?.ownersOfPeople ?? savedSources(dir).length > 0);
}

/** The last count of a play, or why there is none; null where none was made, and for one of another field than the list's owners come from now. */
function counted(f: Factory, play: PlayRef, r: RepsRecord): (PlayOwners & { on: string }) | { unknown: string; matched?: true } | null {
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

/** Reps named with their number at Gate A. */
const NAMED = 20;
const and = (x: readonly string[]) => [x.slice(0, -1).join(", "), x.at(-1)].filter(Boolean).join(" and ");
const n = (x: number, one: string, many = `${one}s`) => `${x.toLocaleString("en-US")} ${x === 1 ? one : many}`;
/** What Gate A says of the owners it doesn't ask about, or of why it asks about all. `asks`: whether it asks about any. */
export function playOwnersLine(f: Factory, play: PlayRef, r: RepsRecord, asks: boolean): string | null {
  const c = counted(f, play, r);
  if (!c) return null;
  const word = ownerWord(r.found);
  if ("unknown" in c) return `Greenware can't tell ${asks ? `which ${word}s this play's records have` : "how many records each rep gets"} (${c.unknown})${asks ? ", so it asks about all of them" : ""}${c.matched ? ". The owners of all of a person's companies count, not only of the one this audience matched" : ""}`;
  const has = Object.keys(c.owners).length;
  const none = c.noOwner ? `. ${n(c.noOwner, "has", "have")} no owner: ${c.noOwner === 1 ? "it is" : "they are"} held` : "";
  const beyond = c.beyond ? `. ${n(c.beyond, "matches", "match")} no owner Clay listed, and its list isn't complete, so Greenware can't say who gets ${c.beyond === 1 ? "it" : "them"}` : "";
  const noCompany = c.noCompany ? `. ${n(c.noCompany, "person has", "people have")} no company in Clay, so nobody owns them: held` : "";
  const several = c.several ? `. ${n(c.several, "is a person", "are people")} whose companies have different owners: ${c.several === 1 ? "it is" : "they are"} held when Clay gives the workflow all their companies, because nobody says which owner counts` : "";
  // By the list as it is: who an owner's records go to, and the rest with nobody.
  const gets = new Map<string, number>();
  for (const [id, x] of Object.entries(c.owners)) {
    const rep = repOf(r.reps, id);
    const to = rep && handsTo(r.reps, rep);
    if (to && "to" in to) gets.set(repName(to.to), (gets.get(repName(to.to)) ?? 0) + x);
  }
  const most = [...gets].sort((a, b) => b[1] - a[1]);
  const rest = most.slice(NAMED);
  const held = c.total - c.beyond - sum([...gets.values()]);
  const split = most.length ? `. By the rep list as it is, ${and([...most.slice(0, NAMED).map(([who, x]) => `${who} gets ${x.toLocaleString("en-US")}`), ...(rest.length ? [`${n(rest.length, "other rep")} ${sum(rest.map(([, x]) => x)).toLocaleString("en-US")}`] : [])])}${held ? `, and ${n(held, "is", "are")} held` : ""}` : "";
  return `${n(c.total, "record")} in ${and(c.audiences)} ${c.total === 1 ? "has" : "have"} ${n(has, word)} (counted ${c.on})${none}${noCompany}${several}${beyond}${split}. An owner who isn't among ${has === 1 ? "them" : "those"} isn't asked about: what they own is held if a later record is theirs, until they're on the list (gw client reps ${play.client})`;
}
