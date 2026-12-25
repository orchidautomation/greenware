/**
 * The audience map (ORCHID-746): what each audience a play needs is for one client, in clients/<id>/audience-map.json
 * and the audience-map.md stages read. Greenware proposes it from the filters, counts and recipes that exist, a person
 * accepts or corrects it, and Research starts from it instead of from every saved audience.
 *
 * It only ever reads Clay. A change is measured against what was last agreed (`base`), so an audience somebody edits
 * later is flagged and never quietly believed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { allPages, clayx, clayxReads, notFound } from "../clay/clayx.ts";
import { countMoved, loadRecipes } from "./audience-recipes.ts";
import { type DealTypes, dealTypeFields, readDealTypes } from "./deal-types.ts";
import { asideReason, conjuncts, fieldTag, type FieldNames, filterKey, holdsEverything, MAP_FILE, readFilter, type Reading, type Role, ROLE_TITLES, ROLES, usableEntries, windowDays, windowMismatch } from "./audience-roles.ts";
import type { ClientPart, SheetFact, SheetSection } from "./client-facts.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { loadFieldMap, mappedFields } from "./fields.ts";
import { nowIso, readJson, sha256, writeAtomic, writeJson } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { type AudienceMap, type AudienceMapCut, type AudienceMapEntry, type AudienceMapExample, AudienceMapSchema, type AudienceRecipe, type ClientConfig, type WorkspaceAudience, type WorkspaceFacts } from "./schemas.ts";
import { buildsFunction } from "./pipeline.ts";
import { listPlays, playDir } from "./play.ts";
import { loadStandards, setStandard, standardsIn, withClientLock } from "./standards.ts";
import { suppressionLists } from "./suppression.ts";
import { readWorkspaceFacts, refreshWorkspace } from "./workspace.ts";

type Entity = "companies" | "people";
const ENTITIES: readonly Entity[] = ["companies", "people"];

/** What each role holds first; the other kind of record gets an entry of its own when the client has one. */
const HOLDS: Record<Role, Entity> = { customers: "companies", open_deals: "companies", recent_wins: "companies", lost_deals: "companies", fits_profile: "companies", never_contact: "people", contacted_recently: "people" };
/** The two a play that sends must not run without: an entry that matches nobody is a gap, never an empty list. */
const REQUIRED: readonly Role[] = ["customers", "never_contact"];
/** Record ids are compared up to this many; past it the question gives counts only. */
const COMPARE_LIMIT = 20_000;
const RECENT_WIN_DAYS = 90;
const CONTACTED_DAYS = 30;
const MAX_TABLES = 50;

/** Who fits, from the part that owns the client's ideal customers (ORCHID-745). Null when it has nothing yet. */
export interface ProfileCut {
  entityType: Entity;
  filter: unknown;
  /** The profile in one line. */
  says: string;
  confirmed: boolean;
}
export interface AudienceMapInputs {
  profile?: (f: Factory, clientId: string) => ProfileCut | null;
  /** Which deal types are new business, as that part last read them or a person named them. */
  dealTypes?: (f: Factory, clientId: string) => DealTypes | null;
}

/**
 * What the ideal customer profile supplies (ORCHID-745), for the command and the onboarding part alike: the one place to
 * plug in its approved profile and its deal types. Empty until that part is merged, so the map says the profile isn't set.
 */
export const INPUTS: AudienceMapInputs = {};

const n = (v: number) => v.toLocaleString("en-US");
const day = (iso: string) => iso.slice(0, 10);
const count = (k: number, one: string, many = `${one}s`) => `${n(k)} ${k === 1 ? one : many}`;
const records = (k: number, entity: Entity) => (entity === "companies" ? count(k, "company", "companies") : count(k, "person", "people"));
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

const mapPath = (f: Factory, clientId: string) => join(clientDir(f, clientId), MAP_FILE);

/** The client's map, or null when none was collected. A file gw can't read stops the command; it is never "no map". */
export function loadAudienceMap(f: Factory, clientId: string): AudienceMap | null {
  const path = mapPath(f, clientId);
  return existsSync(path) ? readJson(path, AudienceMapSchema, `Restore it from git, or delete it and run gw client audience map ${clientId} to read it again.`) : null;
}

function saveMap(f: Factory, clientId: string, map: AudienceMap): AudienceMap {
  const order = (key: string) => {
    const i = ROLES.findIndex((r) => key === r || key.startsWith(`${r}_`));
    return i < 0 ? ROLES.length : i;
  };
  // Nobody is left out as a customer once a person says the client has none.
  const noCustomers = map.entries.some((e) => e.key === "customers" && e.none);
  const entries = map.entries.map((e) => (noCustomers && e.leaveOut ? { ...e, leaveOut: undefined } : e));
  const saved = AudienceMapSchema.parse({ ...map, entries: entries.sort((a, b) => order(a.key) - order(b.key) || a.key.localeCompare(b.key)) });
  writeJson(mapPath(f, clientId), saved);
  writeAtomic(join(clientDir(f, clientId), "audience-map.md"), audienceMapMarkdown(saved));
  return saved;
}

const factsOf = (f: Factory, clientId: string) => readWorkspaceFacts(join(clientDir(f, clientId), "workspace.json"));

function fieldNames(f: Factory, clientId: string, facts: WorkspaceFacts | null): FieldNames {
  const mapped = mappedFields(loadFieldMap(f, clientId));
  return {
    name: (entity, id) => facts?.fields[entity]?.find((x) => x.id === id)?.name ?? null,
    concept: (entity, id) => mapped.find(([, m]) => m.entityType === entity && m.id === id)?.[0] ?? null,
  };
}

const human = (f: Factory, client: ClientConfig) => ({ factory: f, client, stage: "human" as const, mode: f.config.clay });

// Reading Clay ---------------------------------------------------------------------------------------------------

type Live = { gone: true } | { unread: string } | { filter?: unknown; count: number };

const cutId = (c: AudienceMapCut): string => {
  const s = c.source;
  return s.kind === "audience" ? s.id : s.kind === "table" ? s.id : s.kind === "lists" ? `lists:${s.names.join(",")}` : `filter:${c.entityType}:${filterKey(c.filter)}`;
};

const errorText = (stderr: string): string => {
  try {
    return String((JSON.parse(stderr.trim()) as { error?: { message?: unknown } }).error?.message ?? "no reason given");
  } catch {
    return stderr.trim().split("\n")[0]?.slice(0, 160) || "no reason given";
  }
};
const countIn = (json: unknown): number | null => {
  const c = (json as { count?: unknown } | undefined)?.count;
  return typeof c === "number" && Number.isSafeInteger(c) && c >= 0 ? c : null;
};

/** Each cut as it is in Clay now: its filter and its count, never from a cache. */
async function readLive(f: Factory, client: ClientConfig, cuts: AudienceMapCut[]): Promise<Map<string, Live>> {
  const out = new Map<string, Live>();
  const wanted = [...new Map(cuts.map((c) => [cutId(c), c])).values()];
  const calls: Array<{ id: string; what: "get" | "count" | "table"; args: string[] }> = [];
  for (const c of wanted) {
    const id = cutId(c);
    const search = ["audiences", "records", "search-count", "--entity-type", c.entityType];
    if (c.source.kind === "audience") calls.push({ id, what: "get", args: ["audiences", "get", c.source.id] }, { id, what: "count", args: [...search, "--audience-id", c.source.id] });
    else if (c.source.kind === "filter") calls.push({ id, what: "count", args: [...search, "--filter", JSON.stringify(c.filter)] });
    else if (c.source.kind === "table") calls.push({ id, what: "table", args: ["tables", "get", c.source.id] });
    else {
      const saved = new Set(suppressionLists(f, client.id));
      const gone = c.source.names.filter((x) => !saved.has(x));
      out.set(id, gone.length ? { gone: true } : { count: c.source.names.reduce((k, x) => k + listEntries(f, client.id, x).entries, 0) });
    }
  }
  const answers = calls.length ? await clayxReads(calls.map((c) => c.args), human(f, client)) : [];
  calls.forEach((c, i) => {
    const r = answers[i]!;
    const had = out.get(c.id);
    if (had && ("gone" in had || "unread" in had)) return;
    if (r.exitCode !== 0) return void out.set(c.id, notFound(r) ? { gone: true } : { unread: errorText(r.stderr) });
    if (c.what === "get") {
      const filter = (r.json as { filter?: unknown } | undefined)?.filter;
      return void out.set(c.id, filter ? { filter, count: -1 } : { unread: "Clay gave no filter for it" });
    }
    const k = c.what === "table" ? countIn({ count: (r.json as { rowCount?: unknown } | undefined)?.rowCount }) : countIn(r.json);
    out.set(c.id, k === null ? { unread: "Clay gave no count for it" } : { ...had, count: k });
  });
  return out;
}

/** The records a cut holds, or null when there are too many to compare or they couldn't be read. */
function idsOf(f: Factory, client: ClientConfig, cut: AudienceMapCut): Set<number> | null {
  if (cut.count === null || cut.count > COMPARE_LIMIT || (cut.source.kind !== "audience" && cut.source.kind !== "filter")) return null;
  const scope = cut.source.kind === "audience" ? ["--audience-id", cut.source.id] : ["--filter", JSON.stringify(cut.filter)];
  const ids = allPages<unknown>((cursor) => {
    const r = clayx(["audiences", "records", "search-ids", "--entity-type", cut.entityType, ...scope, "--limit", "10000", ...cursor], human(f, client));
    return r.exitCode === 0 ? r.json : undefined;
  });
  return ids?.every((x) => typeof x === "number") ? new Set(ids as number[]) : null;
}

