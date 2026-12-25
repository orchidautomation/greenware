import { type FieldType, publishedField, publishedObject } from "./soql-fields.ts";

/**
 * Reads a SOQL query by the rules Salesforce publishes, for the plan check (src/core/plan-queries.ts) and simulated
 * Salesforce (twin-crm.ts). `soqlProblems` gives everything Salesforce is certain to refuse, or that can never match,
 * all at once. What these rules don't settle is never a problem: `soqlDoubts` names it. What Salesforce answers and only
 * the simulator can't is in `beyond`.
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

/** Stands for the nth value a step fills in: the plan check puts it where the plan has `{{domain}}`. */
export const hole = (n: number): string => String.fromCharCode(0xe100 + Math.min(n, 0x6ff));
const HOLE = /[\uE100-\uE7FF]/;
const HOLES = /[\uE100-\uE7FF]/g;
/** Which holes a text has. */
export const holesIn = (text: string): number[] => [...text.matchAll(HOLES)].map((m) => m[0].charCodeAt(0) - 0xe100);
const shown = (text: string) => text.replace(HOLES, "…");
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
  /** Not known here: a step fills in all or part of it, quotes included, or it was refused already. */
  | { kind: "filled"; text: string };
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
  /** Empty when a step fills it in, or when these rules can't tell what is read: then no field is checked. */
  object: string;
  fields: string[][];
  /** Fields named in a function or in GROUP BY. */
  others: string[][];
  /** Subqueries in SELECT, by the object they read. */
  children: SoqlQuery[];
  where?: SoqlCondition;
  orderBy: { field: string[]; descending: boolean; nulls?: "first" | "last" }[];
  limit?: number;
  offset?: number;
  /** Its clauses after FROM, by their first word: one is here even when a step fills in what it holds. */
  clauses: string[];
  /** What Salesforce answers and the simulator doesn't, by name. */
  beyond: string[];
  /** Everything the grammar refuses. */
  errors: SoqlRefused[];
  /** Parts no rule here looked at, by name. */
  unchecked: string[];
}

/** `loose`: a step fills in all or part of it, so what stands around it can't be judged. */
type Word = { text: string; value?: SoqlValue; symbol?: true; loose?: true };

