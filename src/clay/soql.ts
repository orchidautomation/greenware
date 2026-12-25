import { type FieldType, publishedField, publishedObject } from "./soql-fields.ts";

/**
 * Reads a SOQL query by the rules Salesforce publishes, for the plan check (src/core/plan-queries.ts) and simulated
 * Salesforce (twin-crm.ts). `parseSoql` refuses what the grammar doesn't allow and `soqlProblems` what the fields don't.
 * A form Salesforce accepts is never refused: what is only beyond the simulator is listed in `beyond`.
 *
 * Source: the SOQL and SOSL Reference and the Object Reference, API 67.0, read 2026-12-25. Each rule names its page:
 * developer.salesforce.com/docs/get_document_content/soql_sosl/<page>.htm/en-us/264.0, less `sforce_api_calls_soql_`.
 * The codes are those of the SOAP API guide's ExceptionCode list. Which code a wrong ID or a wrongly typed value gets
 * is not published there: INVALID_QUERY_FILTER_OPERATOR and INVALID_FIELD are general knowledge of Salesforce.
 */
export type SoqlCode = "MALFORMED_QUERY" | "INVALID_FIELD" | "INVALID_TYPE" | "INVALID_QUERY_FILTER_OPERATOR" | "NUMBER_OUTSIDE_VALID_RANGE";

/** Salesforce refuses the query. `fix` is a form that works. */
export class SoqlRefused extends Error {
  constructor(readonly code: SoqlCode, message: string, readonly fix = "") {
    super(message);
  }
}
/** The query has a gap where a whole field, clause or object belongs, so there is nothing yet to read. */
export class SoqlUnwritten extends Error {}

/** Stands for a value a step fills in. The plan check puts it where the plan has `{{domain}}`. */
export const FILLED = "\uE000";
/** An escaped `\\%` and `\\_` of a LIKE value: the character itself, not a wildcard. */
export const ANY_TEXT = "\uE001";
export const ANY_ONE = "\uE002";

export type SoqlValue =
  | { kind: "text"; text: string; filled: boolean }
  | { kind: "number"; number: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "null" }
  | { kind: "date" | "datetime"; at: number; text: string }
  | { kind: "range"; name: string; n?: number }
  | { kind: "currency"; text: string }
  | { kind: "filled" };
export interface SoqlTest {
  field: string[];
  /** A function around the field, such as CALENDAR_YEAR. */
  fn?: string;
  op: string;
  values: SoqlValue[];
  subquery?: SoqlQuery;
}
export type SoqlCondition = { all: SoqlCondition[] } | { any: SoqlCondition[] } | { not: SoqlCondition } | { test: SoqlTest };
export interface SoqlQuery {
  object: string;
  fields: string[][];
  where?: SoqlCondition;
  orderBy: { field: string[]; descending: boolean; nulls?: "first" | "last" }[];
  limit?: number;
  offset?: number;
  /** What Salesforce answers and the simulator doesn't, by name. */
  beyond: string[];
}

type Word = { text: string; value?: SoqlValue; symbol?: true };