/** What each record is called: a company's name or domain, a person's name or email, else its id. */
function namesOf(f: Factory, client: ClientConfig, entity: Entity, ids: number[]): Map<number, string> {
  const out = new Map(ids.map((id) => [id, `record ${id}`]));
  if (!ids.length) return out;
  const r = clayx(["audiences", "records", "get", "--entity-type", entity, "--ids", ids.join(",")], human(f, client));
  const rows = (r.exitCode === 0 ? (r.json as { data?: Array<{ recordId?: number; fields?: Record<string, unknown> }> } | undefined)?.data : undefined) ?? [];
  for (const row of rows) {
    const x = row.fields ?? {};
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const name = text(x.org_name) ?? text(x.full_name) ?? ([text(x.first_name), text(x.last_name)].filter(Boolean).join(" ") || text(x.name) || text(x.domain) || text(x.email));
    if (typeof row.recordId === "number" && name) out.set(row.recordId, name);
  }
  return out;
}

// Proposing it ---------------------------------------------------------------------------------------------------

interface Candidate {
  cut: AudienceMapCut;
  reading: Reading;
  used: number;
  recipe?: string;
}

const usedBy = (a: WorkspaceAudience): string[] => [a.usedBy?.length ? `used by ${count(a.usedBy.length, "play")}` : "", a.pinnedBy?.length ? `watched by ${count(a.pinnedBy.length, "signal")}` : ""].filter(Boolean);

function audienceCut(a: WorkspaceAudience, entityType: Entity, names: FieldNames, recipe?: AudienceRecipe): AudienceMapCut {
  const why = [`the saved audience "${a.name}" (${a.id})`, ...usedBy(a), ...(recipe ? [`approved with ${recipe.play} on ${day(recipe.at)}`] : [])].join(", ");
  return { source: { kind: "audience", id: a.id, name: a.name }, entityType, filter: a.filter, says: readFilter(a.filter, entityType, names).says, count: a.count ?? null, countedAt: a.countedAt ?? null, why };
}

const ROOTS = { companies: ["account_entity_field_values", "ACCOUNT"], people: ["contact_entity_field_values", "CONTACT"], deals: ["opportunity", "CUSTOM"] } as const;
const leaf = (entity: keyof typeof ROOTS, id: string, operator: string, rest: Record<string, unknown> = {}) => ({ type: "BinOp", key: id, dataPath: [ROOTS[entity][0], "field", id], operator, ...rest, entityType: ROOTS[entity][1] });
const all = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });

// New business ---

const VALUES_LISTED = 5_000;
type Kind = (cut: AudienceMapCut) => Promise<AudienceMapCut>;

/** The condition that a deal is new business, from the client's own deal types; null when they don't say. */
async function newBusinessLeaf(f: Factory, client: ClientConfig, facts: WorkspaceFacts, names: FieldNames, named: DealTypes | null, unread: string[]): Promise<Record<string, unknown> | null> {
  const fields = dealTypeFields(facts.fields.deals ?? [], (id) => names.concept("deals", id));
  if (!fields.length) return null;
  const answers = await clayxReads(fields.map((x) => ["audiences", "fields", "list-values", x.id, "--entity-type", "deals", "--limit", String(VALUES_LISTED)]), human(f, client));
  const lists = answers.flatMap((r, i) => {
    const rows = r.exitCode === 0 ? (r.json as { data?: Array<{ value?: unknown; count?: unknown }> } | undefined)?.data : undefined;
    if (!Array.isArray(rows)) {
      unread.push(`which wins are new business, from ${fields[i]!.name}: ${errorText(r.stderr)}`);
      return [];
    }
    return [{ field: fields[i]!.id, values: rows.flatMap((x) => (typeof x.value === "string" && x.value.trim() ? [{ value: x.value, count: Number(x.count) || 0 }] : [])) }];
  });
  const types = readDealTypes(lists, named);
  if (!types?.newBusiness.length) return null;
  const wanted = types.newBusiness;
  if (wanted.length === 1) return leaf("deals", types.field, "Equal", { value: wanted[0] });
  // Conditions on one deal have to sit in one And group, so several types need one condition, and this one matches inside a value.
  const caught = [...types.other, ...types.unknown].find((v) => wanted.some((w) => v.toLowerCase().includes(w.toLowerCase())));
  if (caught === undefined) return leaf("deals", types.field, "ContainAny", { value: wanted });
  unread.push(`which wins are new business: one filter can't hold ${list(wanted.map((w) => JSON.stringify(w)))} without ${JSON.stringify(caught)}`);
  return null;
}

const asks = (filter: unknown, condition: unknown) => conjuncts(filter).map(filterKey).includes(filterKey(condition));

/** Filters Greenware can write itself for a role, from the fields the workspace has, best first. */
function ownFilters(role: Role, entity: Entity, facts: WorkspaceFacts, names: FieldNames): unknown[] {
  const fields = facts.fields[entity] ?? [];
  const yesNo = (t: string | undefined) => /^(?:boolean|checkbox)$/i.test(t ?? "");
  const deal = (tag: string) => (facts.fields.deals ?? []).find((x) => fieldTag(x.name) === tag && (tag === "recent_close" ? /date/i.test(x.dataType) : yesNo(x.dataType)))?.id;
  const [won, closed, date] = [deal("won"), deal("closed"), deal("recent_close")];
  // The field a person mapped comes before one gw recognizes by name.
  const own = (concept: string, tag: string) => {
    const mapped = fields.filter((x) => names.concept(entity, x.id) === concept);
    return mapped.length ? mapped : fields.filter((x) => names.concept(entity, x.id) === null && fieldTag(x.name) === tag);
  };
  switch (role) {
    case "customers": {
      const yes = own("customer", "customer").filter((x) => yesNo(x.dataType)).map((x) => all(leaf(entity, x.id, "True")));
      const stage = fields.filter((x) => names.concept(entity, x.id) === "lifecycle_stage").flatMap((x) => ["Customer", "customer"].map((value) => all(leaf(entity, x.id, "Equal", { value }))));
      return [...yes, ...stage, ...(won && entity === "companies" ? [all(leaf("deals", won, "True"))] : [])];
    }
    case "never_contact":
      return own("do_not_contact", "never").filter((x) => yesNo(x.dataType)).map((x) => all(leaf(entity, x.id, "True")));
    case "contacted_recently":
      return own("last_contacted", "contacted").filter((x) => /date/i.test(x.dataType)).map((x) => all(leaf(entity, x.id, "WithinLast", { value: CONTACTED_DAYS, timeUnit: "day" })));
    case "open_deals":
      return closed ? [all(leaf("deals", closed, "False"))] : [];
    case "recent_wins":
      return won && date ? [all(leaf("deals", won, "True"), leaf("deals", date, "WithinLast", { value: RECENT_WIN_DAYS, timeUnit: "day" }))] : [];
    case "lost_deals":
      return won && closed ? [all(leaf("deals", closed, "True"), leaf("deals", won, "False"))] : [];
    case "fits_profile":
      return [];
  }
}

/** Why a role has no entry, naming what gw looked for. */
const NOTHING: Record<Role, string> = {
  customers: "no saved audience, field or won deal says who is a customer",
  open_deals: "no saved audience or deal field says which deals are open",
  recent_wins: "no saved audience or deal field says which deals were won lately",
  lost_deals: "no saved audience or deal field says which deals were lost",
  fits_profile: "the client's ideal customer profile isn't set, and no saved audience filters on a fit score or tier",
  never_contact: "no saved audience or field says who must never be contacted",
  contacted_recently: "no saved audience or date field says who was contacted lately",
};

const BASIS = { mapped: 3, field: 2, activity: 2, deals: 2, won: 1 } as const;

/** How well a window means "recent": the longest one inside Greenware's own, then the shortest one past it. */
function recency(role: Role, c: Candidate): number {
  const own = role === "recent_wins" ? RECENT_WIN_DAYS : role === "contacted_recently" ? CONTACTED_DAYS : null;
  const days = windowDays(c.cut.filter);
  if (own === null || days === null) return 0;
  return days <= own ? own - days : days;
}

/** Best first: it holds somebody, a play that was approved ran on it, what it reads, who uses it, then the larger one. */
const better = (role: Role) => (a: Candidate, b: Candidate): number => {
  return (
    Number(Boolean(b.cut.count)) - Number(Boolean(a.cut.count)) ||
    Number(Boolean(b.recipe)) - Number(Boolean(a.recipe)) ||
    BASIS[b.reading.basis ?? "won"] - BASIS[a.reading.basis ?? "won"] ||
    a.reading.extras.length - b.reading.extras.length ||
    recency(role, a) - recency(role, b) ||
    b.used - a.used ||
    (b.cut.count ?? 0) - (a.cut.count ?? 0) ||
    cutId(a.cut).localeCompare(cutId(b.cut))
  );
};

const nameOf = (c: AudienceMapCut): string => (c.source.kind === "audience" ? `"${c.source.name}"` : c.source.kind === "table" ? `the table "${c.source.name}"` : c.source.kind === "lists" ? list(c.source.names) : `every ${c.entityType === "companies" ? "company" : "person"} where ${c.says}`);
/** A cut as the details name it: what it is called, who that is, and how many. */
const described = (c: AudienceMapCut): string => `${labelOf(c)}${c.source.kind === "audience" ? `, where ${c.says}` : ""} (${c.count === null ? "not counted" : n(c.count)})`;
const labelOf = (c: AudienceMapCut): string => (c.source.kind === "audience" ? `${c.source.name} (${c.source.id})` : c.source.kind === "table" ? `${c.source.name} (${c.source.id})` : c.source.kind === "lists" ? list(c.source.names) : c.says);
export const NONE = "none of these";
const NEW_ONLY = "new business only";
const EVERY_WIN = "every win";

