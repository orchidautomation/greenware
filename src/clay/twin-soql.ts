import { publishedField } from "./soql-fields.ts";
import { ANY_ONE, ANY_TEXT, resolveField, soqlDoubts, soqlRange, type SoqlCondition, type SoqlQuery, soqlTests, type SoqlValue, withSubqueries } from "./soql.ts";
import { withCase } from "./twin-record-types.ts";

/**
 * Answers a SOQL query that `parseSoql` and `soqlProblems` passed from the few records of twin-crm.ts. ASSUMED: a date
 * literal is worked out in UTC, with weeks starting on Sunday, and `soqlAssumed` says so in the step's result. Salesforce
 * uses the locale and time zone of the connected user.
 */
type Value = string | number | boolean | null;
export type Row = Record<string, Value>;
export type Tables = Record<string, () => Row[]>;

const lower = (v: unknown) => String(v ?? "").toLowerCase();
export const named = <T>(all: Record<string, T>, name: string): string | undefined => Object.keys(all).find((k) => k.toLowerCase() === name.toLowerCase());
/**
 * A Salesforce Id is 15 characters whose letter case counts, or the same 15 and a 3-character "case-insensitive
 * extension" (the SOAP API guide's MALFORMED_ID), which says which letters are capitals. So an 18-character Id in another
 * letter case is the same record, and a 15-character one isn't.
 */
export function sameId(a: unknown, b: unknown): boolean {
  const [x, y] = [String(a ?? "").trim(), String(b ?? "").trim()];
  if (!x || !y) return false;
  if (x.length === 18 && y.length === 18) return x.toLowerCase() === y.toLowerCase();
  return x.slice(0, 15) === y.slice(0, 15) || withCase(x) === withCase(y);
}

const held = (tables: Tables, object: string) => tables[object]!()[0] ?? {};
/** The objects a relationship can lead to here: one, or any of them when Salesforce answers from its Name object. */
const targets = (tables: Tables, to: string) => (to === "Name" ? Object.keys(tables) : [named(tables, to)].filter((x) => x !== undefined));

/** Why simulated Salesforce can't answer for this field, or null when it can. */
function fieldGap(tables: Tables, object: string, path: string[]): string | null {
  let on = [object];
  let poly = false;
  for (const [i, part] of path.entries()) {
    if (i === path.length - 1) {
      if (on.some((o) => named(held(tables, o), part)) && (!poly || publishedField("Name", part))) return null;
      return `the field ${path.join(".")} on ${object} (${i ? `${path.slice(0, -1).join(".")} holds` : "it holds"} ${poly ? "Id, Name, Email and IsActive" : on.flatMap((o) => Object.keys(held(tables, o))).join(", ")})`;
    }
    const link = on.length === 1 ? publishedField(on[0]!, `${part}Id`) : undefined;
    if (!link?.to || !named(held(tables, on[0]!), link.name)) return `${path.join(".")} on ${object} (it follows ${Object.keys(held(tables, object)).flatMap((k) => (publishedField(object, k)?.to ? [k.slice(0, -2)] : [])).join(", ") || "no relationship"})`;
    poly = link.to === "Name";
    on = targets(tables, link.to);
    if (!on.length) return `${path.join(".")} on ${object}`;
  }
  return null;
}

/** What a valid query asks for that simulated Salesforce doesn't hold or work out, by name. Real Salesforce answers it. */
export function soqlGaps(q: SoqlQuery, tables: Tables): string[] {
  const object = named(tables, q.object);
  const out = [...new Set([...q.beyond, ...soqlDoubts(q)])].map((x) => `${x} in a SOQL query`);
  if (!object) return [...new Set([...(q.object || !out.length ? [`the Salesforce object ${JSON.stringify(q.object)} (it holds ${Object.keys(tables).join(", ")})`] : []), ...out])];
  const tests = soqlTests(q.where);
  for (const path of [...q.fields, ...tests.filter((t) => !t.fn).map((t) => t.field), ...q.orderBy.map((o) => o.field)]) out.push(fieldGap(tables, object, path) ?? "");
  // select_orderby: a picklist sorts in the order its setup gives, which nothing here records.
  for (const o of q.orderBy) if (resolveField(object, o.field).type === "picklist") out.push(`the order of ${o.field.join(".")}, a list whose order each Salesforce sets for itself`);
  for (const t of tests) for (const v of t.values) {
    if (v.kind === "range" && !soqlRange(v.name, v.n)) out.push(`${v.name}${v.n === undefined ? "" : `:${v.n}`} (${/FISCAL/.test(v.name) ? "it depends on the client's fiscal year" : "Salesforce's own pages disagree on where it starts"})`);
    if (v.kind === "currency") out.push(`the amount ${v.text}`);
  }
  for (const t of tests) if (t.subquery) out.push(...soqlGaps(t.subquery, tables));
  return [...new Set(out.filter(Boolean))];
}