/** select_dateformats. The bare literals, and those that need `:n`. */
const RANGES = new Set("YESTERDAY TODAY TOMORROW LAST_WEEK THIS_WEEK NEXT_WEEK LAST_MONTH THIS_MONTH NEXT_MONTH LAST_90_DAYS NEXT_90_DAYS THIS_QUARTER LAST_QUARTER NEXT_QUARTER THIS_YEAR LAST_YEAR NEXT_YEAR THIS_FISCAL_QUARTER LAST_FISCAL_QUARTER NEXT_FISCAL_QUARTER THIS_FISCAL_YEAR LAST_FISCAL_YEAR NEXT_FISCAL_YEAR".split(" "));
const COUNTED = /^(?:(?:LAST|NEXT)_N_(?:DAYS|WEEKS|MONTHS|QUARTERS|YEARS|FISCAL_QUARTERS|FISCAL_YEARS)|N_(?:DAYS|WEEKS|MONTHS|QUARTERS|YEARS|FISCAL_QUARTERS|FISCAL_YEARS)_AGO)$/;
/** select_date_functions, select_agg_functions, select_tolabel, select_format, geolocate, select_fields. */
const DATE_FUNCTIONS = new Set("CALENDAR_MONTH CALENDAR_QUARTER CALENDAR_YEAR DAY_IN_MONTH DAY_IN_WEEK DAY_IN_YEAR DAY_ONLY FISCAL_MONTH FISCAL_QUARTER FISCAL_YEAR HOUR_IN_DAY WEEK_IN_MONTH WEEK_IN_YEAR".split(" "));
const AGGREGATES = new Set("AVG COUNT COUNT_DISTINCT MIN MAX SUM".split(" "));
const FUNCTIONS = new Set([...DATE_FUNCTIONS, ...AGGREGATES, "TOLABEL", "FORMAT", "CONVERTCURRENCY", "CONVERTTIMEZONE", "DISTANCE", "GEOLOCATION", "FIELDS", "GROUPING"]);
/** select, in the order its syntax gives them. */
const CLAUSES = ["USING", "WHERE", "WITH", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET", "FOR", "UPDATE", "SET"];
/** alias: these can't name an object's alias. */
const KEYWORDS = new Set("AND ASC DESC EXCLUDES FIRST FROM GROUP HAVING IN INCLUDES LAST LIKE LIMIT NOT NULL NULLS OR SELECT USING WHERE WITH ORDER BY OFFSET FOR UPDATE SET".split(" "));

const upper = (x: string | undefined) => (x ?? "").toUpperCase();
const syntax = (message: string, fix = "") => new SoqlRefused("MALFORMED_QUERY", message, fix);
const near = (query: string, at: number) => JSON.stringify(query.slice(at).trim().slice(0, 30).replaceAll(FILLED, "…"));

/** select_quotedstringescapes, select_reservedcharacters. Only LIKE knows `\%` and `\_`, so they stay marked. */
function readText(query: string, start: number): { value: SoqlValue; end: number } {
  let text = "";
  for (let at = start + 1; at < query.length; at++) {
    const c = query[at]!;
    if (c === "'") return { value: { kind: "text", text, filled: text.includes(FILLED) }, end: at + 1 };
    if (c !== "\\") {
      text += c;
      continue;
    }
    const code = /^u([0-9a-fA-F]{4})/.exec(query.slice(at + 1, at + 6));
    const next = query[++at] ?? "";
    if (code) {
      text += String.fromCharCode(Number.parseInt(code[1]!, 16));
      at += 4;
    } else if (/[nrtbf]/i.test(next)) text += { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }[next.toLowerCase()]!;
    else if (/["'\\]/.test(next)) text += next;
    else if (next === "%" || next === "_") text += next === "%" ? ANY_TEXT : ANY_ONE;
    else throw syntax(`\\${next} is not an escape Salesforce knows, near ${near(query, start)}`, "write a backslash inside a value as \\\\ and an apostrophe as \\'");
  }
  throw syntax(`a quoted value is not closed near ${near(query, start)}`, "close it with ', and write an apostrophe inside a value as \\' (O\\'Brien)");
}

const DAY = 86_400_000;
const FIRST_DATE = Date.UTC(1700, 0, 1);
const LAST_DATE = Date.UTC(4000, 11, 31);
/** select_dateformats: YYYY-MM-DD, or YYYY-MM-DDThh:mm:ss with Z or an offset; 1700-01-01 to 4000-12-31. */
function readDate(text: string): SoqlValue {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d))?$/i.exec(text);
  const day = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!m || day!.toISOString().slice(0, 10) !== text.slice(0, 10) || (m[4] && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59))) {
    throw syntax(`${text} is not a date Salesforce reads`, "write a date as 2026-01-31 and a date and time as 2026-01-31T09:00:00Z, with no quotes");
  }
  const at = m[4] ? Date.parse(text.toUpperCase()) : day!.getTime();
  if (at < FIRST_DATE || at > LAST_DATE) throw syntax(`${text} is outside the dates Salesforce holds, 1700-01-01 to 4000-12-31`);
  return { kind: m[4] ? "datetime" : "date", at, text };
}

/** An amount in a currency of its own, such as USD5000. */
const CURRENCY = /[A-Z]{3}\d+(?:\.\d+)?(?![\w.])/y;
const NAME = /[A-Za-z_][\w]*(?:\s*\.\s*[A-Za-z_]\w*)*/y;
const DATE = /\d{4}-\d\d?-\d\d?(?:T[\d:.]*(?:Z|[+-][\d:]*)?)?(?![\w])/iy;
const NUMBER = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?![\w.])/y;
const SYMBOL = /!=|<>|<=|>=|[=<>(),]/y;

function read(query: string): Word[] {
  const out: Word[] = [];
  const take = (re: RegExp, at: number) => {
    re.lastIndex = at;
    return re.exec(query)?.[0];
  };
  for (let at = 0; at < query.length; ) {
    const c = query[at]!;
    let text: string | undefined;
    if (/\s/.test(c)) at++;
    else if (c === "'") {
      const got = readText(query, at);
      out.push({ text: query.slice(at, got.end), value: got.value });
      at = got.end;
    } else if (c === FILLED) {
      out.push({ text: "a filled-in value", value: { kind: "filled" } });
      at++;
    } else if ((text = take(DATE, at))) {
      out.push({ text, value: readDate(text) });
      at += text.length;
    } else if ((text = take(NUMBER, at))) {
      out.push({ text, value: { kind: "number", number: Number(text) } });
      at += text.length;
    } else if ((text = take(CURRENCY, at))) {
      out.push({ text });
      at += text.length;
    } else if ((text = take(NAME, at))) {
      at += text.length;
      const count = COUNTED.test(upper(text)) || RANGES.has(upper(text)) ? /^\s*:\s*(\d+|\uE000)/.exec(query.slice(at)) : null;
      if (count) at += count[0].length;
      out.push({ text: text.replace(/\s/g, ""), ...rangeOf(text, count?.[1]) });
    } else if ((text = take(SYMBOL, at))) {
      out.push({ text, symbol: true });
      at += text.length;
    } else throw unreadable(query, at);
  }
  return out;
}