const keyFor = (role: Role, entity: Entity) => (entity === HOLDS[role] ? role : `${role}_${entity}`);
const titleFor = (role: Role, entity: Entity) => (entity === HOLDS[role] ? ROLE_TITLES[role] : `${ROLE_TITLES[role]} (${entity})`);

interface Fresh {
  entries: AudienceMapEntry[];
  setAside: AudienceMap["setAside"];
  examples: AudienceMapExample[];
  unread: string[];
  other: number;
  /** The entry the client's ideal customer profile supplied, if it did. */
  profileKey?: string;
}

async function proposeFromAudiences(f: Factory, client: ClientConfig, facts: WorkspaceFacts, keep: readonly string[], inputs: AudienceMapInputs): Promise<Fresh> {
  const profile = inputs.profile?.(f, client.id) ?? null;
  const names = fieldNames(f, client.id, facts);
  const { recipes, problem } = loadRecipes(f, client.id);
  const active = problem ? [] : recipes.filter((r) => r.status === "active");
  const unread = problem ? [`the client's earlier approved audiences: ${problem}`] : [];
  for (const [t, title] of [["companies", "company"], ["people", "people"]] as const) if (!facts.audiences[t]) unread.push(`the saved ${title} audiences`);
  const setAside: AudienceMap["setAside"] = [];
  const groups = new Map<string, Candidate[]>();
  for (const entity of ENTITIES) {
    for (const a of facts.audiences[entity] ?? []) {
      const recipe = active.find((r) => r.audienceId === a.id);
      const why = asideReason(a, entity, names, facts.recordCounts[entity] ?? null);
      // A person brought it back, or approved a play that ran on it. Neither makes an empty filter mean something.
      if (why && (why.kind === "empty" || why.kind === "unreadable" || !(recipe || keep.includes(a.id)))) {
        setAside.push({ id: a.id, name: a.name, entityType: entity, count: a.count ?? null, ...why, confirmed: false });
        continue;
      }
      const reading = readFilter(a.filter, entity, names);
      if (!reading.role) continue;
      const key = keyFor(reading.role, entity);
      groups.set(key, [...(groups.get(key) ?? []), { cut: audienceCut(a, entity, names, recipe), reading, used: (a.usedBy?.length ?? 0) + (a.pinnedBy?.length ?? 0), ...(recipe ? { recipe: recipe.key } : {}) }]);
    }
  }

  const entries: AudienceMapEntry[] = [];
  for (const role of ROLES) {
    for (const entity of [HOLDS[role], ...ENTITIES.filter((e) => e !== HOLDS[role])]) {
      const first = entity === HOLDS[role];
      if (role === "fits_profile" && profile) {
        if (profile.entityType === entity) entries.push(await profileEntry(f, client, profile, groups.get(keyFor(role, entity)) ?? [], names, unread));
        continue;
      }
      const found = groups.get(keyFor(role, entity)) ?? [];
      // The other kind of record is worth an entry only when something of the client's own says so.
      if (!first && !found.length && role !== "never_contact") continue;
      const e = await entryFor(f, client, role, entity, found, facts, names, unread, inputs.dealTypes?.(f, client.id) ?? null);
      if (first || (e.cut && e.state !== "gap")) entries.push(e);
    }
  }
  // A role known for the other kind of record isn't also a gap, except the two a person must always see.
  const elsewhere = (e: AudienceMapEntry) => entries.some((o) => o.cut && o.state !== "gap" && o.key.startsWith(`${e.key}_`));
  const settled = entries.filter((e) => e.cut || REQUIRED.includes(e.key as Role) || !elsewhere(e));
  leaveOutCustomers(f, client, settled);
  settled.push(...recipeEntries(active, settled, facts, names));
  const examples = pickExamples(f, client, settled, facts);
  const read = ENTITIES.flatMap((e) => facts.audiences[e] ?? []);
  const known = new Set([...setAside.map((a) => a.id), ...[...groups.values()].flat().map((c) => cutId(c.cut)), ...settled.flatMap((e) => (e.cut ? [cutId(e.cut)] : []))]);
  return { entries: settled, setAside, examples, unread, other: read.filter((a) => !known.has(a.id)).length, ...(profile ? { profileKey: keyFor("fits_profile", profile.entityType) } : {}) };
}

async function counted(f: Factory, client: ClientConfig, entity: Entity, filter: unknown, names: FieldNames, why: string): Promise<{ cut: AudienceMapCut; problem?: string }> {
  const cut: AudienceMapCut = { source: { kind: "filter" }, entityType: entity, filter, says: readFilter(filter, entity, names).says, count: null, countedAt: null, why };
  const live = (await readLive(f, client, [cut])).get(cutId(cut));
  return live && "count" in live ? { cut: { ...cut, count: live.count, countedAt: nowIso() } } : { cut, problem: live && "unread" in live ? live.unread : "it wasn't found" };
}

async function profileEntry(f: Factory, client: ClientConfig, profile: ProfileCut, saved: Candidate[], names: FieldNames, unread: string[]): Promise<AudienceMapEntry> {
  const at = nowIso();
  const base = { key: keyFor("fits_profile", profile.entityType), title: titleFor("fits_profile", profile.entityType), entityType: profile.entityType, notes: [profile.says] };
  const { cut, problem } = await counted(f, client, profile.entityType, profile.filter, names, "the client's ideal customer profile");
  const same = saved.find((c) => filterKey(c.cut.filter) === filterKey(profile.filter));
  if (problem) unread.push(`how many records fit the profile: ${problem}`);
  if (holdsEverything(profile.filter)) return { ...base, state: "gap", cut: null, gap: "the ideal customer profile has no condition yet, so everyone would fit it" };
  const chosen = same ? { ...same.cut, why: `${same.cut.why}, the same filter as the client's ideal customer profile` } : cut;
  return { ...base, state: profile.confirmed ? "confirmed" : "proposed", cut: chosen, base: { filter: chosen.filter, count: chosen.count, at } };
}

