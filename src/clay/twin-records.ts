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

/** The query or filter is malformed: live Clay answers validation_error. */
export class InvalidScope extends Error {}
/** The query or filter is valid Clay but beyond what the twin models: exit 80, never a guess. */
export class UnmodelledScope extends Error {}

type Test = (r: TwinRecord) => boolean;
type Token = { kind: "string" | "number" | "op" | "word"; text: string };

const KEYWORDS = new Set(["and", "or", "not", "in", "is_null", "is_not_null", "contains", "starts_with", "ends_with", "true", "false", "null"]);
const TOKEN = /\s*(?:("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(-?\d+(?:\.\d+)?)|(<=|>=|<>|!=|=|<|>|\(|\)|,)|([A-Za-z_][\w.]*))/y;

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

/** The predicate after `where`, evaluated over one record. Supports comparisons, in, null tests, contains, and/or/not. */
function compileWhere(text: string, entity: EntityType): Test {
  const tokens = tokenize(text);
  let at = 0;
  const peek = () => tokens[at];
  const word = (w: string) => peek()?.kind === "word" && peek()!.text.toLowerCase() === w;
  const known = new Set(["id", ...RECORDS[entity].flatMap((r) => Object.keys(r.fields))]);

  const operand = (): ((r: TwinRecord) => Value) => {
    const t = tokens[at++];
    if (!t) throw new InvalidScope("the query ends where a value was expected");
    if (t.kind === "string") return () => t.text;
    if (t.kind === "number") return () => Number(t.text);
    if (t.kind !== "word") throw new InvalidScope(`unexpected "${t.text}"`);
    const lower = t.text.toLowerCase();
    if (lower === "true" || lower === "false") return () => lower === "true";
    if (lower === "null") return () => null;
    if (t.text.includes(".") || peek()?.text === "(") throw new UnmodelledScope(`the twin does not model "${t.text}" (relationship, activity or function predicates)`);
    if (KEYWORDS.has(lower) || !known.has(t.text)) throw new InvalidScope(`unknown field "${t.text}" on ${entity}`);
    return (r) => (t.text === "id" ? r.id : (r.fields[t.text] ?? null));
  };

  const list = (): Value[] => {
    if (tokens[at++]?.text !== "(") throw new InvalidScope("in needs a parenthesized list");
    const values: Value[] = [];
    for (;;) {
      values.push(operand()({ id: 0, fields: {} }));
      const t = tokens[at++];
      if (t?.text === ")") return values;
      if (t?.text !== ",") throw new InvalidScope("the list is not closed");
    }
  };

  const comparison = (): Test => {
    const left = operand();
    const t = tokens[at++];
    if (!t) throw new InvalidScope("a comparison needs an operator");
    const op = t.text.toLowerCase();
    if (op === "is_null") return (r) => left(r) === null;
    if (op === "is_not_null") return (r) => left(r) !== null;
    if (op === "in") {
      const values = list();
      return (r) => values.includes(left(r));
    }
    if (op === "not" && tokens[at]?.text.toLowerCase() === "in") {
      at++;
      const values = list();
      return (r) => !values.includes(left(r));
    }
    const right = operand();
    const lower = (v: Value) => String(v ?? "").toLowerCase();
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
    throw new InvalidScope(`unknown operator "${t.text}"`);
  };

  const unary = (): Test => {
    if (word("not")) {
      at++;
      const inner = unary();
      return (r) => !inner(r);
    }
    if (peek()?.text === "(") {
      at++;
      const inner = or();
      if (tokens[at++]?.text !== ")") throw new InvalidScope("a parenthesis is not closed");
      return inner;
    }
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
  if (at < tokens.length) throw new InvalidScope(`unexpected "${tokens[at]!.text}"`);
  return test;
}

/** The entity a DSL query reads, and the ids of the records it matches, ascending. */
export function runQuery(query: string): { entity: EntityType; ids: number[] } {
  const m = /^\s*(?:count|select)\s+from\s+(\w+)\b([\s\S]*)$/i.exec(query);
  if (!m) throw new InvalidScope("a query reads \"count from <entity> [where …]\"");
  const entity = m[1]!.toLowerCase();
  if (entity === "opportunities" || entity === "activities") throw new UnmodelledScope(`the twin does not model ${entity} records`);
  if (entity !== "people" && entity !== "companies") throw new InvalidScope(`unknown entity "${m[1]}"`);
  const rest = m[2]!.replace(/\s+limit\s+\d+\s*$/i, "");
  if (/^\s*$/.test(rest)) return { entity, ids: RECORDS[entity].map((r) => r.id) };
  const where = /^\s*where\b([\s\S]*)$/i.exec(rest);
  if (!where) throw new UnmodelledScope("the twin models only where clauses");
  const test = compileWhere(where[1]!, entity);
  return { entity, ids: RECORDS[entity].filter(test).map((r) => r.id) };
}

const NODE_TYPES = ["GroupOp", "BinOp", "ColOp", "AggOp"];

/** Whether a value is a filter AST at all: live refuses anything else with validation_error. */
export function assertFilter(filter: unknown): asserts filter is Record<string, unknown> {
  const type = (filter as { type?: unknown } | null)?.type;
  if (typeof filter !== "object" || filter === null || typeof type !== "string" || !NODE_TYPES.includes(type)) {
    throw new InvalidScope("the filter must be an AST whose root is a GroupOp, BinOp, ColOp or AggOp node");
  }
}

function filterTest(node: unknown): Test {
  assertFilter(node);
  const n = node as { type: string; combinationMode?: string; items?: unknown[]; key?: string; operator?: string; value?: unknown };
  if (n.type === "GroupOp") {
    const items = (n.items ?? []).map(filterTest);
    return n.combinationMode === "Or" && items.length ? (r) => items.some((i) => i(r)) : (r) => items.every((i) => i(r));
  }
  if (n.type !== "BinOp") throw new UnmodelledScope(`the twin does not model ${n.type} filters (collections and aggregates)`);
  const key = String(n.key ?? "");
  const value = (r: TwinRecord): Value => (key === "id" ? r.id : (r.fields[key] ?? null));
  const lower = (v: unknown) => String(v ?? "").toLowerCase();
  const target = n.value;
  switch (n.operator) {
    case "Equal": return (r) => value(r) === target;
    case "NotEqual": return (r) => value(r) !== target;
    case "Contain": return (r) => lower(value(r)).includes(lower(target));
    case "NotContain": return (r) => !lower(value(r)).includes(lower(target));
    case "ContainAny": return (r) => (Array.isArray(target) ? target : [target]).some((t) => lower(value(r)).includes(lower(t)));
    case "StartsWith": return (r) => lower(value(r)).startsWith(lower(target));
    case "EndsWith": return (r) => lower(value(r)).endsWith(lower(target));
    case "Empty": return (r) => value(r) === null || value(r) === "";
    case "NotEmpty": return (r) => value(r) !== null && value(r) !== "";
    case "GreaterThan": return (r) => value(r) !== null && Number(value(r)) > Number(target);
    case "LessThan": return (r) => value(r) !== null && Number(value(r)) < Number(target);
    case "GreaterThanOrEqual": return (r) => value(r) !== null && Number(value(r)) >= Number(target);
    case "LessThanOrEqual": return (r) => value(r) !== null && Number(value(r)) <= Number(target);
    case "True": return (r) => value(r) === true;
    case "False": return (r) => value(r) === false;
  }
  throw new UnmodelledScope(`the twin does not model the ${String(n.operator)} operator`);
}

/** The ids of an entity's records that match a filter AST, ascending. */
export function matchFilter(entity: EntityType, filter: unknown): number[] {
  const test = filterTest(filter);
  return RECORDS[entity].filter(test).map((r) => r.id);
}
