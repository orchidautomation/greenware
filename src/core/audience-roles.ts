/**
 * What a saved audience is for, read from its filter (ORCHID-746). A name says what somebody meant once; the filter says
 * who is in it, so a role is only ever read from the filter. A name can do one thing here: mark an audience as a test,
 * a control or a draft, which takes it out of the running and never puts it in.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeDates } from "./audience-filter.ts";
import { conceptAliases } from "./fields.ts";
import { sha256 } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { keptSays } from "./kept-filter.ts";
import { bareSaved, isSaved, LARGE_FILTER, savedIn } from "./large-filter.ts";
import { saysOptOut, spaced } from "./opt-out-words.ts";
import { oneLine } from "./reasons.ts";
import { type AudienceMap, type AudienceMapEntry, AudienceMapSchema, type RefusedCut, type WorkspaceAudience } from "./schemas.ts";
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
  /** What Clay stores in it (boolean, text, …), when known. */
  type?(entity: string, id: string): string | null;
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

/** The keys of large filters, which take a while to work out. */
const LARGE = new WeakMap<object, string>();
/** One key per cut: the same conditions in any order, and a relative date in any spelling, are the same cut. A large one's is a hash, the same for the filter and for what stands in for it. */
export function filterKey(filter: unknown): string {
  if (isSaved(filter)) return `saved:${filter.hash}`;
  const had = typeof filter === "object" && filter !== null ? LARGE.get(filter) : undefined;
  if (had) return had;
  const key = canonical(normalizeFilterForComparison(normalizeDates(bareSaved(filter))) ?? null);
  if (key.length <= LARGE_FILTER) return key;
  const hash = `saved:${sha256([key]).slice(0, 24)}`;
  LARGE.set(filter as object, hash);
  return hash;
}
export const isLarge = (filter: unknown): boolean => !isSaved(filter) && filterKey(filter).startsWith("saved:");

const path = (n: Node): string[] => (Array.isArray(n.dataPath) ? n.dataPath.map(String) : []);
const holds = (text: string, phrase: string) => ` ${text} `.includes(` ${phrase} `);

/** The conditions a filter offers as alternatives: the items of an Or group, or the filter itself. */
export function disjuncts(filter: unknown): unknown[] {
  if (!isNode(filter)) return [];
  if (isGroup(filter) && (filter.items as unknown[]).length && (mode(filter) === "or" || (filter.items as unknown[]).length === 1)) return (filter.items as unknown[]).flatMap(disjuncts);
  return [filter];
}

/** Whether everyone a condition holds is held by another one: the same condition, or the same date with a window as long. */
function implies(narrow: Node, wide: Node): boolean {
  // Asking about another field, it can't be the same condition: most of a long list ends here.
  if (canonical(path(narrow)) !== canonical(path(wide))) return false;
  if (filterKey(narrow) === filterKey(wide)) return true;
  // Whoever has this very value has one, and not another one.
  if (narrow.operator === "Equal" && !listed(narrow) && valuesOf(narrow).length === 1) {
    if (wide.operator === "NotEmpty") return valuesOf(narrow)[0]!.trim() !== "";
    if (wide.operator === "ContainAny") return valuesOf(wide).includes(valuesOf(narrow)[0]!);
    if (wide.operator === "NotEqual" && wide.value === null) return narrow.value !== null && valuesOf(narrow)[0]!.trim() !== "";
    if (wide.operator === "NotEqual") return !listed(wide) && valuesOf(wide).length === 1 && valuesOf(wide)[0] !== valuesOf(narrow)[0];
  }
  if (narrow.operator !== "WithinLast" || wide.operator !== "WithinLast") return false;
  const [a, b] = [windowDays(narrow), windowDays(wide)];
  return a !== null && b !== null && a <= b;
}