async function entryFor(f: Factory, client: ClientConfig, role: Role, entity: Entity, found: Candidate[], facts: WorkspaceFacts, names: FieldNames, unread: string[], named: DealTypes | null): Promise<AudienceMapEntry> {
  const entry = { key: keyFor(role, entity), title: titleFor(role, entity), entityType: entity };
  const notes: string[] = [];
  // One cut per filter: two audiences with the same one are the same answer under two names.
  const distinct = new Map<string, Candidate>();
  for (const c of [...found].sort(better(role))) {
    const same = distinct.get(filterKey(c.cut.filter));
    if (same) notes.push(`${labelOf(c.cut)} has the same filter as ${labelOf(same.cut)}`);
    else distinct.set(filterKey(c.cut.filter), c);
  }
  let whole = [...distinct.values()].filter((c) => !c.reading.extras.length);
  const narrower = [...distinct.values()].filter((c) => c.reading.extras.length);
  const empty: string[] = [];
  // A saved audience that only says "won a deal once" is weighed against a field that says who is a customer now.
  if (!whole.some((c) => c.cut.count && c.reading.basis !== "won")) {
    for (const filter of ownFilters(role, entity, facts, names)) {
      if (distinct.has(filterKey(filter))) continue;
      const reading = readFilter(filter, entity, names);
      if (whole.some((c) => c.cut.count) && reading.basis === "won") continue;
      const { cut, problem } = await counted(f, client, entity, filter, names, "Greenware's own filter; no saved audience holds it");
      if (problem) unread.push(`how many ${entity} have ${reading.says}: ${problem}`);
      else if (!cut.count) empty.push(reading.says);
      if (cut.count || (!REQUIRED.includes(role) && !problem)) {
        whole.push({ cut, reading, used: 0 });
        if (cut.count) break;
      }
    }
  }
  whole = whole.sort(better(role));
  const ranked = whole.length ? whole : [...narrower].sort(better(role)).slice(0, 1);
  const best = ranked[0];
  const nobody = empty.length ? `nobody has ${list(empty)}` : null;
  if (!best) return { ...entry, state: "gap", cut: null, gap: nobody ? `${NOTHING[role]}: ${nobody}` : NOTHING[role], notes };
  const fresh = role === "recent_wins" ? await newBusinessLeaf(f, client, facts, names, named, unread) : null;
  const kindOf: Kind = async (cut) => {
    if (role !== "recent_wins") return cut;
    if (!fresh) return { ...cut, newBusiness: null };
    // Its own filter says so already.
    if (!cut.count || asks(cut.filter, fresh)) return cut;
    const { cut: part, problem } = await counted(f, client, entity, all(...conjuncts(cut.filter), fresh), names, "");
    if (problem) unread.push(`how many of ${nameOf(cut)} are new business: ${problem}`);
    return { ...cut, newBusiness: part.count };
  };
  for (const c of ranked.slice(0, 4)) c.cut = await kindOf(c.cut);
  // Wins of both kinds: the new business among them is a cut of its own, a saved one when the client has it.
  const mixed = fresh !== null && Boolean(best.cut.newBusiness) && best.cut.newBusiness! < best.cut.count!;
  const onlyNew = mixed ? all(...conjuncts(best.cut.filter), fresh) : null;
  const savedNew = onlyNew && narrower.find((c) => filterKey(c.cut.filter) === filterKey(onlyNew));
  const newCut: AudienceMapCut | null = savedNew
    ? savedNew.cut
    : onlyNew && { source: { kind: "filter" }, entityType: entity, filter: onlyNew, says: readFilter(onlyNew, entity, names).says, count: best.cut.newBusiness!, countedAt: nowIso(), why: `the new business in ${nameOf(best.cut)}; no saved audience holds it` };
  const parts = new Set(conjuncts(best.cut.filter).map(filterKey));
  for (const c of narrower) {
    if (c === best || c === savedNew) continue;
    // Asking for more only makes it a part of the best one when it asks for everything that one does.
    const held = [...parts].every((p) => conjuncts(c.cut.filter).map(filterKey).includes(p)) ? null : beyond(f, client, entity, best.cut, c.cut);
    notes.push(held ? `${labelOf(c.cut)} also asks that ${list(c.reading.extras)}, yet ${held}` : `${labelOf(c.cut)} is a smaller cut: it also asks that ${list(c.reading.extras)}`);
  }
  for (const c of [...whole, ...narrower]) {
    const odd = c.cut.source.kind === "audience" ? windowMismatch(c.cut.source.name, c.cut.filter) : null;
    if (odd) notes.push(`${labelOf(c.cut)}: ${odd}`);
  }
  if (best.reading.extras.length) notes.push(`only a smaller cut was found: it also asks that ${list(best.reading.extras)}`);
  if (best.reading.basis === "won") notes.push("a won deal says they bought once, not that they're still a customer");
  // A play that was approved on every win keeps them; nothing else outranks new business.
  const cut = newCut && !best.recipe ? newCut : best.cut;
  const at = nowIso();
  if (REQUIRED.includes(role) && !cut.count) return { ...entry, state: "gap", cut, notes, gap: cut.count === 0 ? `${nameOf(cut)} matches nobody` : `${nameOf(cut)} couldn't be counted` };
  const rivals = compare(f, client, entry.title, entity, ranked, notes);
  const beside = best.reading.extras.length - Number(Boolean(fresh && asks(best.cut.filter, fresh)));
  const recipe = cut === best.cut ? best.recipe : savedNew ? savedNew.recipe : undefined;
  // An approved play that ran on the new business alone has settled that part.
  const why = newCut && !recipe
    ? `Start from new business only? That is ${n(newCut.count!)} of the ${records(best.cut.count!, entity)} ${best.cut.source.kind === "audience" ? `in ${nameOf(best.cut)}` : "that won a deal then"}; the rest renewed, expanded or have no known deal type.`
    : rivals.length
      ? "Which one is right?"
      : recipe
        ? null
        : best.reading.basis === "won"
          ? "Is everyone who ever bought still a customer? No field says who is one now."
          : beside > 0
            ? `Is that all of them? It also asks that ${list(best.reading.extras)}, and nothing wider was found.`
            : null;
  const choices = [...(newCut ? [newCut] : []), best.cut, ...rivals.map((r) => r.cut)].sort((a, b) => Number(b === cut) - Number(a === cut));
  const label = (c: AudienceMapCut) => (c === newCut && c.source.kind === "filter" ? NEW_ONLY : newCut && c === best.cut && c.source.kind === "filter" ? EVERY_WIN : c.source.kind === "audience" && choices.filter((x) => x.source.kind === "audience" && x.source.name === (c.source as { name: string }).name).length === 1 ? c.source.name : labelOf(c));
  const ask = why === null ? undefined : { question: [why, ...rivals.map((r) => r.says)].join(" "), options: [...choices.map((c): { label: string; cut: AudienceMapCut | null } => ({ label: label(c), cut: c })), { label: NONE, cut: null }] };
  return { ...entry, state: "proposed", cut, notes, ...(recipe ? { recipe } : {}), base: { filter: cut.filter, count: cut.count, at }, ...(ask ? { ask } : {}) };
}

const minus = (x: Set<number>, y: Set<number>) => [...x].filter((id) => !y.has(id)).sort((a, b) => a - b);

/** How many, and what the first three are called. */
function some(f: Factory, client: ClientConfig, entity: Entity, ids: number[]): string {
  const called = namesOf(f, client, entity, ids.slice(0, 3));
  return `${n(ids.length)} (${ids.slice(0, 3).map((id) => called.get(id)).join(", ")}${ids.length > 3 ? ", …" : ""})`;
}

/** Who a cut holds that the best one doesn't, in words. Null when nobody, or when they couldn't be compared. */
function beyond(f: Factory, client: ClientConfig, entity: Entity, best: AudienceMapCut, other: AudienceMapCut): string | null {
  const [ours, theirs] = [idsOf(f, client, best), idsOf(f, client, other)];
  const more = ours && theirs ? minus(theirs, ours) : [];
  return more.length ? `holds ${some(f, client, entity, more)} that ${labelOf(best)} doesn't` : null;
}

/** The lists that disagree with the recommended one: the difference in one sentence each, and every name behind it in the notes. */
function compare(f: Factory, client: ClientConfig, title: string, entity: Entity, ranked: Candidate[], notes: string[]): Array<{ cut: AudienceMapCut; says: string }> {
  const [best, ...rest] = ranked;
  if (!best || !rest.length) return [];
  const ours = idsOf(f, client, best.cut);
  const rivals: Array<{ cut: AudienceMapCut; says: string }> = [];
  for (const { cut } of rest.slice(0, 3)) {
    const theirs = ours && idsOf(f, client, cut);
    const who = `${nameOf(cut).replace(/^every/, "Every")}${cut.source.kind === "audience" ? ` (${cut.says})` : ""}`;
    if (!ours || !theirs) {
      rivals.push({ cut, says: `${who} holds ${cut.count === null ? "an unknown number" : n(cut.count)}, too many to compare.` });
      continue;
    }
    const [more, fewer] = [minus(theirs, ours), minus(ours, theirs)];
    if (!more.length && !fewer.length) {
      notes.push(`${labelOf(cut)} holds the same ${records(ours.size, entity)} today`);
      continue;
    }
    notes.push(`${described(cut)} ${[more.length ? `holds ${some(f, client, entity, more)} more` : "", fewer.length ? `lacks ${some(f, client, entity, fewer)}` : ""].filter(Boolean).join(" and ")}`);
    // Two real names make the difference something a person can judge; more of them only make it long.
    const shown = rivals.length ? [] : (more.length ? more : fewer).slice(0, 2);
    const called = namesOf(f, client, entity, shown);
    const like = shown.length ? `, like ${list(shown.map((id) => called.get(id)!))}` : "";
    const base = rivals.length ? "" : ` ${more.length ? "than" : "of"} ${best.cut.source.kind === "audience" ? nameOf(best.cut) : "that"}`;
    rivals.push({ cut, says: `${who} ${more.length ? `holds ${n(more.length)} more${base}${like}${fewer.length ? `${like ? "," : ""} and lacks ${n(fewer.length)}` : ""}` : `lacks ${n(fewer.length)}${base}${like}`}.` });
  }
  if (rest.length > 3) notes.push(`${list(rest.slice(3).map((c) => labelOf(c.cut)))} ${rest.length === 4 ? "reads" : "read"} as ${title.toLowerCase()} too`);
  return rivals;
}

/** A company that lost a deal may be a customer now, so whatever starts from lost deals leaves customers out. One in play again is said. */
function leaveOutCustomers(f: Factory, client: ClientConfig, entries: AudienceMapEntry[]): void {
  const lost = entries.find((e) => e.key === "lost_deals");
  if (!lost?.cut) return;
  const ids = idsOf(f, client, lost.cut);
  const both = (key: Role): number | null => {
    const e = entries.find((x) => x.key === key);
    const theirs = ids && e?.cut && e.state !== "gap" ? idsOf(f, client, e.cut) : null;
    return theirs && [...theirs].filter((id) => ids!.has(id)).length;
  };
  lost.leaveOut = [{ entry: "customers", count: both("customers") }];
  const open = both("open_deals");
  if (open) lost.notes.push(`${n(open)} of them ${open === 1 ? "is in an open deal" : "are in open deals"} now`);
}

/** A cut an approved play ran on, that is no role's: its own entry, so the next play finds it. */
function recipeEntries(active: AudienceRecipe[], entries: AudienceMapEntry[], facts: WorkspaceFacts | null, names: FieldNames): AudienceMapEntry[] {
  return active
    .filter((r) => !holdsEverything(r.filter) && !entries.some((e) => e.key === r.key || (e.cut?.source.kind === "audience" && e.cut.source.id === r.audienceId)))
    .map((r) => {
      const a = facts?.audiences[r.entityType]?.find((x) => x.id === r.audienceId) ?? { id: r.audienceId, name: r.name, description: null, count: r.countAt, countedAt: r.countOn, filter: r.filter };
      const why = readFilter(r.filter, r.entityType, names);
      return {
        key: r.key,
        title: r.name,
        entityType: r.entityType,
        state: "confirmed" as const,
        cut: { ...audienceCut(a, r.entityType, names, r), filter: r.filter, says: why.says },
        notes: r.why ? [`${r.role} of ${r.play}: ${r.why}`] : [],
        recipe: r.key,
        by: `Gate B of ${r.play}`,
        at: r.at,
        base: { filter: r.filter, count: r.countAt, at: r.at },
      };
    });
}

const LEAVE_OUT: ReadonlyArray<[Role, string]> = [["never_contact", "must never be contacted"], ["customers", "already a customer"], ["open_deals", "has an open deal"], ["contacted_recently", "was contacted lately"]];