/** select_dateformats. The bare literals, and those that need `:n`. */
const RANGES = new Set("YESTERDAY TODAY TOMORROW LAST_WEEK THIS_WEEK NEXT_WEEK LAST_MONTH THIS_MONTH NEXT_MONTH LAST_90_DAYS NEXT_90_DAYS THIS_QUARTER LAST_QUARTER NEXT_QUARTER THIS_YEAR LAST_YEAR NEXT_YEAR THIS_FISCAL_QUARTER LAST_FISCAL_QUARTER NEXT_FISCAL_QUARTER THIS_FISCAL_YEAR LAST_FISCAL_YEAR NEXT_FISCAL_YEAR".split(" "));
const COUNTED = /^(?:(?:LAST|NEXT)_N_(?:DAYS|WEEKS|MONTHS|QUARTERS|YEARS|FISCAL_QUARTERS|FISCAL_YEARS)|N_(?:DAYS|WEEKS|MONTHS|QUARTERS|YEARS|FISCAL_QUARTERS|FISCAL_YEARS)_AGO)$/;
/** select_date_functions, select_agg_functions, select_tolabel, select_format, geolocate, select_fields. */
const DATE_FUNCTIONS = new Set("CALENDAR_MONTH CALENDAR_QUARTER CALENDAR_YEAR DAY_IN_MONTH DAY_IN_WEEK DAY_IN_YEAR DAY_ONLY FISCAL_MONTH FISCAL_QUARTER FISCAL_YEAR HOUR_IN_DAY WEEK_IN_MONTH WEEK_IN_YEAR".split(" "));
const AGGREGATES = new Set("AVG COUNT COUNT_DISTINCT MIN MAX SUM".split(" "));
const FUNCTIONS = new Set([...DATE_FUNCTIONS, ...AGGREGATES, "TOLABEL", "FORMAT", "CONVERTCURRENCY", "CONVERTTIMEZONE", "DISTANCE", "GEOLOCATION", "FIELDS", "GROUPING"]);
/** Other databases' functions, on none of those pages. Any other name may be a function newer than this list. */
const NOT_SOQL = new Set("ABS CAST CEIL CEILING CHARINDEX COALESCE CONCAT CONTAINS CONVERT DATE DATEADD DATEDIFF DATE_ADD DATE_SUB DATE_TRUNC EXTRACT FLOOR GETDATE IF IFNULL ISBLANK ISNULL LEFT LEN LENGTH LOWER LTRIM NOW NULLIF NVL REGEXP_LIKE REPLACE RIGHT ROUND RTRIM SPLIT_PART STARTSWITH SUBSTR SUBSTRING TODAY TO_DATE TRIM UPPER".split(" "));
/** select, in the order its syntax gives them. */
const CLAUSES = ["USING", "WHERE", "WITH", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET", "FOR", "UPDATE", "SET"];
/** alias: these can't name an object's alias. */
const KEYWORDS = new Set("AND ASC DESC EXCLUDES FIRST FROM GROUP HAVING IN INCLUDES LAST LIKE LIMIT NOT NULL NULLS OR SELECT USING WHERE WITH ORDER BY OFFSET FOR UPDATE SET".split(" "));
/** Deeper than any query a person or a planner writes, and shallow enough to read safely. */
const DEEPEST = 100;

const upper = (x: string | undefined) => (x ?? "").toUpperCase();
const syntax = (message: string, fix = "") => new SoqlRefused("MALFORMED_QUERY", message, fix);
const near = (query: string, at: number) => JSON.stringify(shown(query.slice(at, at + 60).trim().slice(0, 30)));

const DAY = 86_400_000;
// Its limits are GMT and "offset by your time zone", so a day more at each end isn't certain to fail.
const FIRST_DATE = Date.UTC(1700, 0, 1) - DAY;
const LAST_DATE = Date.UTC(4000, 11, 31) + 2 * DAY;
/** select_dateformats: YYYY-MM-DD, or YYYY-MM-DDThh:mm:ss with Z or an offset; 1700-01-01 to 4000-12-31. Null for a form its page doesn't list. */
function readDate(text: string): SoqlValue | SoqlRefused | null {
  const m = /^(\d{4})-(\d\d?)-(\d\d?)(?:T(\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/i.exec(text);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((x) => Number(x ?? 0)) as [number, number, number, number, number, number];
  const on = new Date(Date.UTC(year, month - 1, day));
  if (on.getUTCMonth() !== month - 1 || on.getUTCDate() !== day || hour > 24 || minute > 59 || second > 60) return syntax(`${text} is not a real date`, "write a date as 2026-01-31 and a date and time as 2026-01-31T09:00:00Z, with no quotes");
  if (m[2]!.length < 2 || m[3]!.length < 2 || hour > 23 || second > 59 || (m[4] && (!m[6] || !m[7]))) return null;
  const at = m[4] ? Date.parse(text.toUpperCase().replace(/([+-]\d\d)(\d\d)$/, "$1:$2")) : on.getTime();
  if (at < FIRST_DATE || at > LAST_DATE) return syntax(`${text} is outside the dates Salesforce holds, 1700-01-01 to 4000-12-31`);
  return { kind: m[4] ? "datetime" : "date", at, text };
}

const CURRENCY = /[A-Z]{3}\d+(?:\.\d+)?(?![\w.])/y;
const NAME = /[A-Za-z_][\w]*(?:\s*\.\s*[A-Za-z_]\w*)*/y;
const DATE = /\d{4}-\d\d?-\d\d?(?:T[\w:.+-]*)?(?![\w])/iy;
const NUMBER = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?![\w.])/iy;
const SYMBOL = /!=|<>|<=|>=|[=<>(),]/y;
/** A filled-in value and all that touches it: `{{since}}T00:00:00Z`, `USD{{min}}`, `LAST_N_{{unit}}:3`. */
const RUN = /[^\s'"(),=<>!]{0,200}[\uE100-\uE7FF][^\s'"(),=<>!]*/y;
const CLOSING: Record<string, RegExp> = { '"': /"/, "\u201C": /[\u201D"]/, "\u201D": /[\u201D"]/, "\u2018": /[\u2019']/, "\u2019": /[\u2019']/ };

/**
 * The query as Salesforce reads it, with every error it has.
 *
 * `plan` reads what a plan writes rather than what a step sends: holes stand for values a step fills in, and a character
 * or a bare word that may be the planner's own shorthand is left unchecked. A query that is sent has neither.
 */
export function parseSoql(query: string, { plan = false } = {}): SoqlQuery {
  const r = new Reader(query, plan);
  // select
  if (!query.trim()) r.errors.push(syntax("the query is empty", "check for the value it is built from before the lookup"));
  else if (query.length > 100_000) r.errors.push(syntax("the query is longer than the 100,000 characters Salesforce takes"));
  else r.read();
  return r.root;
}

/** Leaves the clause being read, once what is wrong with it is recorded. */
class Resync extends Error {}
class TooDeep extends Error {}

class Reader {
  readonly errors: SoqlRefused[] = [];
  readonly unchecked: string[] = [];
  readonly root = this.blank();
  private readonly words: Word[] = [];
  /** How many brackets are open around each word. */
  private readonly depths: number[] = [];
  private at = 0;
  private deep = 0;
  /** Something can't be read, so what doesn't fit after it may be right. */
  private lost = false;
  constructor(private readonly query: string, private readonly plan: boolean) {}

  private blank(): SoqlQuery {
    return { object: "", fields: [], others: [], children: [], orderBy: [], clauses: [], beyond: [], errors: this.errors, unchecked: this.unchecked };
  }
  /** A form these rules don't settle: Salesforce may take it, and the simulator doesn't answer it. */
  private unsure(what: string): void {
    this.leave(what);
    if (!this.root.beyond.includes(what)) this.root.beyond.push(what);
  }
  private leave(what: string): void {
    if (!this.unchecked.includes(what)) this.unchecked.push(what);
  }

  read(): void {
    this.split();
    let depth = 0;
    for (const w of this.words) {
      if (w.text === ")" && w.symbol) depth--;
      this.depths.push(depth);
      if (w.text === "(" && w.symbol) depth++;
    }
    try {
      this.select(this.root);
      if (this.left) this.unexpected();
    } catch (e) {
      if (e instanceof TooDeep) this.unsure(`brackets nested more than ${DEEPEST} deep`);
      else if (!(e instanceof Resync)) throw e;
      // Only a missing SELECT gets here, and what else was wrong comes of reading it as SOQL.
      else if (!this.plan) this.errors.splice(0, Infinity, syntax(`the query starts with ${near(this.query.trimStart(), 0)}, where SELECT belongs`, "send the query alone, with nothing around it: SELECT Id FROM Account"));
    }
  }

  // ── Words ──

  private text(start: number): number {
    const { query } = this;
    let text = "";
    const wrong: SoqlRefused[] = [];
    for (let at = start + 1; at < query.length; at++) {
      const c = query[at]!;
      if (c === "'") {
        this.errors.push(...wrong);
        this.words.push({ text: query.slice(start, at + 1), value: { kind: "text", text, filled: this.plan && HOLE.test(text) } });
        return at + 1;
      }
      if (c !== "\\") {
        text += c;
        continue;
      }
      // select_quotedstringescapes. `soqlProblems` refuses \% and \_ outside LIKE, once the operator is known.
      const code = /^u([0-9a-fA-F]{4})/.exec(query.slice(at + 1, at + 6));
      const next = query[++at] ?? "";
      if (code) {
        text += String.fromCharCode(Number.parseInt(code[1]!, 16));
        at += 4;
      } else if (/[nrtbf]/i.test(next)) text += { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }[next.toLowerCase()]!;
      else if (/["'\\]/.test(next)) text += next;
      else if (next === "%" || next === "_") text += next === "%" ? ANY_TEXT : ANY_ONE;
      else if (this.plan && HOLE.test(next)) text += next;
      else wrong.push(syntax(`\\${next} is not an escape Salesforce knows, near ${near(query, start)}`, "write a backslash inside a value as \\\\ and an apostrophe as \\'"));
    }
    // A value a step fills in could hold the closing quote.
    if (this.plan && HOLE.test(text)) this.leave(`the value near ${near(query, start)}, whose quote isn't closed in the plan`);
    else this.errors.push(syntax(`a quoted value is not closed near ${near(query, start)}`, "close it with ', and write an apostrophe inside a value as \\' (O\\'Brien)"));
    this.words.push({ text: query.slice(start), value: { kind: "filled", text }, loose: true });
    this.lost = true;
    return query.length;
  }

  private split(): void {
    const { query, plan, words } = this;
    const take = (re: RegExp, at: number) => {
      re.lastIndex = at;
      return re.exec(query)?.[0];
    };
    for (let at = 0; at < query.length; ) {
      const c = query[at]!;
      let text: string | undefined;
      if (/\s/.test(c)) at++;
      else if (plan && c === "'" && /\w's\s/.test(query.slice(at - 1, at + 3)) && !query.slice(0, at).includes("'")) {
        // `Website = node 2's domain`: the plan describes the value, so its quotes can't be paired.
        this.leave(`everything from ${near(query, at)}, where the plan describes a value`);
        words.push({ text: query.slice(at), value: { kind: "filled", text: "" }, loose: true });
        this.lost = true;
        at = query.length;
      } else if (c === "'") at = this.text(at);
      else if (plan && (text = take(RUN, at))) {
        words.push({ text, value: { kind: "filled", text }, loose: true });
        at += text.length;
      } else if (CLOSING[c]) {
        this.errors.push(syntax(`${c} doesn't quote a value in SOQL, near ${near(query, at)}`, "use straight single quotes: Name = 'Acme'")); // select_conditionexpression
        const end = query.slice(at + 1).search(CLOSING[c]);
        text = end < 0 ? query.slice(at) : query.slice(at, at + end + 2);
        words.push({ text, value: { kind: "filled", text } });
        at += text.length;
      } else if ((text = take(DATE, at))) {
        const date = readDate(text);
        if (date instanceof SoqlRefused) this.errors.push(date);
        else if (!date) this.unsure(`the date ${text}, a form Salesforce's page doesn't list`);
        words.push({ text, value: !date || date instanceof SoqlRefused ? { kind: "filled", text } : date });
        at += text.length;
      } else if ((text = take(NUMBER, at))) {
        words.push({ text, value: { kind: "number", number: Number(text) } });
        at += text.length;
      } else if ((text = take(CURRENCY, at))) {
        words.push({ text, value: { kind: "currency", text } }); // An amount in a currency of its own, such as USD5000.
        at += text.length;
      } else if ((text = take(NAME, at))) {
        at += text.length;
        at = this.dateOrName(text.replace(/\s/g, ""), at);
      } else if ((text = take(SYMBOL, at))) {
        words.push({ text, symbol: true });
        at += text.length;
      } else at = this.odd(at);
    }
  }

  /** A name, which may be a date literal with a number of its own. Returns where the next word starts. */
  private dateOrName(text: string, at: number): number {
    const { query, words } = this;
    const name = upper(text);
    const counted = COUNTED.test(name);
    if (!counted && !RANGES.has(name)) {
      words.push({ text });
      return at;
    }
    const n = /^\s*:\s*(\d+)/.exec(query.slice(at, at + 40));
    if (n) at += n[0].length;
    if (counted && n) words.push({ text, value: { kind: "range", name, n: Number(n[1]) } });
    else if (!counted && !n) words.push({ text, value: { kind: "range", name } });
    else if (!counted) {
      this.errors.push(syntax(`${name} takes no number`, name.startsWith("THIS_") ? name : `${name}, or LAST_N_DAYS:${n![1]}`));
      words.push({ text, value: { kind: "filled", text } });
    } else {
      const after = /^\s*:\s*[\uE100-\uE7FF]/.exec(query.slice(at, at + 40));
      if (this.plan && after) at += after[0].length;
      else {
        this.errors.push(syntax(`${name} needs a number of its own`, `${name}:30`));
        at += /^\s*\(\s*\d*\s*\)/.exec(query.slice(at, at + 40))?.[0].length ?? 0;
      }
      words.push({ text, value: { kind: "filled", text } });
    }
    return at;
  }

  /** A character SOQL has no use for here. */
  private odd(at: number): number {
    const { query, words } = this;
    const c = query[at]!;
    const before = words.at(-1);
    if (c === "*" && upper(before?.text) === "SELECT") {
      this.errors.push(syntax("SOQL has no SELECT *", "name each field, as in SELECT Id, Name FROM Account")); // select_fields
      words.push({ text: c, value: { kind: "filled", text: c }, loose: true });
    } else if (c === "*" && before?.text === "(" && upper(words.at(-2)?.text) === "COUNT") {
      this.errors.push(syntax("SOQL has no COUNT(*)", "COUNT(), or COUNT(Id) beside other fields")); // select_count
      words.push({ text: "Id" });
    } else if (/[-+*/]/.test(c) && before?.value && before.value.kind !== "text" && !before.loose && /^\s*[\w.]+/.test(query.slice(at + 1, at + 40))) {
      this.errors.push(noSums(near(query, at)));
      return at + 1 + /^\s*[\w.]+/.exec(query.slice(at + 1))![0].length;
    } else if (c === ";" && at === query.trimEnd().length - 1) this.unsure("a closing semicolon");
    else {
      if (this.lost) return at + 1;
      if (this.plan) this.unsure(`the part near ${near(query, at)}, which these rules can't read`);
      else this.errors.push(c === ":" ? syntax(`a value starting with : is an Apex variable, near ${near(query, at)}`, "put the value itself in the query, in single quotes") : syntax(`the query can't be read near ${near(query, at)}`, "a date is written 2026-01-31, and any other value in single quotes, with an apostrophe inside it as \\'"));
      this.lost = true;
    }
    return at + 1;
  }

  // ── Grammar ──

  private get left(): boolean {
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
  private isOperator(ahead = 0): boolean {
    const w = this.word(ahead);
    if (!w || w.value) return false;
    return w.symbol ? /^(?:=|!=|<>|<|<=|>|>=)$/.test(w.text) : ["LIKE", "IN", "INCLUDES", "EXCLUDES"].includes(upper(w.text)) || (upper(w.text) === "NOT" && (this.is("IN", ahead + 1) || this.is("LIKE", ahead + 1)));
  }
  /** Whether a clause starts here. `Group` and `Order` are objects too, but never with BY after them. */
  private clause(): string | undefined {
    const w = this.word();
    const name = w && !w.value && !w.symbol ? CLAUSES.find((c) => c === upper(w.text)) : undefined;
    return name && (name !== "GROUP" && name !== "ORDER" ? name : this.is("BY", 1) || !this.word(1) || this.word(1)!.loose ? name : undefined);
  }

  private isJoin(): boolean {
    return this.is("JOIN") || (/^(?:INNER|CROSS|LEFT|RIGHT|FULL|OUTER)$/.test(upper(this.word()?.text)) && (this.is("JOIN", 1) || this.is("OUTER", 1)));
  }

  /** Records what is wrong here, unless a step fills in what is beside it. */
  private refuse(e: SoqlRefused): void {
    if (this.lost) return;
    if (this.word()?.loose || this.word(-1)?.loose) this.leave("a part of the query that a step fills in");
    else this.errors.push(e);
  }
  private unexpected(expected = ""): Resync {
    const w = this.word();
    const got = w ? JSON.stringify(shown(w.text)) : "the end of the query";
    const word = upper(w?.text);
    if (word === "AS") this.unsure("the word AS");
    else if (word === "ALL" && this.is("ROWS", 1)) this.unsure("ALL ROWS");
    else if (this.isJoin()) this.refuse(syntax(`SOQL has no JOIN, near ${got}`, "read a related record's field through its name: Account.Name"));
    else if (w?.symbol && w.text === ")") this.refuse(syntax(expected ? `the query has a closing bracket where ${expected} belongs` : "a closing bracket has no opening one"));
    else this.refuse(syntax(`the query has ${got} ${expected ? `where ${expected} belongs` : "where nothing more can follow"}`, expected === "a value" ? "put text in single quotes: StageName = 'Closed Won'" : ""));
    return new Resync();
  }
  private expect(text: string): void {
    if (!this.eat(text)) throw this.unexpected(text);
  }
  /** Reads one clause. When it can't be read further, goes on at the next one of this query, so its errors are found too. */
  private part(depth: number, read: () => void): void {
    const start = this.at;
    try {
      read();
    } catch (e) {
      if (!(e instanceof Resync)) throw e;
      if (this.at === start) this.at++;
      while (this.left && this.depths[this.at]! >= depth && !(this.depths[this.at] === depth && (this.clause() || this.is("FROM")))) this.at++;
    }
  }
  /** A keyword is a name only where nothing else could be meant, which the caller says. */
  private name(what: string, keywords = false): string {
    const w = this.word();
    // A date literal's name can be a field's own name.
    if (!w || w.symbol || (w.value && w.value.kind !== "range") || (!keywords && KEYWORDS.has(upper(w.text)))) throw this.unexpected(what);
    this.at++;
    return w.text;
  }
  private list(item: () => void): void {
    do item();
    while (this.eat(","));
  }
  /** Passes over the words up to one of these at this depth, or the bracket that closes it, and returns the fields it saw. */
  private skip(ends: readonly string[] = []): string[][] {
    const depth = this.depths[this.at] ?? 0;
    const seen: string[][] = [];
    for (; this.left; this.at++) {
      const w = this.word()!;
      if (this.depths[this.at]! < depth) break;
      if (this.depths[this.at] === depth && ends.some((e) => this.is(e)) && (ends !== CLAUSES || this.clause())) break;
      if (!w.symbol && !w.value && !this.is("(", 1) && !KEYWORDS.has(upper(w.text))) seen.push(w.text.split("."));
    }
    return seen;
  }
  /** `(` has been read: passes over the arguments and their `)`, and returns the first when it is a plain name. */
  private args(fn: string, q: SoqlQuery): string {
    if (NOT_SOQL.has(upper(fn))) this.refuse(syntax(`SOQL has no function ${fn}()`, "compare the plain field, and work out anything else in a code step"));
    else if (!FUNCTIONS.has(upper(fn))) this.unsure(`${fn}(), a function Salesforce's pages don't list`);
    const first = this.is("(", 1) ? undefined : this.word();
    const fields = this.is(")") ? [] : this.skip();
    this.expect(")");
    if (FUNCTIONS.has(upper(fn)) && upper(fn) !== "FIELDS") q.others.push(...fields);
    return first && !first.symbol ? first.text : "";
  }
  private dive<T>(read: () => T): T {
    if (++this.deep > DEEPEST) throw new TooDeep();
    try {
      return read();
    } finally {
      this.deep--;
    }
  }

  private select(q: SoqlQuery, role: "main" | "child" | "semi-join" = "main"): SoqlQuery {
    const depth = this.depths[this.at] ?? 0;
    this.expect("SELECT");
    const { beyond } = q;
    /** A date function or a renamed field in SELECT, which only GROUP BY allows. */
    const grouping: SoqlRefused[] = [];
    let counted = false;
    let aggregated = "";
    let unbounded = "";
    let open = false;
    let limited = false;
    this.part(depth, () => {
      if (this.is("DISTINCT") && !this.is(",", 1) && !this.is("FROM", 1)) {
        this.refuse(syntax("SOQL has no DISTINCT", "GROUP BY the field, or drop the repeats in a code step")); // select_groupby
        this.at++;
      }
      this.list(() => {
        if (this.word()?.loose) {
          if (this.word()!.text !== "*") this.leave("the fields a step fills in");
          this.at++;
          return;
        }
        if (this.eat("(")) {
          if (!this.is("SELECT")) throw this.unexpected("a subquery");
          q.children.push(this.dive(() => this.select(this.blank(), "child")));
          this.expect(")");
          beyond.push("a subquery in SELECT");
          return;
        }
        if (this.is("TYPEOF") && !this.is(",", 1) && !this.is("FROM", 1)) {
          this.at++;
          this.skip(["END", "FROM"]);
          this.expect("END");
          beyond.push("TYPEOF");
          this.leave("TYPEOF");
          return;
        }
        const name = this.name("a field", this.is(",", 1) || this.is("FROM", 1));
        if (this.eat("(")) {
          const fn = upper(name);
          const inside = this.args(name, q);
          beyond.push(`${fn}()`);
          if (fn === "COUNT" && !inside) counted = true;
          else if (AGGREGATES.has(fn)) aggregated ||= fn;
          else if (DATE_FUNCTIONS.has(fn)) grouping.push(syntax("a date function can be selected only when GROUP BY names it too", "select the date field itself")); // select_date_functions
          if (fn === "FIELDS" && !HOLE.test(inside)) {
            if (!["ALL", "CUSTOM", "STANDARD"].includes(upper(inside))) this.refuse(syntax(`FIELDS(${inside}) is not a group of fields`, "FIELDS(STANDARD)"));
            else if (upper(inside) !== "STANDARD") unbounded = upper(inside);
          }
          if (this.word() && !this.word()!.symbol && !this.is("FROM") && !this.is("AS")) this.name("an alias");
        } else {
          q.fields.push(name.split("."));
          if (!this.word() || this.word()!.symbol || this.word()!.value || this.is("FROM") || this.is("AS")) return;
          const alias = this.name("a comma");
          grouping.push(syntax(`the query has ${JSON.stringify(alias)} after the field ${name}: only a query with GROUP BY can rename a field`, "put a comma between two fields")); // select_groupby
        }
        if (this.is("AS")) {
          this.unsure("the word AS");
          this.at += 2;
        }
      });
      if (!this.is("FROM")) throw this.unexpected("a comma or FROM");
    });
    let alias = "";
    let foreign = false;
    if (this.is("FROM")) this.part(depth, () => {
      this.at++;
      if (this.word()?.loose) {
        this.leave("the object, which a step fills in");
        this.at++;
      } else {
        // Group and Order are objects: straight after FROM, a keyword can only be one.
        const from = this.name("an object", true);
        foreign = role === "main" && from.includes(".");
        q.object = role === "child" ? childObject(from) : from;
      }
      const next = this.word();
      if (next && !next.symbol && !next.value && !this.clause() && !(this.is("ALL") && this.is("ROWS", 1))) {
        this.eat("AS");
        if (this.isJoin()) throw this.unexpected();
        alias = this.name("an alias");
      }
      if (this.eat(",")) {
        beyond.push("more than one object in FROM");
        this.leave("more than one object in FROM");
        this.skip(CLAUSES);
        q.object = "";
      }
    });
    if (foreign) {
      // `FROM crm.accounts` is another database's table, not a Salesforce object.
      this.at = this.words.length;
      this.errors.length = 0;
      q.object = "";
      if (this.plan) this.leave("a query that isn't SOQL");
      else this.errors.push(syntax("FROM names a table of another database", "FROM Account"));
      return q;
    }
    const ownName = (path: string[]) => (path.length > 1 && [alias, q.object].some((x) => x && upper(x) === upper(path[0])) && !(upper(path[0]) !== upper(alias) && publishedField(q.object, `${path[0]}Id`)) ? path.slice(1) : path);
    // `(SELECT Line__c.Name FROM Lines__r)`: a child query may name its object, which only the client's Salesforce ties to `Lines__r`.
    const local = (path: string[]): string[] => {
      const rest = ownName(path);
      if (role !== "child" || rest.length < 2 || !/__c$/i.test(rest[0]!)) return rest;
      this.leave(`whether ${rest[0]} is the object ${q.object} reads`);
      return rest.slice(1);
    };

    let last = -1;
    let grouped = false;
    while (this.left && this.depths[this.at]! >= depth) {
      const name = this.clause();
      this.part(depth, () => {
        if (!name) {
          if (!this.word()!.loose) throw this.unexpected();
          this.at++;
          open = true;
          this.leave("a part of the query that a step fills in");
          return;
        }
        q.clauses.push(name);
        const place = CLAUSES.indexOf(name);
        if (place <= last) {
          // select: its syntax gives the order. Where the rarer clauses go against each other, these rules don't say.
          const settled = ["WHERE", "GROUP", "HAVING", "ORDER"].includes(name);
          if (settled) this.refuse(syntax(`${name === "GROUP" || name === "ORDER" ? `${name} BY` : name} is in the wrong place`, "the order is SELECT, FROM, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, OFFSET"));
          else this.unsure(`${name} after ${CLAUSES[last]}`);
        } else last = place;
        this.at++;
        switch (name) {
          case "USING":
            beyond.push("USING SCOPE");
            this.skip(CLAUSES);
            break;
          case "WHERE":
            q.where = this.condition(q, local);
            break;
          case "GROUP":
            this.expect("BY");
            grouped = true;
            beyond.push("GROUP BY");
            if (this.word()?.loose) this.leave("what GROUP BY names");
            q.others.push(...this.skip(CLAUSES));
            break;
          case "ORDER":
            this.expect("BY");
            if (counted) this.refuse(syntax("COUNT() can't be used with ORDER BY", "leave ORDER BY out")); // select_count
            this.list(() => this.sortBy(q, local));
            break;
          case "LIMIT":
          case "OFFSET":
            this.rows(name, q);
            limited ||= name === "LIMIT";
            break;
          case "FOR": {
            const what = ["VIEW", "REFERENCE", "UPDATE"].find((x) => this.eat(x));
            if (!what) throw this.unexpected("VIEW, REFERENCE or UPDATE");
            beyond.push(`FOR ${what}`);
            break;
          }
          default:
            beyond.push(name);
            this.leave(name);
            this.skip(CLAUSES);
        }
      });
    }
    // What needs GROUP BY or LIMIT can't be judged while a step fills in part of the query.
    if (!open && !this.lost) {
      if (!grouped) this.errors.push(...grouping.slice(0, 1));
      if (aggregated && !grouped && limited) this.errors.push(syntax(`${aggregated}() without GROUP BY can't have a LIMIT`, "leave LIMIT out")); // select_agg_functions
      const small = limited && (q.limit === undefined || q.limit <= 200);
      if (unbounded && !small && !(q.where && idList(q.where))) this.errors.push(syntax(`FIELDS(${unbounded}) needs LIMIT 200 or less`, "name the fields the next step reads")); // select_fields
    }
    q.fields = q.fields.map(local);
    q.others = q.others.map(local);
    return q;
  }

  private sortBy(q: SoqlQuery, local: (path: string[]) => string[]): void {
    let name = "";
    let fn = false;
    if (this.word()?.loose) {
      this.leave("what ORDER BY names");
      this.at++;
    } else {
      name = this.name("a field to sort by", this.is("ASC", 1) || this.is("DESC", 1) || this.is(",", 1) || !this.word(1));
      if (this.eat("(")) {
        fn = true;
        this.args(name, q);
        q.beyond.push(`ORDER BY ${upper(name)}()`);
      }
    }
    if (this.word()?.loose) this.at++;
    const descending = this.eat("DESC");
    if (!descending) this.eat("ASC");
    let nulls: "first" | "last" | undefined;
    if (this.eat("NULLS")) {
      nulls = this.eat("FIRST") ? "first" : "last";
      if (nulls === "last") this.expect("LAST");
    }
    if (name && !fn) q.orderBy.push({ field: local(name.split(".")), descending, ...(nulls ? { nulls } : {}) });
  }

  private rows(what: "LIMIT" | "OFFSET", q: SoqlQuery): void {
    const v = this.word()?.value;
    if (v?.kind === "filled") {
      this.at++;
      return;
    }
    if (this.plan && this.word() && !v && !this.word()!.symbol) {
      this.leave(`${what} ${this.word()!.text}`);
      this.at++;
      return;
    }
    if (v?.kind !== "number" || !Number.isInteger(v.number) || v.number < 0) {
      this.refuse(syntax(`${what} needs a whole number`, `${what} 50`));
      if (this.word() && !this.word()!.symbol && !this.clause()) this.at++;
      return;
    }
    this.at++;
    if (what === "LIMIT") q.limit = v.number;
    else q.offset = v.number;
    if (what === "OFFSET" && v.number > 2000) this.errors.push(new SoqlRefused("NUMBER_OUTSIDE_VALID_RANGE", "OFFSET can skip at most 2,000 rows", "sort, then filter past the last row read")); // select_offset
  }

  /** select_logicaloperators: brackets are required wherever AND, OR and NOT meet. */
  private condition(q: SoqlQuery, local: (path: string[]) => string[]): SoqlCondition {
    const parts: SoqlCondition[] = [];
    let joint = "";
    let mixed = false;
    let negated = false;
    for (;;) {
      const first = parts.length === 0;
      const not = this.is("NOT");
      if (not && !first && !mixed) {
        mixed = true;
        this.refuse(syntax(`AND, OR and NOT can't be mixed without brackets, near ${JSON.stringify("NOT")}`, "A = 1 AND (NOT B = 2)"));
      }
      negated ||= not;
      parts.push(this.term(q, local));
      while (this.word()?.loose) {
        this.leave("a part of WHERE that a step fills in");
        this.at++;
      }
      const next = this.is("AND") ? "AND" : this.is("OR") ? "OR" : "";
      if (!next) break;
      if (!mixed && (joint ? next !== joint : negated)) {
        mixed = true;
        this.refuse(syntax(`AND, OR and NOT can't be mixed without brackets, near ${JSON.stringify(next)}`, joint ? "A = 1 AND (B = 2 OR C = 3)" : "(NOT A = 1) AND B = 2"));
      }
      joint ||= next;
      this.at++;
    }
    if (joint === "OR" && !mixed && parts.some((x) => soqlTests(x).some((t) => t.subquery))) this.errors.push(syntax("a subquery can't be used with OR", "run two queries")); // select_comparisonoperators
    return parts.length === 1 ? parts[0]! : joint === "OR" ? { any: parts } : { all: parts };
  }
  private term(q: SoqlQuery, local: (path: string[]) => string[]): SoqlCondition {
    if (this.is("NOT") && !this.isOperator(1)) {
      this.at++;
      return { not: this.dive(() => this.term(q, local)) };
    }
    if (this.eat("(")) {
      const inside = this.dive(() => this.condition(q, local));
      if (!this.eat(")")) {
        if (this.left) throw this.unexpected("a closing bracket");
        this.refuse(syntax("a bracket is not closed"));
      }
      return inside;
    }
    if (this.word()?.loose && !this.isOperator(1)) {
      this.leave("a condition that a step fills in");
      this.at++;
      return { all: [] };
    }
    return this.test(q, local);
  }

  private test(q: SoqlQuery, local: (path: string[]) => string[]): SoqlCondition {
    const nothing: SoqlCondition = { all: [] };
    const w = this.word();
    let field = "";
    let fn: string | undefined;
    if (w?.value?.kind === "text" && this.isOperator(1)) {
      this.refuse(syntax(`the field name ${shown(w.text)} is in quotes`, `${shown(w.text.slice(1, -1))} = …`)); // select_conditionexpression
      this.at++;
    } else if (w?.value?.kind === "filled") {
      if (w.loose) this.leave("a field name that a step fills in");
      this.at++;
    } else {
      field = this.name("a field to compare", this.isOperator(1));
      if (this.eat("(")) {
        fn = upper(field);
        field = this.args(field, q);
        q.beyond.push(`${fn}() in WHERE`);
        this.leave(`${fn}() in WHERE`);
        // Another database's CONTAINS(Name, 'x') is a condition by itself, and refused already.
        if (NOT_SOQL.has(fn) && !this.isOperator()) return nothing;
      }
    }
    const path = field ? local(field.split(".")) : [];
    const done = (op: string, values: SoqlValue[], subquery?: SoqlQuery): SoqlCondition => (path.length ? { test: { field: path, ...(fn ? { fn } : {}), op, values, ...(subquery ? { subquery } : {}) } } : nothing);
    const example = field || "Name";

    if (this.is("BETWEEN")) {
      this.refuse(syntax("SOQL has no BETWEEN", "CloseDate >= 2026-01-01 AND CloseDate <= 2026-03-31"));
      this.at++;
      const from = this.value();
      this.expect("AND");
      return done(">=", [from, this.value()]);
    }
    if (this.is("IS")) {
      const not = this.is("NOT", 1);
      this.refuse(syntax(not ? "SOQL has no IS NOT NULL" : "SOQL has no IS NULL", `${example} ${not ? "!=" : "="} null`));
      this.at += not ? 2 : 1;
      this.value();
      return nothing;
    }
    if (this.is("NOT") && this.is("LIKE", 1)) {
      this.refuse(syntax("SOQL has no NOT LIKE", `(NOT ${example} LIKE '%x%')`));
      this.at++;
    }
    const negated = this.is("NOT") && this.is("IN", 1) && this.eat("NOT");
    if (!this.isOperator()) {
      const sql = /^(?:ILIKE|RLIKE|REGEXP|CONTAINS|STARTSWITH|MATCHES)$/.test(upper(this.word()?.text));
      if (this.word()?.loose) {
        this.leave("an operator that a step fills in");
        this.at++;
        if (this.word()?.value) this.at++;
        return nothing;
      }
      this.refuse(syntax(`the query has ${this.word() ? JSON.stringify(shown(this.word()!.text)) : "the end of the query"} where an operator (=, !=, <, <=, >, >=, LIKE, IN, NOT IN) belongs`));
      if (sql) this.at++;
      if (sql && this.word()?.value) this.at++;
      else if (!this.is("AND") && !this.is("OR") && !this.is(")") && !this.clause() && this.left) throw new Resync();
      return nothing;
    }
    const op = this.word()!;
    this.at++;
    if (op.symbol || upper(op.text) === "LIKE") {
      if (op.text === "=" && this.eat("=")) this.errors.push(syntax("SOQL has no ==", `${example} = …`));
      return done(op.text === "<>" ? "!=" : upper(op.text), [this.value(fn)]);
    }
    const list = negated ? "NOT IN" : upper(op.text);
    if (this.word()?.loose) return done(list, [this.value(fn)]);
    // `Id IN accountIds` names a list the step fills in, brackets and all.
    if (this.plan && this.word() && !this.word()!.symbol && !this.word()!.value) return done(list, [this.value(fn)]);
    if (!this.eat("(")) {
      this.refuse(syntax(`${list} needs its values in brackets`, `${example} ${list} ('a', 'b')`));
      return done(list, [this.value(fn)]);
    }
    if (list.endsWith("CLUDES")) q.beyond.push(list);
    if (this.is("SELECT")) {
      if (list.endsWith("CLUDES")) q.beyond.push(`a subquery in ${list}`);
      const subquery = this.dive(() => this.select(this.blank(), "semi-join"));
      this.expect(")");
      return done(list, [], subquery);
    }
    if (this.eat(")")) {
      this.refuse(syntax(`${list} () holds no values`, "skip the lookup when the list is empty"));
      return nothing;
    }
    const values: SoqlValue[] = [];
    this.list(() => values.push(this.value(fn)));
    while (this.word()?.loose) this.at++;
    if (!this.eat(")")) throw this.unexpected("a comma or a closing bracket");
    return done(list, values);
  }

  /** A value. One that is refused reads as unknown, so nothing more is said about it. */
  private value(fn?: string): SoqlValue {
    const w = this.word();
    const unknown = (): SoqlValue => ({ kind: "filled", text: "" });
    if (!w || w.symbol) throw this.unexpected("a value");
    const word = upper(w.text);
    if (w.value) {
      this.at++;
      if (w.value.kind === "text" && w.value.text.length > 4000) this.errors.push(syntax("a value is longer than the 4,000 characters Salesforce takes in WHERE")); // select_conditionexpression
      // Its page rules out CALENDAR_YEAR() = THIS_YEAR, a number and a date. DAY_ONLY() gives a date, which it doesn't settle.
      if (fn === "DAY_ONLY" && w.value.kind === "range") this.unsure(`DAY_ONLY() with ${w.value.name}`);
      else if (fn && DATE_FUNCTIONS.has(fn) && w.value.kind === "range") this.errors.push(syntax(`${fn}() can't be compared with ${w.value.name}`, `compare the date field itself: CloseDate = ${w.value.name}`)); // select_date_functions
      const next = this.word();
      if (w.value.kind !== "text" && !w.loose && next?.value?.kind === "number" && /^[+-]/.test(next.text)) {
        this.errors.push(noSums(JSON.stringify(next.text)));
        this.at++;
        return unknown();
      }
      if (w.value.kind === "range" && this.eat("(")) {
        this.errors.push(syntax(`${w.text}() can't be a value`, `${word}, with no brackets`));
        this.skip();
        this.eat(")");
      }
      return w.value;
    }
    if (word === "TRUE" || word === "FALSE") {
      this.at++;
      return { kind: "boolean", value: word === "TRUE" };
    }
    if (word === "NULL") {
      this.at++;
      return { kind: "null" };
    }
    if (KEYWORDS.has(word)) throw this.unexpected("a value");
    if (this.is("(", 1)) {
      if (NOT_SOQL.has(word)) this.refuse(syntax(`${w.text}() can't be a value`, /^(?:TODAY|NOW|GETDATE)$/.test(word) ? "TODAY, with no brackets" : "work the value out in a code step"));
      else this.unsure(`${w.text}() as a value`);
      this.at += 2;
      if (!this.is(")")) this.skip();
      this.expect(")");
      return unknown();
    }
    if (/^(?:LAST|NEXT|THIS)_\w*(?:DAY|WEEK|MONTH|QUARTER|YEAR)S?$/.test(word)) {
      const n = /\d+/.exec(word)?.[0];
      const unit = /(?:DAY|WEEK|MONTH|QUARTER|YEAR)/.exec(word)![0];
      this.refuse(syntax(`${w.text} is not one of Salesforce's date literals`, n ? `${word.startsWith("NEXT") ? "NEXT" : "LAST"}_N_${unit}S:${n}` : "LAST_N_DAYS:30")); // select_dateformats
      this.at++;
      return unknown();
    }
    // `Website = Domain` may be a planner's short form of a value a step fills in, or text with its quotes forgotten.
    if (this.plan) {
      this.words[this.at] = { ...w, value: { kind: "filled", text: w.text }, loose: true };
      this.leave(`${w.text}, which has no quotes: text fails without them, unless this stands for a value a step fills in`);
      this.at++;
      return { kind: "filled", text: "" };
    }
    // select_conditionexpression: text needs quotes, and a field can't be compared with a field.
    this.refuse(syntax(`${JSON.stringify(w.text)} is not in quotes, and is no date, number, true, false or null`, "put text in single quotes: StageName = 'Closed Won'"));
    while (this.word() && !this.word()!.symbol && !this.clause() && !this.is("AND") && !this.is("OR")) this.at++;
    return unknown();
  }
}

/** select_conditionexpression: a value can't be a calculation. */
const noSums = (at: string) => syntax(`a value can't be a calculation, near ${at}`, "a date literal such as LAST_N_DAYS:45, or a value worked out in a code step");

/** The object a subquery in SELECT reads: `Contacts` or `Account.Contacts` is Contact. One these rules don't know keeps its name. */
function childObject(name: string): string {
  const own = name.split(".").at(-1)!;
  return publishedObject(own.replace(/ies$/i, "y").replace(/s$/i, "")) ?? own;
}

/** select_fields: `Id IN (…)`, or Id tests joined with OR, of at most 200 IDs. */
function idList(c: SoqlCondition): boolean {
  if ("test" in c) return upper(c.test.field.join(".")) === "ID" && ["=", "IN"].includes(c.test.op) && c.test.values.length <= 200;
  return "all" in c ? c.all.some(idList) : "any" in c ? c.any.length <= 200 && c.any.every(idList) : false;
}

/** Every comparison of a condition. */
export const soqlTests = (c: SoqlCondition | undefined): SoqlTest[] => (!c ? [] : "test" in c ? [c.test] : "not" in c ? soqlTests(c.not) : ("all" in c ? c.all : c.any).flatMap(soqlTests));
/** The comparisons a query looks for records with: not one under a NOT. */
export const soqlWanted = (c: SoqlCondition | undefined): SoqlTest[] => (!c || "not" in c ? [] : "test" in c ? [c.test] : ("all" in c ? c.all : c.any).flatMap(soqlWanted));
/** The comparisons every record returned has to pass. */
const required = (c: SoqlCondition | undefined): SoqlTest[] => (!c ? [] : "test" in c ? [c.test] : "all" in c ? c.all.flatMap(required) : []);
/** A query and every query inside it. */
export const withSubqueries = (q: SoqlQuery): SoqlQuery[] => [q, ...[...q.children, ...soqlTests(q.where).flatMap((t) => (t.subquery ? [t.subquery] : []))].flatMap(withSubqueries)];

/** The queries inside a query whose records it leaves out: `Id NOT IN (SELECT …)`, one under a NOT, and any query inside those. */
export function soqlLeftOut(q: SoqlQuery): Set<SoqlQuery> {
  const out = new Set<SoqlQuery>();
  for (const one of withSubqueries(q)) for (const [t, finds] of soqlSides(one.where, !out.has(one))) if (t.subquery && !finds) out.add(t.subquery);
  return out;
}
/** Each comparison, and whether what it matches is found or left out: `!=`, NOT IN, EXCLUDES and NOT each turn that round. */
export const soqlSides = (c: SoqlCondition | undefined, finds = true): [SoqlTest, boolean][] =>
  !c ? [] : "test" in c ? [[c.test, finds !== ["!=", "NOT IN", "EXCLUDES"].includes(c.test.op)]] : "not" in c ? soqlSides(c.not, !finds) : ("all" in c ? c.all : c.any).flatMap((x) => soqlSides(x, finds));

/** What follows when a query that leaves records out matches none. */
export const STAYS = "nothing is left out, so records meant to be excluded, such as customers, stay on the list";

export const RECORD_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;

export interface SoqlField {
  /** Null for a field Salesforce's reference doesn't list: the client's own, a typo, or one behind an object it doesn't list. */
  type: FieldType | null;
  /** The object the field is on, when known. */
  on?: string;
  /** The names as Salesforce writes them, where known. */
  path: string[];
}
/** Relationships that lead to the same object from every standard object that has them, such as OpportunityLineItem's `Opportunity`. */
const LINKS = new Map([...["Account", "Case", "Contact", "Lead", "Opportunity", "RecordType", "User"].map((x) => [x, x]), ["Owner", "Name"], ["CreatedBy", "User"], ["LastModifiedBy", "User"]].map(([name, to]) => [name!.toLowerCase(), [name!, to!] as const]));
/** Follows `Account.Owner.Name` from an object through the published relationships. */
export function resolveField(object: string, path: string[]): SoqlField {
  let on = publishedObject(object);
  const out: string[] = [];
  for (const [i, part] of path.entries()) {
    if (i === path.length - 1) {
      const f = on ? publishedField(on, part) : undefined;
      // On an object the reference file doesn't list, only the ID fields every object of the CRM names the same way.
      const usual = !on && !/__(?:x|b|e|dlm|mdt)$/i.test(object) && /^(?:Id|(?:Owner|Account|Contact|RecordType|CreatedBy|LastModifiedBy)Id)$/i.test(part) ? "ref" : null;
      return { type: f?.type ?? usual, ...(on ? { on } : {}), path: [...out, f?.name ?? part] };
    }
    const link = on ? publishedField(on, `${part}Id`) : undefined;
    const usual = on ? undefined : LINKS.get(part.toLowerCase());
    out.push(link ? link.name.slice(0, -2) : (usual?.[0] ?? part));
    on = link ? link.to : usual?.[1];
  }
  return { type: null, path };
}

/** The field to filter by instead, when a plan has a name and the field holds an ID. */
const BY_NAME: Record<string, string> = { RecordTypeId: "RecordType.DeveloperName", OwnerId: "Owner.Email", AccountId: "Account.Name", ContactId: "Contact.Email", CampaignId: "Campaign.Name", CreatedById: "CreatedBy.Email", LastModifiedById: "LastModifiedBy.Email" };
const STANDS_FOR: Record<string, string> = { boolean: "true or false", number: "a number", date: "a date", datetime: "a date and time" };
/** `'owner_id'`, `'[account id]'` or `'005xxxxxx'`: a stand-in for an ID, not one the step would send. */
const STAND_IN = /\b[iI][dD]s?\b|(?:_|[a-z])I[dD]s?$|_ids?$|_IDS$|^\[.*\]$|[xX]{3,}/;

interface Findings {
  wrong: SoqlRefused[];
  /** What may be wrong, or what these rules can't tell, by name. */
  doubts: string[];
}

/** Everything Salesforce is certain to refuse in the query and those inside it, or can never match. */
export const soqlProblems = (q: SoqlQuery): SoqlRefused[] => {
  const all = [...q.errors, ...findings(q).wrong];
  return all.filter((e, i) => all.findIndex((x) => x.message === e.message && x.fix === e.fix) === i);
};
/** What nothing here could judge, by name: never a reason to refuse the query. */
export const soqlDoubts = (q: SoqlQuery): string[] => [...new Set([...q.unchecked, ...findings(q).doubts])];

function findings(q: SoqlQuery): Findings {
  const out: Findings = { wrong: [], doubts: [] };
  for (const x of q.children) {
    const inside = findings(x);
    out.wrong.push(...inside.wrong);
    out.doubts.push(...inside.doubts);
    // select_comparisonoperators: "not in a subquery WHERE statement", among its limits for a subquery in WHERE.
    if (soqlTests(x.where).some((t) => t.subquery)) out.doubts.push("IN (SELECT …) in the WHERE of a subquery in SELECT, which Salesforce's page may rule out");
  }
  if (!q.object) return out;
  const say = (code: SoqlCode, message: string, fix = "") => out.wrong.push(new SoqlRefused(code, message, fix));
  const singular = q.object.replace(/ies$/i, "y").replace(/s$/i, "");
  if (singular !== q.object && !publishedObject(q.object) && publishedObject(singular)) say("INVALID_TYPE", `Salesforce has no object ${q.object}`, `FROM ${publishedObject(singular)}`);
  const seen = new Set<string>();
  const check = (path: string[]): SoqlField => {
    const f = resolveField(q.object, path);
    const name = path.join(".");
    // relationships_query_limits; relationships_and_polymorph_keys: the relationship's name, not the field's.
    if (path.length > 6) say("INVALID_FIELD", `${name} goes through ${path.length - 1} records, and Salesforce follows at most 5`);
    const own = f.path.at(-1)!;
    // `__c` never names a relationship, and a published ID field is followed by its own relationship's name.
    const middle = path.slice(0, -1).find((x, i) => /__c$/i.test(x) || (i === 0 && !!publishedField(q.object, x)?.name.endsWith("Id")));
    if (middle) say("INVALID_FIELD", `${middle} is a field, not the record it points to, so ${name} can't be read`, name.replace(middle, middle.replace(/Id$/i, "").replace(/__c$/i, "__r")));
    else if (f.on && !f.type && publishedField(f.on, `${own}Id`)) say("INVALID_FIELD", `${name} is a related record, not a field`, `${name}Id for its ID, or ${name}.Name`);
    else if (/__r$/i.test(own)) say("INVALID_FIELD", `${name} is a related record, not a field`, `${name}.Name`);
    return f;
  };
  const grouped = q.beyond.includes("GROUP BY");
  for (const path of q.fields) {
    const key = check(path).path.join(".").toLowerCase();
    if (seen.has(key) && !grouped) say("INVALID_FIELD", `${path.join(".")} is selected twice`, "select it once"); // select_fields
    seen.add(key);
  }
  for (const path of q.others) check(path);
  for (const o of q.orderBy) {
    // With GROUP BY, a name no object has may be an alias of SELECT, which its page neither allows nor refuses.
    if (grouped && !resolveField(q.object, o.field).type) continue;
    const f = check(o.field);
    // select_orderby: long text and multi-select picklists don't sort.
    if (f.type === "multi" || isLongText(f)) say("INVALID_FIELD", `Salesforce can't sort by ${o.field.join(".")}`);
    else if (f.type === "unfiltered" || f.type === "compound") out.doubts.push(`whether Salesforce sorts by ${o.field.join(".")}`);
  }
  const must = new Set(required(q.where));
  for (const t of soqlTests(q.where)) checkTest(q, t, check(t.field), must.has(t), say, out.doubts);
  const inner = soqlTests(q.where).filter((t) => t.subquery);
  if (inner.length > 2) say("MALFORMED_QUERY", "a query takes at most two IN (SELECT …) or NOT IN (SELECT …)", "look one of them up in a step of its own");
  // Its page rules NOT out here, and also says what it does: turns IN into NOT IN, and the reverse.
  if (inner.some((t) => !soqlWanted(q.where).includes(t))) out.doubts.push("NOT before IN (SELECT …), which Salesforce's page says to write as NOT IN (SELECT …)");
  for (const t of soqlTests(q.where)) {
    if (!t.subquery) continue;
    const inside = findings(t.subquery);
    out.wrong.push(...inside.wrong);
    out.doubts.push(...inside.doubts);
  }
  return out;
}

/** select_conditionexpression, select_orderby: no filter and no sort on long text, which these standard fields are. */
const isLongText = (f: SoqlField) => f.type === "unfiltered" && f.path.at(-1) === "Description";

/** select_comparisonoperators: the objects a subquery in WHERE can't read, tag objects such as AccountTag included. */
const NOT_INSIDE = /^(?:ActivityHistory|Attachments?|Event|Note|OpenActivity|Task|[A-Za-z]+Tag)$/i;
/** The object an ID field holds the ID of, when it is known to be only one. */
function pointsTo(object: string, path: string[]): string | undefined {
  const f = resolveField(object, path);
  if (f.path.length > 1) return undefined;
  if (upper(f.path[0]) === "ID") return publishedObject(object) ?? object;
  const to = f.on && publishedField(f.on, f.path[0]!)?.to;
  return to === "Name" ? undefined : to;
}

/** Object Reference: what a field that can point to several objects may hold the ID of. WhatId is for "nonhuman objects". */
const MAY_HOLD: Record<string, RegExp> = { OwnerId: /^(?:User|Group)$/i, WhoId: /^(?:Contact|Lead)$/i, WhatId: /^(?!(?:User|Group|Contact|Lead)$)/i };
/** Each `IN (SELECT …)` of a query whose two sides can never hold the same ID, and what comes of it. A field that points to one object only is an error instead. */
export function soqlApart(q: SoqlQuery): string[] {
  const out = soqlLeftOut(q);
  return withSubqueries(q).flatMap((one) => soqlTests(one.where).flatMap((t) => {
    const [column, s] = [t.subquery?.fields[0], t.subquery];
    if (!s?.object || !column || !one.object) return [];
    const sides = [[one.object, t.field], [s.object, column]] as const;
    return sides.flatMap(([object, path], i) => {
      const f = resolveField(object, path);
      const other = pointsTo(...(sides[1 - i] as [string, string[]]));
      const may = f.path.length === 1 && f.on && publishedField(f.on, f.path[0]!)?.to === "Name" ? MAY_HOLD[f.path[0]!] : undefined;
      return may && other && !may.test(other) ? [`${t.field.join(".")} ${t.op} (SELECT ${column.join(".")} FROM ${s.object} …) can never match, because ${f.path[0]} on ${object} never holds the ID of one ${other}: ${out.has(s) ? STAYS : "the query finds nothing"}`] : [];
    });
  }));
}
/** The field of an object that holds the ID of `to`, to suggest in a subquery. */
const columnFor = (object: string, to: string | undefined): string | undefined =>
  !to ? undefined : upper(object) === upper(to) ? "Id" : publishedField(object, `${to}Id`)?.to === to ? `${to}Id` : undefined;

function checkTest(q: SoqlQuery, t: SoqlTest, f: SoqlField, must: boolean, say: (code: SoqlCode, message: string, fix?: string) => void, doubts: string[]): void {
  const name = t.field.join(".");
  if (t.subquery) {
    // select_comparisonoperators, "Considerations for Semi-Join and Anti-Join Queries".
    const s = t.subquery;
    // The field that holds the ID: `Account__c` for `Account__r.Id`, `AccountId` for `Account.Id`.
    const relation = t.field[0]!;
    const holder = /__r$/i.test(relation) ? relation.replace(/r$/i, "c") : `${relation}Id`;
    if (t.field.length > 1) say("MALFORMED_QUERY", `${name} ${t.op} (SELECT …) goes through a related record`, t.field.length === 2 && upper(t.field[1]) === "ID" ? `${holder} ${t.op} (SELECT …)` : "");
    const isId = (type: FieldType | null) => !type || type === "id" || type === "ref";
    const [column] = s.fields;
    const holds = pointsTo(q.object, t.field);
    // Only a field that this comparison can take: otherwise the next plan is refused for it.
    const better = columnFor(s.object, holds);
    const select = better ? `SELECT ${better} FROM ${s.object}` : "";
    if (s.fields.length > 1 || (column?.length ?? 0) > 1) say("MALFORMED_QUERY", "a subquery selects one ID field of its own object", select);
    if (!isId(f.type)) say("MALFORMED_QUERY", `${name} ${t.op} (SELECT …) compares a field that holds no ID`, "read both lists and compare them in a code step");
    if (column?.length === 1 && s.object && !isId(resolveField(s.object, column).type)) say("MALFORMED_QUERY", `a subquery selects an ID field, and ${column[0]} on ${s.object} holds none`, select);
    const gives = s.object && column ? pointsTo(s.object, column) : undefined;
    if (holds && gives && upper(holds) !== upper(gives)) say("MALFORMED_QUERY", `${name} holds the ID of one ${holds}, and the subquery's ${column![0]} the ID of one ${gives}`, select || "compare two fields that point to the same object");
    if (NOT_INSIDE.test(s.object)) say("MALFORMED_QUERY", `a subquery in WHERE can't read ${s.object}`, `look the ${s.object} records up in a step of their own`);
    if (soqlTests(s.where).some((x) => x.subquery)) say("MALFORMED_QUERY", "a subquery in WHERE can't hold another one", "look the inner one up in a step of its own");
    if (s.clauses.some((x) => /^(?:ORDER|LIMIT|OFFSET)$/.test(x)) || s.beyond.some((x) => /^(?:COUNT\(\)|FOR UPDATE)$/.test(x))) say("MALFORMED_QUERY", "a subquery in WHERE takes no ORDER BY, LIMIT, OFFSET, COUNT() or FOR UPDATE", "leave it out");
    if (s.object && upper(s.object) === upper(q.object)) say("MALFORMED_QUERY", "a subquery can't read the object the query itself reads", "filter through the relationship: Parent.Name = 'Acme'");
    return;
  }
  if (t.fn) return;
  if (f.type === "unfiltered" || f.type === "compound") {
    if (isLongText(f)) say("INVALID_FIELD", `Salesforce can't filter by ${name}`, "select it, and check it in a code step"); // select_conditionexpression
    else doubts.push(`whether Salesforce filters by ${name}`);
    return;
  }
  const reference = f.type === "id" || f.type === "ref";
  const typed = f.type && STANDS_FOR[f.type];
  if (t.op === "LIKE") {
    // select_comparisonoperators: LIKE is for text, and its value is quoted.
    const [v] = t.values;
    if (reference) say("INVALID_QUERY_FILTER_OPERATOR", `${name} holds an ID, and LIKE works only on text`, byName(f, v));
    else if (typed) say("INVALID_QUERY_FILTER_OPERATOR", `${name} holds ${typed}, and LIKE works only on text`, `${name} = …`);
    else if (v!.kind === "null") doubts.push(`${name} LIKE null`);
    else if (v!.kind !== "text" && v!.kind !== "filled") say("MALFORMED_QUERY", `LIKE needs text in single quotes, and ${name} LIKE has none`, `${name} LIKE '%acme.com%'`);
    return;
  }
  // Object Reference, RecordType.DeveloperName: "only underscores and alphanumeric characters".
  const isRecordType = f.on === "RecordType" && f.path.at(-1) === "DeveloperName";
  const never = (v: SoqlValue) => v.kind === "text" && !v.filled && /\W/.test(v.text.trim());
  // Beside a name that can match, or on one side of an OR, a name that can't does no harm.
  if (isRecordType && must && ["=", "IN"].includes(t.op) && t.values.every(never)) {
    const [v] = t.values as { text: string }[];
    say("INVALID_FIELD", `no record type can have the DeveloperName ${JSON.stringify(v!.text)}: it holds only letters, digits and underscores, so this never matches`, `${[...f.path.slice(0, -1), "Name"].join(".")} = '${v!.text}' if that is its label`);
  }
  for (const v of t.values) {
    if (v.kind === "text" && /[\uE001\uE002]/.test(v.text)) say("MALFORMED_QUERY", `\\% and \\_ work only in a LIKE value, and ${name} ${t.op} has one`, "leave the backslash out"); // select_quotedstringescapes
    // A step may fill in the quotes too, or a whole list.
    if (v.kind === "null" || v.kind === "filled") {
      if (holesIn(v.kind === "filled" ? v.text : "").length && !t.op.endsWith("IN") && !typed && f.type) doubts.push(`${name} ${t.op} a filled-in value with no quotes, which work only if the step writes them too`);
      continue;
    }
    if (reference) {
      if (v.kind === "text" && (v.filled || RECORD_ID.test(v.text.trim()))) continue;
      if (v.kind === "text" && (!v.text.trim() || STAND_IN.test(v.text))) {
        doubts.push(v.text.trim() ? `${name} ${t.op} '${v.text}', which looks like a stand-in for an ID` : `${name} ${t.op} '', an ID that is empty`);
        continue;
      }
      say("INVALID_QUERY_FILTER_OPERATOR", `${name} holds a Salesforce ID, 15 or 18 letters and digits, and the query compares it with ${v.kind === "text" ? JSON.stringify(v.text) : "a value that is no text"}`, byName(f, v));
    } else if (f.type === "text" || f.type === "picklist" || f.type === "multi") {
      if (v.kind !== "text") say("INVALID_FIELD", `${name} holds text, and its value is not in quotes`, `${name} ${t.op} '…'`);
    } else if (typed) {
      const day = f.type === "date" || f.type === "datetime";
      // primitive_data_types: a date filters only date fields, and a date and time only dateTime fields.
      // Its page of field types writes a boolean "true (or 1)".
      if (f.type === "boolean" && v.kind === "number" && (v.number === 0 || v.number === 1)) {
        doubts.push(`${name} ${t.op} ${v.number}, a number for true or false`);
        continue;
      }
      const fits = day ? v.kind === f.type || v.kind === "range" : v.kind === f.type || (v.kind === "currency" && f.type === "number");
      if (!fits) say("INVALID_FIELD", `${name} holds ${typed}, and the query compares it with ${v.kind === "text" ? `the text '${shown(v.text)}'` : v.kind === "range" ? v.name : v.kind === "date" ? "a date alone" : v.kind === "datetime" ? "a date and time" : "another kind of value"}`, day ? (f.type === "date" ? `${name} ${t.op} 2026-01-31, or LAST_N_DAYS:30, with no quotes` : `${name} ${t.op} 2026-01-31T00:00:00Z, or LAST_N_DAYS:30, with no quotes`) : `${name} ${t.op} ${f.type === "boolean" ? "true" : "500"}, with no quotes`);
    }
  }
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

/** What makes a valid query find nothing whatever Salesforce holds: LIMIT 0, or limits on one field that leave no value. `leftOut`: another query leaves out what this one finds. */
export function soqlNever(q: SoqlQuery, leftOut = false): string[] {
  const out = q.limit === 0 ? ["LIMIT 0 reads no record"] : [];
  const fields = new Map<string, { low: number; high: number; lowOut: boolean; highOut: boolean; said: string[]; wide?: true }>();
  for (const t of required(q.where)) {
    const [v] = t.values;
    if (t.fn || !v || t.values.length > 1 || !["=", "<", "<=", ">", ">="].includes(t.op)) continue;
    const days = v.kind === "range" ? soqlRange(v.name, v.n) : null;
    // The first and last number or moment the value covers.
    const span = v.kind === "number" ? [v.number, v.number] : v.kind === "datetime" ? [v.at, v.at] : v.kind === "date" ? [v.at, v.at + DAY - 1] : days ? [days.from * DAY, (days.to + 1) * DAY - 1] : null;
    if (!span) continue;
    const [first, last] = span as [number, number];
    // A relative date moves with the day the play runs, so it is never held against a fixed one.
    const key = `${t.field.join(".").toLowerCase()} ${v.kind === "range"}`;
    const f = fields.get(key) ?? { low: -Infinity, high: Infinity, lowOut: false, highOut: false, said: [] };
    const low = t.op === ">" ? last : t.op === ">=" || t.op === "=" ? first : -Infinity;
    const high = t.op === "<" ? first : t.op === "<=" || t.op === "=" ? last : Infinity;
    if (low >= f.low) f.lowOut = t.op === ">" || (low === f.low && f.lowOut);
    if (high <= f.high) f.highOut = t.op === "<" || (high === f.high && f.highOut);
    f.low = Math.max(f.low, low);
    f.high = Math.min(f.high, high);
    f.said.push(`${t.field.join(".")} ${t.op} ${v.kind === "number" ? v.number : v.kind === "range" ? `${v.name}${v.n === undefined ? "" : `:${v.n}`}` : (v as { text: string }).text}`);
    // Whether > or < a range of days counts from its first day or its last isn't on Salesforce's page.
    if (days && days.from !== days.to && /^[<>]$/.test(t.op)) f.wide = true;
    fields.set(key, f);
  }
  for (const f of fields.values()) {
    if (f.low < f.high || (f.low === f.high && !f.lowOut && !f.highOut)) continue;
    // Only this one window has another form that surely means the same: the last days, up to today. For any other, `=` could find the very records it leaves out.
    const [, since] = (f.said.length === 2 && f.said.some((x) => x.endsWith(" <= TODAY")) && /(?:^|\n)(\S+ > LAST_(?:N_DAYS:\d+|90_DAYS))(?:\n|$)/.exec(f.said.join("\n"))) || [];
    out.push(`${f.said.join(" and ")} ${f.wide ? `may find nothing${since ? `; use ${since.replace(" > ", " = ")}` : ""}${leftOut ? `. If so, ${STAYS}` : ""}` : `can't be true together${leftOut ? `: ${STAYS}` : ", so the query finds nothing"}`}`);
  }
  return out;
}