/** Whether `filters` together hold everyone `filter` holds, by their conditions alone. A filter with no condition covers nobody here. */
export function covers(filters: readonly unknown[], filter: unknown): boolean {
  const wholes = new Set(filters.map(filterKey).filter((key) => key.startsWith("saved:")));
  if (conjuncts(filter).length && wholes.has(filterKey(filter))) return true;
  const wide = filters.flatMap(disjuncts).map(conjuncts).filter((c) => c.length > 0);
  const parts = disjuncts(filter).filter((d) => !wholes.has(filterKey(d))).map(conjuncts);
  if (!parts.length) return disjuncts(filter).length > 0;
  return parts.every((d) => d.length > 0 && wide.some((c) => c.every((w) => d.some((x) => implies(x, w)))));
}

/** Conditions that stand together, by their keys. */
export const cutKeys = (cut: unknown): string[] => [...new Set(conjuncts(cut).map(filterKey))];
/** Whether Clay refuses a filter: one set of conditions in it that Clay refuses is enough. */
export const refuses = (refused: readonly RefusedCut[] | undefined, entityType: string, filter: unknown): boolean => {
  const bad = (refused ?? []).filter((r) => r.entityType === entityType);
  return bad.length > 0 && [...disjuncts(filter).map(cutKeys), [filterKey(filter)]].some((mine) => bad.some((r) => r.all.every((k) => mine.includes(k))));
};

/** Whether a field or an audience is named for people who must not be contacted: surely, or likely. */
export const optOutName = (name: string): "yes" | "likely" | null => {
  const says = saysOptOut(name);
  return says === "turned" ? null : says;
};
/** A field that holds where to opt out, not who did. */
const WHERE = /\b(?:links?|urls?|tokens?|pages?|templates?)\b/;
export const optOutField = (name: string): "yes" | "likely" | null => (WHERE.test(spaced(name)) ? null : optOutName(name));

/** The words left of a field name once those that change nothing are gone: "Is Active Customer" is "customer", "Target Customer" isn't. */
const FILLER = /\b(?:is|an?|the|our|now|currently|active|current|existing|paying|live|account|company|organi[sz]ation|org|status|state|flag|yes no|boolean|crm|hubspot|salesforce|sfdc)\b/g;
const CUSTOMER = "customers?|clients?|kunden?|clientes?|klant(?:en)?";
const plainCustomer = (said: string) => new RegExp(`^(?:${CUSTOMER})$`).test(said.replace(FILLER, " ").replace(/\s+/g, " ").trim());

/** What one field says about a record when a yes is written in it, by its name alone: which deal or record field to filter on. */
export const fieldTag = (name: string): Tag | null => {
  const said = spaced(name);
  if (optOutField(name)) return "never";
  if (plainCustomer(said)) return "customer";
  if (CONTACTED.test(said)) return "contacted";
  return dealLeaf(said, "True", [])[0] ?? dealLeaf(said, "WithinLast", [])[0] ?? null;
};

type Tag = "customer" | "won" | "not_won" | "lost" | "open" | "closed" | "recent_close" | "never" | "contacted" | "fit" | "identity";
interface Leaf { tags: Tag[]; mapped: boolean }
const NOTHING: Leaf = { tags: [], mapped: false };

const CONTACTED = /\blast (?:contact(?:ed)?|touch(?:ed)?|outreach|emailed|email sent|called|reached|sequenced|activity)\b/;
export const IDENTITY = /^(?:id|record id|domain|company domain|website|org name|company name|name|full name|first name|last name|email|work email|linkedin(?: url)?|normalized (?:domain|email))$/;
const POSITIVE = new Set(["Equal", "Contain", "ContainAny", "StartsWith", "EndsWith", "True"]);

/** Several values in one condition. Clay's help describes that for ContainAny alone, so what any other operator does with it isn't known. */
const listed = (n: Node): boolean => Array.isArray(n.values ?? n.value) && n.operator !== "ContainAny";
const valuesOf = (n: Node): string[] => (Array.isArray(n.values) ? n.values : Array.isArray(n.value) ? n.value : n.value === undefined ? [] : [n.value]).map((v) => String(v).toLowerCase());
const every = (xs: string[], re: RegExp) => xs.length > 0 && xs.every((x) => re.test(x));

