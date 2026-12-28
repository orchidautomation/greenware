/**
 * Saved audience filters and count queries as committed files keep them (ORCHID-765). A filter can list the people and
 * companies who opted out, so a committed file keeps what the filter does, how many values it leaves out and a keyed
 * hash of them; the filter as Clay has it stays in `.greenware/filters/`, which git ignores.
 *
 * Nothing is compared on the hidden form. `sameAsKept` compares the filter Clay answers with a keyed hash of the one
 * that was recorded, so what is hidden, or how, can never make two filters look alike or different.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FactoryError, writeAtomic } from "./fsutil.ts";
import { canonical, keyedHash, secretHint } from "./integrity.ts";
import { HIDDEN_MARK, hideClay, hidePeople, holdsMarker, marker } from "./private-data.ts";
import { oneLine } from "./reasons.ts";

/** A target list this long is a list of accounts, not a rule. */
const A_LIST = 5;
/**
 * The operators that are known to let records in, or to ask nothing about who: Clay's own, in any spelling, and the usual
 * ones. A condition with any other operator may leave out whom it names.
 */
const LETS_IN = new Set([
  ..."equal equals eq is in contain contains containany containsany containall containsall startswith beginswith endswith like ilike matches".split(" "),
  ..."greaterthan greaterthanorequal lessthan lessthanorequal gt gte lt lte before after between".split(" "),
  ..."withinlast notwithinlast withinnext notwithinnext empty isempty notempty isnotempty isnull isnotnull exists true false".split(" "),
  ..."allitems anyitems all any and or changed changesto becameblank becamenonblank".split(" "),
  ..."= == === > >= < <=".split(" "),
]);
const letsIn = (operator: string) => LETS_IN.has(operator.toLowerCase().replace(/[\s_-]/g, ""));
const ORDERS = /^(?:greater|less|before|after|between|not_?between|(?:not_?)?within|gte?$|lte?$|[<>]=?$)/i;
/** A setting that turns a condition round. */
const TURNS_ROUND = /^(?:is_?)?(?:not|negated?|negative|inverted?|exclude[sd]?|excluding|none|without)$/i;
/** The same by the rule until ORCHID-798: only an operator that says "not" leaves out. */
const NOT_VALUES = /^(?:not|no)?(?:empty|withinlast|withinnext|true|false)$/i;
const LEAVES_OUT = /^(?:not?(?=[A-Z_ ])|not$|does ?_?not|ne$|neq$|nin$|exclud)/i;
const ADDRESS = /^(?:https?:\/\/)?(?:[\p{L}\p{N}-]{1,63}\.){1,6}\p{L}{2,24}(?:[/?#]\S{0,400})?$/iu;
/**
 * Clay's own fields that hold a kind of record, never who it is. Only a field with exactly this id is one: a field the
 * client made has an id like `audf_…`, and its name says nothing certain about what is in it.
 */
const HARMLESS = new Set(["industry", "country", "state", "region", "seniority", "department", "stage", "last_deal_stage", "opportunity_type", "status", "lifecycle_stage", "activity_type"]);
/** A day is nobody's name. */
const A_DAY = /^\d{4}-\d\d-\d\d(?:T[\d:.]+(?:Z|[+-]\d\d:?\d\d)?)?$/;
/** Which fields say who, by their names. It tells for a bare number, and for what gw wrote until ORCHID-798. */
const WHO = /(?:^|[^a-z])(?:name|email|domain|website|url|linkedin|phone|company|account|contact|person)s?(?:$|[^a-z])/i;

const isPerson = (v: string) => hidePeople(v) !== v;
/** Digits that can be somebody's phone number: where someone is left out, even one without its area code. */
const phoneLike = (v: string, leavesOut: boolean, field: Field) => {
  // `origin_source_id = "2888755680"` says which records are let in.
  if (!leavesOut && field.ids.length > 0 && field.ids.every((id) => /(?:^|_)id$/i.test(id))) return false;
  const digits = /^\+?[\d.]+$/.test(v) ? v.replace(/\D/g, "").length : 0;
  return digits >= (leavesOut ? 7 : 10) && digits <= 15;
};
const words = (v: unknown): string => (typeof v === "string" ? v.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ") : Array.isArray(v) ? v.map(words).join(" ") : "");

/** A placeholder and nothing else, of any kind (`marker`). Its commas are its own: it is one value, hidden already. */
const PLACEHOLDER = new RegExp(`^\\[${HIDDEN_MARK}: [^\\[\\]"]+\\]$`);
const valuesOf = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === "string" && v.trim().length > 0).flatMap((v) => (/[,;\n]/.test(v) && !PLACEHOLDER.test(v.trim()) ? v.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean) : [v.trim()]));

interface Field {
  /** Every id the condition names the field by. */
  ids: string[];
  /** The same and the way to it, as words. */
  words: string;
  /** Whether the condition asks for more or less than its value, which makes a number an amount and nobody's phone. */
  orders: boolean;
}
function conditionOf(n: Record<string, unknown>, older: boolean): { negated: boolean; field: Field } {
  const operators = [n.operator, n.op].filter((o): o is string => typeof o === "string" && o.trim() !== "");
  const negated = older
    ? LEAVES_OUT.test(operators[0] ?? "") && !NOT_VALUES.test(operators[0] ?? "")
    : [...operators, ...[n.combinationMode].filter((o): o is string => typeof o === "string")].some((o) => !letsIn(o)) || TURNS_ROUND.test(String(n.type ?? "").replace(/op$/i, "")) || Object.entries(n).some(([k, v]) => TURNS_ROUND.test(k) && v === true);
  return { negated, field: { ids: [n.key, n.field, n.fieldName, n.column, Array.isArray(n.dataPath) ? n.dataPath.at(-1) : n.dataPath].filter((x) => x !== undefined).map(String), words: [n.key, n.field, n.fieldName, n.column, n.dataPath].map(words).join(" "), orders: operators.length > 0 && operators.every((o) => ORDERS.test(o)) } };
}

/** What a filter is made of (`clay audiences create --help`), and what names a saved audience in place of its filter. Any other text or number in one could be a value. */
const BUILT_OF = new Set(["type", "operator", "op", "combinationMode", "dataPath", "rawPathPrefix", "groupByPath", "key", "field", "fieldName", "fieldId", "column", "subFieldKey", "timeUnit", "companyRole", "entityType", "id", "audience", "hash"]);

/** One that is hidden already, and nothing else: a value that only holds such a mark is still a value. */
const HIDDEN = /^\[hidden-by-greenware: [\w ,-]+\]$/;
/** `[…: 3 values, 81c0…]` in place of whatever a condition compares with. "Is empty" is asked with null, which is no value. */
function hideEvery(value: unknown, root: string | null): unknown {
  const all = Array.isArray(value) ? value : [value];
  if (value === null || value === undefined || !all.length || all.every((v) => typeof v === "string" && HIDDEN.test(v))) return value;
  const hash = root === null ? null : keyedHash(root, canonical(value));
  const mark = marker(`${all.length} ${all.length === 1 ? "value" : "values"}`, hash ? hash.slice(0, 16) : "");
  return Array.isArray(value) ? [mark] : mark;
}
/** How many values stand hidden in one, in words; null when none is. */
export function keptSays(value: unknown): string | null {
  const text = [value].flat()[0];
  if (typeof text !== "string" || !holdsMarker(text)) return null;
  const n = Number(/: (\d{1,9}) /.exec(text)?.[1] ?? 1);
  return n === 1 ? "a value kept on this machine" : `${n.toLocaleString("en-US")} values kept on this machine`;
}

const VERBS: Record<string, string> = { Equal: "equals", NotEqual: "doesn't equal", Contain: "contains", NotContain: "doesn't contain", ContainAny: "contains any of" };
/** A comparison whose value stands hidden, in words: `equals a value kept on this machine`. Null for any other. */
export function hiddenSays(operator: unknown, value: unknown): string | null {
  const kept = keptSays(value);
  return kept && `${VERBS[String(operator)] ?? words(String(operator)).toLowerCase()} ${kept}`;
}

/**
 * The values of one condition, hidden when they are people or companies; the same value otherwise. A value that is left
 * out may be either, whatever it looks like, unless its field is a harmless one. A bare number may be too, where its field
 * says who or there are several. `every`: none of them stays. `older`: by the rule before ORCHID-798, which read no numbers.
 */
function hideValues(value: unknown, leavesOut: boolean, field: Field, root: string | null, every = false, older = false): unknown {
  if (every) return hideEvery(value, root);
  const texts = valuesOf(value);
  const numbers = older ? [] : [value].flat().filter((v) => typeof v === "number").map(String);
  const all = [...texts, ...numbers];
  /** An address or a phone number, which a bare number can be too. */
  const somebody = (v: string) => isPerson(v) || (!older && !field.orders && phoneLike(v, leavesOut, field));
  if (!all.length || all.every((v) => holdsMarker(v))) return value;
  const people = all.filter(somebody).length;
  const who = all.some((v) => ADDRESS.test(v));
  const says = field.ids.length > 0 && field.ids.every((id) => HARMLESS.has(id)); // what kind of record it is, and no more
  const byName = WHO.test(field.words) || all.length >= 3;
  const maybeWho = older ? byName : !says && (!texts.every((v) => A_DAY.test(v)) || (numbers.length > 0 && byName));
  const hide = people > 0 || (leavesOut ? who || maybeWho : who && all.length >= A_LIST);
  if (!hide) return value;
  const kind = leavesOut ? "opt-out value" : people ? "contact" : "company";
  const said = `${all.length} ${all.length === 1 ? kind : kind === "company" ? "companies" : `${kind}s`}`;
  const hash = root === null ? null : keyedHash(root, canonical(value));
  const mark = marker(said, hash ? hash.slice(0, 16) : "");
  return Array.isArray(value) ? [mark] : mark;
}

/**
 * A filter AST with its opt-out values, contacts and keys hidden, each list by its count and keyed hash. The same object when it holds none.
 * `every`: no value of it stays, of any field and any kind: text, numbers, dates, yes and no (ORCHID-746).
 * `older`: as gw hid it until ORCHID-798, to know what it wrote then.
 */
export function hideFilter<T>(filter: T, root: string | null = null, every = false, older = false): T {
  const visit = (node: unknown, leavesOut: boolean): unknown => {
    if (Array.isArray(node)) {
      const next = node.map((x) => visit(x, leavesOut));
      return next.every((x, i) => x === node[i]) ? node : next;
    }
    if (!node || typeof node !== "object") return typeof node === "string" && isPerson(node) ? hidePeople(node) : node;
    const n = node as Record<string, unknown>;
    const { negated, field } = conditionOf(n, older);
    const out = leavesOut || negated;
    const next = Object.fromEntries(Object.entries(n).map(([k, v]) => {
      const round = !older && TURNS_ROUND.test(k);
      if (round && !every && [v].flat().every((x) => typeof x !== "object")) return [k, hideValues(v, true, field, root)];
      if (k === "value" || k === "values") return [k, !every && v && typeof v === "object" && !Array.isArray(v) ? visit(v, out) : hideValues(v, out, field, root, every, older)];
      return [k, every && !BUILT_OF.has(k) && (typeof v !== "object" || Array.isArray(v) && v.every((x) => typeof x !== "object")) ? hideEvery(v, root) : visit(v, out || round)];
    }));
    return Object.entries(next).every(([k, v]) => v === n[k]) ? node : next;
  };
  return (every && typeof filter !== "object" ? hideEvery(filter, root) : visit(hideClay(filter), false)) as T;
}

const WORD = /[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*/uy;
const NUMBER = /\d{4}-\d\d-\d\d(?:T[\d:.]+Z?)?(?![\w.:-])|\d+(?:\.\d+)?(?![\w.:-])/y;
const MARK = /!=|<>|<=|>=|[=<>(),.+-]/y;
/** What a query counts. */
const RECORDS = "(?:people|person|contacts?|compan(?:y|ies)|accounts?|opportunit(?:y|ies)|deals?)";
/** Between a field and its values, on its own or after a `not`. With `not_` before it, one word says both. */
const COMPARES = /^(?:not_)?(?:in|contains|i?like|starts_with|ends_with|between)$/i;
/** How deep a query's brackets go before gw doesn't read it. */
const DEEPEST = 50;

interface Conditions {
  /** Where they end in the text. */
  end: number;
  marks: Array<{ at: number; end: number; mark: string }>;
}

/**
 * Reads the conditions that start at `from`, for the names in what they leave out. This is all of the search language gw
 * takes as read. Null: something else stands there, so nothing certain can be said about where a name is.
 * `every`: every text they compare with goes, whatever they leave out. `one`: a single condition, in the middle of other text.
 */
function readConditions(text: string, from: number, root: string | null, every = false, one = false): Conditions | null {
  const marks: Conditions["marks"] = [];
  let at = from;
  /** The next part when it is one of these, and past it. */
  const take = (re: RegExp): string | null => {
    while (/\s/.test(text[at] ?? "")) at++;
    re.lastIndex = at;
    const found = re.exec(text)?.[0] ?? null;
    if (found !== null) at += found.length;
    return found;
  };
  /** The same, left where it was when it isn't the one asked for. */
  const only = (re: RegExp, is: RegExp): string | null => {
    const start = at;
    const found = take(re);
    if (found !== null && is.test(found)) return found;
    at = start;
    return null;
  };
  const mark = (is: RegExp) => only(MARK, is);
  const word = (is: RegExp) => only(WORD, is);
  const quoted = (): { text: string; at: number; end: number } | null => {
    while (/\s/.test(text[at] ?? "")) at++;
    const quote = text[at];
    if (quote !== '"' && quote !== "'") return null;
    let end = at + 1;
    while (end < text.length && text[end] !== quote) end += text[end] === "\\" ? 2 : 1;
    if (end >= text.length) return null;
    const found = { text: text.slice(at + 1, end), at, end: end + 1 };
    at = end + 1;
    return found;
  };

  /** `industry`, `account.industry`, `"account"."industry"`: the ids on the way to the field. */
  const path = (): string[] | null => {
    const ids: string[] = [];
    do {
      const id = word(/^(?!(?:and|or|not|in|is|where|between|true|false|null)$)/i) ?? /^[a-z][a-z0-9_.]*$/.exec(quoted()?.text ?? "")?.[0];
      if (id === undefined) return null;
      ids.push(...id.split("."));
    } while (mark(/^\.$/));
    return ids;
  };
  /** One value: the text in it, or that it has none. Null: it isn't one. */
  const value = (texts: Array<{ text: string; at: number; end: number }>): boolean => {
    const text = quoted();
    if (text) { texts.push(text); return true; }
    if (mark(/^-$/)) return take(NUMBER) !== null;
    const number = take(NUMBER);
    if (number !== null && number.replace(/\D/g, "").length >= 7 && !A_DAY.test(number)) texts.push({ text: number, at: at - number.length, end: at });
    if (number !== null || word(/^(?:true|false|null)$/i)) return true;
    // `today() - 90`, `today() - interval 30 day`
    if (!word(/^(?:today|now)$/i) || !mark(/^\($/) || !mark(/^\)$/)) return false;
    if (!mark(/^[+-]$/)) return true;
    const interval = word(/^interval$/i);
    return take(NUMBER) !== null && (!interval || !!word(/^(?:day|week|month|quarter|year)s?$/i));
  };
  const compared = (ids: string[], leavesOut: boolean): boolean => {
    if (word(/^is_(?:not_)?null$/i)) return true;
    if (word(/^is$/i)) return (word(/^not$/i), !!word(/^null$/i));
    const texts: Array<{ text: string; at: number; end: number }> = [];
    const sign = mark(/^[!=<>]/);
    const not = !sign && !!word(/^not$/i);
    const how = sign ?? word(COMPARES);
    if (!how) return false;
    if (/between$/i.test(how)) { if (!value(texts) || !word(/^and$/i) || !value(texts)) return false; }
    else if (!sign && mark(/^\($/)) {
      do if (!value(texts)) return false; while (mark(/^,$/));
      if (!mark(/^\)$/)) return false;
    } else if (/in$/i.test(how) || !value(texts)) return false;
    const field = { ids: ids.slice(-1), words: "", orders: ORDERS.test(how) && how !== "<>" };
    const hide = (list: typeof texts, out: boolean) => {
      const items = list.map((x) => x.text);
      const safe = items.length ? hideValues(items, out, field, root, every) : items;
      if (safe !== items) marks.push({ at: list[0]!.at, end: list.at(-1)!.end, mark: (safe as string[])[0]! });
    };
    const amount = (x: (typeof texts)[number]) => field.orders && !/["']/.test(text[x.at]!);
    if (leavesOut || not || /^(?:!=|<>|not_)/i.test(how)) hide(texts.filter((x) => !amount(x)), true);
    else for (const x of texts) if (phoneLike(x.text, false, field)) hide([x], false);
    return true;
  };
  const condition = (leavesOut: boolean, deep: number): boolean => {
    if (deep > DEEPEST) return false;
    let not = leavesOut;
    for (let i = 0; i < 2 && word(/^not$/i); i++) not = true;
    if (mark(/^\($/)) return conditions(not, deep + 1) && !!mark(/^\)$/);
    const ids = path();
    if (!ids) return false;
    if (ids.length > 1 && /^(?:exists|any)$/i.test(ids.at(-1)!)) return !mark(/^\($/) || !!mark(/^\)$/) || (conditions(not, deep + 1) && !!mark(/^\)$/));
    return compared(ids, not);
  };
  const conditions = (leavesOut: boolean, deep: number): boolean => {
    do if (!condition(leavesOut, deep)) return false; while (word(/^(?:and|or)$/i));
    return true;
  };
  return (one ? condition(every, 0) : conditions(every, 0)) ? { end: at, marks } : null;
}

const COUNTS = new RegExp(String.raw`^\s*(?:count|select)\s+from\s+${RECORDS}(?=\s|$)`, "i");
const UNREAD = "a query gw could not read";
const HIDDEN_WHOLE = new RegExp(`^"\\[${HIDDEN_MARK}: ${UNREAD}(?:, [0-9a-f]{16})?\\]"$`);
/** What may follow a query's conditions. */
const TAIL = /^\s*(?:group\s+by\s+[\w.]+\s*)?(?:order\s+by\s+[\w.]+(?:\s+(?:asc|desc))?(?:\s*,\s*[\w.]+(?:\s+(?:asc|desc))?)*\s*)?(?:limit\s+\d+\s*)?$/i;

/**
 * The same for a DSL count query: `email not_in ("…", "…")`, `not (email in ("…"))`, `domain != "…"`. One with anything in
 * it that gw doesn't know (another operator, a quote that never closes, a comment) is hidden whole, but for what it counts.
 * `every`: no text it compares with stays, whatever it leaves out (ORCHID-746).
 */
export function hideQuery(query: string, root: string | null = null, every = false): string {
  const start = COUNTS.exec(query)?.[0] ?? "";
  const where = /^\s+where\s/i.exec(query.slice(start.length))?.[0] ?? "";
  if (HIDDEN_WHOLE.test(query.slice(start.length + where.length))) return query;
  const read = !start ? null : where ? readConditions(query, start.length + where.length, root, every) : { end: start.length, marks: [] };
  if (!read || !TAIL.test(query.slice(read.end))) return `${where && start + where}"${marker(UNREAD, root === null ? "" : (keyedHash(root, canonical(query)) ?? "").slice(0, 16))}"`;
  let out = "";
  let at = 0;
  for (const m of read.marks) {
    out += `${query.slice(at, m.at)}"${m.mark}"`;
    at = m.end;
  }
  return hidePeople(out + query.slice(at));
}

/** Where a condition that leaves something out may start in a text: at its `not`, or at the field before a `!=`. */
const MAY_LEAVE_OUT = /\bnot\b|(?:[\w.]{1,80}|"\w{1,80}"(?:\."\w{1,80}"){0,3})\s{0,8}(?=!=|<>|\bnot(?:_|\s))/gi;
/** Whether a text a person reads (plan.md and the like) holds a condition that names who is left out, on one line or over several. */
export function namesLeftOut(text: string): boolean {
  for (const m of text.matchAll(MAY_LEAVE_OUT)) if (readConditions(text, m.index, null, false, true)?.marks.length) return true;
  return false;
}

export interface Kept<T> {
  shown: T;
  /** The keyed hash of the whole raw value; absent when nothing in it is hidden and `shown` is all of it. */
  hash?: string;
}

const storePath = (root: string, hash: string) => join(root, ".greenware", "filters", `${hash}.json`);

/** What a committed file keeps of `raw`, once `raw` itself is in `.greenware/filters/`. */
export function keep<T>(root: string, raw: T, hide: (raw: T) => T): Kept<T> {
  const shown = hide(raw);
  if (canonical(shown) === canonical(raw)) return { shown: raw };
  const hash = keyedHash(root, canonical(raw));
  if (!hash) throw new FactoryError(`can't record an audience filter: ${secretHint(root)}`);
  const path = storePath(root, hash);
  if (!existsSync(path)) writeAtomic(path, `${JSON.stringify(raw)}\n`, 0o600);
  return { shown, hash };
}

export const keepFilter = (root: string, raw: unknown, every = false) => keep(root, raw, (x) => hideFilter(x, root, every));

/** The recorded value as it was, or undefined when what was hidden isn't on this machine. */
export function rawOf<T>(root: string, kept: Kept<T>): T | undefined {
  if (!kept.hash) return kept.shown;
  if (!/^[0-9a-f]{64}$/.test(kept.hash)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(storePath(root, kept.hash), "utf8")) as T;
    return keyedHash(root, canonical(raw)) === kept.hash ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `live` is exactly what was recorded, judged on the raw values. */
export const sameAsKept = (root: string, kept: Kept<unknown>, live: unknown): boolean => (kept.hash ? keyedHash(root, canonical(live ?? null)) === kept.hash : canonical(kept.shown ?? null) === canonical(live ?? null));

/** Where a person finds what a committed file hid, for a command that puts it back. */
export const keptAt = (root: string, hash: string) => storePath(root, hash);

// ---------------------------------------------------------------- workspace.json

/**
 * `gw client refresh` writes workspace.json before a factory has its signing secret, so its raw filters are found by
 * the collection they came from, not by a hash.
 */
const factsStore = (path: string) => join(dirname(dirname(dirname(path))), ".greenware", "workspace", `${basename(dirname(path))}.json`);

type Lists = Record<string, Array<{ id: string; name?: string; description?: string | null; filter?: unknown; countError?: string; pinnedBy?: string[] }>>;
/** What the client wrote about an audience, and the names of the signals that watch it, as Clay has them. */
type Said = { description?: string; pinnedBy?: string[] };
type Fields = Record<string, Array<{ id: string; name: string }>>;
/** What the client called a list or a field, without an address or a phone number in it. */
export const nameInGit = (text: string) => hidePeople(oneLine(text));
/** Whether a committed file holds this filter without its values. */
const isHidden = (filter: unknown) => holdsMarker(JSON.stringify(filter ?? null));
/** The hidden filters workspace.json has now, by record type and audience. */
function hiddenIn(path: string): Map<string, unknown> {
  try {
    const { audiences } = JSON.parse(readFileSync(path, "utf8")) as { audiences: Lists };
    return new Map(Object.entries(audiences).flatMap(([type, list]) => list.filter((a) => isHidden(a.filter)).map((a) => [`${type} ${a.id}`, a.filter] as const)));
  } catch {
    return new Map(); // not there yet, or its own check says what is wrong with it
  }
}
/** Whether workspace.json has a hidden filter of this record type. */
export const hidesFilters = (path: string, type: string): boolean => [...hiddenIn(path).keys()].some((key) => key.startsWith(`${type} `));
const NOT_COUNTED = "Clay gave no answer for it; gw keeps what it said on the machine that asked";

/**
 * The facts as workspace.json keeps them: how each audience's filter is built, and none of its values, and no address or
 * phone number in a name, a description or a signal's name. The filters and texts as Clay has them stay in `.greenware/workspace/`, with what Clay said of one it couldn't count, which can quote a value.
 * A filter that isn't known here stays as the file has it, hidden, so the next refresh asks Clay for it. `none`: the
 * audiences Clay said have no filter; for any other, "null" only says that nobody knows.
 */
export function keepFacts<T extends { collectedAt: string; audiences: Lists; fields?: Fields; warnings?: string[] }>(path: string, facts: T, none: ReadonlySet<string> = new Set()): T {
  const had = hiddenIn(path);
  let kept = false;
  const names: Record<string, string> = {};
  const named = <X extends { id: string; name?: string }>(kind: string, x: X): X => {
    if (x.name === undefined || hidePeople(oneLine(x.name)) === oneLine(x.name)) return x;
    names[`${kind} ${x.id}`] = x.name;
    return { ...x, name: nameInGit(x.name) };
  };
  const said: Record<string, Said> = {};
  const saidOf = <X extends Lists[string][number]>(type: string, x: X): X => {
    const safe: Said = { ...(x.description ? { description: hidePeople(x.description) } : {}), ...(x.pinnedBy ? { pinnedBy: x.pinnedBy.map(hidePeople) } : {}) };
    const own: Said = { ...(safe.description !== undefined && safe.description !== x.description ? { description: x.description! } : {}), ...(safe.pinnedBy?.some((p, i) => p !== x.pinnedBy![i]) ? { pinnedBy: x.pinnedBy! } : {}) };
    if (!Object.keys(own).length) return x;
    said[`${type} ${x.id}`] = own;
    return { ...x, ...safe };
  };
  const fields = facts.fields && Object.fromEntries(Object.entries(facts.fields).map(([type, list]) => [type, list.map((x) => named(`field ${type}`, x))]));
  // They name audiences too.
  const warnings = facts.warnings?.map(hidePeople);
  const warned = warnings?.some((x, i) => x !== facts.warnings![i]);
  const hidden: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const audiences = Object.fromEntries(Object.entries(facts.audiences).map(([type, list]) => [type, list.map((x) => {
    const a = named(`audience ${type}`, saidOf(type, x));
    const before = a.filter === null && !none.has(a.id) ? had.get(`${type} ${a.id}`) : undefined;
    const filter = hideFilter(before ?? a.filter, null, true);
    if (before !== undefined) kept = true;
    else if (filter === a.filter && !a.countError) return a;
    else if (filter !== a.filter) hidden[a.id] = a.filter;
    if (a.countError) errors[a.id] = a.countError;
    return { ...a, ...(a.filter === undefined ? {} : { filter }), ...(a.countError ? { countError: NOT_COUNTED } : {}) };
  })]));
  if (![hidden, errors, names, said].some((x) => Object.keys(x).length) && !warned && !kept) return facts;
  writeAtomic(factsStore(path), `${JSON.stringify({ collectedAt: facts.collectedAt, filters: hidden, errors, names, said, ...(warned ? { warnings: facts.warnings } : {}) })}\n`, 0o600);
  return { ...facts, audiences, ...(fields ? { fields } : {}), ...(warnings ? { warnings } : {}) };
}

/** Whether workspace.json counts who a filter names and the filter itself isn't on this machine. */
export function filtersMissing(path: string): boolean {
  try {
    const facts = JSON.parse(readFileSync(path, "utf8")) as { collectedAt: string; audiences: Lists };
    const raw = rawFacts(path, facts);
    return Object.entries(raw.audiences).some(([type, list]) => list.some((a, i) => a.filter === null && facts.audiences[type]![i]!.filter !== null));
  } catch {
    return false; // its own check says what is wrong with it
  }
}

/** The facts with the filters Clay has. A hidden one that isn't on this machine reads as unknown, never as its marker. */
export function rawFacts<T extends { collectedAt: string; audiences: Lists; fields?: Fields; warnings?: string[] }>(path: string, facts: T): T {
  const called = [...Object.values(facts.audiences).flatMap((list) => list.flatMap((x) => [x.name ?? "", x.description ?? "", ...(x.pinnedBy ?? [])])), ...Object.values(facts.fields ?? {}).flatMap((list) => list.map((x) => x.name))];
  if (![...called, ...(facts.warnings ?? [])].some((x) => holdsMarker(x)) && !Object.values(facts.audiences).some((list) => list.some((a) => a.countError || isHidden(a.filter)))) return facts;
  let filters: Record<string, unknown> = {};
  let errors: Record<string, string> = {};
  let names: Record<string, string> = {};
  let said: Record<string, Said> = {};
  let warnings = facts.warnings;
  try {
    const kept = JSON.parse(readFileSync(factsStore(path), "utf8")) as { collectedAt?: unknown; filters?: Record<string, unknown>; errors?: Record<string, string>; names?: Record<string, string>; said?: Record<string, Said>; warnings?: string[] };
    if (kept.collectedAt === facts.collectedAt) ({ filters = {}, errors = {}, names = {}, said = {}, warnings = facts.warnings } = kept);
  } catch {
    // A clone without .greenware: `gw client refresh` reads the filters again.
  }
  const audiences = Object.fromEntries(Object.entries(facts.audiences).map(([type, list]) => [type, list.map((a) => ({ ...a, ...said[`${type} ${a.id}`], ...(names[`audience ${type} ${a.id}`] ? { name: names[`audience ${type} ${a.id}`] } : {}), ...(isHidden(a.filter) ? { filter: filters[a.id] ?? null } : {}), ...(a.countError && errors[a.id] ? { countError: errors[a.id] } : {}) }))]));
  const fields = facts.fields && Object.fromEntries(Object.entries(facts.fields).map(([type, list]) => [type, list.map((x) => ({ ...x, name: names[`field ${type} ${x.id}`] ?? x.name }))]));
  return { ...facts, audiences, ...(fields ? { fields } : {}), ...(warnings ? { warnings } : {}) };
}