/** What the answer rests on that a client's Salesforce may do otherwise, or "" when nothing does. */
export function soqlAssumed(q: SoqlQuery): string {
  const named = withSubqueries(q).flatMap((one) => soqlTests(one.where)).flatMap((t) => t.values.flatMap((v) => (v.kind === "range" ? [v.name] : [])));
  return named.length ? `ASSUMED: ${[...new Set(named)].join(" and ")} ${named.length > 1 ? "are" : "is"} worked out in UTC${named.some((x) => /WEEK/.test(x)) ? ", with weeks that start on Sunday" : ""}. Salesforce uses the time zone and locale of the connected user` : "";
}

/** SOQL's LIKE: `%` is any text, `_` one character. It goes back only to the last `%`, so no pattern is slow. */
export function like(text: string, pattern: string): boolean {
  const same = (p: string, c: string) => p === "_" || (p === ANY_TEXT ? "%" : p === ANY_ONE ? "_" : p) === c;
  let at = 0;
  let p = 0;
  let star = -1;
  let from = 0;
  while (at < text.length) {
    if (pattern[p] === "%") {
      star = p++;
      from = at;
    } else if (p < pattern.length && same(pattern[p]!, text[at]!)) {
      p++;
      at++;
    } else if (star >= 0) {
      p = star + 1;
      at = ++from;
    } else return false;
  }
  return !pattern.slice(p).replace(/%/g, "");
}

const DAY = 86_400_000;
const NOTHING = { from: Number.NaN, to: Number.NaN };
/** The first and last moment a date value covers. */
function span(v: SoqlValue): { from: number; to: number } {
  if (v.kind === "date") return { from: v.at, to: v.at + DAY - 1 };
  if (v.kind === "datetime") return { from: v.at, to: v.at + 999 };
  if (v.kind !== "range") return NOTHING;
  const days = soqlRange(v.name, v.n);
  return days ? { from: days.from * DAY, to: (days.to + 1) * DAY - 1 } : NOTHING;
}

/** One comparison. A `!=` or NOT IN keeps a record whose field is empty, and any other comparison with a value drops it. */
function holds(op: string, got: Value, v: SoqlValue, type: string | null): boolean {
  if (op === "!=") return !holds("=", got, v, type);
  // null: a boolean's null is false.
  if (v.kind === "null") return op === "=" && (got === null || got === false);
  if (got === null) return false;
  if (op === "LIKE") return v.kind === "text" && like(lower(got), lower(v.text));
  if (type === "date" || type === "datetime") {
    const at = Date.parse(String(got));
    const { from, to } = span(v);
    // select_dateformats: `=` is inside the range, and `<` and `>` are on either side of it.
    return op === "=" ? at >= from && at <= to : op === "<" ? at < from : op === "<=" ? at <= to : op === ">" ? at > to : at >= from;
  }
  const want = v.kind === "text" ? v.text : v.kind === "number" ? v.number : v.kind === "boolean" ? v.value : null;
  if (want === null) return false;
  if (type === "id" || type === "ref") return op === "=" && sameId(got, want);
  const [a, b] = typeof got === "string" ? [lower(got), lower(want)] : [Number(got), Number(want)];
  return op === "=" ? a === b : op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
}

type ById = (object: string, id: Value) => Row | undefined;
/** Each table's rows by Id, read once. Every Id in the tables has 18 characters, so its letter case doesn't matter. */
function rowsById(tables: Tables): ById {
  const all = new Map<string, Map<string, Row>>();
  return (object, id) => {
    let rows = all.get(object);
    if (!rows) all.set(object, (rows = new Map(tables[object]!().map((r) => [lower(r.Id), r]))));
    return rows.get(lower(id));
  };
}