/** The words a yes is written in, on a field that is itself the question ("Active Customer", "Do Not Contact"). */
const YES = /^(?:true|yes|y|1|active|current|live|customer|paying)$/;
const NOT_NOW = /\b(?:former|ex|past|previous|churn\w*|lost|inactive|cancel\w*|prospect\w*|potential|future|target|ideal|lead|competitor\w*|non|not|never|no)\b/;

/** What a value of a lifecycle stage or an account status says: a customer now, one in other words, or nobody gw can tell. */
export function stageSays(value: string): "yes" | "likely" | null {
  const said = spaced(value);
  if (NOT_NOW.test(said) || !new RegExp(`\\b(?:${CUSTOMER})\\b`).test(said)) return null;
  return /^customers?$/.test(said.replace(FILLER, " ").replace(/\s+/g, " ").trim()) ? "yes" : "likely";
}
/** What a value says in a field that is itself the question ("Customer Status": "Active"). */
export const customerValue = (field: string, value: string): "yes" | "likely" | null => stageSays(value) ?? (plainCustomer(spaced(field)) && YES.test(spaced(value)) ? "yes" : null);
/** A field that says how far a company has come: "Lifecycle Stage", "Account Status". */
export const stageField = (name: string): boolean => {
  const said = spaced(name);
  return conceptAliases("lifecycle_stage").some((a) => holds(said, a)) || STAGE.test(said);
};
const STAGE = /\b(?:account|company|customer|client|relationship|record) (?:type|status|stage)\b/;

/** A yes/no field's no, and the few other ways to write one. */
export const PLAIN_NO = /^(?:no|n|false|0)$/i;
const DENIES = new Set(["False", "Empty", "NotEqual", "NotContain", "NotWithinLast"]);
/** Whether a condition asks for what a field says, not for what it doesn't. */
export const picks = (n: Node): boolean => !DENIES.has(String(n.operator)) && !(n.operator === "Equal" && every(valuesOf(n), PLAIN_NO));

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
  if (concept === "do_not_contact" || (concept === null && optOutField(names.name(owner, id) ?? id))) return picks(n) ? { tags: ["never"], mapped } : NOTHING;
  if (is("lifecycle_stage") || (concept === null && STAGE.test(name) && !plainCustomer(name))) return said && every(values, new RegExp(`\\b(?:${CUSTOMER})\\b`)) ? { tags: ["customer"], mapped } : NOTHING;
  if (concept === "customer" || (concept === null && plainCustomer(name))) {
    return said && (op === "True" || every(values, YES) || every(values, new RegExp(`\\b(?:${CUSTOMER})\\b`))) ? { tags: ["customer"], mapped } : NOTHING;
  }
  if (is("icp_score") || is("tier") || (concept === null && /\bicp\b/.test(name))) return said || ["GreaterThan", "GreaterThanOrEqual"].includes(op) ? { tags: ["fit"], mapped } : NOTHING;
  if (concept === null && CONTACTED.test(name)) return op === "WithinLast" ? { tags: ["contacted"], mapped } : NOTHING;
  if (IDENTITY.test(name) && ["Equal", "Contain", "ContainAny"].includes(op) && values.length) return { tags: ["identity"], mapped: false };
  return NOTHING;
}

/** Live Clay counts a stored "no" and a blank as one, whichever way a yes/no field is asked, so nothing may claim that a "no" is recorded. */
const NOT_YES = "is no, or not filled in";
const YES_NO = /^(?:boolean|checkbox)$/i;
/** What a condition on a yes/no field asks: its yes, or everybody else. Null for one that Clay's answer isn't known of. */
const yesNoOf = (n: Node, op: string): string | null =>
  op === "True" || op === "NotEmpty" || (op === "Equal" && n.value === true) || (op === "NotEqual" && n.value === null) ? "is true" : op === "False" || op === "Empty" || (op === "NotEqual" && n.value === true) || (op === "Equal" && (n.value === false || n.value === null)) ? NOT_YES : null;