/** A few real companies on each side, by which entries hold them. */
function pickExamples(f: Factory, client: ClientConfig, entries: AudienceMapEntry[], facts: WorkspaceFacts): AudienceMapExample[] {
  const cutOf = (role: Role) => usableEntries({ entries } as AudienceMap, "companies").find((e) => e.key === role || e.key === `${role}_companies`);
  const out: AudienceMapExample[] = [];
  const fits = cutOf("fits_profile");
  const inProfile = fits?.cut ? idsOf(f, client, fits.cut) : null;
  const left: Array<{ key: string; why: string; ids: Set<number> }> = [];
  const unchecked: string[] = [];
  for (const [role, why] of LEAVE_OUT) {
    const e = cutOf(role);
    if (!e?.cut) continue;
    const ids = idsOf(f, client, e.cut);
    if (ids) left.push({ key: e.key, why, ids });
    else unchecked.push(e.title.toLowerCase());
  }
  const taken = new Set<number>();
  const take = (id: number | undefined, x: Omit<AudienceMapExample, "recordId" | "name" | "confirmed">) => {
    if (id === undefined || taken.has(id)) return;
    taken.add(id);
    out.push({ recordId: id, name: "", confirmed: false, ...x });
  };
  if (inProfile && fits) {
    const why = `fits the profile and nothing leaves it out${unchecked.length ? `; not checked against ${list(unchecked)}, too many to compare` : ""}`;
    for (const id of [...inProfile].filter((x) => !left.some((l) => l.ids.has(x))).sort((a, b) => a - b).slice(0, 3)) take(id, { side: "target", entry: fits.key, why });
  }
  for (let round = 0; round < 2; round++) {
    for (const l of left) {
      if (out.filter((x) => x.side === "leave_out").length >= 4) break;
      const ids = [...l.ids].filter((x) => !taken.has(x)).sort((a, b) => Number(inProfile?.has(b) ?? false) - Number(inProfile?.has(a) ?? false) || a - b);
      take(ids[0], { side: "leave_out", entry: l.key, why: `${l.why}${inProfile?.has(ids[0]!) ? ", though it fits the profile" : ""}` });
    }
  }
  if (inProfile && fits && (facts.recordCounts.companies ?? 0) > inProfile.size) {
    const r = clayx(["audiences", "records", "search-ids", "--entity-type", "companies", "--limit", "1000"], human(f, client));
    const others = (r.exitCode === 0 ? (r.json as { data?: number[] } | undefined)?.data : undefined) ?? [];
    take(others.find((id) => !inProfile.has(id) && !taken.has(id) && !left.some((l) => l.ids.has(id))), { side: "leave_out", entry: fits.key, why: "doesn't fit the profile" });
  }
  const called = namesOf(f, client, "companies", out.map((x) => x.recordId));
  return out.map((x) => ({ ...x, name: called.get(x.recordId)! }));
}

// A plan with no Audiences ------------------------------------------------------------------------------------------

function listEntries(f: Factory, clientId: string, name: string): { entries: number; kind: string; source: string; by: string; at: string | null } {
  const dir = join(clientDir(f, clientId), "suppression");
  const rows = readFileSync(join(dir, `${name}.csv`), "utf8").split("\n").filter((l) => l.trim());
  let meta: { source?: string; by?: string; at?: string } = {};
  try {
    meta = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));
  } catch {
    // An older list has no record beside it: the rows still count.
  }
  return { entries: Math.max(0, rows.length - 1), kind: rows[0]?.trim() ?? "", source: meta.source ?? "a file", by: meta.by ?? "someone", at: meta.at ?? null };
}

const TABLE_ROLE: Partial<Record<string, Role[]>> = { customer: ["customers"], never: ["never_contact"], contacted: ["contacted_recently"], won: ["recent_wins", "lost_deals"], closed: ["open_deals"] };

/** With no Audiences, a client keeps the same things in lists saved with gw and in Clay tables. Rows are never read, so a table is a question. */
async function proposeFromLists(f: Factory, client: ClientConfig): Promise<Fresh> {
  const o = human(f, client);
  const unread: string[] = [];
  const at = nowIso();
  const entries = new Map<string, AudienceMapEntry>();
  const saved = suppressionLists(f, client.id).map((name) => ({ name, ...listEntries(f, client.id, name) }));
  for (const entity of ENTITIES) {
    const own = saved.filter((l) => l.entries && (l.kind === "email" ? "people" : "companies") === entity);
    if (!own.length) continue;
    const cut: AudienceMapCut = {
      source: { kind: "lists", names: own.map((l) => l.name) },
      entityType: entity,
      says: `on ${own.length === 1 ? "the saved list" : "one of the saved lists"} ${list(own.map((l) => l.name))}`,
      count: own.reduce((k, l) => k + l.entries, 0),
      countedAt: at,
      why: own.map((l) => `${l.name}: ${l.source}, saved by ${l.by}${l.at ? ` on ${day(l.at)}` : ""}`).join("; "),
    };
    const key = keyFor("never_contact", entity);
    entries.set(key, { key, title: titleFor("never_contact", entity), entityType: entity, state: "proposed", cut, notes: ["a play leaves out everyone on these lists"], base: { count: cut.count, at } });
  }
  const listed = allPages<{ id?: string; name?: string }>((cursor) => {
    const r = clayx(["tables", "list", "--limit", "100", ...cursor], o);
    if (r.exitCode !== 0) unread.push(`the client's Clay tables: ${errorText(r.stderr)}`);
    return r.exitCode === 0 ? r.json : undefined;
  });
  const tables = (listed ?? []).filter((t): t is { id: string; name: string } => typeof t.id === "string" && typeof t.name === "string");
  if (tables.length > MAX_TABLES) unread.push(`${n(tables.length - MAX_TABLES)} of the client's ${n(tables.length)} Clay tables (the first ${MAX_TABLES} were read)`);
  const some = tables.slice(0, MAX_TABLES);
  const columns = some.length ? await clayxReads(some.map((t) => ["tables", "columns", "list", t.id]), o) : [];
  const offers = new Map<Role, AudienceMapCut[]>();
  some.forEach((t, i) => {
    const r = columns[i]!;
    if (r.exitCode !== 0) return void unread.push(`the columns of the table "${t.name}": ${errorText(r.stderr)}`);
    for (const c of (r.json as { data?: Array<{ name?: string; system?: boolean }> } | undefined)?.data ?? []) {
      if (!c.name || c.system) continue;
      for (const role of TABLE_ROLE[fieldTag(c.name) ?? ""] ?? []) {
        const cut: AudienceMapCut = { source: { kind: "table", id: t.id, name: t.name, column: c.name }, entityType: HOLDS[role], says: `rows of the table "${t.name}", by its column "${c.name}"`, count: null, countedAt: null, why: `its column "${c.name}"; gw reads a table's columns, never its rows` };
        if (!offers.get(role)?.some((x) => cutId(x) === t.id)) offers.set(role, [...(offers.get(role) ?? []), cut]);
      }
    }
  });
  const sized = await readLive(f, client, [...offers.values()].flat());
  for (const cuts of offers.values()) {
    for (const c of cuts) {
      const live = sized.get(cutId(c));
      if (live && "count" in live) Object.assign(c, { count: live.count, countedAt: at });
    }
  }
  const lists = (role: Role): AudienceMapCut[] => (role === "customers" ? saved.filter((l) => l.entries).map((l) => ({ source: { kind: "lists", names: [l.name] }, entityType: l.kind === "email" ? "people" : "companies", says: `on the saved list ${l.name}`, count: l.entries, countedAt: at, why: `${l.source}, saved by ${l.by}${l.at ? ` on ${day(l.at)}` : ""}` })) : []);
  for (const role of ROLES) {
    if ([...entries.keys()].some((k) => k === role || k.startsWith(`${role}_`))) continue;
    const cuts = [...(offers.get(role) ?? []), ...lists(role)].sort((a, b) => Number(Boolean(b.count)) - Number(Boolean(a.count)));
    const base = { key: role, title: ROLE_TITLES[role], entityType: HOLDS[role], notes: [] };
    if (!cuts.length) {
      entries.set(role, { ...base, state: "gap", cut: null, gap: role === "fits_profile" ? "the client's ideal customer profile isn't set" : "this Clay plan has no Audiences, and no saved list or table column says it" });
      continue;
    }
    // What a table's rows or a list's name mean is a person's to say, so nothing here is used until they do.
    entries.set(role, { ...base, state: "gap", cut: null, gap: `${list(cuts.slice(0, 3).map(nameOf))} may hold it, and only a person can say`, ask: { question: `Where are this client's ${ROLE_TITLES[role].toLowerCase()} kept?`, options: [...cuts.slice(0, 4).map((cut) => ({ label: labelOf(cut), cut })), { label: NONE, cut: null }] } });
  }
  return { entries: [...entries.values()], setAside: [], examples: [], unread, other: 0 };
}

// Keeping it true ------------------------------------------------------------------------------------------------------

