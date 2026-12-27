import { EXPANSION, NEW_BUSINESS } from "./twin-record-types.ts";

export type EntityType = "people" | "companies";
type Value = string | number | boolean | null;
export interface TwinRecord {
  id: number;
  fields: Record<string, Value>;
}

/** The records of the twin's small workspace. Counts and id pages are computed over these, so they follow the filter. */
const SMALL_RECORDS: Record<EntityType, TwinRecord[]> = {
  companies: [
    { id: 101, fields: { org_name: "Northwind", domain: "northwind.example", industry: "Financial Services", country: "United States", employees: 180, origin_source_id: "2888755680" } },
    { id: 102, fields: { org_name: "Globex", domain: "globex.example", industry: "Software Development", country: "Canada", employees: 420, origin_source_id: "2888755680" } },
    { id: 103, fields: { org_name: "Initech", domain: "initech.example", industry: "Financial Services", country: "United States", employees: 65, origin_source_id: "2888755680" } },
  ],
  people: [
    { id: 101, fields: { first_name: "Ada", last_name: "Park", email: "ada@northwind.example", job_title: "VP Finance", company_domain: "northwind.example", country: "United States" } },
    { id: 102, fields: { first_name: "Ravi", last_name: "Moss", email: "ravi@globex.example", job_title: "Controller", company_domain: "globex.example", country: "Canada" } },
    { id: 103, fields: { first_name: "Mia", last_name: "Chen", email: null, job_title: "Director of Operations", company_domain: "initech.example", country: "United States" } },
  ],
};

export type DealType = "text" | "number" | "boolean" | "date";
export interface DealField { id: string; name: string; dataType: DealType }
/**
 * The deal fields of the twin's small workspace. `amount` and `is_won` are in Clay's own help (`audiences records search`),
 * `is_closed` in the mechanics reference (1.3b); the others are what the twin has always listed.
 */
const SMALL_DEAL_FIELDS: DealField[] = [
  { id: "stage", name: "Stage", dataType: "text" },
  { id: "opportunity_type", name: "Opportunity Type", dataType: "text" },
  { id: "owner_id", name: "Owner ID", dataType: "text" },
  { id: "close_date", name: "Close Date", dataType: "date" },
  { id: "amount", name: "Amount", dataType: "number" },
  { id: "is_closed", name: "Is Closed", dataType: "boolean" },
  { id: "is_won", name: "Is Won", dataType: "boolean" },
];

/** The Salesforce User Id of the rep who owns the won deals: twin-crm.ts looks their name, email and status up by it. */
export const OWNER_ID = "005SIM000000001AAA";

export interface Deal extends TwinRecord {
  /** Null for a deal the CRM holds on no account. */
  companyId: number | null;
}

const DAY = 24 * 3600_000;
/** Midnight UTC, which is what the DSL's today() is (`audiences records search-ids --help`). */
const midnight = (now: number) => Math.floor(now / DAY) * DAY;

/**
 * The CRM deals of the twin's small workspace. Close dates count back from today, so a "won in the last 45 days" cut holds
 * the same companies whenever a play runs. Northwind holds a won new-business deal and a rejected expansion one, so
 * conditions met only by two different deals match no company; Initech holds no deal at all. None is open: the stage,
 * type and owner counts the twin reports (and recordings quote) leave no room for a fourth deal.
 */
function smallDeals(now: number): Deal[] {
  const ago = (days: number) => new Date(midnight(now) - days * DAY).toISOString().slice(0, 10);
  return [
    { id: 301, companyId: 101, fields: { stage: "Closed Won", opportunity_type: NEW_BUSINESS, owner_id: OWNER_ID, close_date: ago(26), amount: 48000, is_closed: true, is_won: true } },
    { id: 302, companyId: 102, fields: { stage: "Closed Won", opportunity_type: NEW_BUSINESS, owner_id: OWNER_ID, close_date: ago(26), amount: 12000, is_closed: true, is_won: true } },
    { id: 303, companyId: 101, fields: { stage: "Rejected", opportunity_type: EXPANSION, owner_id: null, close_date: ago(25), amount: 9000, is_closed: true, is_won: false } },
  ];
}

export interface Call { id: number; companyId: number; activity_type: "call"; activity_timestamp: string; summary: string }
/** A signal event stored on a company, of a type the DSL is documented with. */
export interface SignalEvent { companyId: number; type: "news" | "job_post" | "new_hire"; activity_time: string; topics: string }

/**
 * The Gong calls the recorded activities summary counts (audiences_activities_summary.json: 4 calls on 2 companies, on
 * 25 and 26 November 2026). What was said is the twin's own, for `audiences records search-calls`; no other kind of activity
 * and no signal event is stored.
 */
const SMALL_CALLS: Call[] = [
  { id: 401, companyId: 101, activity_type: "call", activity_timestamp: "2026-11-25", summary: "Simulated call: raised pricing objections and asked for a discount on an annual contract" },
  { id: 402, companyId: 101, activity_type: "call", activity_timestamp: "2026-11-26", summary: "Simulated call: asked about SOC 2 and the security review" },
  { id: 403, companyId: 102, activity_type: "call", activity_timestamp: "2026-11-25", summary: "Simulated call: evaluating a competitor and compared pricing" },
  { id: 404, companyId: 102, activity_type: "call", activity_timestamp: "2026-11-26", summary: "Simulated call: agreed an onboarding timeline with the operations team" },
];

/** What a workspace holds. The twin answers every read from the one it entered. */
export interface TwinWorld {
  records: Record<EntityType, TwinRecord[]>;
  /** The records before any run saved on them, where one has (twin-saved-records.ts). */
  started?: Record<EntityType, TwinRecord[]>;
  dealFields: DealField[];
  deals: (now: number) => Deal[];
  calls: Call[];
  signals: SignalEvent[];
  /**
   * Refuse a condition whose answer turns on whether Clay counts a blank as different, where that isn't known (`matching`).
   * Known from live Clay (CLI 1.39.0, ORCHID-798): on a text field a query's `!=`, `not_in (…)`, `not (… in (…))` and
   * `not … in (…)` all count the blank ones, and on a yes/no field a stored no and a blank are one. Everything else (a
   * dropdown, a number, `contains`, a saved filter's NotEqual) isn't checked. ASSUMED there in the small workspace, whose
   * recordings were made so: a blank meets the negative condition. Conditions on deals, and NotWithinLast and
   * NotWithinNext, are refused in every workspace.
   */
  strictBlanks?: true;
  /** The simulated CRM's tables, where the workspace has its own (twin-crm.ts holds the small one's). */
  crm?: Record<string, () => Record<string, Value>[]>;
  /** More companies of a person, by the person's ID, besides the one with their domain. */
  alsoAt?: Record<number, readonly number[]>;
}
export const SMALL: TwinWorld = { records: SMALL_RECORDS, dealFields: SMALL_DEAL_FIELDS, deals: smallDeals, calls: SMALL_CALLS, signals: [] };
let world = SMALL;