function unreadable(query: string, at: number): SoqlRefused {
  const c = query[at]!;
  if (c === '"' || c === "\u201C" || c === "\u2018" || c === "\u2019") return syntax(`${c} doesn't quote a value in SOQL, near ${near(query, at)}`, "use straight single quotes: Name = 'Acme'"); // select_conditionexpression
  if (c === "*") return syntax("SOQL has no SELECT *", "name each field, as in SELECT Id, Name FROM Account"); // select_fields
  if (c === ":") return syntax(`a value starting with : is an Apex variable, near ${near(query, at)}`, "put the value itself in the query, in single quotes"); // select
  if (c === ";") return syntax("a SOQL query has no closing semicolon", "leave the ; out");
  return syntax(`the query can't be read near ${near(query, at)}`, "a date is written 2026-01-31, and any other value in single quotes, with an apostrophe inside it as \\'");
}

/** A date literal, or nothing for any other name. */
function rangeOf(text: string, n: string | undefined): { value?: SoqlValue } {
  const name = upper(text);
  if (COUNTED.test(name)) {
    if (n === undefined) throw syntax(`${name} needs a number of its own`, `${name}:30`);
    return { value: n === FILLED ? { kind: "range", name } : { kind: "range", name, n: Number(n) } };
  }
  if (!RANGES.has(name)) return {};
  if (n !== undefined) throw syntax(`${name} takes no number`, name.startsWith("THIS_") ? name : `${name}, or LAST_N_DAYS:${n}`);
  return { value: { kind: "range", name } };
}

/** Whether a function takes or gives what only a query with GROUP BY can select. */
const aggregate = (name: string) => AGGREGATES.has(upper(name));

export function parseSoql(query: string): SoqlQuery {
  if (query.length > 100_000) throw syntax("the query is longer than the 100,000 characters Salesforce takes"); // select
  const all = read(query);
  const p = new Parser(all);
  const out = p.query();
  if (p.left) throw p.unexpected();
  return out;
}

class Parser {
  private at = 0;
  constructor(private readonly words: Word[]) {}

  get left(): boolean {
    return this.at < this.words.length;
  }
  private word(ahead = 0): Word | undefined {
    return this.words[this.at + ahead];
  }
  /** Whether the next word is this keyword or symbol, and not a value. */
  private is(text: string, ahead = 0): boolean {
    const w = this.word(ahead);
    return !!w && !w.value && upper(w.text) === text;
  }
  private eat(text: string): boolean {
    if (!this.is(text)) return false;
    this.at++;
    return true;
  }
  unexpected(expected = ""): Error {
    const w = this.word();
    if (w?.value?.kind === "filled") return new SoqlUnwritten("a step fills in part of the query itself");
    const got = w ? JSON.stringify(w.text.replaceAll(FILLED, "…")) : "the end of the query";
    const word = upper(w?.text);
    const known = {
      BETWEEN: ["SOQL has no BETWEEN", "CloseDate >= 2026-01-01 AND CloseDate <= 2026-03-31"],
      IS: ["SOQL has no IS NULL", "Email = null, or Email != null"],
      AS: ["SOQL has no AS", "leave AS out"],
      JOIN: ["SOQL has no JOIN", "read a related record's field through its name: Account.Name"],
      AND: ["AND, OR and NOT can't be mixed without brackets", "A = 1 AND (B = 2 OR C = 3)"],
      OR: ["AND, OR and NOT can't be mixed without brackets", "A = 1 AND (B = 2 OR C = 3)"],
      NOT: ["AND, OR and NOT can't be mixed without brackets", "A = 1 AND (NOT B = 2)"],
    }[word];
    if (known) return syntax(`${known[0]}, near ${got}`, known[1]);
    if (CLAUSES.includes(word)) return syntax(`${word} is in the wrong place`, "the order is SELECT, FROM, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, OFFSET");
    if (word === "ALL") return syntax("ALL ROWS works only inside Apex", "leave it out");
    return syntax(`the query has ${got} ${expected ? `where ${expected} belongs` : "where nothing more can follow"}`, expected === "a value" ? "put text in single quotes: StageName = 'Closed Won'" : "");
  }
  private expect(text: string): void {
    if (!this.eat(text)) throw this.unexpected(text);
  }
  private name(what: string): string {
    const w = this.word();
    // A date literal's name can be a field's own name, but a keyword never is.
    if (!w || w.symbol || (w.value && w.value.kind !== "range") || KEYWORDS.has(upper(w.text))) throw this.unexpected(what);
    this.at++;
    return w.text;
  }
  private list<T>(item: () => T): T[] {
    const out = [item()];
    while (this.eat(",")) out.push(item());
    return out;
  }
  /** Passes over the words up to one of these at this depth, or the bracket that closes it. */
  private skipTo(...ends: string[]): void {
    for (let depth = 0; this.left; this.at++) {
      if (this.is("(")) depth++;
      else if (this.is(")") && depth-- === 0) return;
      else if (depth === 0 && ends.some((e) => this.is(e))) return;
    }
  }
  /** `(` has been read: passes over the arguments and their `)`, and returns the first when it is a plain name. */
  private args(fn: string): string {
    if (!FUNCTIONS.has(upper(fn))) throw syntax(`SOQL has no function ${fn}()`, "compare the plain field, and work out anything else in a code step");
    const first = this.word();
    this.skipTo();
    this.expect(")");
    return first && !first.symbol ? first.text : "";
  }

