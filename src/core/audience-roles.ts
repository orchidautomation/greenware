/**
 * What a saved audience is for, read from its filter (ORCHID-746). A name says what somebody meant once; the filter says
 * who is in it, so a role is only ever read from the filter. A name can do one thing here: mark an audience as a test,
 * a control or a draft, which takes it out of the running and never puts it in.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeRelativeDates } from "./audience-filter.ts";
import { conceptAliases } from "./fields.ts";
import { canonical } from "./integrity.ts";
import { oneLine } from "./reasons.ts";
import { type AudienceMap, type AudienceMapEntry, AudienceMapSchema, type WorkspaceAudience } from "./schemas.ts";
import { normalizeFilterForComparison } from "./workspace.ts";

export const ROLES = ["customers", "open_deals", "recent_wins", "lost_deals", "fits_profile", "never_contact", "contacted_recently"] as const;
export type Role = (typeof ROLES)[number];

/** Who a play leaves out. Each is everyone on any of several lists and fields, because people opt out in more than one place. */
export const EXCLUSIONS = ["never_contact", "customers", "open_deals", "contacted_recently"] as const satisfies readonly Role[];
export type Exclusion = (typeof EXCLUSIONS)[number];
export const exclusionOf = (key: string): Exclusion | null => EXCLUSIONS.find((r) => key === r || key === `${r}_companies` || key === `${r}_people`) ?? null;

export const ROLE_TITLES: Record<Role, string> = {
  customers: "Customers",
  open_deals: "Open deals",
  recent_wins: "Recent wins",
  lost_deals: "Lost deals",
  fits_profile: "Fits the profile",
  never_contact: "Never contact",
  contacted_recently: "Contacted recently",
};

/** What the reader knows about the client's fields: their names, and the concept a person mapped one to (fields.yaml). */
export interface FieldNames {
  name(entity: string, id: string): string | null;
  concept(entity: string, id: string): string | null;
}

export interface Reading {
  role: Role | null;
  /** The conditions beside the ones that make it this role: a narrower cut of it. In words. */
  extras: string[];
  /** The whole filter in words. */
  says: string;
  /** `won`: customers read only from a won deal, which says they bought once, not that they still are one. */
  basis: "field" | "mapped" | "deals" | "won" | "activity" | null;
}

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v);
const isGroup = (n: Node) => n.type === "GroupOp" && Array.isArray(n.items);
const mode = (n: Node) => String(n.combinationMode ?? "And").toLowerCase();

/** The conditions a filter ANDs together, nested And groups flattened. */
export function conjuncts(filter: unknown): Node[] {
  if (!isNode(filter)) return [];
  if (isGroup(filter) && (mode(filter) === "and" || (filter.items as unknown[]).length === 1)) return (filter.items as unknown[]).flatMap(conjuncts);
  if (isGroup(filter) && !(filter.items as unknown[]).length) return [];
  return [filter];
}

/** True when a filter has no condition at all, so the audience holds every record. */
export const holdsEverything = (filter: unknown): boolean => isNode(filter) && conjuncts(filter).length === 0;

/** One key per cut: the same conditions in any order, and a relative date in any spelling, are the same cut. */
export const filterKey = (filter: unknown): string => canonical(normalizeFilterForComparison(normalizeRelativeDates(filter)) ?? null);

const path = (n: Node): string[] => (Array.isArray(n.dataPath) ? n.dataPath.map(String) : []);
/** A name as its words. Cleaned first: a control code inside "opted out" must not hide what it says. */
export const spaced = (s: string) => oneLine(s).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const holds = (text: string, phrase: string) => ` ${text} `.includes(` ${phrase} `);

/** The conditions a filter offers as alternatives: the items of an Or group, or the filter itself. */
export function disjuncts(filter: unknown): unknown[] {
  if (!isNode(filter)) return [];
  if (isGroup(filter) && (filter.items as unknown[]).length && (mode(filter) === "or" || (filter.items as unknown[]).length === 1)) return (filter.items as unknown[]).flatMap(disjuncts);
  return [filter];
}