/** The records and deal fields of the workspace in use: bindings that follow `enterWorld`, the small workspace outside a call. */
export let RECORDS = SMALL.records;
export let DEAL_FIELDS = SMALL.dealFields;
/** What the CRM and the company directory know: a save on an Audiences record reaches neither. */
export const startedRecords = () => world.started ?? world.records;
export const deals = (now = Date.now()): Deal[] => world.deals(now);
export const crmTables = (): TwinWorld["crm"] => world.crm;

/** Answers from another workspace until the function it returns is called. Twin calls are synchronous, so none sees another's. */
export function enterWorld(next: TwinWorld = SMALL): () => void {
  const previous = world;
  const use = (w: TwinWorld) => {
    world = w;
    RECORDS = w.records;
    DEAL_FIELDS = w.dealFields;
    DEAL_SCOPE = dealScope(w.dealFields);
  };
  use(next);
  return () => use(previous);
}

const STOP_WORDS = new Set("a about an and any are ask asked asking at by call calls did do for from had has have in is it of on or our said that the their they this to was we were what which who with".split(" "));
const words = (text: string) => new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP_WORDS.has(w)).map((w) => (w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, "") : w)));

/** Companies whose calls share words with the question, best match first. Clay ranks by meaning; the twin can only compare words. */
export function searchCalls(query: string): number[] {
  const wanted = words(query);
  const best = new Map<number, number>();
  for (const call of world.calls) {
    const score = [...words(call.summary.replace("Simulated call:", ""))].filter((w) => wanted.has(w)).length;
    if (score) best.set(call.companyId, Math.max(best.get(call.companyId) ?? 0, score));
  }
  return [...best].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([id]) => id);
}

/** The query or filter is malformed: live Clay answers validation_error. */
export class InvalidScope extends Error {}
/** The query or filter is beyond what the twin models: exit 80, never a guess. The message completes "Simulated Clay does not model …". */
export class UnmodelledScope extends Error {}

/** Null where a blank leaves the answer open, which only happens while `openBlanks` is set. */
type Test = (r: TwinRecord) => boolean | null;
type Token = { kind: "string" | "number" | "op" | "word"; text: string; at: number };

/** A workspace's own field definitions of an entity, by id, with their data type (`audiences fields list`). */
export type FieldTypes = ReadonlyMap<string, string>;
const NO_FIELDS: FieldTypes = new Map();

/** Clay-managed fields every record has (`audiences fields list --help`), of which the twin's records hold no value. */
const SYSTEM_FIELDS = new Set(["created_at", "updated_at", "origin_source_id", "origin_source_type", "sources", "workflows", "external_source_sync_status_v3", "normalized_email", "normalized_domain"]);

/** `account` is the scope of the linked company's fields, where a record has one. */
type Scope = { label: EntityType | "opportunities" | "activities" | "signals"; types: FieldTypes; account?: Scope };
/** Gives the fields the workspace defines on an entity. */
export type FieldsOf = (entity: EntityType) => FieldTypes;
/** The conditions Clay's help shows inside `activities.exists(…)` and `signals.<type>.exists(…)`; others are not recorded. */
const ACTIVITY_SCOPE: Scope = { label: "activities", types: new Map([["activity_type", "text"], ["activity_timestamp", "date"]]) };
const SIGNAL_SCOPE: Scope = { label: "signals", types: new Map([["activity_time", "date"], ["topics", "text"]]) };
/** The signal types the DSL is documented with (mechanics reference, 1.3b). */
const SIGNAL_EXISTS = /^signals\.(news|job_post|new_hire)\.exists$/i;
const dealScope = (fields: DealField[]): Scope => ({ label: "opportunities", types: new Map(fields.map((f) => [f.id, f.dataType])) });
let DEAL_SCOPE = dealScope(SMALL.dealFields);

/** The fields an entity's search may name: those its records hold, and those the workspace defines; for people, their company's too. */
function scopeOf(entity: EntityType, fieldsOf: FieldsOf): Scope {
  const held = RECORDS[entity].flatMap((r) => Object.entries(r.fields));
  const types: FieldTypes = new Map([...held.map(([k, v]) => [k, typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "text"] as const), ...fieldsOf(entity)]);
  return entity === "people" ? { label: entity, types, account: scopeOf("companies", fieldsOf) } : { label: entity, types };
}

/**
 * A linked company's field in the DSL, on people and on opportunities. ASSUMED: Clay's help and the mechanics reference
 * show no such query; the spelling is the one a real plan used (`account.audf_customer`). Any other prefix stays unmodelled.
 */
const ACCOUNT_FIELD = /^account\.(\w+)$/;

const NO_COMPANY: TwinRecord = { id: 0, fields: {} };
/** The companies a person is linked to: by its domain, and `alsoAt`. ASSUMED: where two companies share a domain, a person belongs to the older record. */
export function companiesOf(person: TwinRecord): TwinRecord[] {
  const own = RECORDS.companies.find((c) => c.fields.domain !== null && c.fields.domain === person.fields.company_domain);
  return [...(own ? [own] : []), ...(world.alsoAt?.[person.id] ?? []).flatMap((id) => RECORDS.companies.filter((c) => c.id === id))];
}
/** A record with the one company its conditions are judged on: null for a person who has none. */
type Linked = TwinRecord & { company?: TwinRecord | null };
/**
 * A test of a record's company holds when any of its companies meets it, and what an And group asks holds of one and the same
 * company. A person without a company meets no such condition, Empty included. All three were seen in people filters on real
 * Clay on 2026-12-27. ASSUMED: the query language does the same, and a deal without a company reads its fields as blank.
 */
const onOneCompany = (test: Test): Test => (r) => {
  if ("company" in r) return test(r);
  const { companyId } = r as Partial<Deal>;
  const all = companyId === undefined ? companiesOf(r) : [RECORDS.companies.find((c) => c.id === companyId) ?? NO_COMPANY];
  return settle((all.length ? all : [null]).map((company) => () => test({ ...r, company } as Linked)), r, true);
};
const ofAnyCompany = (test: (r: TwinRecord & { company: TwinRecord }) => boolean | null): Test => onOneCompany((r) => { const { company } = r as Linked; return company ? test({ ...r, company }) : false; });

/** Refuses a field the workspace doesn't have, by name: a search on one is an error, never a count of 0 or of everything. */
function assertField(scope: Scope, id: string): void {
  if (scope.types.has(id) || (id === "id" && (scope.label === "people" || scope.label === "companies"))) return;
  if (scope.label === "activities" || scope.label === "signals") throw new UnmodelledScope(`"${id}" on ${scope.label} (it answers ${[...scope.types.keys()].join(" and ")})`);
  if (id === "id" || SYSTEM_FIELDS.has(id)) throw new UnmodelledScope(`the system field "${id}" on ${scope.label}, of which its records hold no value. They hold ${[...scope.types.keys()].join(", ")}`);
  throw new InvalidScope(`unknown field "${id}" on ${scope.label}. This workspace's ${scope.label} fields: ${[...scope.types.keys()].join(", ")}`);
}