/** The rows of a query's object that its WHERE keeps, and how to read a field of one. */
function matching(q: SoqlQuery, tables: Tables, byId: ById, assumed: Set<string>) {
  const object = named(tables, q.object)!;
  /** The related record a path leads to, and the object it is. */
  const follow = (row: Row, path: string[]): Row | null => {
    let at: Row | null = row;
    let on = object;
    for (const part of path) {
      const link = publishedField(on, `${part}Id`)!;
      const by: Value = at?.[link.name] ?? null;
      at = null;
      for (const t of targets(tables, link.to!)) {
        const hit: Row | undefined = byId(t, by);
        if (hit) [at, on] = [hit, t];
      }
      if (!at) return null;
    }
    return at;
  };
  const column = (path: string[]) => {
    const { type, path: names } = resolveField(object, path);
    const get = (row: Row): Value => {
      const at = follow(row, names.slice(0, -1));
      const value = at ? (at[named(at, names.at(-1)!) ?? ""] ?? null) : null;
      // relationships_lookup: "Boolean fields on outer-joined objects are treated as false when no records match", and
      // an empty one is false too. Any other field of a missing record is null, as an empty field of the record itself.
      return value === null && type === "boolean" ? false : value;
    };
    return { type, names, get };
  };
  const passes = (c: SoqlCondition): ((row: Row) => boolean) => {
    if ("not" in c) {
      const inner = passes(c.not);
      return (row) => !inner(row);
    }
    if ("all" in c) {
      const each = c.all.map(passes);
      return (row) => each.every((x) => x(row));
    }
    if ("any" in c) {
      const each = c.any.map(passes);
      return (row) => each.some((x) => x(row));
    }
    const { type, get } = column(c.test.field);
    const { op, values, subquery } = c.test;
    if (subquery) {
      const name = c.test.field.join(".");
      const inside = matching(subquery, tables, byId, assumed);
      const [path] = subquery.fields as [string[]];
      const found = inside.rows.map(inside.column(path).get);
      const ids = new Set(found.filter((v) => v !== null).map(lower));
      if (op === "IN") return (row) => ids.has(lower(get(row))); // A blank matches nothing: none is in `ids`.
      // The reference doesn't say what a blank does on either side of NOT IN (SELECT …).
      if (ids.size < new Set(found.map(lower)).size) assumed.add(`ASSUMED: a blank ${path.join(".")} on ${subquery.object} leaves nothing out of ${name} NOT IN (SELECT …). Salesforce's reference doesn't say, so add ${path.join(".")} != null inside the brackets`);
      return (row) => {
        if (get(row) === null) assumed.add(`ASSUMED: ${name} NOT IN (SELECT …) keeps a record with no ${name}. Salesforce's reference doesn't say, so add ${name} != null to leave those out, or look them up in a step of their own`);
        return !ids.has(lower(get(row)));
      };
    }
    if (op === "IN" || op === "NOT IN") return (row) => values.some((v) => holds("=", get(row), v, type)) === (op === "IN");
    return (row) => holds(op, get(row), values[0]!, type);
  };
  return { rows: tables[object]!().filter(q.where ? passes(q.where) : () => true), column, follow };
}

/**
 * The rows a query without gaps returns, with a related record's fields under its name, as Salesforce nests them.
 * `assumed` is given what the answer rests on and the reference doesn't settle, once a record turns on it.
 */
export function answerSoql(q: SoqlQuery, tables: Tables, assumed = new Set<string>()): Record<string, unknown>[] {
  const { rows: kept, column, follow } = matching(q, tables, rowsById(tables), assumed);
  const sorts = q.orderBy.map((o) => ({ ...o, ...column(o.field) }));
  const rows = kept.sort((a, b) => {
    for (const s of sorts) {
      const [x, y] = [s.get(a), s.get(b)];
      if (x === y) continue;
      if (x === null || y === null) {
        // select_orderby: empty values come first unless the query says otherwise, and a relationship field ignores what it says.
        const first = s.type === "ref" || s.nulls !== "last";
        return (x === null) === first ? -1 : 1;
      }
      const [m, n] = typeof x === "string" ? [x.toUpperCase(), String(y).toUpperCase()] : [Number(x), Number(y)];
      if (m !== n) return m < n === s.descending ? 1 : -1;
    }
    return 0;
  });
  const columns = q.fields.map(column);
  const from = q.offset ?? 0;
  return rows.slice(from, q.limit === undefined ? undefined : from + q.limit).map((row) => {
    const out: Record<string, unknown> = {};
    for (const { names, get } of columns) {
      let at = out;
      for (const [i, name] of names.entries()) {
        if (i === names.length - 1) at[name] = get(row);
        // A record with no owner has no Owner, rather than one with empty fields.
        else if (!follow(row, names.slice(0, i + 1))) {
          at[name] = null;
          break;
        } else at = (at[name] ??= {}) as Record<string, unknown>;
      }
    }
    return out;
  });
}