/** Whether everyone a condition holds is held by another one: the same condition, or the same date with a window as long. */
function implies(narrow: Node, wide: Node): boolean {
  if (filterKey(narrow) === filterKey(wide)) return true;
  if (narrow.operator !== "WithinLast" || wide.operator !== "WithinLast" || canonical(path(narrow)) !== canonical(path(wide))) return false;
  const [a, b] = [windowDays(narrow), windowDays(wide)];
  return a !== null && b !== null && a <= b;
}

/** Whether `filters` together hold everyone `filter` holds, by their conditions alone. A filter with no condition covers nobody here. */
export function covers(filters: readonly unknown[], filter: unknown): boolean {
  const wide = filters.flatMap(disjuncts).map(conjuncts).filter((c) => c.length > 0);
  const parts = disjuncts(filter).map(conjuncts);
  return parts.length > 0 && parts.every((d) => d.length > 0 && wide.some((c) => c.every((w) => d.some((x) => implies(x, w)))));
}

/** Whether a field or an audience is named for people who must not be contacted. */
export const optOutName = (name: string): boolean => NEVER.test(spaced(name));

/** The words left of a field name once those that change nothing are gone: "Is Active Customer" is "customer", "Target Customer" isn't. */
const FILLER = /\b(?:is|an?|the|our|now|currently|active|current|existing|paying|live|account|company|organi[sz]ation|org|status|state|flag|yes no|boolean|crm|hubspot|salesforce|sfdc)\b/g;
const plainCustomer = (said: string) => /^customers?$/.test(said.replace(FILLER, " ").replace(/\s+/g, " ").trim());

/** What one field says about a record when a yes is written in it, by its name alone: which deal or record field to filter on. */
export const fieldTag = (name: string): Tag | null => {
  const said = spaced(name);
  if (NEVER.test(said)) return "never";
  if (plainCustomer(said)) return "customer";
  if (CONTACTED.test(said)) return "contacted";
  return dealLeaf(said, "True", [])[0] ?? dealLeaf(said, "WithinLast", [])[0] ?? null;
};

type Tag = "customer" | "won" | "not_won" | "lost" | "open" | "closed" | "recent_close" | "never" | "contacted" | "fit" | "identity";
interface Leaf { tags: Tag[]; mapped: boolean }
const NOTHING: Leaf = { tags: [], mapped: false };

const NEVER = /\b(?:do not (?:contact|email|call|sell)|dnc|dnd|opt(?:ed)? out|unsubscribed?|suppress(?:ed|ion)?|block ?list(?:ed)?|black ?list(?:ed)?|never contact)\b/;
const CONTACTED = /\blast (?:contact(?:ed)?|touch(?:ed)?|outreach|emailed|email sent|called|reached|sequenced|activity)\b/;
const IDENTITY = /^(?:id|record id|domain|company domain|website|org name|company name|name|full name|first name|last name|email|work email|linkedin(?: url)?|normalized (?:domain|email))$/;
const POSITIVE = new Set(["Equal", "Contain", "ContainAny", "StartsWith", "EndsWith", "True"]);

const valuesOf = (n: Node): string[] => (Array.isArray(n.values) ? n.values : Array.isArray(n.value) ? n.value : n.value === undefined ? [] : [n.value]).map((v) => String(v).toLowerCase());
const every = (xs: string[], re: RegExp) => xs.length > 0 && xs.every((x) => re.test(x));

/** The words a yes is written in, on a field that is itself the question ("Active Customer", "Do Not Contact"). */
const YES = /^(?:true|yes|y|1|active|current|live|customer|paying)$/;
const NOT_NOW = /\b(?:former|ex|past|churn\w*|lost|inactive|cancel\w*|prospect\w*|non|not|never|no)\b/;

function dealLeaf(name: string, op: string, values: string[]): Tag[] {
  const yes = op === "True" || (op === "Equal" && every(values, /^true$/));
  const no = op === "False" || (op === "Equal" && every(values, /^false$/));
  if (/\bwon\b/.test(name)) return yes ? ["won"] : no ? ["not_won"] : [];
  if (/\bclosed\b/.test(name) && !/date/.test(name)) return yes ? ["closed"] : no ? ["open"] : [];
  if (/\bclose(?:d)? date\b/.test(name)) return op === "WithinLast" ? ["recent_close"] : [];
  if (/\bstage\b/.test(name)) {
    if (POSITIVE.has(op) && every(values, /\bwon\b/)) return ["won"];
    if (POSITIVE.has(op) && every(values, /\blost\b/)) return ["lost"];
    if (op === "NotContain" && every(values, /^closed$/)) return ["open"];
  }
  return [];
}