/** An entry against Clay now. What changed since it was agreed is a flag, which only a person clears. */
function measured(e: AudienceMapEntry, live: Live | undefined, names: FieldNames, at: string): AudienceMapEntry {
  if (!e.cut || !live) return e;
  const { flag: was, ...rest } = e;
  const flagged = (flag: Omit<NonNullable<AudienceMapEntry["flag"]>, "at">, cut = e.cut) => ({ ...rest, cut, flag: { ...flag, at: was?.kind === flag.kind ? was.at : at } });
  if ("gone" in live) return flagged({ kind: "gone", says: `${nameOf(e.cut)} is no longer in Clay` });
  // Not a change: what was known stands, and so does an older flag.
  if ("unread" in live) return was && was.kind !== "unread" ? e : flagged({ kind: "unread", says: `it couldn't be read just now (${live.unread})` });
  const filter = live.filter ?? e.cut.filter;
  const cut = { ...e.cut, ...(filter === undefined ? {} : { filter, says: readFilter(filter, e.entityType, names).says }), count: live.count, countedAt: at };
  // The kind of win was counted with the old count.
  if (live.count !== e.cut.count) delete cut.newBusiness;
  const before = e.base ?? { filter: e.cut.filter, count: e.cut.count, at };
  if (filter !== undefined && filterKey(filter) !== filterKey(before.filter)) {
    return flagged({ kind: "filter", says: `its filter changed since ${day(before.at)}: it was ${readFilter(before.filter, e.entityType, names).says}, and is now ${holdsEverything(filter) ? "empty, so it holds every record" : cut.says}`, count: live.count }, cut);
  }
  if (countMoved(before.count, live.count)) {
    const said = was?.kind === "count" && was.count !== null && was.count !== undefined && !countMoved(was.count, live.count) ? was.count : live.count;
    return flagged({ kind: "count", says: `its count moved from ${n(before.count!)} on ${day(before.at)} to ${n(live.count)}`, count: said }, cut);
  }
  return { ...rest, cut };
}

/** What a new read adds to the map: a person's answers stay, and everything they rest on is measured again. */
function merged(prior: AudienceMap | null, fresh: Fresh, live: Map<string, Live>, names: FieldNames, recipes: AudienceRecipe[]): AudienceMap {
  const at = nowIso();
  const seen = (e: AudienceMapEntry) => measured(e, e.cut ? live.get(cutId(e.cut)) : undefined, names, at);
  const same = (a: AudienceMapEntry, b: AudienceMapEntry) => Boolean(a.cut && b.cut && cutId(a.cut) === cutId(b.cut));
  const entries = fresh.entries.map((e) => {
    const p = prior?.entries.find((x) => x.key === e.key);
    if (!p) return seen(e);
    if (p.none) return p;
    // The profile's own part decides who fits, and the newest approved play decides its recipe.
    const newer = fresh.profileKey === e.key ? !same(p, e) : e.recipe === e.key && (e.at ?? "") > (p.at ?? "");
    if (p.state === "confirmed" && p.cut && !newer) {
      const now = [e.cut, ...(e.ask?.options ?? []).map((o) => o.cut)].find((c) => c && cutId(c) === cutId(p.cut!));
      const cut = now ? { ...p.cut, count: now.count, newBusiness: now.newBusiness } : p.cut;
      const leaveOut = e.leaveOut?.map((x) => (same(p, e) ? x : { ...x, count: null }));
      return seen({ ...p, cut, leaveOut, ...(same(p, e) ? { notes: e.notes } : {}) });
    }
    return newer ? seen(e) : seen(same(p, e) && p.base ? { ...e, base: p.base, ...(p.flag ? { flag: p.flag } : {}) } : e);
  });
  for (const p of prior?.entries ?? []) {
    if (entries.some((e) => e.key === p.key)) continue;
    const recipe = recipes.find((r) => r.key === p.key);
    if (p.recipe === p.key ? recipe && !entries.some((e) => same(e, p)) : p.state === "confirmed") entries.push(seen(p));
  }
  const setAside = fresh.setAside.map((a) => ({ ...a, confirmed: prior?.setAside.some((x) => x.id === a.id && x.kind === a.kind && x.confirmed) ?? false }));
  const answered = (prior?.examples ?? []).filter((x) => x.confirmed || x.correction);
  const examples = [...answered, ...fresh.examples.filter((x) => !answered.some((y) => y.recordId === x.recordId))];
  return { collectedAt: at, entries, setAside, other: fresh.other, keep: prior?.keep ?? [], examples, unread: fresh.unread };
}

async function collect(f: Factory, client: ClientConfig, inputs: AudienceMapInputs): Promise<string[]> {
  const prior = loadAudienceMap(f, client.id);
  let facts: WorkspaceFacts;
  try {
    facts = await refreshWorkspace(f, client.id);
  } catch (e) {
    // Nothing is written: an older map stays as it was, and a client with none still has none.
    return [`the client's audiences: ${(e as Error).message}`];
  }
  const names = fieldNames(f, client.id, facts);
  const fresh = facts.audiencesAvailable ? await proposeFromAudiences(f, client, facts, prior?.keep ?? [], inputs) : await proposeFromLists(f, client);
  const cuts = [...fresh.entries, ...(prior?.entries ?? [])].flatMap((e) => (e.cut ? [e.cut] : []));
  const live = await readLive(f, client, cuts);
  const map = withClientLock(f, client.id, () => saveMap(f, client.id, merged(loadAudienceMap(f, client.id), fresh, live, names, loadRecipes(f, client.id).recipes)));
  return map.unread;
}

/**
 * Before a play's Research relies on the map: read each entry again, flag what changed, and add what approved plays
 * left since. Null when the client has no map. A read that fails is said on the entry; it never stops the play.
 */
export async function recheckAudienceMap(f: Factory, clientId: string): Promise<AudienceMap | null> {
  const prior = loadAudienceMap(f, clientId);
  if (!prior) return null;
  const client = loadClient(f, clientId);
  const names = fieldNames(f, clientId, factsOf(f, clientId));
  const { recipes, problem } = loadRecipes(f, clientId);
  const active = problem ? [] : recipes.filter((r) => r.status === "active");
  const entries = [...prior.entries, ...recipeEntries(active, prior.entries, factsOf(f, clientId), names)];
  const live = await readLive(f, client, entries.flatMap((e) => (e.cut ? [e.cut] : [])));
  const at = nowIso();
  const map = withClientLock(f, clientId, () => {
    const now = loadAudienceMap(f, clientId) ?? prior;
    const added = entries.filter((e) => e.recipe && !now.entries.some((x) => x.key === e.key));
    return saveMap(f, clientId, { ...now, entries: [...now.entries, ...added].map((e) => measured(e, e.cut ? live.get(cutId(e.cut)) : undefined, names, at)) });
  });
  // Research reads the inventory too: a filter that changed there must be the one it reads.
  if (map.entries.some((e) => e.flag?.kind === "filter" || e.flag?.kind === "gone")) await refreshWorkspace(f, clientId).catch(() => undefined);
  return map;
}

// Showing it ---------------------------------------------------------------------------------------------------------------

const EXAMPLE = "example.";

/** Who it is and how many: the words a person judges. */
function holding(c: AudienceMapCut): string {
  const who = c.source.kind === "table" || c.source.kind === "lists" ? c.says : `where ${c.says}`;
  const noun = c.source.kind === "table" ? "" : c.entityType;
  const said = [noun, who].filter(Boolean).join(" ");
  if (c.count === null) return `the ${said} (couldn't be counted)`;
  if (!c.count) return `nobody today (${said})`;
  return `${c.source.kind === "audience" ? `"${c.source.name}", ` : ""}the ${c.count === 1 ? `one ${c.source.kind === "table" ? "row" : c.entityType === "companies" ? "company" : "person"} ${who.replace(/^rows /, "")}` : `${n(c.count)} ${said}`}`;
}

/** Which of a client's wins these are: lookalikes built on renewals find the wrong companies. */
function kindOfWin(c: AudienceMapCut): string {
  if (c.newBusiness === undefined || !c.count) return "";
  if (c.newBusiness === null) return " Clay's deals don't say which were new business.";
  return c.newBusiness === c.count ? " All of them won new business." : ` ${c.newBusiness ? n(c.newBusiness) : "None"} of them won new business.`;
}

function entrySays(e: AudienceMapEntry): string {
  if (e.none) return `${e.title}: the client has none (${e.none}).`;
  if (e.state === "gap" || !e.cut) return `${e.title}: not known. ${(e.gap ?? "nothing says who they are").replace(/^./, (c) => c.toUpperCase())}.`;
  if (broken(e)) return `${e.title}: can't be used now. ${broken(e)!.replace(/^./, (c) => c.toUpperCase())}.`;
  const uses = isAsked(e) ? "Greenware would use" : e.state === "confirmed" ? "Greenware uses" : "Greenware will use";
  const out = e.leaveOut?.map((x) => ` ${ROLE_TITLES[x.entry as Role] ?? x.entry} are always left out${x.count ? `: ${n(x.count)} of these today` : ""}.`).join("") ?? "";
  return `${e.title}: ${uses} ${holding(e.cut)}.${kindOfWin(e.cut)}${out}${e.flag ? ` ${e.flag.kind === "unread" ? "Note" : "Changed"}: ${e.flag.says}.` : ""}`;
}

const hasChanged = (e: AudienceMapEntry) => Boolean(e.flag && e.flag.kind !== "unread");
/** Only a person can say: lists disagree, the evidence is weak, or what was agreed changed since. All else is settled. */
const isAsked = (e: AudienceMapEntry) => !broken(e) && (hasChanged(e) || Boolean(e.ask && e.state !== "confirmed"));