const OPS: Record<string, string> = {
  Equal: "is", NotEqual: "isn't", Contain: "contains", ContainAny: "contains any of", NotContain: "doesn't contain", StartsWith: "starts with", EndsWith: "ends with",
  Empty: "is empty", NotEmpty: "isn't empty", GreaterThan: "is over", LessThan: "is under", GreaterThanOrEqual: "is at least", LessThanOrEqual: "is at most",
  True: "is true", False: NOT_YES, Before: "is before", After: "is after", WithinLast: "is in the last", NotWithinLast: "isn't in the last", WithinNext: "is in the next", NotWithinNext: "isn't in the next",
};

const DEAL = "a deal's ";
/** How the words for a list of records somebody named one by one start. */
export const PICKED = "a list of ";
/** Whom a cut holds, behind its size or its name. */
export const whose = (says: string): string => (says.startsWith(PICKED) ? says : `where ${says}`);

/** What a changed filter was, behind "its filter changed". Two that read the same differ in what their words leave out, so those would say nothing. */
export const wasSaid = (was: string | undefined, is: string | undefined): string => (was !== is ? `: it was ${was ?? "unreadable"}` : is?.startsWith(PICKED) ? ", and names other records than it did" : ", though not in how it reads here");

/** A condition as a person would say it. One it has no words for is shown as Clay stores it, so nothing is hidden. */
export function inWords(n: Node, entity: string, names: FieldNames): string {
  if (isSaved(n)) return n.says;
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
  const named = names.name(owner, id);
  // In quotes it can't close: a field's name is the client's words, never gw's.
  const name = named === null ? (id === "activity_timestamp" ? "date" : id) : `"${oneLine(named).replace(/["`]/g, "'")}"`;
  const said = Object.hasOwn(OPS, op) ? OPS[op] : null;
  if (!said || !id || (n.type !== undefined && n.type !== "BinOp")) return canonical(n);
  const plain = YES_NO.test(names.type?.(owner, id) ?? "") ? yesNoOf(n, op) : null;
  if (plain) return `${deal ? DEAL : ""}${name} ${plain}`;
  const hidden = keptSays(n.values ?? n.value);
  if (hidden) return `${deal ? DEAL : ""}${name} ${n.timeUnit === undefined ? `${said} ${hidden}` : `${said} number of ${String(n.timeUnit).replace(/s$/, "")}s kept on this machine`}`;
  const window = n.timeUnit === undefined ? "" : ` ${String(n.timeUnit).replace(/s$/, "")}${Number(n.value) === 1 ? "" : "s"}`;
  const raw = n.values ?? n.value;
  if (raw === null && (op === "Equal" || op === "NotEqual")) return `${deal ? DEAL : ""}${name} ${op === "Equal" ? "is" : "isn't"} empty`;
  if (listed(n)) return `${deal ? DEAL : ""}${name} is compared (${op}) with a list, ${(raw as unknown[]).map((v) => JSON.stringify(v)).join(", ")}, which Clay's help describes only for ContainAny`;
  const value = raw === undefined || op === "True" || op === "False" ? "" : ` ${Array.isArray(raw) ? raw.map((v) => JSON.stringify(v)).join(", ") : typeof raw === "string" && !window ? JSON.stringify(raw) : String(raw)}${window}`;
  return `${deal ? DEAL : ""}${name} ${said}${value}`;
}