function read(n: Node, entity: string, names: FieldNames): Leaf {
  if (isGroup(n)) {
    // Any of several conditions means what they all mean, and nothing when they differ.
    const parts = (n.items as unknown[]).filter(isNode).map((x) => read(x, entity, names));
    if (!parts.length || mode(n) !== "or") return NOTHING;
    return { tags: parts[0]!.tags.filter((t) => parts.every((p) => p.tags.includes(t))), mapped: parts.every((p) => p.mapped) };
  }
  const at = path(n);
  const op = String(n.operator ?? "");
  const values = valuesOf(n);
  if (at[0] === "activities") {
    const inside = isNode(n.condition) ? conjuncts(n.condition) : [n];
    return op !== "NoItems" && inside.some((c) => path(c).includes("activity_timestamp") && c.operator === "WithinLast") ? { tags: ["contacted"], mapped: false } : NOTHING;
  }
  const id = at.at(-1) ?? (typeof n.key === "string" ? n.key : "");
  if (at[0] === "opportunity") return { tags: dealLeaf(spaced(names.name("deals", id) ?? id), op, values), mapped: false };
  if (n.type !== undefined && n.type !== "BinOp") return NOTHING;
  const owner = at[0] === "account_entity_field_values" ? "companies" : at[0] === "contact_entity_field_values" ? "people" : entity;
  const name = spaced(names.name(owner, id) ?? id);
  const concept = names.concept(owner, id);
  const is = (key: string) => concept === key || (concept === null && conceptAliases(key).some((a) => holds(name, a)));
  const said = POSITIVE.has(op) && (op === "True" || (values.length > 0 && !values.some((v) => NOT_NOW.test(v))));
  const mapped = concept !== null;
  if (is("do_not_contact") || (concept === null && NEVER.test(name))) return said && (op === "True" || every(values, /^(?:true|yes|y|1|active)$|do not|dnc|opt|unsub|suppress|block/)) ? { tags: ["never"], mapped } : NOTHING;
  if (is("lifecycle_stage") || /\b(?:account|company|relationship|record) (?:type|status|stage)\b/.test(name)) return said && every(values, /\bcustomers?\b/) ? { tags: ["customer"], mapped } : NOTHING;
  if (concept === "customer" || (concept === null && plainCustomer(name))) {
    return said && (op === "True" || every(values, YES) || every(values, /\bcustomers?\b/)) ? { tags: ["customer"], mapped } : NOTHING;
  }
  if (is("icp_score") || is("tier") || (concept === null && /\bicp\b/.test(name))) return said || ["GreaterThan", "GreaterThanOrEqual"].includes(op) ? { tags: ["fit"], mapped } : NOTHING;
  if (concept === null && CONTACTED.test(name)) return op === "WithinLast" ? { tags: ["contacted"], mapped } : NOTHING;
  if (IDENTITY.test(name) && ["Equal", "Contain", "ContainAny"].includes(op) && values.length) return { tags: ["identity"], mapped: false };
  return NOTHING;
}

const OPS: Record<string, string> = {
  Equal: "is", NotEqual: "isn't", Contain: "contains", ContainAny: "contains any of", NotContain: "doesn't contain", StartsWith: "starts with", EndsWith: "ends with",
  Empty: "is empty", NotEmpty: "isn't empty", GreaterThan: "is over", LessThan: "is under", GreaterThanOrEqual: "is at least", LessThanOrEqual: "is at most",
  True: "is true", False: "is false", Before: "is before", After: "is after", WithinLast: "is in the last", NotWithinLast: "isn't in the last", WithinNext: "is in the next", NotWithinNext: "isn't in the next",
};

const DEAL = "a deal's ";