  query(nested = false): SoqlQuery {
    this.expect("SELECT");
    const beyond: string[] = [];
    if (this.is("DISTINCT") && !this.is(",", 1) && !this.is("FROM", 1)) throw syntax("SOQL has no DISTINCT", "GROUP BY the field, or drop the repeats in a code step"); // select_groupby
    const fields: string[][] = [];
    const used: string[] = [];
    let named = false;
    let counted = false;
    let grouped = "";
    let unbounded = "";
    this.list(() => {
      if (this.eat("(")) {
        if (!this.is("SELECT")) throw this.unexpected("a subquery");
        this.query(true);
        this.expect(")");
        beyond.push("a subquery in SELECT");
        return;
      }
      if (this.eat("TYPEOF")) {
        this.skipTo("END", "FROM");
        this.expect("END");
        beyond.push("TYPEOF");
        return;
      }
      const name = this.name("a field");
      if (this.eat("(")) {
        const inside = this.args(name);
        used.push(upper(name));
        beyond.push(`${upper(name)}()`);
        if (upper(name) === "COUNT" && !inside) counted = true;
        else if (aggregate(name)) grouped ||= upper(name);
        else if (DATE_FUNCTIONS.has(upper(name))) named = true;
        if (upper(name) === "FIELDS") {
          if (!["ALL", "CUSTOM", "STANDARD"].includes(upper(inside))) throw syntax(`FIELDS(${inside}) is not a group of fields`, "FIELDS(STANDARD)");
          if (upper(inside) !== "STANDARD") unbounded = upper(inside);
        }
        if (this.word() && !this.word()!.symbol && !this.is("FROM")) this.name("an alias");
        return;
      }
      if (this.word() && !this.word()!.symbol && !this.is("FROM") && !this.word()!.value) {
        const alias = this.word()!.text;
        this.name("a comma");
        named = true;
        used.push(`${name} ${alias}`);
      }
      fields.push(name.split("."));
    });
    if (!this.is("FROM")) throw this.unexpected("a comma or FROM");
    this.at++;
    const object = this.name("an object");
    const next = this.word();
    let alias = "";
    if (next && !next.symbol && !next.value && !CLAUSES.includes(upper(next.text)) && upper(next.text) !== "ALL") {
      this.eat("AS");
      if (this.is("JOIN", 1) || this.is("JOIN")) throw syntax("SOQL has no JOIN", "read a related record's field through its name: Account.Name");
      alias = this.name("an alias");
    }
    if (this.eat(",")) {
      beyond.push("more than one object in FROM");
      this.skipTo(...CLAUSES);
    }
    const local = (path: string[]) => (path.length > 1 && [alias, object].some((x) => x && upper(x) === upper(path[0])) && !(upper(path[0]) !== upper(alias) && publishedField(object, `${path[0]}Id`)) ? path.slice(1) : path);
    if (this.eat("USING")) {
      beyond.push("USING SCOPE");
      this.skipTo(...CLAUSES);
    }
    const where = this.eat("WHERE") ? this.condition(beyond, local) : undefined;
    if (this.eat("WITH")) {
      beyond.push("WITH");
      this.skipTo(...CLAUSES);
    }
    const groups = this.is("GROUP");
    if (this.eat("GROUP")) {
      this.expect("BY");
      beyond.push("GROUP BY");
      this.skipTo(...CLAUSES);
      if (this.eat("HAVING")) this.skipTo(...CLAUSES);
    }
    if (named && !groups) {
      const first = used.find((x) => x.includes(" "));
      if (first) throw syntax(`the query has ${JSON.stringify(first.split(" ")[1])} after the field ${first.split(" ")[0]}: only a query with GROUP BY can rename a field`, "put a comma between two fields"); // select_groupby
      throw syntax("a date function can be selected only when GROUP BY names it too", "select the date field itself"); // select_date_functions
    }
    const orderBy: SoqlQuery["orderBy"] = [];
    if (this.eat("ORDER")) {
      this.expect("BY");
      if (counted) throw syntax("COUNT() can't be used with ORDER BY", "leave ORDER BY out"); // select_count
      this.list(() => {
        const name = this.name("a field to sort by");
        const fn = this.eat("(");
        if (fn) {
          this.args(name);
          beyond.push(`ORDER BY ${upper(name)}()`);
        }
        const descending = this.eat("DESC");
        if (!descending) this.eat("ASC");
        let nulls: "first" | "last" | undefined;
        if (this.eat("NULLS")) {
          nulls = this.eat("FIRST") ? "first" : "last";
          if (nulls === "last") this.expect("LAST");
        }
        if (!fn) orderBy.push({ field: local(name.split(".")), descending, ...(nulls ? { nulls } : {}) });
      });
    }
    const count = (what: string): number | undefined => {
      if (!this.eat(what)) return undefined;
      const v = this.word()?.value;
      if (v?.kind === "filled") {
        this.at++;
        return undefined;
      }
      if (v?.kind !== "number" || !Number.isInteger(v.number) || v.number < 0) throw syntax(`${what} needs a whole number`, `${what} 50`);
      this.at++;
      return v.number;
    };
    const limit = count("LIMIT");
    const offset = count("OFFSET");
    if (offset !== undefined && offset > 2000) throw new SoqlRefused("NUMBER_OUTSIDE_VALID_RANGE", "OFFSET can skip at most 2,000 rows", "sort, then filter past the last row read"); // select_offset
    // select_limit, select_agg_functions. COUNT() alone may have a LIMIT.
    if (grouped && !groups && limit !== undefined) throw syntax(`${grouped}() without GROUP BY can't have a LIMIT`, "leave LIMIT out");
    if (unbounded && !(limit !== undefined && limit <= 200) && !(where && idList(where))) throw syntax(`FIELDS(${unbounded}) needs LIMIT 200 or less`, "name the fields the next step reads"); // select_fields
    if (this.eat("FOR")) {
      const what = ["VIEW", "REFERENCE", "UPDATE"].find((x) => this.eat(x));
      if (!what) throw this.unexpected("VIEW, REFERENCE or UPDATE");
      beyond.push(`FOR ${what}`);
    }
    if (this.is("UPDATE") || this.is("SET")) {
      beyond.push(upper(this.word()!.text));
      this.skipTo();
    }
    if (nested && !this.is(")")) throw this.unexpected(")");
    return { object, fields: fields.map(local), ...(where ? { where } : {}), orderBy, ...(limit === undefined ? {} : { limit }), ...(offset === undefined ? {} : { offset }), beyond };
  }