/** What a filter is for: one role, or none when it says nothing gw knows, or says two things at once. */
export function readFilter(filter: unknown, entity: string, names: FieldNames): Reading {
  const [saved, another] = conjuncts(filter);
  if (isSaved(saved) && !another) return { ...saved.reading, says: saved.says } as Reading;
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

/** Every condition of a filter on a field, however deep, with the field it asks about. */
export function asksOf(filter: unknown, entity: string, names: FieldNames): Array<{ node: Node; owner: string; id: string; name: string }> {
  if (!isNode(filter)) return [];
  const inside = [filter.items, filter.condition].flat().flatMap((x) => asksOf(x, entity, names));
  const at = path(filter);
  const owner = at[0] === "contact_entity_field_values" ? "people" : at[0] === "account_entity_field_values" ? "companies" : at[0] === "opportunity" ? "deals" : entity;
  const id = at.at(-1);
  return isGroup(filter) || id === undefined ? inside : [{ node: filter, owner, id, name: names.name(owner, id) ?? id }, ...inside];
}
const ISNT = /^(?:Not(?!Empty$)|DoesNot|Empty$|False$)/;
/** The first company field that a filter on people asks what it isn't, or whether it is empty. Clay holds somebody with no company in none of these, and not in "isn't empty" either. */
export const isntOnCompany = (filter: unknown): Node | undefined =>
  asksOf(filter, "people", { name: () => null, concept: () => null }).find(({ node, owner }) => owner === "companies" && (node.operator === "NotEqual" ? node.value !== null : ISNT.test(String(node.operator)) || (node.operator === "Equal" && node.value === null)))?.node;
const FIELD_ROOTS = new Set(["contact_entity_field_values", "account_entity_field_values", "opportunity"]);
/** The fields a filter asks about, by `<whose>.<id>`, with what each is called. */
export const usesOf = (filter: unknown, entity: string, names: FieldNames): Record<string, string> =>
  Object.assign({}, ...savedIn(filter).map((x) => x.uses), Object.fromEntries(asksOf(filter, entity, names).filter((x) => FIELD_ROOTS.has(path(x.node)[0] ?? "")).map((x) => [`${x.owner}.${x.id}`, oneLine(x.name)])));
export const saidIn = (n: Node): string[] => [n.values ?? n.value].flat().flatMap((v) => (v === undefined || v === null ? [] : [String(v)]));

const DAYS: Record<string, number> = { day: 1, week: 7, month: 30, quarter: 91, year: 365 };

/** The longest window a filter looks back, in days, or null when it has none. */
export function windowDays(filter: unknown): number | null {
  const found = conjuncts(filter).flatMap((n) => {
    if (isNode(n.condition)) return [windowDays(n.condition)];
    return n.operator === "WithinLast" ? [Number(n.value) * (DAYS[String(n.timeUnit ?? "day").replace(/s$/, "")] ?? Number.NaN)] : [];
  }).filter((d): d is number => d !== null && Number.isFinite(d));
  return found.length ? Math.max(...found) : null;
}

const MOVES = /^(?:Not)?Within(?:Last|Next)$/;
/** A list over a window that moves holds other people every day by itself. */
export const moving = (filter: unknown): boolean => (isSaved(filter) ? filter.moving : isNode(filter) && (MOVES.test(String(filter.operator)) || [filter.items, filter.condition].flat().some(moving)));
/**
 * The same filter without the dates that move (`without`), and with any date in their place (`dated`). Who ages out of the
 * window is still held by both, so a fall in either is somebody's doing. Null when a date stands inside another condition.
 */
export function undated(filter: unknown): { without: unknown; dated: unknown } | null {
  let inside = savedIn(filter).some((x) => x.moving);
  const turned = (x: unknown, drop: boolean): unknown => {
    if (!isNode(x)) return x;
    if (MOVES.test(String(x.operator))) {
      const { value: _value, values: _values, timeUnit: _unit, ...rest } = x;
      return drop ? undefined : { ...rest, operator: "NotEmpty" };
    }
    if (isNode(x.condition) && moving(x.condition)) inside = true;
    if (!isGroup(x)) return x;
    // A date that is all a list asks for has nothing to be left without.
    const either = mode(x) === "or";
    const items = (x.items as unknown[]).map((i) => turned(i, drop) ?? (either ? turned(i, false) : undefined)).filter((i) => i !== undefined);
    return items.length ? { ...x, items } : undefined;
  };
  const dated = turned(filter, false);
  const without = turned(filter, true) ?? dated;
  return inside ? null : { without, dated };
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