/** A condition as a person would say it. One it has no words for is shown as Clay stores it, so nothing is hidden. */
export function inWords(n: Node, entity: string, names: FieldNames): string {
  if (isGroup(n)) {
    const parts = (n.items as unknown[]).filter(isNode).map((x) => inWords(x, entity, names));
    return parts.length === 1 ? parts[0]! : `(${parts.join(mode(n) === "or" ? " or " : " and ")})`;
  }
  const at = path(n);
  const op = String(n.operator ?? "");
  if (at[0] === "activities" && isNode(n.condition)) {
    const inside = conjuncts(n.condition).map((c) => inWords(c, entity, names)).join(" and ");
    return `${op === "NoItems" ? "no activity" : "an activity"} whose ${inside}`;
  }
  const id = at.at(-1) ?? (typeof n.key === "string" ? n.key : "");
  const deal = at[0] === "opportunity";
  const owner = deal ? "deals" : at[0] === "contact_entity_field_values" ? "people" : at[0] === "account_entity_field_values" ? "companies" : entity;
  const name = names.name(owner, id) ?? (id === "activity_timestamp" ? "date" : id);
  const said = Object.hasOwn(OPS, op) ? OPS[op] : null;
  if (!said || !id || (n.type !== undefined && n.type !== "BinOp")) return canonical(n);
  const window = n.timeUnit === undefined ? "" : ` ${String(n.timeUnit).replace(/s$/, "")}${Number(n.value) === 1 ? "" : "s"}`;
  const raw = n.values ?? n.value;
  const value = raw === undefined || op === "True" || op === "False" ? "" : ` ${Array.isArray(raw) ? raw.map((v) => JSON.stringify(v)).join(", ") : typeof raw === "string" && !window ? JSON.stringify(raw) : String(raw)}${window}`;
  return `${deal ? DEAL : ""}${name} ${said}${value}`;
}

/** What a filter is for: one role, or none when it says nothing gw knows, or says two things at once. */
export function readFilter(filter: unknown, entity: string, names: FieldNames): Reading {
  const nodes = conjuncts(filter);
  const leaves = nodes.map((n) => ({ n, ...read(n, entity, names) }));
  const has = (t: Tag) => leaves.some((l) => l.tags.includes(t));
  // One And group's deal conditions hold on the same deal, so the second one is about "its" field.
  const said = nodes.map((n) => inWords(n, entity, names)).map((x, i, xs) => (!x.startsWith(DEAL) || !xs.slice(0, i).some((y) => y.startsWith(DEAL)) ? x : x.replace(DEAL, xs[i - 1]!.startsWith(DEAL) ? "its " : "that deal's ")));
  const says = said.length ? oneLine(said.join(" and ")) : "every record";
  const found: Array<[Role, Tag[], Reading["basis"]]> = [];
  if (has("customer")) found.push(["customers", ["customer"], "field"]);
  if (has("never")) found.push(["never_contact", ["never"], "field"]);
  if (has("fit")) found.push(["fits_profile", ["fit"], "field"]);
  if (has("contacted")) found.push(["contacted_recently", ["contacted"], "activity"]);
  const contradicts = [has("open"), has("won"), has("lost") || (has("closed") && has("not_won"))].filter(Boolean).length > 1;
  if (!contradicts) {
    if (has("open")) found.push(["open_deals", ["open", "not_won"], "deals"]);
    else if (has("won") && has("recent_close")) found.push(["recent_wins", ["won", "closed", "recent_close"], "deals"]);
    else if (has("won")) found.push(["customers", ["won", "closed"], "won"]);
    else if (has("lost") || (has("closed") && has("not_won"))) found.push(["lost_deals", ["lost", "closed", "not_won", "recent_close"], "deals"]);
  }
  if (contradicts || new Set(found.map(([r]) => r)).size !== 1) return { role: null, extras: [], says, basis: null };
  const [role, , basis] = found[0]!;
  const core = new Set(found.flatMap(([, tags]) => tags));
  const own = leaves.filter((l) => l.tags.some((t) => core.has(t)));
  return { role, extras: leaves.filter((l) => !own.includes(l)).map((l) => oneLine(inWords(l.n, entity, names))), says, basis: basis === "field" && own.every((l) => l.mapped) ? "mapped" : basis };
}

/** Any condition of a filter, however deep, that a test holds for. */
const anyNode = (n: unknown, is: (x: Node) => boolean): boolean => isNode(n) && (is(n) || [n.items, n.condition].flat().some((x) => anyNode(x, is)));