/** While set, comparing a blank answers null and `not` keeps it so, as SQL does; the fields that were blank are noted. */
let openBlanks: Map<string, "deal" | "record"> | null = null;
/** `test`, except that a blank in `field` leaves it open: in every workspace (`always`, and on deals), or in one with strictBlanks. */
const unlessBlank = (field: string, get: (r: TwinRecord) => Value, test: Test, { always = false, of = "record" as "deal" | "record" } = {}): Test => (r) => {
  if (!openBlanks || !(always || of === "deal" || world.strictBlanks) || !blank(get(r))) return test(r);
  openBlanks.set(field, of);
  return null;
};

/** An and (`by` false) or an or (`by` true): the first part to answer `by` settles it, and else one left open leaves it open. */
function settle(parts: readonly Test[], r: TwinRecord, by: boolean): boolean | null {
  let open = false;
  for (const p of parts) {
    const v = p(r);
    if (v === by) return by;
    open ||= v === null;
  }
  return open ? null : !by;
}

/**
 * The records a condition matches. Where it is not known whether Clay counts a blank as different from a value
 * (`unlessBlank`), this answers both ways, and refuses where they differ.
 */
function matching(records: readonly TwinRecord[], test: Test, subject: string): number[] {
  const ids = records.filter((r) => test(r)).map((r) => r.id);
  const counted = new Set(ids);
  const fields = new Map<string, "deal" | "record">();
  let open = 0;
  try {
    for (const r of records) {
      openBlanks = new Map();
      if ((test(r) ?? false) === counted.has(r.id)) continue;
      open++;
      for (const [f, of] of openBlanks) fields.set(f, of);
    }
  } finally {
    openBlanks = null;
  }
  if (!open) return ids;
  const [[field, of]] = [...fields] as [[string, "deal" | "record"]];
  const inFilter = of === "deal"
    ? `put NotEmpty beside the condition in its And group to leave them out. To keep them, put Empty beside it in an Or group. If that And group has other deal conditions, make it an Or of two And groups instead: those conditions with ${field} Empty, and those conditions with this one`
    : "put NotEmpty beside the condition in its And group to leave them out, or Empty beside it in an Or group to keep them";
  throw new UnmodelledScope(`a negative condition on a blank value: ${[...fields.keys()].map((f) => `"${f}"`).join(" and ")} ${fields.size > 1 ? "are" : "is"} blank on some records, which changes the answer for ${open} ${subject}, and whether Clay counts a blank as different there is not recorded. Say which you want${fields.size > 1 ? ", for each" : ""}. In a query, (${field} is_null or …) keeps the blanks and (${field} is_not_null and …) leaves them out${of === "deal" && subject !== "deals" ? ", inside the same exists(…)" : ""}.${subject === "deals" ? "" : ` In a filter, ${inFilter}`}`);
}

const JS_TYPES: Record<string, string> = { text: "string", url: "string", email: "string", number: "number", boolean: "boolean" };
/** How to write the comparison with a value of the wrong type so that it is answered. */
function instead(field: string, type: string, value: unknown): string {
  if (Array.isArray(value)) return `Write ${field} in (…), or in a filter use one condition per value: in an Or group, or in an And group for a negative one`;
  const ago = Math.floor((Date.now() - Date.parse(String(value))) / DAY);
  if (type === "date") return `Write ${field} >= today() - interval ${ago > 0 ? ago : 30} day, or in a filter use WithinLast, WithinNext, Before or After`;
  if (value === null) return `Write ${field} is_null, or in a filter use Empty`;
  if (type === "boolean") return `Write ${field} = true or ${field} = false${typeof value === "string" ? ", without quotes" : ""}, or in a filter use True or False`;
  if (type === "number") return typeof value === "string" && value.trim() !== "" && !Number.isNaN(Number(value)) ? `Drop the quotes: ${Number(value)}` : "Give it a number, without quotes";
  return `Put it in quotes: "${String(value)}"`;
}
/** Refuses comparing a field with a value of another type, which would quietly match nothing. What Clay does with one is not recorded. */
function assertComparable(field: string, type: string | undefined, values: readonly unknown[]): void {
  const odd = values.find((v) => v !== null && v !== undefined && type !== undefined && (type === "date" || (JS_TYPES[type] !== undefined && typeof v !== JS_TYPES[type])));
  if (odd !== undefined) throw new UnmodelledScope(`comparing the ${type} field "${field}" with ${JSON.stringify(odd)}. ${instead(field, type!, odd)}`);
}

/** A stored date as epoch ms; null for a blank. */
const instant = (v: Value): number | null => (blank(v) ? null : Date.parse(String(v)));
const lower = (v: unknown) => String(v ?? "").toLowerCase();
const blank = (v: Value) => v === null || v === "";
/** A yes/no field as every search of Clay's reads it: a stored false and a blank are the same answer (seen in live Clay, ORCHID-798). */
const isOn = (v: Value) => v === true;

/** The operators a deal condition can use. The DSL and the saved-filter AST both compile to these, so a pair can't disagree. */
type DealOp = "eq" | "ne" | "lt" | "le" | "gt" | "ge" | "contains" | "not_contains" | "starts_with" | "ends_with" | "in" | "not_in" | "empty" | "not_empty" | "within" | "not_within";
const DEAL_OPS: Record<DealType, DealOp[]> = {
  text: ["eq", "ne", "contains", "not_contains", "starts_with", "ends_with", "in", "not_in", "empty", "not_empty"],
  number: ["eq", "ne", "lt", "le", "gt", "ge", "in", "not_in", "empty", "not_empty"],
  boolean: ["eq", "ne", "empty", "not_empty"],
  date: ["lt", "le", "gt", "ge", "within", "not_within", "empty", "not_empty"],
};
/** The operators that hold for a value which fails a condition, so a blank may or may not meet them. */
const NEGATIVE = new Set<DealOp>(["ne", "not_contains", "not_within", "not_in"]);