  /** select_logicaloperators: brackets are required wherever AND, OR and NOT meet. */
  private condition(beyond: string[], local: (path: string[]) => string[]): SoqlCondition {
    const first = this.term(beyond, local);
    const joint = this.is("AND") ? "AND" : this.is("OR") ? "OR" : "";
    if (!joint) return first.condition;
    if (first.negated) throw this.unexpected();
    const parts = [first.condition];
    while (this.is(joint)) {
      this.at++;
      if (this.is("NOT")) throw this.unexpected();
      parts.push(this.term(beyond, local).condition);
    }
    if (joint === "OR" && parts.some((x) => "test" in x && x.test.subquery)) throw syntax("a subquery can't be used with OR", "run two queries"); // select_comparisonoperators
    return joint === "AND" ? { all: parts } : { any: parts };
  }
  private term(beyond: string[], local: (path: string[]) => string[]): { condition: SoqlCondition; negated?: true } {
    if (this.eat("NOT")) return { condition: { not: this.term(beyond, local).condition }, negated: true };
    if (this.eat("(")) {
      const inside = this.condition(beyond, local);
      if (!this.eat(")")) throw this.left ? this.unexpected("a closing bracket") : syntax("a bracket is not closed");
      return { condition: inside };
    }
    return { condition: { test: this.test(beyond, local) } };
  }
  private test(beyond: string[], local: (path: string[]) => string[]): SoqlTest {
    const w = this.word();
    if (w?.value?.kind === "text") throw syntax(`the field name ${w.text} is in quotes`, `${w.text.slice(1, -1)} = …`.replaceAll(FILLED, "…")); // select_conditionexpression
    const name = this.name("a field to compare");
    let field = name;
    const fn = this.eat("(") ? upper(name) : undefined;
    if (fn) {
      field = this.args(name);
      beyond.push(`${fn}() in WHERE`);
    }
    const base = { field: local(field.split(".")), ...(fn ? { fn } : {}) };
    const negated = this.is("NOT") && this.is("IN", 1) && this.eat("NOT");
    const op = this.word();
    if (!op || op.value || !(op.symbol ? /^(?:=|!=|<>|<|<=|>|>=)$/.test(op.text) : ["LIKE", "IN", "INCLUDES", "EXCLUDES"].includes(upper(op.text)))) throw this.unexpected("an operator (=, !=, <, <=, >, >=, LIKE, IN, NOT IN)");
    this.at++;
    if (op.symbol || upper(op.text) === "LIKE") return { ...base, op: op.text === "<>" ? "!=" : upper(op.text), values: [this.value(fn)] };
    const list = negated ? "NOT IN" : upper(op.text);
    if (this.word()?.value?.kind === "filled") {
      this.at++;
      return { ...base, op: list, values: [{ kind: "filled" }] };
    }
    if (!this.eat("(")) throw syntax(`${list} needs its values in brackets`, `${field} ${list} ('a', 'b')`);
    if (list.endsWith("CLUDES")) beyond.push(list);
    if (this.is("SELECT")) {
      beyond.push(`a subquery in ${list}`);
      const subquery = this.query(true);
      this.expect(")");
      return { ...base, op: list, values: [], subquery };
    }
    if (this.is(")")) throw syntax(`${list} () holds no values`, "skip the lookup when the list is empty");
    const values = this.list(() => this.value(fn));
    if (!this.eat(")")) throw this.unexpected("a comma or a closing bracket");
    return { ...base, op: list, values };
  }
  private value(fn?: string): SoqlValue {
    const w = this.word();
    const value = w?.value ?? ({ TRUE: { kind: "boolean", value: true }, FALSE: { kind: "boolean", value: false }, NULL: { kind: "null" } } as Record<string, SoqlValue>)[upper(w?.text)] ?? (w && /^[A-Z]{3}\d+(?:\.\d+)?$/.test(w.text) ? ({ kind: "currency", text: w.text } as const) : undefined);
    if (!w || !value) {
      if (w && !w.symbol && this.is("(", 1)) throw syntax(`${w.text}() can't be a value`, /^(?:TODAY|NOW)$/i.test(w.text) ? "TODAY, with no brackets" : COUNTED.test(upper(w.text)) ? `${upper(w.text)}:30` : "");
      if (w && !w.symbol && !KEYWORDS.has(upper(w.text))) throw syntax(`${JSON.stringify(w.text)} is not in quotes, and is no date, number, true, false or null`, "put text in single quotes: StageName = 'Closed Won'");
      throw this.unexpected("a value");
    }
    if (value.kind === "text" && value.text.length > 4000) throw syntax("a value is longer than the 4,000 characters Salesforce takes in WHERE"); // select_conditionexpression
    if (fn && DATE_FUNCTIONS.has(fn) && value.kind === "range") throw syntax(`${fn}() can't be compared with ${value.name}`, `compare the date field itself: CloseDate = ${value.name}`); // select_date_functions
    this.at++;
    return value;
  }
}