/** Whether an audience of this name and filter says who must never be contacted, however it says it. */
export function saysNever(name: string, filter: unknown, entity: string, names: FieldNames): boolean {
  if (!conjuncts(filter).length) return false;
  if (anyNode(filter, (n) => !isGroup(n) && read(n, entity, names).tags.includes("never"))) return !anyNode(filter, (n) => !isGroup(n) && deniesNever(n, entity, names));
  const said = spaced(name);
  const at = NEVER.exec(said);
  return at !== null && !/\b(?:not|non|no|excl\w*|except|without|minus|remov\w*|clean\w*)\b/.test(said.slice(0, at.index)) && !anyNode(filter, (n) => !isGroup(n) && deniesNever(n, entity, names));
}
/** A condition on an opt-out field that holds the people who did not opt out. */
function deniesNever(n: Node, entity: string, names: FieldNames): boolean {
  const at = path(n);
  const owner = at[0] === "contact_entity_field_values" ? "people" : at[0] === "account_entity_field_values" ? "companies" : entity;
  const id = at.at(-1) ?? "";
  return (names.concept(owner, id) === "do_not_contact" || NEVER.test(spaced(names.name(owner, id) ?? id))) && !read(n, entity, names).tags.includes("never") && ["False", "Empty", "NotEqual", "NotContain", "Equal"].includes(String(n.operator));
}

const DAYS: Record<string, number> = { day: 1, week: 7, month: 30, quarter: 91, year: 365 };

/** The longest window a filter looks back, in days, or null when it has none. */
export function windowDays(filter: unknown): number | null {
  const found = conjuncts(filter).flatMap((n) => {
    if (isNode(n.condition)) return [windowDays(n.condition)];
    return n.operator === "WithinLast" ? [Number(n.value) * (DAYS[String(n.timeUnit ?? "day").replace(/s$/, "")] ?? Number.NaN)] : [];
  }).filter((d): d is number => d !== null && Number.isFinite(d));
  return found.length ? Math.max(...found) : null;
}

/** A window the name promises and the filter doesn't keep ("Last 90 Days" that looks back a year), in words, or null. */
export function windowMismatch(name: string, filter: unknown): string | null {
  const m = /\b(\d+)\s*-?\s*(d|day|week|wk|month|mo|quarter|year|yr)s?\b/i.exec(name);
  const real = windowDays(filter);
  if (!m || real === null) return null;
  const unit = { d: "day", wk: "week", mo: "month", yr: "year" }[m[2]!.toLowerCase()] ?? m[2]!.toLowerCase();
  // A month is 28 to 31 days: only a real difference is worth saying.
  return Math.abs(Number(m[1]) * DAYS[unit]! - real) <= real * 0.1 ? null : `its name says ${m[0]}, but its filter looks back ${real} days`;
}

/** Why an audience is never a play's source, whatever it is called or was meant to be. */
export interface Aside {
  kind: "empty" | "unreadable" | "test" | "control" | "draft" | "single";
  why: string;
}

const MARKS: Array<[Aside["kind"], string]> = [
  ["control", "control|holdout|placebo"],
  ["draft", "draft|wip|untitled|do not use|don't use|deprecated|old|copy|backup|archived?"],
  ["test", "tests?|testing|tmp|temp|sandbox|dummy|scratch|debug|zz+"],
];
/** The words after a leading mark that show it labels the audience, unlike the one in "Test Equipment Manufacturers". */
const LABELLED = "of|for|only|run|audiences?|segments?|lists?|filters?|cuts?|groups?|customers?|deals?|wins?|won|accounts?|companies|contacts?|people|leads?|play";

/** A field that says which side of an experiment a record is on. */
const EXPERIMENT = /\b(?:experiment|a b test|ab test|(?:test|control|holdout) group|cohort arm)\b/;

/** The word in a name that marks the audience as a test, a control group or a draft, or null. */
export const markOf = (name: string): string | null => mark(name)?.[1] ?? null;