/** One condition on a deal field. `wanted` is a value of the field's type (dates as epoch ms), a list for `in`, a [from, to] pair for `within`. `spellings` names the operators as the caller writes them. */
function dealTest(id: string, op: DealOp, wanted: unknown, spelled: string, spellings: Record<string, DealOp>): Test {
  assertField(DEAL_SCOPE, id);
  const type = DEAL_SCOPE.types.get(id) as DealType;
  if (!DEAL_OPS[type].includes(op)) throw new UnmodelledScope(`${spelled} on the ${type} deal field "${id}". It takes ${Object.keys(spellings).filter((s) => DEAL_OPS[type].includes(spellings[s]!)).join(", ")}`);
  const jsType = type === "text" ? "string" : type === "date" ? "number" : type;
  const values = op === "empty" || op === "not_empty" ? [] : Array.isArray(wanted) ? wanted : [wanted];
  const odd = values.find((v) => typeof v !== jsType);
  if (odd !== undefined) throw new UnmodelledScope(`comparing the ${type} deal field "${id}" with ${JSON.stringify(odd)}. ${instead(id, type, odd)}`);
  const get = (r: TwinRecord): Value => {
    const v = r.fields[id] ?? null;
    return type === "date" && v !== null ? Date.parse(String(v)) : type === "boolean" ? isOn(v) : v;
  };
  if (op === "empty") return (r) => (type === "boolean" ? !isOn(get(r)) : blank(get(r)));
  if (op === "not_empty") return (r) => (type === "boolean" ? isOn(get(r)) : !blank(get(r)));
  const holds = (v: Exclude<Value, null>): boolean => {
    switch (op) {
      case "eq": return v === wanted;
      case "ne": return v !== wanted;
      case "lt": return Number(v) < Number(wanted);
      case "le": return Number(v) <= Number(wanted);
      case "gt": return Number(v) > Number(wanted);
      case "ge": return Number(v) >= Number(wanted);
      case "contains": return values.some((w) => lower(v).includes(lower(w)));
      case "not_contains": return !lower(v).includes(lower(wanted));
      case "starts_with": return lower(v).startsWith(lower(wanted));
      case "ends_with": return lower(v).endsWith(lower(wanted));
      case "in": return values.includes(v);
      case "not_in": return !values.includes(v);
      case "within": return Number(v) >= values[0] && Number(v) <= values[1];
      case "not_within": return !(Number(v) >= values[0] && Number(v) <= values[1]);
    }
  };
  const test: Test = (r) => {
    const v = get(r);
    return blank(v) ? NEGATIVE.has(op) : holds(v!);
  };
  return spellings === DSL_DEAL_OPS && BLANK_IS_ANOTHER.has(spelled) && type === "text" ? test : unlessBlank(id, get, test, { of: "deal" });
}

/**
 * A company matches when one of its deals passes the test: every condition of one `exists(…)`, or of one And group, on the
 * same deal. A deal left open is not one that exists, as in SQL.
 */
function companyHasDeal(test: Test): Test {
  type Answer = { has: Set<number>; open: Map<number, string[]> };
  const read = (): Answer => {
    const answer: Answer = { has: new Set(), open: new Map() };
    const outer = openBlanks;
    for (const d of deals()) {
      if (d.companyId === null) continue;
      if (outer) openBlanks = new Map();
      const v = test(d);
      if (v) answer.has.add(d.companyId);
      else if (v === null) answer.open.set(d.companyId, [...(answer.open.get(d.companyId) ?? []), ...openBlanks!.keys()]);
    }
    openBlanks = outer;
    return answer;
  };
  // Read once each way, not once per company.
  let counted: Answer | undefined;
  let asked: Answer | undefined;
  return (company) => {
    const { has, open } = openBlanks ? (asked ??= read()) : (counted ??= read());
    if (has.has(company.id)) return true;
    for (const f of open.get(company.id) ?? []) openBlanks?.set(f, "deal");
    return false;
  };
}

const activities = () => world.calls.map((c) => ({ id: c.id, companyId: c.companyId, fields: { activity_type: c.activity_type, activity_timestamp: c.activity_timestamp } as TwinRecord["fields"] }));

/**
 * The comparisons of a text field that live Clay was seen to answer for a blank one: it equals nothing, so it meets the
 * negative ones. ASSUMED: `not field = "x"` counts as `field != "x"` does.
 */