/** select_fields: `Id IN (…)`, or Id tests joined with OR, of at most 200 IDs. */
function idList(c: SoqlCondition): boolean {
  if ("test" in c) return upper(c.test.field.join(".")) === "ID" && ["=", "IN"].includes(c.test.op) && c.test.values.length <= 200;
  return "all" in c ? c.all.some(idList) : "any" in c ? c.any.length <= 200 && c.any.every(idList) : false;
}

/** Every comparison of a condition. */
export const soqlTests = (c: SoqlCondition | undefined): SoqlTest[] => (!c ? [] : "test" in c ? [c.test] : "not" in c ? soqlTests(c.not) : ("all" in c ? c.all : c.any).flatMap(soqlTests));

export const RECORD_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;

export interface SoqlField {
  /** Null for a field Salesforce's reference doesn't list: the client's own, a typo, or one behind an object it doesn't list. */
  type: FieldType | null;
  /** The object the field is on, when known. */
  on?: string;
  /** The names as Salesforce writes them, where known. */
  path: string[];
}
/** Follows `Account.Owner.Name` from an object through the published relationships. */
export function resolveField(object: string, path: string[]): SoqlField {
  let on = publishedObject(object);
  const out: string[] = [];
  for (const [i, part] of path.entries()) {
    if (i === path.length - 1) {
      const f = on ? publishedField(on, part) : undefined;
      // On an object the reference file doesn't list, only the ID fields every object names the same way.
      const usual = !on && /^(?:Id|(?:Owner|Account|Contact|RecordType|CreatedBy|LastModifiedBy)Id)$/i.test(part) ? "ref" : null;
      return { type: f?.type ?? usual, ...(on ? { on } : {}), path: [...out, f?.name ?? part] };
    }
    const link = on ? publishedField(on, `${part}Id`) : undefined;
    out.push(link ? link.name.slice(0, -2) : part);
    on = link?.to;
  }
  return { type: null, path };
}

/** The field to filter by instead, when a plan has a name and the field holds an ID. */
const BY_NAME: Record<string, string> = { RecordTypeId: "RecordType.DeveloperName", OwnerId: "Owner.Email", AccountId: "Account.Name", ContactId: "Contact.Email", CampaignId: "Campaign.Name", CreatedById: "CreatedBy.Email", LastModifiedById: "LastModifiedBy.Email" };
const STANDS_FOR: Record<string, string> = { boolean: "true or false", number: "a number", date: "a date", datetime: "a date and time" };