function entryFact(e: AudienceMapEntry, collectedAt: string): SheetFact {
  const state = broken(e) ? "gap" : e.state === "confirmed" && hasChanged(e) ? "proposed" : e.state;
  const saved = e.cut?.source.kind === "audience" ? `the saved audience "${e.cut.source.name}" (${e.cut.source.id})` : null;
  const evidence = [e.cut?.why, saved && !e.cut!.why.includes(saved) ? saved : undefined, e.cut?.countedAt ? `counted ${day(e.cut.countedAt)}` : undefined, ...e.notes, e.by ? `confirmed by ${e.by}${e.at ? ` on ${day(e.at)}` : ""}` : undefined].filter(Boolean).join("; ");
  const ask = !isAsked(e) ? null : hasChanged(e) ? { question: "Is it still right as it is now?", options: [labelOf(e.cut!), NONE] } : { question: e.ask!.question, options: e.ask!.options.map((o) => o.label) };
  return {
    key: e.key,
    says: entrySays(e),
    evidence: evidence || "nothing was found that says it",
    state,
    asOf: e.cut?.countedAt ?? collectedAt,
    ...(ask ? { ask: { ...ask, recommended: ask.options[0]! } } : {}),
  };
}

const exampleSide = { target: "Greenware would target", leave_out: "Greenware would leave out" } as const;

function exampleFact(x: AudienceMapExample, collectedAt: string): SheetFact {
  const c = x.correction;
  return {
    key: `${EXAMPLE}${x.recordId}`,
    says: c ? `${x.name}: ${c.side === "target" ? "target" : "leave out"}, because ${c.reason}.` : `${exampleSide[x.side]} ${x.name}: it ${x.why.replace(/^already/, "is already")}.`,
    evidence: `companies record ${x.recordId}${c ? `; corrected by ${c.by} on ${day(c.at)}, ${c.filed ? `a golden record of ${c.standard}` : `waiting for the standard ${c.standard}`}` : ""}`,
    state: c || x.confirmed ? "confirmed" : "proposed",
    asOf: c?.at ?? collectedAt,
  };
}

const KINDS: Record<string, [string, string]> = { test: ["test", "tests"], control: ["control group", "control groups"], draft: ["draft or old copy", "drafts or old copies"], single: ["single-record trial", "single-record trials"], empty: ["with an empty filter", "with empty filters"], unreadable: ["with an unreadable filter", "with unreadable filters"] };

function sectionOf(map: AudienceMap): SheetSection {
  const facts = [...map.entries.map((e) => entryFact(e, map.collectedAt)), ...map.examples.map((x) => exampleFact(x, map.collectedAt))];
  if (map.setAside.length) {
    const kinds = Object.entries(KINDS).flatMap(([k, [one, many]]) => {
      const c = map.setAside.filter((a) => a.kind === k).length;
      return c ? [`${c} ${c === 1 ? one : many}`] : [];
    });
    facts.push({
      key: "set_aside",
      says: `${count(map.setAside.length, "saved audience")} ${map.setAside.length === 1 ? "is" : "are"} never used as a source: ${list(kinds)}.`,
      evidence: map.setAside.map((a) => `${a.name} (${a.id}): ${a.why}`).join("; "),
      state: map.setAside.every((a) => a.confirmed) ? "confirmed" : "proposed",
      asOf: map.collectedAt,
    });
  }
  // What needs the person comes first, then what nobody knows.
  const rank = (x: SheetFact) => (x.ask ? 0 : x.state === "gap" ? 1 : 2);
  facts.sort((a, b) => rank(a) - rank(b));
  // What a person approves: which cut each entry is, its size as agreed, and what they were shown. Not when it was read.
  const approved = {
    entries: map.entries.map((e) => ({
      key: e.key,
      cut: e.cut ? [e.cut.source, e.cut.filter === undefined ? null : filterKey(e.cut.filter)] : null,
      count: e.flag?.kind === "count" || e.flag?.kind === "filter" ? (e.flag.count ?? null) : (e.base?.count ?? null),
      gone: e.flag?.kind === "gone",
      gap: e.state === "gap",
      none: e.none ?? null,
      leaveOut: (e.leaveOut ?? []).map((x) => x.entry),
      options: (e.ask?.options ?? []).map((o) => (o.cut ? cutId(o.cut) : null)),
    })),
    setAside: map.setAside.map((a) => [a.id, a.kind]).sort(),
    examples: map.examples.map((x) => [x.recordId, x.correction?.side ?? x.side, x.correction?.reason ?? x.entry]).sort(),
  };
  return { id: "audiences", title: "Audiences", facts, hash: sha256([canonical(approved)]) };
}

const isRequired = (e: AudienceMapEntry) => REQUIRED.some((role) => e.key === role || e.key.startsWith(`${role}_`));
/** Why an entry can't be anybody's answer as it is now, whoever agreed it before: it is gone, holds everyone, or holds nobody it must. */
function broken(e: AudienceMapEntry): string | null {
  if (!e.cut) return null;
  if (e.flag?.kind === "gone") return e.flag.says;
  if (e.cut.filter !== undefined && holdsEverything(e.cut.filter)) return e.flag?.says ?? `${nameOf(e.cut)} has an empty filter, so it holds every record`;
  return isRequired(e) && e.cut.count === 0 ? `${e.cut.source.kind === "audience" ? nameOf(e.cut) : "it"} matches nobody` : null;
}

const REQUIRED_SAYS = { customers: "Who is already a customer", never_contact: "Who must never be contacted" } as Record<Role, string>;

/** What a person must see before a play that sends: who can't be told apart, and what changed since it was agreed. */
export function audienceMapWarnings(map: AudienceMap): string[] {
  const gaps = REQUIRED.flatMap((role) => {
    const mine = map.entries.filter((e) => e.key === role || e.key.startsWith(`${role}_`));
    if (mine.some((e) => e.none || (e.cut && e.state !== "gap" && !broken(e)))) return [];
    const e = mine[0];
    return [{ e, says: `${REQUIRED_SAYS[role]} isn't known: ${e?.gap ?? (e && broken(e)) ?? "the map has no entry for it"}` }];
  });
  return [...gaps.map((g) => g.says), ...map.entries.filter((e) => e.flag && !gaps.some((g) => g.e === e)).map((e) => `${e.title}: ${e.flag!.says}`)];
}

/** clients/<id>/audience-map.md: the map as every stage reads it. */
export function audienceMapMarkdown(map: AudienceMap): string {
  const usable = new Set(usableEntries(map));
  const entry = (e: AudienceMapEntry) =>
    [
      `### \`${e.key}\`: ${e.title} (${e.entityType})`,
      `- ${entrySays(e)}`,
      ...(usable.has(e) && e.cut
        ? [`- Audience: ${e.cut.source.kind === "audience" ? `${e.cut.source.id} ("${e.cut.source.name}")` : "none saved yet; this filter is the target cut of a new one"}${e.recipe ? `, recipe \`${e.recipe}\`` : ""}`, `- Filter: \`${JSON.stringify(e.cut.filter)}\``]
        : [`- Don't use it as a source${e.flag ? ` until a person has looked: ${e.flag.says}` : ""}.`]),
      `- ${e.state === "confirmed" ? `Confirmed by ${e.by ?? "a person"}` : e.state === "gap" ? "A gap: say so in the plan's risks, and never read it as nobody" : "Greenware's proposal; nobody has confirmed it"}.`,
      ...(e.leaveOut ?? []).map((x) => `- Always leave out everyone in \`${x.entry}\`${x.count === null ? "" : ` (${n(x.count)} of these today)`}: a play whose source is this entry needs them as its suppression audience.`),
      ...e.notes.map((x) => `- ${x}`),
    ].join("\n");
  const aside = map.setAside.map((a) => `- ${a.name} (${a.id}): ${a.why}`);
  const examples = map.examples.map((x) => `- ${exampleFact(x, map.collectedAt).says}`);
  return `# Audience map\n\nWhat each audience a play needs is, for this client. Start here; look further only when no entry fits the role, and say why. Read ${day(map.collectedAt)}. Generated from ${MAP_FILE}; don't edit.\n\n${map.entries.map(entry).join("\n\n")}\n${examples.length ? `\n## Real companies\n\n${examples.join("\n")}\n` : ""}${aside.length ? `\n## Never a source\n\n${aside.join("\n")}\n` : ""}`;
}

// A person's yes ------------------------------------------------------------------------------------------------------------

const YES = /^(?:yes|y|right|ok|recommended)$/i;

/** The saved audiences a person could name for an entry nothing establishes: the client's own, with a filter, that aren't set aside. */
export function otherAudiences(f: Factory, clientId: string, map: AudienceMap, key: string, max = 5): Array<{ id: string; name: string }> {
  const e = map.entries.find((x) => x.key === key);
  const aside = new Set(map.setAside.map((a) => a.id));
  const own = e?.cut?.source.kind === "audience" ? e.cut.source.id : null;
  return (e && factsOf(f, clientId)?.audiences[e.entityType] ? factsOf(f, clientId)!.audiences[e.entityType]! : [])
    .filter((a) => a.id !== own && !aside.has(a.id) && a.count !== 0 && conjuncts(a.filter).length > 0)
    .slice(0, max)
    .map(({ id, name }) => ({ id, name }));
}