const BLANK_IS_ANOTHER = new Set(["=", "!=", "<>", "in", "not_in"]);
const KEYWORDS = new Set(["and", "or", "not", "in", "not_in", "is_null", "is_not_null", "contains", "starts_with", "ends_with", "true", "false", "null"]);
const TOKEN = /\s*(?:("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(-?\d+(?:\.\d+)?)|(<=|>=|<>|!=|=|<|>|\(|\)|,|-|\+)|([A-Za-z_][\w.]*))/y;

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let pos = 0;
  while (!/^\s*$/.test(text.slice(pos))) {
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(text);
    if (!m) throw new InvalidScope(`unexpected text near "${text.slice(pos).trim().slice(0, 20)}"`);
    pos = TOKEN.lastIndex;
    const at = pos - m[0].trimStart().length;
    if (m[1] !== undefined) out.push({ kind: "string", text: m[1].slice(1, -1), at });
    else if (m[2] !== undefined) out.push({ kind: "number", text: m[2], at });
    else if (m[3] !== undefined) out.push({ kind: "op", text: m[3], at });
    else out.push({ kind: "word", text: m[4]!, at });
  }
  return out;
}

type Operand = { field: string; ofAccount?: boolean } | { value: Value } | { date: number };
const DSL_DEAL_OPS: Record<string, DealOp> = { "=": "eq", "!=": "ne", "<>": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge", contains: "contains", starts_with: "starts_with", ends_with: "ends_with", in: "in", not_in: "not_in", is_null: "empty", is_not_null: "not_empty" };

/** What live Clay answers to `field not in (…)`: exit 2, validation_error, with these words. `query` is the whole of it. */
const PARSE_ERROR = "Search DSL parse error: ";
export const isParseError = (e: InvalidScope): boolean => e.message.startsWith(PARSE_ERROR);
function gotNot(query: string, at: number): InvalidScope {
  const before = query.slice(0, at).split("\n");
  return new InvalidScope(`${PARSE_ERROR}Expected comparison operator but got NOT (at line ${before.length}, col ${before.at(-1)!.length + 1})`);
}

/** The predicate after `where`, which starts at `from` in the query, evaluated over one record. Supports comparisons, in, null tests, contains, a company's `opportunities.exists(…)`, and/or/not. */
function compileWhere(query: string, from: number, text: string, root: Scope): Test {
  const tokens = tokenize(text);
  let at = 0;
  let scope = root;
  const peek = () => tokens[at];
  const word = (w: string) => peek()?.kind === "word" && peek()!.text.toLowerCase() === w;

  /** `today()` or `today() - interval N day`, the date expressions the recorded help shows, as epoch ms. */
  const dateExpression = (): Operand => {
    const next = () => tokens[at++]?.text.toLowerCase();
    if (next() !== "(" || next() !== ")") throw new InvalidScope("today() takes no argument");
    const anchor = midnight(Date.now());
    const sign = peek()?.text;
    if (sign !== "-" && sign !== "+") return { date: anchor };
    if (sign === "+") throw new UnmodelledScope("today() + interval. Only today() - interval N day is recorded: compare with today() for what is still to come");
    at++;
    if (next() !== "interval") throw new InvalidScope("today() - needs an interval, as in today() - interval 45 day");
    const count = next();
    if (!count || !/^\d+$/.test(count) || Number(count) < 1) throw new InvalidScope("an interval needs a positive whole number");
    const unit = next();
    if (!unit) throw new InvalidScope("an interval needs a unit, as in interval 45 day");
    if (unit !== "day") throw new UnmodelledScope(`an interval in "${unit}". Only day is recorded: write interval ${Number(count) * (/^week/.test(unit) ? 7 : /^month/.test(unit) ? 30 : /^(?:quarter)/.test(unit) ? 91 : /^year/.test(unit) ? 365 : 1)} day`);
    return { date: anchor - Number(count) * DAY };
  };

  /** Whether the comparison being read names a field of the linked company. */
  let asksCompany = false;
  const operand = (): Operand => {
    const t = tokens[at++];
    if (!t) throw new InvalidScope("the query ends where a value was expected");
    if (t.kind === "string") return { value: t.text };
    if (t.kind === "number") return { value: Number(t.text) };
    if (t.kind !== "word") throw new InvalidScope(`unexpected "${t.text}"`);
    const name = t.text.toLowerCase();
    if (name === "true" || name === "false") return { value: name === "true" };
    if (name === "null") return { value: null };
    if (name === "today" && peek()?.text === "(") return dateExpression();
    const linked = scope.account && peek()?.text !== "(" ? ACCOUNT_FIELD.exec(t.text)?.[1] : undefined;
    if (linked) {
      assertField(scope.account!, linked);
      asksCompany = true;
      return { field: linked, ofAccount: true };
    }
    if (t.text.includes(".") || peek()?.text === "(") throw new UnmodelledScope(`"${t.text}" on ${scope.label} (across records it models opportunities.exists(…), activities.exists(…) and signals.<type>.exists(…) on companies, and account.<field> on people and opportunities)`);
    if (KEYWORDS.has(name)) throw new InvalidScope(`unexpected "${t.text}"`);
    assertField(scope, t.text);
    return { field: t.text };
  };

  const list = (): Value[] => {
    if (tokens[at++]?.text !== "(") throw new InvalidScope("in needs a parenthesized list");
    const values: Value[] = [];
    for (;;) {
      const v = operand();
      if (!("value" in v)) throw new InvalidScope("a list holds only literal values");
      values.push(v.value);
      const t = tokens[at++];
      if (t?.text === ")") return values;
      if (t?.text !== ",") throw new InvalidScope("the list is not closed");
    }
  };

  const operator = (): string => {
    const t = tokens[at++];
    if (!t) throw new InvalidScope("a comparison needs an operator");
    const op = t.text.toLowerCase();
    if (op === "is_empty" || op === "is_not_empty") throw new UnmodelledScope(`the "${op}" operator (the null tests recorded for Clay's DSL are is_null and is_not_null)`);
    if (op === "not") throw gotNot(query, from + t.at);
    return op;
  };

  const dealComparison = (): Test => {
    const left = operand();
    if (!("field" in left)) throw new UnmodelledScope("a deal condition that doesn't start with a deal field. Put the field first, as in amount >= 20000");
    const op = operator();
    const known = Object.hasOwn(DSL_DEAL_OPS, op) ? DSL_DEAL_OPS[op]! : null;
    if (!known) throw new InvalidScope(`unknown operator "${op}"`);
    const test = (wanted: unknown) => dealTest(left.field, known, wanted, op, DSL_DEAL_OPS);
    if (known === "empty" || known === "not_empty") return test(undefined);
    if (known === "in" || known === "not_in") return test(list());
    const right = operand();
    if ("field" in right) throw new UnmodelledScope("comparing a deal field with another field. Compare it with a value");
    const type = DEAL_SCOPE.types.get(left.field)!;
    if ("date" in right && type !== "date") throw new UnmodelledScope(`comparing the ${type} deal field "${left.field}" with today(). Only a date field is: ${[...DEAL_SCOPE.types].filter(([, t]) => t === "date").map(([f]) => f).join(", ")}`);
    if (!("date" in right) && type === "date" && DEAL_OPS.date.includes(known)) throw new UnmodelledScope(`comparing the date deal field "${left.field}" with ${JSON.stringify(right.value)}. ${instead(left.field, type, right.value)}`);
    return test("date" in right ? right.date : right.value);
  };

  /** A condition on an activity or signal event, in the forms the help shows: a type or topic by name, a time against today(). */
  const eventComparison = (): Test => {
    const left = operand();
    if (!("field" in left)) throw new UnmodelledScope(`a condition on ${scope.label} that doesn't start with a field. Put the field first: ${[...scope.types.keys()].join(" or ")}`);
    const isDate = scope.types.get(left.field) === "date";
    const op = operator();
    if (!(isDate ? ["<", "<=", ">", ">="] : ["=", "!=", "in"]).includes(op)) throw new UnmodelledScope(`"${op}" on ${left.field}. It takes ${isDate ? "<, <=, > and >=" : "=, != and in"}`);
    if (!isDate) {
      const values = op === "in" ? list() : [operand()].map((o) => ("value" in o ? o.value : null));
      if (values.some((v) => typeof v !== "string")) throw new UnmodelledScope(`comparing ${left.field} with anything but quoted text, as in ${left.field} = "…"`);
      return (r) => values.includes(r.fields[left.field] ?? null) !== (op === "!=");
    }
    const right = operand();
    if (!("date" in right)) throw new UnmodelledScope(`comparing ${left.field} with anything but a day counted back from today. Write ${left.field} >= today() - interval 30 day`);
    const at = (r: TwinRecord) => Date.parse(String(r.fields[left.field]));
    return (r) => (op === "<" ? at(r) < right.date : op === "<=" ? at(r) <= right.date : op === ">" ? at(r) > right.date : at(r) >= right.date);
  };

  const comparison = (): Test => {
    if (scope.label === "opportunities" && !(scope.account && ACCOUNT_FIELD.test(peek()?.text ?? ""))) return dealComparison();
    if (scope.label === "activities" || scope.label === "signals") return eventComparison();
    asksCompany = false;
    const test = recordComparison();
    return asksCompany ? ofAnyCompany(test) : test;
  };
  const recordComparison = (): Test => {
    const read = (o: Operand) => (record: TwinRecord & { company?: TwinRecord }): Value => {
      if (!("field" in o)) return "date" in o ? o.date : o.value;
      const r = o.ofAccount ? record.company! : record;
      const v = o.field === "id" ? r.id || null : (r.fields[o.field] ?? null);
      return typeOf(o) === "boolean" ? isOn(v) : v;
    };
    const typeOf = (o: Operand) => ("field" in o ? (o.ofAccount ? scope.account! : scope).types.get(o.field) : undefined);
    const l = operand();
    const left = read(l);
    const op = operator();
    if (op === "is_null" || op === "is_not_null") {
      const nothing = typeOf(l) === "boolean" ? false : null;
      return (r) => (left(r) === nothing) === (op === "is_null");
    }
    /** Clay was seen to answer this comparison for a blank, so nothing about it is open. */
    const known = (o: Operand, other?: Operand) => typeOf(o) === "text" && BLANK_IS_ANOTHER.has(op) && !(other && "field" in other);
    const nameOf = (o: Operand) => ("field" in o ? `${o.ofAccount ? "account." : ""}${o.field}` : "");
    if (op === "in" || op === "not_in") {
      const values = list();
      if (!("field" in l)) throw new UnmodelledScope(`"${op}" on anything but a field. Put the field first, as in country ${op} ("Canada")`);
      assertComparable(nameOf(l), typeOf(l), values);
      const listed: Test = (r) => values.includes(left(r)) === (op === "in");
      return known(l) ? listed : unlessBlank(nameOf(l), left, listed);
    }
    const rightOperand = operand();
    if (scope.label === "opportunities" && "field" in rightOperand && !rightOperand.ofAccount) throw new UnmodelledScope("comparing a deal field with another field. Compare it with a value");
    const right = read(rightOperand);
    if ("date" in l || "date" in rightOperand) {
      if (!("date" in rightOperand) || typeOf(l) !== "date" || !["<", "<=", ">", ">="].includes(op)) throw new UnmodelledScope(`a ${op} comparison with today() other than <date field> <, <=, > or >= today() - interval N day`);
      const day = rightOperand.date;
      return unlessBlank(nameOf(l), left, (r) => {
        const at = instant(left(r));
        return at !== null && (op === "<" ? at < day : op === "<=" ? at <= day : op === ">" ? at > day : at >= day);
      });
    }
    for (const [a, b] of [[l, rightOperand], [rightOperand, l]] as const) {
      if (!("field" in a)) continue;
      if ("field" in b && [typeOf(a), typeOf(b)].includes("date")) throw new UnmodelledScope("comparing a date field with another field. Compare it with today() - interval N day");
      if ("value" in b && (typeOf(a) === "date" || !["contains", "starts_with", "ends_with"].includes(op))) assertComparable(nameOf(a), typeOf(a), [b.value]);
    }
    // Comparing with a literal null asks about blanks, and says so.
    if ("value" in rightOperand && rightOperand.value === null) return compared(op, left, () => (typeOf(l) === "boolean" ? false : null));
    const compare = compared(op, left, right);
    if (known(l, rightOperand)) return compare;
    const either = "field" in rightOperand ? unlessBlank(nameOf(rightOperand), right, compare) : compare;
    return "field" in l ? unlessBlank(nameOf(l), left, either) : either;
  };
  const compared = (op: string, left: (r: TwinRecord) => Value, right: (r: TwinRecord) => Value): Test => {
    switch (op) {
      case "=": return (r) => left(r) === right(r);
      case "!=": case "<>": return (r) => left(r) !== right(r);
      case "<": return (r) => left(r) !== null && Number(left(r)) < Number(right(r));
      case ">": return (r) => left(r) !== null && Number(left(r)) > Number(right(r));
      case "<=": return (r) => left(r) !== null && Number(left(r)) <= Number(right(r));
      case ">=": return (r) => left(r) !== null && Number(left(r)) >= Number(right(r));
      case "contains": return (r) => lower(left(r)).includes(lower(right(r)));
      case "starts_with": return (r) => lower(left(r)).startsWith(lower(right(r)));
      case "ends_with": return (r) => lower(left(r)).endsWith(lower(right(r)));
    }
    throw new InvalidScope(`unknown operator "${op}"`);
  };

  /** `opportunities.exists(…)` and its like: a company with one related row that meets everything inside. */
  const related = (inside: Scope, matches: (test: Test) => Test): Test => {
    const name = tokens[at]!.text;
    if (scope.label !== "companies") throw new UnmodelledScope(`${name} on ${scope.label} (the twin links its ${inside.label === "opportunities" ? "deals" : inside.label} to companies only). Count from companies`);
    at += 2;
    if (peek()?.text === ")") throw new UnmodelledScope(`${name}() with no condition. Give it one, such as ${[...inside.types.keys()][0]} is_not_null`);
    const outer = scope;
    scope = inside;
    const inner = or();
    scope = outer;
    if (tokens[at++]?.text !== ")") throw new InvalidScope("a parenthesis is not closed");
    return matches(inner);
  };

  const unary = (): Test => {
    if (word("not")) {
      at++;
      const inner = unary();
      return (r) => {
        const v = inner(r);
        return v === null ? null : !v;
      };
    }
    if (peek()?.text === "(") {
      at++;
      const inner = or();
      if (tokens[at++]?.text !== ")") throw new InvalidScope("a parenthesis is not closed");
      return inner;
    }
    if (tokens[at + 1]?.text === "(") {
      if (word("opportunities.exists")) return related(DEAL_SCOPE, companyHasDeal);
      if (word("activities.exists")) return related(ACTIVITY_SCOPE, (test) => (company) => activities().some((a) => a.companyId === company.id && test(a)));
      const signal = peek()?.kind === "word" ? SIGNAL_EXISTS.exec(peek()!.text)?.[1]?.toLowerCase() : undefined;
      if (signal) return related(SIGNAL_SCOPE, (test) => (company) => world.signals.some((e) => e.type === signal && e.companyId === company.id && test({ id: 0, fields: { activity_time: e.activity_time, topics: e.topics } })));
    }
    return comparison();
  };
  const and = (): Test => {
    const parts = [unary()];
    while (word("and")) {
      at++;
      parts.push(unary());
    }
    const all: Test = (r) => settle(parts, r, false);
    return scope.account && parts.length > 1 ? onOneCompany(all) : all;
  };
  const or = (): Test => {
    const parts = [and()];
    while (word("or")) {
      at++;
      parts.push(and());
    }
    return (r) => settle(parts, r, true);
  };

  const test = or();
  if (word("order") || word("group")) throw new UnmodelledScope("order by or group by in an Audiences query. Leave it out, and sort or group the ids it returns");
  if (at < tokens.length) throw new InvalidScope(`unexpected "${tokens[at]!.text}"`);
  return test;
}

/** The entity a DSL query reads, and the ids of the records it matches, ascending. `fieldsOf` gives the workspace's own fields. */
export function runQuery(query: string, fieldsOf: FieldsOf = () => NO_FIELDS): { entity: EntityType | "deals" | "activities"; ids: number[] } {
  const m = /^\s*(?:count|select)\s+from\s+(\w+)\b([\s\S]*)$/i.exec(query);
  if (!m) throw new InvalidScope("a query reads \"count from <entity> [where …]\"");
  const root = m[1]!.toLowerCase();
  if (root !== "activities" && root !== "people" && root !== "companies" && root !== "opportunities") throw new InvalidScope(`unknown entity "${m[1]}"`);
  const [entity, records, scope] = root === "opportunities" ? (["deals", deals(), { ...DEAL_SCOPE, account: scopeOf("companies", fieldsOf) }] as const) : root === "activities" ? (["activities", activities(), ACTIVITY_SCOPE] as const) : ([root, RECORDS[root], scopeOf(root, fieldsOf)] as const);
  const rest = m[2]!.replace(/\s+limit\s+\d+\s*$/i, "");
  if (/^\s*$/.test(rest)) return { entity, ids: records.map((r) => r.id) };
  const where = /^\s*where\b([\s\S]*)$/i.exec(rest);
  if (!where) throw new UnmodelledScope("anything but a where clause after the entity. Write count from companies where …");
  const from = query.length - m[2]!.length + rest.length - where[1]!.length;
  return { entity, ids: matching(records, compileWhere(query, from, where[1]!, scope), entity) };
}

const NODE_TYPES = ["GroupOp", "BinOp", "ColOp", "AggOp"];

/** Whether a value is a filter AST at all: live refuses anything else with validation_error. */
export function assertFilter(filter: unknown): asserts filter is Record<string, unknown> {
  const type = (filter as { type?: unknown } | null)?.type;
  if (typeof filter !== "object" || filter === null || typeof type !== "string" || !NODE_TYPES.includes(type)) {
    throw new InvalidScope("the filter must be an AST whose root is a GroupOp, BinOp, ColOp or AggOp node");
  }
}

interface FilterNode {
  type: string;
  combinationMode?: string;
  items?: unknown[];
  key?: string;
  dataPath?: unknown;
  operator?: string;
  value?: unknown;
  timeUnit?: unknown;
  entityType?: unknown;
}

const pathOf = (n: FilterNode): string[] => (Array.isArray(n.dataPath) ? n.dataPath.map(String) : []);
const isDealLeaf = (n: FilterNode) => n.type === "BinOp" && pathOf(n)[0] === "opportunity";
const holdsDealLeaf = (n: FilterNode): boolean => isDealLeaf(n) || (n.items ?? []).some((i) => holdsDealLeaf(i as FilterNode));

/** A WithinLast / WithinNext window (`audiences create --help`): a numeric value and a timeUnit, rolling from the current instant. */
function windowOf(n: FilterNode): [number, number] {
  if (typeof n.value !== "number" || !(n.value > 0)) throw new InvalidScope(`${n.operator} takes a positive numeric value`);
  if (!["day", "week", "month"].includes(String(n.timeUnit))) throw new InvalidScope(`${n.operator} takes a timeUnit of day, week or month`);
  if (n.timeUnit === "month") throw new UnmodelledScope(`a window in months, whose length in days is not recorded. Give it in days: value ${n.value * 30}, timeUnit "day"`);
  const span = n.value * (n.timeUnit === "week" ? 7 : 1) * DAY;
  const now = Date.now();
  return /Last$/.test(n.operator!) ? [now - span, now] : [now, now + span];
}

function instantOf(n: FilterNode): number {
  const at = typeof n.value === "string" && /^\d{4}-\d\d-\d\dT/.test(n.value) ? Date.parse(n.value) : NaN;
  if (Number.isNaN(at)) throw new InvalidScope(`${n.operator} takes an ISO-8601 timestamp, for example "2026-09-01T00:00:00Z"`);
  return at;
}

const AST_DEAL_OPS: Record<string, DealOp> = {
  Equal: "eq", NotEqual: "ne", Contain: "contains", ContainAny: "contains", NotContain: "not_contains", StartsWith: "starts_with", EndsWith: "ends_with", Empty: "empty", NotEmpty: "not_empty",
  GreaterThan: "gt", LessThan: "lt", GreaterThanOrEqual: "ge", LessThanOrEqual: "le", True: "eq", False: "eq",
  WithinLast: "within", WithinNext: "within", NotWithinLast: "not_within", NotWithinNext: "not_within", Before: "lt", After: "gt",
};
const DATE_OPS = /^(?:(?:Not)?Within(?:Last|Next)|Before|After)$/;

/** A deal field's leaf: `["opportunity","field","<id>"]`, entityType CUSTOM (mechanics 1.3b). */
function dealLeafTest(n: FilterNode): Test {
  const [, middle, id, ...more] = pathOf(n);
  if (middle !== "field" || !id || more.length) throw new UnmodelledScope(`the deal path ${JSON.stringify(n.dataPath)} (a deal field is ["opportunity","field","<id>"])`);
  if (n.key !== undefined && n.key !== id) throw new UnmodelledScope(`a filter leaf whose key "${n.key}" and dataPath "${id}" name different fields. Give both the same id`);
  if (n.entityType !== undefined && n.entityType !== "CUSTOM") throw new UnmodelledScope(`a deal leaf with entityType ${JSON.stringify(n.entityType)} (deals are CUSTOM)`);
  assertField(DEAL_SCOPE, id);
  const operator = String(n.operator);
  const op = Object.hasOwn(AST_DEAL_OPS, operator) ? AST_DEAL_OPS[operator]! : null;
  const type = DEAL_SCOPE.types.get(id);
  // The operators Clay lists per data type: True/False belong to booleans, the window and Before/After ones to dates.
  const fits = (o: string) => (/^(?:True|False)$/.test(o) ? type === "boolean" : DATE_OPS.test(o) ? type === "date" : /^(?:Not)?Empty$/.test(o) ? type !== "boolean" : type === "text" || (type === "number" && o !== "NotEqual")) && DEAL_OPS[type as DealType].includes(AST_DEAL_OPS[o]!);
  if (!op || !fits(operator)) throw new UnmodelledScope(`the ${operator} operator on the ${type} deal field "${id}". It takes ${Object.keys(AST_DEAL_OPS).filter(fits).join(", ")}`);
  const wanted = operator === "True" ? true : operator === "False" ? false : op === "within" || op === "not_within" ? windowOf(n) : DATE_OPS.test(operator) ? instantOf(n) : n.value;
  if (Array.isArray(n.value) && operator !== "ContainAny") throw new UnmodelledScope(`${operator} with a list. Use one ${operator} per value in an ${/^Not/.test(operator) ? "And" : "Or"} group${type === "text" ? ", or ContainAny" : ""}`);
  return dealTest(id, op, wanted, operator, AST_DEAL_OPS);
}

const OWN_ROOT: Record<EntityType, { path: string; entityType: string }> = {
  people: { path: "contact_entity_field_values", entityType: "CONTACT" },
  companies: { path: "account_entity_field_values", entityType: "ACCOUNT" },
};

/** The field a leaf on the searched entity itself names. Any other entity's fields, activities and signals are beyond the twin. */
function ownField(n: FilterNode, entity: EntityType): string {
  const path = pathOf(n);
  const own = OWN_ROOT[entity];
  const foreign = OWN_ROOT[entity === "people" ? "companies" : "people"];
  if (path[0] === foreign.path || n.entityType === foreign.entityType || n.entityType === "CUSTOM" || ["activities", "signal_events", "opportunity_role"].includes(path[0] ?? "")) {
    throw new UnmodelledScope(`a ${JSON.stringify(n.dataPath ?? n.key)} condition in a ${entity} filter. It takes ${entity === "people" ? "people fields and the fields of their company" : "company fields and deal fields"}`);
  }
  if (path[0] === own.path && (path.length !== 3 || path[1] !== "field")) throw new UnmodelledScope(`the path ${JSON.stringify(n.dataPath)} in a ${entity} filter. A field's is ["${own.path}","field","<id>"]`);
  const id = path.at(-1) ?? n.key ?? "";
  if (n.key !== undefined && n.key !== id) throw new UnmodelledScope(`a filter leaf whose key "${n.key}" and dataPath "${id}" name different fields. Give both the same id`);
  return id;
}

function filterTest(node: unknown, entity: EntityType, scope: Scope): Test {
  assertFilter(node);
  const n = node as unknown as FilterNode;
  if (n.type === "GroupOp") {
    const children = (n.items ?? []) as FilterNode[];
    for (const c of children) assertFilter(c);
    const or = n.combinationMode === "Or" && children.length > 0;
    const leaves = children.filter(isDealLeaf);
    if (leaves.length && entity !== "companies") throw new UnmodelledScope(`deal conditions in a ${entity} filter (the twin links its deals to companies only). Filter companies`);
    const nested = children.filter((c) => !isDealLeaf(c) && holdsDealLeaf(c)).length;
    if (!or && nested + (leaves.length ? 1 : 0) > 1) {
      throw new UnmodelledScope("deal conditions spread over nested groups: whether they must hold on the same deal is recorded only for one And group. Put every deal condition directly in the And group itself");
    }
    const tests = children.filter((c) => !isDealLeaf(c)).map((c) => filterTest(c, entity, scope));
    // One And group's deal leaves match one deal, as one opportunities.exists(…) does; an Or is met by any one of them.
    const dealTests = leaves.map(dealLeafTest);
    if (dealTests.length) tests.push(companyHasDeal((d) => settle(dealTests, d, or)));
    const all: Test = (r) => settle(tests, r, or);
    return scope.account && !or ? onOneCompany(all) : all;
  }
  if (n.type !== "BinOp") {
    if (n.type === "ColOp" && pathOf(n)[0] === "opportunity") throw new InvalidScope('a ColOp cannot collect "opportunity"; put the deal fields\' BinOps directly in the And group');
    throw new UnmodelledScope(`${n.type} filters (collections and aggregates). Use BinOp conditions, in And and Or groups`);
  }
  if (isDealLeaf(n)) return filterTest({ type: "GroupOp", combinationMode: "And", items: [n] }, entity, scope);
  // A people filter names its linked company's field by the company leaf's own path and entityType. Clay's help shows that leaf only in a companies filter; Clay took it in a people one on 2026-12-27.
  if (scope.account && pathOf(n)[0] === OWN_ROOT.companies.path) {
    const ofCompany = filterTest(n, "companies", scope.account);
    return ofAnyCompany((x) => ofCompany(x.company));
  }
  const key = ownField(n, entity);
  assertField(scope, key);
  const flag = scope.types.get(key) === "boolean";
  const value = (r: TwinRecord): Value => (key === "id" ? r.id : flag ? isOn(r.fields[key] ?? null) : (r.fields[key] ?? null));
  // True and False add up to everybody in live Clay. ASSUMED: Empty and Equal null are the same as False there, as is_null is in a query.
  const target = flag && n.value === null ? false : n.value;
  const empty = (r: TwinRecord) => (flag ? value(r) === false : blank(value(r)));
  if (DATE_OPS.test(String(n.operator))) {
    if (scope.types.get(key) !== "date") throw new UnmodelledScope(`the ${n.operator} operator on "${key}", which is not a date field. The ${entity} date fields: ${[...scope.types].filter(([, t]) => t === "date").map(([f]) => f).join(", ") || "none"}`);
    const negative = /^Not/.test(n.operator!);
    const [from, to] = /Within/.test(n.operator!) ? windowOf(n) : n.operator === "Before" ? [-Infinity, instantOf(n) - 1] : [instantOf(n) + 1, Infinity];
    return unlessBlank(key, value, (r) => {
      const at = instant(value(r));
      return (at !== null && at >= from && at <= to) !== negative;
    }, { always: negative });
  }
  const type = scope.types.get(key);
  // Equal and NotEqual null ask about blanks, on a date too.
  const asksBlank = n.value === null && /^(?:Not)?Equal$/.test(String(n.operator));
  if (type === "date" && !asksBlank && !/^(?:Not)?Empty$/.test(String(n.operator))) assertComparable(key, type, [target ?? String(n.operator)]);
  if (/^(?:Not)?Equal$|^(?:Greater|Less)Than/.test(String(n.operator))) assertComparable(key, type, [target]);
  switch (n.operator) {
    case "Equal": return (r) => value(r) === target;
    case "NotEqual": return target === null ? (r) => value(r) !== null : unlessBlank(key, value, (r) => value(r) !== target);
    case "Contain": return (r) => lower(value(r)).includes(lower(target));
    case "NotContain": return unlessBlank(key, value, (r) => !lower(value(r)).includes(lower(target)));
    case "ContainAny": return (r) => (Array.isArray(target) ? target : [target]).some((t) => lower(value(r)).includes(lower(t)));
    case "StartsWith": return (r) => lower(value(r)).startsWith(lower(target));
    case "EndsWith": return (r) => lower(value(r)).endsWith(lower(target));
    case "Empty": return empty;
    case "NotEmpty": return (r) => !empty(r);
    case "GreaterThan": return (r) => value(r) !== null && Number(value(r)) > Number(target);
    case "LessThan": return (r) => value(r) !== null && Number(value(r)) < Number(target);
    case "GreaterThanOrEqual": return (r) => value(r) !== null && Number(value(r)) >= Number(target);
    case "LessThanOrEqual": return (r) => value(r) !== null && Number(value(r)) <= Number(target);
    case "True": return (r) => value(r) === true;
    case "False": return (r) => value(r) === false;
  }
  throw new UnmodelledScope(`the ${String(n.operator)} operator. The twin answers Equal, NotEqual, Contain, NotContain, ContainAny, StartsWith, EndsWith, Empty, NotEmpty, GreaterThan, LessThan, GreaterThanOrEqual, LessThanOrEqual, True and False, and on a date WithinLast, WithinNext, NotWithinLast, NotWithinNext, Before and After`);
}

/** The ids of an entity's records that match a filter AST, ascending. `fieldsOf` gives the workspace's own fields. */
export function matchFilter(entity: EntityType, filter: unknown, fieldsOf: FieldsOf = () => NO_FIELDS): number[] {
  return matching(RECORDS[entity], filterTest(filter, entity, scopeOf(entity, fieldsOf)), entity);
}

/**
 * `audiences fields list-values`: a field's stored values, ordered by count, then value, with blanks as one null group.
 * Clay reads text, number and date fields, not boolean ones (its help).
 */
export function fieldValues(entity: EntityType | "deals", fieldId: string, limit: number, fieldsOf: FieldsOf = () => NO_FIELDS): { data: { value: Value; count: number }[]; truncated: boolean } {
  const scope = entity === "deals" ? DEAL_SCOPE : scopeOf(entity, fieldsOf);
  if (!scope.types.has(fieldId)) {
    if (entity !== "deals" && SYSTEM_FIELDS.has(fieldId)) throw new UnmodelledScope(`the values of the system field "${fieldId}" on ${entity}. It lists those of ${[...scope.types].filter(([, t]) => t !== "boolean").map(([f]) => f).join(", ")}`);
    throw new InvalidScope(`unknown field "${fieldId}" on ${entity}. This workspace's ${entity} fields: ${[...scope.types.keys()].join(", ")}`);
  }
  if (scope.types.get(fieldId) === "boolean") throw new InvalidScope(`unsupported field "${fieldId}": list-values reads text, number and date fields, not boolean ones`);
  const counts = new Map<Value, number>();
  for (const r of entity === "deals" ? deals() : RECORDS[entity]) {
    const value = blank(r.fields[fieldId] ?? null) ? null : r.fields[fieldId]!;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  const groups = [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || (String(a.value) < String(b.value) ? -1 : 1));
  return { data: groups.slice(0, limit), truncated: groups.length > limit };
}
