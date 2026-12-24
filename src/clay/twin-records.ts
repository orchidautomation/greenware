export type EntityType = "people" | "companies";
type Value = string | number | boolean | null;
interface TwinRecord {
  id: number;
  fields: Record<string, Value>;
}

/** The records of the twin's workspace. Counts and id pages are computed over these, so they follow the filter. */
export const RECORDS: Record<EntityType, TwinRecord[]> = {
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
/**
 * The deal fields of the twin's workspace. `amount` and `is_won` are in Clay's own help (`audiences records search`),
 * `is_closed` in the mechanics reference (1.3b); the others are what the twin has always listed.
 */
export const DEAL_FIELDS: { id: string; name: string; dataType: DealType }[] = [
  { id: "stage", name: "Stage", dataType: "text" },
  { id: "opportunity_type", name: "Opportunity Type", dataType: "text" },
  { id: "owner_id", name: "Owner ID", dataType: "text" },
  { id: "close_date", name: "Close Date", dataType: "date" },
  { id: "amount", name: "Amount", dataType: "number" },
  { id: "is_closed", name: "Is Closed", dataType: "boolean" },
  { id: "is_won", name: "Is Won", dataType: "boolean" },
];

interface Deal extends TwinRecord {
  companyId: number;
}

const DAY = 24 * 3600_000;
/** Midnight UTC, which is what the DSL's today() is (`audiences records search-ids --help`). */
const midnight = (now: number) => Math.floor(now / DAY) * DAY;

/**
 * The CRM deals of the twin's workspace. Close dates count back from today, so a "won in the last 45 days" cut holds
 * the same companies whenever a play runs. Northwind holds a won new-business deal and a rejected expansion one, so
 * conditions met only by two different deals match no company; Initech holds no deal at all. None is open: the stage,
 * type and owner counts the twin reports (and recordings quote) leave no room for a fourth deal.
 */
export function deals(now = Date.now()): Deal[] {
  const ago = (days: number) => new Date(midnight(now) - days * DAY).toISOString().slice(0, 10);
  return [
    { id: 301, companyId: 101, fields: { stage: "Closed Won", opportunity_type: "rt_new_business", owner_id: "owner_demo", close_date: ago(26), amount: 48000, is_closed: true, is_won: true } },
    { id: 302, companyId: 102, fields: { stage: "Closed Won", opportunity_type: "rt_new_business", owner_id: "owner_demo", close_date: ago(26), amount: 12000, is_closed: true, is_won: true } },
    { id: 303, companyId: 101, fields: { stage: "Rejected", opportunity_type: "rt_expansion", owner_id: null, close_date: ago(25), amount: 9000, is_closed: true, is_won: false } },
  ];
}

/** The query or filter is malformed: live Clay answers validation_error. */
export class InvalidScope extends Error {}
/** The query or filter is beyond what the twin models: exit 80, never a guess. The message completes "Simulated Clay does not model …". */
export class UnmodelledScope extends Error {}

type Test = (r: TwinRecord) => boolean;
type Token = { kind: "string" | "number" | "op" | "word"; text: string };

/** A workspace's own field definitions of an entity, by id, with their data type (`audiences fields list`). */
export type FieldTypes = ReadonlyMap<string, string>;
const NO_FIELDS: FieldTypes = new Map();

/** Clay-managed fields every record has (`audiences fields list --help`), of which the twin's records hold no value. */
const SYSTEM_FIELDS = new Set(["created_at", "updated_at", "origin_source_id", "origin_source_type", "sources", "workflows", "external_source_sync_status_v3", "normalized_email", "normalized_domain"]);

type Scope = { label: EntityType | "opportunities"; types: FieldTypes };
const DEAL_SCOPE: Scope = { label: "opportunities", types: new Map(DEAL_FIELDS.map((f) => [f.id, f.dataType])) };

/** The fields an entity's search may name: those its records hold, and those the workspace defines. */
function scopeOf(entity: EntityType, workspaceFields: FieldTypes): Scope {
  const held = RECORDS[entity].flatMap((r) => Object.entries(r.fields));
  return { label: entity, types: new Map([...held.map(([k, v]) => [k, typeof v === "number" ? "number" : "text"] as const), ...workspaceFields]) };
}

/** Refuses a field the workspace doesn't have, by name: a search on one is an error, never a count of 0 or of everything. */
function assertField(scope: Scope, id: string): void {
  if (scope.types.has(id) || (id === "id" && scope.label !== "opportunities")) return;
  if (id === "id" || SYSTEM_FIELDS.has(id)) throw new UnmodelledScope(`the system field "${id}" on ${scope.label}`);
  throw new InvalidScope(`unknown field "${id}" on ${scope.label}. This workspace's ${scope.label} fields: ${[...scope.types.keys()].join(", ")}`);
}

const lower = (v: unknown) => String(v ?? "").toLowerCase();
const blank = (v: Value) => v === null || v === "";

/** The operators a deal condition can use. The DSL and the saved-filter AST both compile to these, so a pair can't disagree. */
type DealOp = "eq" | "ne" | "lt" | "le" | "gt" | "ge" | "contains" | "not_contains" | "starts_with" | "ends_with" | "in" | "empty" | "not_empty" | "within" | "not_within";
const DEAL_OPS: Record<DealType, DealOp[]> = {
  text: ["eq", "ne", "contains", "not_contains", "starts_with", "ends_with", "in", "empty", "not_empty"],
  number: ["eq", "ne", "lt", "le", "gt", "ge", "in", "empty", "not_empty"],
  boolean: ["eq", "ne", "empty", "not_empty"],
  date: ["lt", "le", "gt", "ge", "within", "not_within", "empty", "not_empty"],
};
/** Operators whose answer for a deal with no value isn't recorded: Clay may count the blank or leave it out. */
const NEGATIVE = new Set<DealOp>(["ne", "not_contains", "not_within"]);
const hasBlanks = (id: string) => deals().some((d) => blank(d.fields[id] ?? null));

/** One condition on a deal field. `wanted` is a value of the field's type (dates as epoch ms), a list for `in`, a [from, to] pair for `within`. */
function dealTest(id: string, op: DealOp, wanted: unknown, spelled: string): Test {
  assertField(DEAL_SCOPE, id);
  const type = DEAL_SCOPE.types.get(id) as DealType;
  if (!DEAL_OPS[type].includes(op)) throw new UnmodelledScope(`${spelled} on the ${type} deal field "${id}"`);
  const jsType = type === "text" ? "string" : type === "date" ? "number" : type;
  const values = op === "empty" || op === "not_empty" ? [] : Array.isArray(wanted) ? wanted : [wanted];
  const odd = values.find((v) => typeof v !== jsType);
  if (odd !== undefined) throw new UnmodelledScope(`comparing the ${type} deal field "${id}" with ${JSON.stringify(odd)}`);
  if (NEGATIVE.has(op) && hasBlanks(id)) {
    throw new UnmodelledScope(`${spelled} on the deal field "${id}", which is blank on some deals: whether Clay matches a blank is not recorded`);
  }
  const get = (r: TwinRecord): Value => {
    const v = r.fields[id] ?? null;
    return type === "date" && v !== null ? Date.parse(String(v)) : v;
  };
  if (op === "empty") return (r) => blank(get(r));
  if (op === "not_empty") return (r) => !blank(get(r));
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
      case "within": return Number(v) >= values[0] && Number(v) <= values[1];
      case "not_within": return !(Number(v) >= values[0] && Number(v) <= values[1]);
    }
  };
  return (r) => {
    const v = get(r);
    return !blank(v) && holds(v!);
  };
}