/** What a correction names: a cut, or the person's word that there is none. */
function answerFor(e: AudienceMapEntry, value: string, clientId: string, facts: WorkspaceFacts | null, names: FieldNames, lists: string[], f: Factory): { cut: AudienceMapCut } | { none: string } {
  const bad = (why: string) => new FactoryError(`${e.key}: ${why}. Answer with ${[...(e.ask?.options ?? []).filter((o) => o.cut).map((o) => JSON.stringify(o.label)), "a saved audience's id", '"none: <why the client has none>"'].join(", ")}. Nothing was saved.`);
  const none = /^none\b(?: of these)?\s*[:,-]?\s*(.*)$/is.exec(value);
  if (none) {
    if (!none[1]!.trim()) throw bad('"none" needs its reason, like "none: they have no customers yet"');
    return { none: none[1]!.trim() };
  }
  if (YES.test(value)) {
    const cut = e.cut && e.state !== "gap" ? e.cut : null;
    if (!cut || broken(e)) throw bad("there is nothing to say yes to");
    return { cut };
  }
  const option = e.ask?.options.find((o) => o.label.toLowerCase() === value.toLowerCase() || (o.cut && labelOf(o.cut) === value));
  if (option?.cut) return { cut: option.cut };
  if (e.cut && !broken(e) && value === labelOf(e.cut)) return { cut: e.cut };
  if (lists.includes(value)) {
    const l = listEntries(f, clientId, value);
    return { cut: { source: { kind: "lists", names: [value] }, entityType: l.kind === "email" ? "people" : "companies", says: `on the saved list ${value}`, count: l.entries, countedAt: nowIso(), why: `${l.source}, saved by ${l.by}` } };
  }
  const hits = ENTITIES.flatMap((t) => (facts?.audiences[t] ?? []).filter((a) => a.id === value || a.name === value).map((a) => ({ t, a })));
  const hit = hits.find((h) => h.a.id === value) ?? (hits.length === 1 ? hits[0] : undefined);
  if (!hit) throw bad(hits.length ? `${hits.length} saved audiences are called ${JSON.stringify(value)} (${hits.map((h) => h.a.id).join(", ")})` : `${JSON.stringify(value)} isn't one of its options or a saved audience`);
  if (!hit.a.filter) throw bad(`"${hit.a.name}" has no filter gw can read`);
  if (!conjuncts(hit.a.filter).length) throw bad(`"${hit.a.name}" has an empty filter, so it holds every record`);
  return { cut: audienceCut(hit.a, hit.t, names) };
}

/** Where a correction's golden record belongs: the standard that rule is written in. */
function standardFor(x: AudienceMapExample, side: AudienceMapExample["side"], reason: string): string {
  if (side === "target") return x.side === "target" || x.entry.startsWith("fits_profile") ? "icp.company.default" : x.entry.startsWith("customers") ? "customer.definition" : "reach.company.exclude";
  if (/\bcustomers?\b/i.test(reason)) return "customer.definition";
  return /\b(?:contact|competitor|partner|suppress|never|unsubscrib|opt(?:ed)? out|open deal)/i.test(reason) ? "reach.company.exclude" : "icp.company.default";
}

function exampleAnswer(x: AudienceMapExample, value: string, by: string, at: string): AudienceMapExample {
  if (YES.test(value)) return { ...x, confirmed: true };
  const m = /^(target|leave[ _-]out)\b\s*[:,-]?\s*(.*)$/is.exec(value);
  if (!m || !m[2]!.trim()) throw new FactoryError(`${EXAMPLE}${x.recordId} (${x.name}): answer "yes", "target: <why>" or "leave out: <why>". Nothing was saved.`);
  const side = /^target/i.test(m[1]!) ? "target" : "leave_out";
  const reason = m[2]!.trim();
  return { ...x, confirmed: true, correction: { side, reason, standard: standardFor(x, side, reason), filed: false, by, at } };
}

/** Put each correction with the client's golden records, one new version per standard. One whose standard doesn't exist waits. */
function fileCorrections(f: Factory, clientId: string, map: AudienceMap, by: string): AudienceMap {
  const waiting = map.examples.filter((x) => x.correction && !x.correction.filed);
  const filed = new Set<number>();
  for (const s of loadStandards(f, clientId)) {
    const mine = waiting.filter((x) => x.correction!.standard === s.key);
    if (!mine.length) continue;
    const ids = new Set(mine.map((x) => x.recordId));
    const golden = [
      ...s.golden.filter((g) => !(g.entityType === "companies" && ids.has(g.recordId))),
      ...mine.map((x) => ({ entityType: "companies" as const, recordId: x.recordId, expect: `${x.correction!.side === "target" ? "targeted" : "left out"}: ${x.correction!.reason}` })),
    ];
    setStandard(f, clientId, { key: s.key, golden, by });
    for (const id of ids) filed.add(id);
  }
  return { ...map, examples: map.examples.map((x) => (x.correction && filed.has(x.recordId) ? { ...x, correction: { ...x.correction, filed: true } } : x)) };
}

/**
 * The client's plays waiting at Gate A whose plan was written under other standards than the client has now, so approving
 * them is refused until they are planned again. Accepting a part can cause that; the sheet can ask once, after all of them.
 */
export function plansToRedo(f: Factory, clientId: string): string[] {
  const now = canonical(loadStandards(f, clientId));
  return listPlays(f, clientId)
    .filter((p) => p.stage === "gate_a" && (p.deliverable === "workflow" || buildsFunction(p.deliverable)) && canonical(standardsIn(playDir(f, p))) !== now)
    .map((p) => `${p.client}/${p.id}`);
}

/** Records the yes. Returns the plays waiting at Gate A that need planning again because of it (see `plansToRedo`). */
function accept(f: Factory, clientId: string, corrections: Record<string, string>, by: string): string[] {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("The audience map needs a person's yes, outside a play stage.");
  withClientLock(f, clientId, () => {
    const map = loadAudienceMap(f, clientId);
    if (!map) throw new FactoryError(`${clientId} has no audience map to accept yet: run gw client audience map ${clientId} first`);
    const facts = factsOf(f, clientId);
    const names = fieldNames(f, clientId, facts);
    const known = [...map.entries.map((e) => e.key), ...map.examples.map((x) => `${EXAMPLE}${x.recordId}`), ...(map.setAside.length ? ["set_aside"] : [])];
    for (const key of Object.keys(corrections)) if (!known.includes(key)) throw new FactoryError(`${clientId}'s audience map has no ${JSON.stringify(key)}; it has ${known.join(", ")}. Nothing was saved.`);
    const at = nowIso();
    const entries = map.entries.map((e): AudienceMapEntry => {
      const said = corrections[e.key]?.trim();
      const { flag, gap: _gap, none: _none, ...rest } = e;
      if (said !== undefined) {
        const answer = answerFor(e, said, clientId, facts, names, suppressionLists(f, clientId), f);
        if ("none" in answer) return { ...rest, state: "confirmed", cut: null, base: undefined, none: answer.none, by, at };
        const cut = answer.cut;
        const recipe = e.cut && cutId(e.cut) === cutId(cut) ? e.recipe : undefined;
        return { ...rest, recipe, entityType: cut.entityType, state: "confirmed", cut, base: { filter: cut.filter, count: cut.count, at }, by, at };
      }
      // A yes can't settle what isn't known, or an audience that is gone, was emptied or matches nobody.
      if (e.none || e.state === "gap" || !e.cut || broken(e)) return e;
      if (e.state === "confirmed" && (!flag || flag.kind === "unread")) return e;
      return { ...rest, state: "confirmed", base: { filter: e.cut.filter, count: flag?.kind === "count" ? (flag.count ?? e.cut.count) : flag ? e.cut.count : (e.base?.count ?? e.cut.count), at }, by, at };
    });
    const examples = map.examples.map((x) => exampleAnswer(x, corrections[`${EXAMPLE}${x.recordId}`]?.trim() ?? "yes", by, at));
    const back = (corrections.set_aside ?? "").split(/[\s,]+/).filter((x) => x && !YES.test(x));
    for (const id of back) {
      const a = map.setAside.find((x) => x.id === id);
      if (!a) throw new FactoryError(`set_aside: ${id} isn't one of the audiences set aside. Name the ids to bring back. Nothing was saved.`);
      if (a.kind === "empty" || a.kind === "unreadable") throw new FactoryError(`set_aside: "${a.name}" (${id}) can't be used: ${a.why}. Nothing was saved.`);
    }
    // Counted against the two cuts as they were; the next read counts them again.
    const moved = (key: string) => corrections[key] !== undefined && cutKey(entries, key) !== cutKey(map.entries, key);
    for (const e of entries) if (e.leaveOut?.some((x) => moved(x.entry) || moved(e.key))) e.leaveOut = e.leaveOut.map((x) => ({ ...x, count: null }));
    const next: AudienceMap = { ...map, entries, examples, setAside: map.setAside.filter((a) => !back.includes(a.id)).map((a) => ({ ...a, confirmed: true })), keep: [...new Set([...map.keep, ...back])] };
    // Saved before the standards change, so a correction is never lost between the two files.
    saveMap(f, clientId, next);
    if (next.examples.some((x) => x.correction && !x.correction.filed)) saveMap(f, clientId, fileCorrections(f, clientId, next, by));
  });
  return plansToRedo(f, clientId);
}
const cutKey = (entries: AudienceMapEntry[], key: string): string | null => {
  const cut = entries.find((e) => e.key === key)?.cut;
  return cut ? cutId(cut) : null;
};

/** The onboarding part `audiences`. Its accept says which plays need planning again, which `ClientPart` leaves out. */
export function audienceMapPart(inputs: AudienceMapInputs = INPUTS): Omit<ClientPart, "accept"> & { accept: typeof accept } {
  return {
    id: "audiences",
    collect: (f, client) => collect(f, client, inputs),
    section: (f, clientId) => {
      const map = loadAudienceMap(f, clientId);
      return map && sectionOf(map);
    },
    accept,
  };
}

export const audiencesPart = audienceMapPart();