/** What Salesforce refuses, or can never match, once the fields are known. */
export function soqlProblems(q: SoqlQuery, within?: SoqlQuery): SoqlRefused[] {
  const out: SoqlRefused[] = [];
  const say = (code: SoqlCode, message: string, fix = "") => out.push(new SoqlRefused(code, message, fix));
  const singular = !within && q.object.replace(/ies$/i, "y").replace(/s$/i, "");
  if (singular && singular !== q.object && !publishedObject(q.object) && publishedObject(singular)) say("INVALID_TYPE", `Salesforce has no object ${q.object}`, `FROM ${publishedObject(singular)}`);
  const seen = new Set<string>();
  const check = (path: string[]): SoqlField => {
    const f = resolveField(q.object, path);
    const name = path.join(".");
    const [head = "", next] = path;
    // relationships_query_limits; relationships_and_polymorph_keys: the relationship's name, not the field's.
    if (path.length > 6) say("INVALID_FIELD", `${name} goes through ${path.length - 1} records, and Salesforce follows at most 5`);
    const own = f.path[path.length - 1]!;
    const middle = path.slice(0, -1).find((x) => /(?:[a-z]Id|__c)$/.test(x));
    if (middle) say("INVALID_FIELD", `${middle} is a field, not the record it points to, so ${name} can't be read`, name.replace(middle, middle.replace(/Id$/, "").replace(/__c$/, "__r")));
    else if (f.on && !f.type && publishedField(f.on, `${own}Id`)) say("INVALID_FIELD", `${name} is a related record, not a field`, `${name}Id for its ID, or ${name}.Name`);
    else if (!next && /__r$/.test(head)) say("INVALID_FIELD", `${name} is a related record, not a field`, `${name}.Name`);
    return f;
  };
  for (const path of q.fields) {
    const key = check(path).path.join(".").toLowerCase();
    if (seen.has(key) && !q.beyond.includes("GROUP BY")) say("INVALID_FIELD", `${path.join(".")} is selected twice`, "select it once"); // select_fields
    seen.add(key);
  }
  for (const o of q.orderBy) {
    const f = check(o.field);
    // select_orderby: long text and multi-select picklists don't sort.
    if (f.type === "unfiltered" || f.type === "multi" || f.type === "compound") say("INVALID_FIELD", `Salesforce can't sort by ${o.field.join(".")}`);
  }
  for (const t of soqlTests(q.where)) {
    const f = check(t.field);
    const name = t.field.join(".");
    if (t.subquery) {
      // select_comparisonoperators, "Considerations for Semi-Join and Anti-Join Queries".
      const s = t.subquery;
      if (t.field.length > 1) say("MALFORMED_QUERY", `${name} ${t.op} (SELECT …) goes through a related record`, `${t.field.at(-2)}Id ${t.op} (SELECT …)`);
      if (s.fields.length !== 1 || s.fields[0]!.length > 1) say("MALFORMED_QUERY", "a subquery selects one ID field of its own object", "SELECT AccountId FROM Contact");
      if (s.orderBy.length || s.limit !== undefined || s.offset !== undefined) say("MALFORMED_QUERY", "a subquery in WHERE takes no ORDER BY, LIMIT or OFFSET", "leave it out");
      if (upper(s.object) === upper(q.object)) say("MALFORMED_QUERY", "a subquery can't read the object the query itself reads", "filter through the relationship: Parent.Name = 'Acme'");
      out.push(...soqlProblems(s, q));
      continue;
    }
    if (t.fn) continue;
    if (f.type === "unfiltered" || f.type === "compound") {
      say("INVALID_FIELD", `Salesforce can't filter by ${name}`, "select it, and check it in a code step"); // select_conditionexpression
      continue;
    }
    const reference = f.type === "id" || f.type === "ref";
    if (t.op === "LIKE") {
      // select_comparisonoperators: LIKE is for text, and its value is quoted.
      if (reference) say("INVALID_QUERY_FILTER_OPERATOR", `${name} holds an ID, and LIKE works only on text`, byName(f, t.values[0]));
      else if (f.type && STANDS_FOR[f.type]) say("INVALID_QUERY_FILTER_OPERATOR", `${name} holds ${STANDS_FOR[f.type]}, and LIKE works only on text`, `${name} = …`);
      else if (t.values[0]!.kind !== "text") say("MALFORMED_QUERY", `LIKE needs text in single quotes, and ${name} LIKE has none`, `${name} LIKE '%acme.com%'`);
      continue;
    }
    for (const v of t.values) {
      // A step that fills in a whole list writes its quotes too.
      if (v.kind === "null" || (v.kind === "filled" && t.op.endsWith("IN"))) continue;
      if (v.kind === "text" && /[\uE001\uE002]/.test(v.text)) say("MALFORMED_QUERY", `\\% and \\_ work only in a LIKE value, and ${name} ${t.op} has one`, "leave the backslash out"); // select_quotedstringescapes
      if (reference) {
        if (v.kind === "text" && (v.filled || RECORD_ID.test(v.text))) continue;
        const given = v.kind === "text" ? JSON.stringify(v.text) : v.kind === "filled" ? "a value with no quotes" : "a value that is no text";
        say("INVALID_QUERY_FILTER_OPERATOR", `${name} holds a Salesforce ID, 15 or 18 letters and digits, and the query compares it with ${given}`, v.kind === "filled" ? `put it in single quotes: ${name} ${t.op} '…'` : v.kind === "text" && !v.text.trim() ? "check for the value before the lookup" : byName(f, v));
      } else if (f.type === "text" || f.type === "picklist" || f.type === "multi") {
        if (v.kind !== "text") say(v.kind === "filled" ? "MALFORMED_QUERY" : "INVALID_FIELD", `${name} holds text, and its value is not in quotes`, `${name} ${t.op} '…'`);
        else if (!v.filled && f.on === "RecordType" && f.path.at(-1) === "DeveloperName" && !/^(?:[A-Za-z](?!.*__)(?:\w*[A-Za-z0-9])?)$/.test(v.text)) {
          // Object Reference, RecordType.DeveloperName: letters, digits and single underscores, starting with a letter.
          say("INVALID_FIELD", `no record type can have the DeveloperName ${JSON.stringify(v.text)}: it holds only letters, digits and single underscores, so this never matches`, `${[...f.path.slice(0, -1), "Name"].join(".")} = '${v.text}' if that is its label`);
        }
      } else if (f.type && STANDS_FOR[f.type]) {
        const day = f.type === "date" || f.type === "datetime";
        // primitive_data_types: a date filters only date fields, and a date and time only dateTime fields.
        const fits = v.kind === "filled" || (day ? v.kind === f.type || v.kind === "range" : v.kind === f.type || (v.kind === "currency" && f.type === "number"));
        if (!fits) say("INVALID_FIELD", `${name} holds ${STANDS_FOR[f.type]}, and the query compares it with ${v.kind === "text" ? `the text '${v.text.replaceAll(FILLED, "…")}'` : v.kind === "range" ? v.name : v.kind === "date" ? "a date alone" : v.kind === "datetime" ? "a date and time" : "another kind of value"}`, day ? (f.type === "date" ? `${name} ${t.op} 2026-01-31, or LAST_N_DAYS:30, with no quotes` : `${name} ${t.op} 2026-01-31T00:00:00Z, or LAST_N_DAYS:30, with no quotes`) : `${name} ${t.op} ${f.type === "boolean" ? "true" : "500"}, with no quotes`);
      }
    }
  }
  return out;
}