/** A company matches when one of its deals passes the test: every condition of one `exists(…)`, or of one And group, on the same deal. */
function companyHasDeal(test: Test): Test {
  const matching = new Set(deals().filter(test).map((d) => d.companyId));
  return (company) => matching.has(company.id);
}

const KEYWORDS = new Set(["and", "or", "not", "in", "is_null", "is_not_null", "contains", "starts_with", "ends_with", "true", "false", "null"]);
const TOKEN = /\s*(?:("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(-?\d+(?:\.\d+)?)|(<=|>=|<>|!=|=|<|>|\(|\)|,|-|\+)|([A-Za-z_][\w.]*))/y;

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let pos = 0;
  while (!/^\s*$/.test(text.slice(pos))) {
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(text);
    if (!m) throw new InvalidScope(`unexpected text near "${text.slice(pos).trim().slice(0, 20)}"`);
    pos = TOKEN.lastIndex;
    if (m[1] !== undefined) out.push({ kind: "string", text: m[1].slice(1, -1) });
    else if (m[2] !== undefined) out.push({ kind: "number", text: m[2] });
    else if (m[3] !== undefined) out.push({ kind: "op", text: m[3] });
    else out.push({ kind: "word", text: m[4]! });
  }
  return out;
}

type Operand = { field: string } | { value: Value } | { date: number };
const DSL_DEAL_OPS: Record<string, DealOp> = { "=": "eq", "!=": "ne", "<>": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge", contains: "contains", starts_with: "starts_with", ends_with: "ends_with", in: "in", is_null: "empty", is_not_null: "not_empty" };

/** The predicate after `where`, evaluated over one record. Supports comparisons, in, null tests, contains, a company's `opportunities.exists(…)`, and/or/not. */
function compileWhere(text: string, root: Scope): Test {
  const tokens = tokenize(text);
  let at = 0;
  let scope = root;
  /** How many conditions so far compare a deal field that is blank on some deals. */
  let blankCompared = 0;
  const peek = () => tokens[at];
  const word = (w: string) => peek()?.kind === "word" && peek()!.text.toLowerCase() === w;

  /** `today()` or `today() - interval N day`, the date expressions the recorded help shows, as epoch ms. */
  const dateExpression = (): Operand => {
    const next = () => tokens[at++]?.text.toLowerCase();
    if (next() !== "(" || next() !== ")") throw new InvalidScope("today() takes no argument");
    const anchor = midnight(Date.now());
    const sign = peek()?.text;
    if (sign !== "-" && sign !== "+") return { date: anchor };
    if (sign === "+") throw new UnmodelledScope("today() + interval (only today() - interval N day is recorded)");
    at++;
    if (next() !== "interval") throw new InvalidScope("today() - needs an interval, as in today() - interval 45 day");
    const count = next();
    if (!count || !/^\d+$/.test(count) || Number(count) < 1) throw new InvalidScope("an interval needs a positive whole number");
    const unit = next();
    if (!unit) throw new InvalidScope("an interval needs a unit, as in interval 45 day");
    if (unit !== "day") throw new UnmodelledScope(`an interval in "${unit}" (only day is recorded)`);
    return { date: anchor - Number(count) * DAY };
  };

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
    if (t.text.includes(".") || peek()?.text === "(") throw new UnmodelledScope(`"${t.text}" (the relationship predicate it models is opportunities.exists(…) on companies)`);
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
    if (op === "not" && word("in")) {
      at++;
      return "not in";
    }
    return op;
  };

  const dealComparison = (): Test => {
    const left = operand();
    if (!("field" in left)) throw new UnmodelledScope("a deal condition that doesn't start with a deal field");
    const op = operator();
    const known = Object.hasOwn(DSL_DEAL_OPS, op) ? DSL_DEAL_OPS[op]! : null;
    if (op === "not in") throw new UnmodelledScope('"not in" on a deal field (write not opportunities.exists(… in (…)) or !=)');
    if (!known) throw new InvalidScope(`unknown operator "${op}"`);
    if (known === "empty" || known === "not_empty") return dealTest(left.field, known, undefined, op);
    if (hasBlanks(left.field)) blankCompared++;
    if (known === "in") return dealTest(left.field, known, list(), op);
    const right = operand();
    if ("field" in right) throw new UnmodelledScope("comparing one deal field with another");
    if (("date" in right) !== (DEAL_SCOPE.types.get(left.field) === "date")) {
      throw new UnmodelledScope(`comparing the deal field "${left.field}" with ${"date" in right ? "a date" : JSON.stringify(right.value)} (a date field is recorded only against today() - interval N day)`);
    }
    return dealTest(left.field, known, "date" in right ? right.date : right.value, op);
  };

  const comparison = (): Test => {
    if (scope.label === "opportunities") return dealComparison();
    const read = (o: Operand) => (r: TwinRecord): Value => ("field" in o ? (o.field === "id" ? r.id : (r.fields[o.field] ?? null)) : "date" in o ? o.date : o.value);
    const l = operand();
    const left = read(l);
    const op = operator();
    if (op === "is_null") return (r) => left(r) === null;
    if (op === "is_not_null") return (r) => left(r) !== null;
    if (op === "in" || op === "not in") {
      const values = list();
      return op === "in" ? (r) => values.includes(left(r)) : (r) => !values.includes(left(r));
    }
    const rightOperand = operand();
    const right = read(rightOperand);
    if ("date" in l || "date" in rightOperand) {
      // The twin's company and people records hold no dates, so a date field the workspace defines is blank on all of them.
      if (!("field" in l) || scope.types.get(l.field) !== "date" || !["<", "<=", ">", ">="].includes(op)) throw new UnmodelledScope(`a ${op} comparison with today() on anything but a date field`);
      return () => false;
    }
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

  /** `opportunities.exists(…)`: a company with one deal that meets everything inside. */
  const dealExists = (): Test => {
    if (scope.label !== "companies") throw new UnmodelledScope(`opportunities.exists on ${scope.label} (the twin links its deals to companies only)`);
    at += 2;
    if (peek()?.text === ")") throw new UnmodelledScope("opportunities.exists() with no condition");
    const outer = scope;
    scope = DEAL_SCOPE;
    const inner = or();
    scope = outer;
    if (tokens[at++]?.text !== ")") throw new InvalidScope("a parenthesis is not closed");
    return companyHasDeal(inner);
  };

  const unary = (): Test => {
    if (word("not")) {
      at++;
      const before = blankCompared;
      const inner = unary();
      if (scope === DEAL_SCOPE && blankCompared > before) throw new UnmodelledScope("not around a deal field that is blank on some deals: whether Clay matches a blank is not recorded");
      return (r) => !inner(r);
    }
    if (peek()?.text === "(") {
      at++;
      const inner = or();
      if (tokens[at++]?.text !== ")") throw new InvalidScope("a parenthesis is not closed");
      return inner;
    }
    if (word("opportunities.exists") && tokens[at + 1]?.text === "(") return dealExists();
    return comparison();
  };
  const and = (): Test => {
    const parts = [unary()];
    while (word("and")) {
      at++;
      parts.push(unary());
    }
    return (r) => parts.every((p) => p(r));
  };
  const or = (): Test => {
    const parts = [and()];
    while (word("or")) {
      at++;
      parts.push(and());
    }
    return (r) => parts.some((p) => p(r));
  };

  const test = or();
  if (word("order") || word("group")) throw new UnmodelledScope("order by or group by in an Audiences query");
  if (at < tokens.length) throw new InvalidScope(`unexpected "${tokens[at]!.text}"`);
  return test;
}

/** The entity a DSL query reads, and the ids of the records it matches, ascending. `fieldsOf` gives the workspace's own fields. */
export function runQuery(query: string, fieldsOf: (entity: EntityType) => FieldTypes = () => NO_FIELDS): { entity: EntityType | "deals"; ids: number[] } {
  const m = /^\s*(?:count|select)\s+from\s+(\w+)\b([\s\S]*)$/i.exec(query);
  if (!m) throw new InvalidScope("a query reads \"count from <entity> [where …]\"");
  const root = m[1]!.toLowerCase();
  if (root === "activities") throw new UnmodelledScope("activities records");
  if (root !== "people" && root !== "companies" && root !== "opportunities") throw new InvalidScope(`unknown entity "${m[1]}"`);
  const [entity, records, scope] = root === "opportunities" ? (["deals", deals(), DEAL_SCOPE] as const) : ([root, RECORDS[root], scopeOf(root, fieldsOf(root))] as const);
  const rest = m[2]!.replace(/\s+limit\s+\d+\s*$/i, "");
  if (/^\s*$/.test(rest)) return { entity, ids: records.map((r) => r.id) };
  const where = /^\s*where\b([\s\S]*)$/i.exec(rest);
  if (!where) throw new UnmodelledScope("anything but a where clause after the entity");
  return { entity, ids: records.filter(compileWhere(where[1]!, scope)).map((r) => r.id) };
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
  if (n.timeUnit === "month") throw new UnmodelledScope("a window in months (their length in days is not recorded)");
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
  if (n.key !== undefined && n.key !== id) throw new UnmodelledScope(`a filter leaf whose key "${n.key}" and dataPath "${id}" name different fields`);
  if (n.entityType !== undefined && n.entityType !== "CUSTOM") throw new UnmodelledScope(`a deal leaf with entityType ${JSON.stringify(n.entityType)} (deals are CUSTOM)`);
  assertField(DEAL_SCOPE, id);
  const operator = String(n.operator);
  const op = Object.hasOwn(AST_DEAL_OPS, operator) ? AST_DEAL_OPS[operator]! : null;
  const type = DEAL_SCOPE.types.get(id);
  // The operators Clay lists per data type: True/False belong to booleans, the window and Before/After ones to dates.
  const fits = /^(?:True|False)$/.test(operator) ? type === "boolean" : DATE_OPS.test(operator) ? type === "date" : /^(?:Not)?Empty$/.test(operator) ? type !== "boolean" : type === "text" || type === "number";
  if (!op || !fits || (operator === "NotEqual" && type === "number")) throw new UnmodelledScope(`the ${operator} operator on the ${type} deal field "${id}"`);
  const wanted = operator === "True" ? true : operator === "False" ? false : op === "within" || op === "not_within" ? windowOf(n) : DATE_OPS.test(operator) ? instantOf(n) : n.value;
  if (Array.isArray(n.value) && operator !== "ContainAny") throw new UnmodelledScope(`${operator} with a list`);
  return dealTest(id, op, wanted, operator);
}

const OWN_ROOT: Record<EntityType, { path: string; entityType: string }> = {
  people: { path: "contact_entity_field_values", entityType: "CONTACT" },
  companies: { path: "account_entity_field_values", entityType: "ACCOUNT" },
};

/** The field a leaf on the searched entity itself names. Another entity's fields, activities and signals are beyond the twin. */
function ownField(n: FilterNode, entity: EntityType): string {
  const path = pathOf(n);
  const own = OWN_ROOT[entity];
  const foreign = OWN_ROOT[entity === "people" ? "companies" : "people"];
  if (path[0] === foreign.path || n.entityType === foreign.entityType || n.entityType === "CUSTOM" || ["activities", "signal_events", "opportunity_role"].includes(path[0] ?? "")) {
    throw new UnmodelledScope(`a ${JSON.stringify(n.dataPath ?? n.key)} condition in a ${entity} filter`);
  }
  if (path[0] === own.path && (path.length !== 3 || path[1] !== "field")) throw new UnmodelledScope(`the path ${JSON.stringify(n.dataPath)} in a ${entity} filter`);
  const id = path.at(-1) ?? n.key ?? "";
  if (n.key !== undefined && n.key !== id) throw new UnmodelledScope(`a filter leaf whose key "${n.key}" and dataPath "${id}" name different fields`);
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
    if (leaves.length && entity !== "companies") throw new UnmodelledScope(`deal conditions in a ${entity} filter (the twin links its deals to companies only)`);
    const nested = children.filter((c) => !isDealLeaf(c) && holdsDealLeaf(c)).length;
    if (!or && nested + (leaves.length ? 1 : 0) > 1) {
      throw new UnmodelledScope("deal conditions spread over nested groups: whether they must hold on the same deal is recorded only for one And group");
    }
    const tests = children.filter((c) => !isDealLeaf(c)).map((c) => filterTest(c, entity, scope));
    // One And group's deal leaves match one deal, as one opportunities.exists(…) does; an Or is met by any one of them.
    const dealTests = leaves.map(dealLeafTest);
    if (dealTests.length) tests.push(companyHasDeal((d) => (or ? dealTests.some((t) => t(d)) : dealTests.every((t) => t(d)))));
    return or ? (r) => tests.some((i) => i(r)) : (r) => tests.every((i) => i(r));
  }
  if (n.type !== "BinOp") {
    if (n.type === "ColOp" && pathOf(n)[0] === "opportunity") throw new InvalidScope('a ColOp cannot collect "opportunity"; put the deal fields\' BinOps directly in the And group');
    throw new UnmodelledScope(`${n.type} filters (collections and aggregates)`);
  }
  if (isDealLeaf(n)) return filterTest({ type: "GroupOp", combinationMode: "And", items: [n] }, entity, scope);
  const key = ownField(n, entity);
  assertField(scope, key);
  const value = (r: TwinRecord): Value => (key === "id" ? r.id : (r.fields[key] ?? null));
  const target = n.value;
  if (DATE_OPS.test(String(n.operator))) {
    if (scope.types.get(key) !== "date") throw new UnmodelledScope(`the ${n.operator} operator on "${key}", which is not a date field`);
    if (/^Not/.test(n.operator!)) throw new UnmodelledScope(`the ${n.operator} operator on "${key}", which is blank on every record: whether Clay matches a blank is not recorded`);
    if (/^Within/.test(n.operator!)) windowOf(n);
    else instantOf(n);
    return () => false;
  }
  switch (n.operator) {
    case "Equal": return (r) => value(r) === target;
    case "NotEqual": return (r) => value(r) !== target;
    case "Contain": return (r) => lower(value(r)).includes(lower(target));
    case "NotContain": return (r) => !lower(value(r)).includes(lower(target));
    case "ContainAny": return (r) => (Array.isArray(target) ? target : [target]).some((t) => lower(value(r)).includes(lower(t)));
    case "StartsWith": return (r) => lower(value(r)).startsWith(lower(target));
    case "EndsWith": return (r) => lower(value(r)).endsWith(lower(target));
    case "Empty": return (r) => blank(value(r));
    case "NotEmpty": return (r) => !blank(value(r));
    case "GreaterThan": return (r) => value(r) !== null && Number(value(r)) > Number(target);
    case "LessThan": return (r) => value(r) !== null && Number(value(r)) < Number(target);
    case "GreaterThanOrEqual": return (r) => value(r) !== null && Number(value(r)) >= Number(target);
    case "LessThanOrEqual": return (r) => value(r) !== null && Number(value(r)) <= Number(target);
    case "True": return (r) => value(r) === true;
    case "False": return (r) => value(r) === false;
  }
  throw new UnmodelledScope(`the ${String(n.operator)} operator`);
}

/** The ids of an entity's records that match a filter AST, ascending. `fields` are the workspace's own fields of the entity. */
export function matchFilter(entity: EntityType, filter: unknown, fields: FieldTypes = NO_FIELDS): number[] {
  return RECORDS[entity].filter(filterTest(filter, entity, scopeOf(entity, fields))).map((r) => r.id);
}