/** The mark in a name, when it labels the audience: bracketed, set off by punctuation or a number, or its last word. */
function mark(name: string): [Aside["kind"], string] | null {
  const text = oneLine(name.replace(/_/g, " "));
  for (const [kind, words] of MARKS) {
    const m =
      new RegExp(`^(${words})(?=$|\\s*[-–—:|\\d(\\[]|\\s+(?:${LABELLED})\\b)`, "i").exec(text) ??
      new RegExp(`[(\\[{]\\s*(${words})\\b`, "i").exec(text) ??
      new RegExp(`\\b(${words})(?:\\s*(?:v|#)?\\s*\\d+)?\\s*[)\\]]?$`, "i").exec(text) ??
      new RegExp(`(?:[-–—:|/]\\s*)(${words})(?=\\s*(?:[-–—:|/]|$))`, "i").exec(text);
    if (m) return [kind, m[1]!];
  }
  return null;
}

/** Why this audience is set aside, or null when it may stand for a role. `total` is how many records the workspace holds. */
export function asideReason(a: WorkspaceAudience, entity: string, names: FieldNames, total: number | null): Aside | null {
  if (a.filter === undefined || a.filter === null) return { kind: "unreadable", why: a.countError ? `its filter couldn't be read (${a.countError})` : "its filter couldn't be read" };
  if (holdsEverything(a.filter)) return { kind: "empty", why: `its filter is empty, so it holds every record${typeof a.count === "number" ? ` (${a.count.toLocaleString("en-US")})` : ""}` };
  const marked = mark(a.name);
  if (marked) {
    const what = { control: "a control group", draft: "a draft or an old copy", test: "a test" }[marked[0] as "control" | "draft" | "test"];
    return { kind: marked[0], why: `its name marks it as ${what} ("${marked[1]}")` };
  }
  const nodes = conjuncts(a.filter);
  const arm = nodes.find((n) => EXPERIMENT.test(spaced(names.name(path(n)[0] === "contact_entity_field_values" ? "people" : path(n)[0] === "account_entity_field_values" ? "companies" : entity, path(n).at(-1) ?? "") ?? path(n).at(-1) ?? "")));
  if (arm) return { kind: "control", why: `its filter picks one group of an experiment (${inWords(arm, entity, names)})` };
  if (nodes.some((n) => read(n, entity, names).tags.includes("identity")) && (a.count ?? 0) <= 5) return { kind: "single", why: `it picks out ${a.count === 1 ? "one record" : "single records"} by hand (${inWords(nodes.find((n) => read(n, entity, names).tags.includes("identity"))!, entity, names)})` };
  const reading = readFilter(a.filter, entity, names);
  if (a.count === 1 && (total ?? 0) >= 20 && (reading.role === null || reading.extras.length > 0)) return { kind: "single", why: "it holds one record" };
  return null;
}

export const MAP_FILE = "audience-map.json";

/** The map in a play's context snapshot, or null when the client had none. */
export function mapIn(dir: string): AudienceMap | null {
  const path = join(dir, ".greenware", "context", "client", MAP_FILE);
  return existsSync(path) ? AudienceMapSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : null;
}

/** The entries a play can run on: established, and still what was agreed. A moved count is shown, not refused. */
export function usableEntries(map: AudienceMap | null, entityType?: string): AudienceMapEntry[] {
  return (map?.entries ?? []).filter(
    (e) => e.cut !== null && e.state !== "gap" && e.flag?.kind !== "gone" && e.flag?.kind !== "filter" && e.flag?.kind !== "name" && (e.cut.source.kind === "audience" || e.cut.source.kind === "filter") && (entityType === undefined || e.entityType === entityType),
  );
}

/** The usable entry a choice came from: its saved audience, or the same cut built new. */
export function entryOf(map: AudienceMap | null, entityType: string, target: unknown, chosen: string): AudienceMapEntry | undefined {
  const entries = usableEntries(map, entityType);
  const key = filterKey(target);
  return (
    entries.find((e) => e.cut!.source.kind === "audience" && e.cut!.source.id === chosen) ??
    (chosen === "new" ? entries.find((e) => filterKey(e.cut!.filter) === key) : undefined) ??
    entries.find((e) => e.parts?.some(({ cut }) => (cut.source.kind === "audience" && cut.source.id === chosen) || (chosen === "new" && filterKey(cut.filter) === key)))
  );
}