function byName(f: SoqlField, v: SoqlValue | undefined): string {
  const own = f.path.at(-1)!;
  const name = BY_NAME[own] ?? (own === "Id" ? "Name" : /Id$/.test(own) ? `${own.slice(0, -2)}.Name` : "");
  if (!name) return "";
  // The value is only repeated for a name the client can check; it may well be another tool's.
  const example = own === "RecordTypeId" ? "New_Business" : v?.kind === "text" && !v.filled && v.text.trim() ? v.text : "…";
  return `filter by name, ${[...f.path.slice(0, -1), name].join(".")} = '${example}'${own === "RecordTypeId" ? ", with the name the client's Salesforce gives it" : ""}`;
}

/** select_dateformats: what a date literal covers, in days from 1970, first and last included; null for one that depends on the client's fiscal year. */
export function soqlRange(name: string, n = 0, now = Date.now()): { from: number; to: number } | null {
  if (/FISCAL/.test(name)) return null;
  // Its page says it starts n + 1 years ago, unlike every other LAST_N, so what it covers is not settled.
  if (name === "LAST_N_YEARS") return null;
  const d = new Date(now);
  const today = Math.floor(now / DAY);
  const [year, month] = [d.getUTCFullYear(), d.getUTCMonth()];
  const starts: Record<string, (k: number) => number> = {
    DAY: (k) => today + k,
    // The first day of a week depends on the user's locale: Sunday, as in English (United States).
    WEEK: (k) => today - d.getUTCDay() + 7 * k,
    MONTH: (k) => Date.UTC(year, month + k, 1) / DAY,
    QUARTER: (k) => Date.UTC(year, month - (month % 3) + 3 * k, 1) / DAY,
    YEAR: (k) => Date.UTC(year + k, 0, 1) / DAY,
  };
  const whole = (unit: string, first: number, last = first) => ({ from: starts[unit]!(first), to: starts[unit]!(last + 1) - 1 });
  if (name === "LAST_N_DAYS" || name === "LAST_90_DAYS") return whole("DAY", name === "LAST_90_DAYS" ? -90 : -n, 0);
  if (name === "NEXT_90_DAYS") return whole("DAY", 1, 90);
  const day = { YESTERDAY: -1, TODAY: 0, TOMORROW: 1 }[name];
  if (day !== undefined) return whole("DAY", day);
  const counted = /^(LAST|NEXT)_N_([A-Z]+)S$/.exec(name);
  if (counted) return n < 1 ? { from: 1, to: 0 } : counted[1] === "LAST" ? whole(counted[2]!, -n, -1) : whole(counted[2]!, 1, n);
  const ago = /^N_([A-Z]+)S_AGO$/.exec(name);
  if (ago) return whole(ago[1]!, -n);
  const [, which, unit] = /^(LAST|THIS|NEXT)_([A-Z]+)$/.exec(name)!;
  return whole(unit!, { LAST: -1, THIS: 0, NEXT: 1 }[which!]!);
}
