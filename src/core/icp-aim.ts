import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Masked, type Part, PARTS, sizesOf } from "./icp-read.ts";
import { andList, countryKey, orList, type Rule, sizeInside, type SizeRange, sizeWords, storedSize, valueKey } from "./icp-rule.ts";
import { rowAudienceIds } from "./audience-recipes.ts";
import { audienceTable, section } from "./validate.ts";
import { readWorkspaceFacts } from "./workspace.ts";

/**
 * Which companies a play would reach, compared with the approved customer profile at Gate A (ORCHID-745). The filters and
 * searches its records come from decide that, so they are read first, as conditions. What the play says of itself only
 * adds to them: every size and country it names counts, whatever the sentence, because a line too many costs a look and
 * one too few costs the warning. What neither tells is said, never taken for "inside".
 */

/** The approved profile's own field ids, by part. */
export type FieldIds = Partial<Record<Part, string>>;

/** A condition, as a saved filter or a query holds it. */
type Node = { all: Node[] } | { any: Node[] } | { field: string; op: string; value: unknown; person: boolean } | { loose: Node[] };

/** A saved filter's tree. A node of another kind limits nothing gw can tell. */
function ofFilter(x: unknown): Node {
  const o = (x ?? {}) as Record<string, unknown>;
  if (Array.isArray(o.items)) return String(o.combinationMode).toLowerCase() === "and" ? { all: o.items.map(ofFilter) } : { any: o.items.map(ofFilter) };
  if (typeof o.key !== "string" || typeof o.operator !== "string") return { loose: [] };
  return { field: o.key, op: o.operator, value: o.value, person: o.entityType === "CONTACT" || String((o.dataPath as unknown[] | undefined)?.[0]).startsWith("contact") };
}

const TOKEN = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(-?\d+(?:\.\d+)?)|(<=|>=|<>|!=|[=<>(),])|([A-Za-z_][\w.]*)/g;
type Token = { text: string; value?: string | number };
/** What follows a query's `where`, as the same tree. Whatever it can't follow limits nothing, and nothing is refused: Clay checks queries. */
function ofQuery(query: string): Node {
  const people = /\bfrom\s+people\b/i.test(query);
  const where = /\bwhere\b([\s\S]*)$/i.exec(query)?.[1] ?? "";
  const tokens = [...where.matchAll(TOKEN)].map((m): Token => (m[1] ?? m[2]) !== undefined ? { text: "", value: (m[1] ?? m[2])! } : m[3] !== undefined ? { text: "", value: Number(m[3]) } : { text: (m[4] ?? m[5])!.toLowerCase() });
  let at = 0;
  const is = (...words: string[]) => tokens[at] !== undefined && words.includes(tokens[at]!.text);
  const take = (...words: string[]) => is(...words) && Boolean(++at);
  /** To the end of a condition, past any brackets in it. */
  const rest = () => {
    for (let depth = 0; at < tokens.length && (depth > 0 || !is("and", "or", ")", ",")); at++) depth += Number(is("(")) - Number(is(")"));
  };
  const list = (): unknown[] => {
    const out: unknown[] = [];
    if (!take("(")) return tokens[at]?.value === undefined ? [] : [tokens[at++]!.value];
    while (at < tokens.length && !take(")")) out.push(...(tokens[at++]!.value === undefined ? [] : [tokens[at - 1]!.value]));
    return out;
  };
  const one = (): Node => {
    if (take("not")) return one(), { loose: [] };
    if (take("(")) {
      const inner = either();
      take(")");
      return inner;
    }
    const field = tokens[at++]?.text ?? "";
    if (take("(")) {
      // "people.any(…)": what is in it is about some other record.
      const inner: Node[] = [];
      while (at < tokens.length && !take(")")) if (!take(",")) inner.push(either());
      rest();
      return { loose: inner };
    }
    if (take("not")) return rest(), { loose: [] };
    const op = tokens[at++]?.text ?? "";
    take("any");
    let value: unknown = list();
    if (op === "between" && take("and")) value = [...(value as unknown[]), ...list()];
    rest();
    return { field, op, value, person: people && !/^(?:current_)?(?:account|company)\./.test(field) };
  };
  const both = (): Node => {
    const all = [one()];
    while (take("and")) all.push(one());
    return { all };
  };
  const either = (): Node => {
    const any = [both()];
    while (take("or")) any.push(both());
    return any.length === 1 ? any[0]! : { any };
  };
  return tokens.length ? either() : { loose: [] };
}

const NAMES: Record<Part, RegExp> = {
  size: /^(?:\w+_)?(?:employees?|headcount|staff|ftes?|company_size|size)(?:_(?:count|range|band|size|number|bucket|total))?$/,
  countries: /^(?:\w+_)?countr(?:y|ies)(?:_(?:code|name))?$/,
  industries: /^(?:\w+_)?industr(?:y|ies)(?:_name)?$/,
};

/** What a filter lets through of one part. `whole`: nothing else gets through. */
interface Reach<T> {
  seen: T[];
  whole: boolean;
}
function reach<T>(n: Node, leaf: (n: { op: string; value: unknown }) => T[] | null, about: (field: string) => boolean, meet: (a: T[], b: T[]) => T[]): Reach<T> {
  const go = (x: Node): Reach<T> => {
    if ("field" in x) {
      const seen = about(x.field) ? leaf(x) : null;
      return { seen: seen ?? [], whole: seen !== null && !x.person };
    }
    const inner = ("all" in x ? x.all : "any" in x ? x.any : x.loose).map(go);
    const limits = inner.filter((r) => r.whole);
    if ("all" in x && limits.length) return { seen: limits.map((r) => r.seen).reduce(meet), whole: true };
    return { seen: inner.flatMap((r) => r.seen), whole: "any" in x && inner.length > 0 && limits.length === inner.length };
  };
  return go(n);
}

/** "Not Germany" limits nothing to a market gw could compare. */
const NO = /^(?:!=|<>|no|does_?n|is_?n|empty|exclu)/i;
const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);
function sizeLeaf({ op, value }: { op: string; value: unknown }): SizeRange[] | null {
  const values = listed(value);
  if (NO.test(op) || !values.length) return null;
  const [from, to] = values.map((v) => (typeof v === "string" && !v.trim() ? NaN : Number(v)));
  const over = /^(?:>|gt|greater|(?:at_?least|min)$)/i.test(op);
  if (over || /^(?:<|lt|less|(?:at_?most|max)$)/i.test(op)) {
    if (!Number.isFinite(from)) return null;
    const equal = /=|equal|^[gl]te$|least|most|min|max/i.test(op);
    return [over ? { min: from! + Number(!equal), max: null } : { min: null, max: from! - Number(!equal) }];
  }
  if (/between/i.test(op)) return Number.isFinite(from) && Number.isFinite(to) ? [{ min: from!, max: to! }] : null;
  const sizes = values.map(storedSize);
  return sizes.every((s) => s !== null) ? sizes.map((s) => ({ min: s!.lo, max: s!.hi === Infinity ? null : s!.hi })) : null;
}
const nameLeaf = (key: (v: string) => string) => ({ op, value }: { op: string; value: unknown }): string[] | null => {
  const values = listed(value);
  return NO.test(op) || !values.length || !values.every((v) => typeof v === "string") ? null : values.map((v) => key(v as string));
};
const meetSizes = (a: SizeRange[], b: SizeRange[]): SizeRange[] =>
  a.flatMap((x) => b.map((y) => ({ min: x.min === null ? y.min : y.min === null ? x.min : Math.max(x.min, y.min), max: x.max === null ? y.max : y.max === null ? x.max : Math.min(x.max, y.max) }))).filter((s) => (s.min ?? 0) <= (s.max ?? Infinity));
const meetNames = (a: string[], b: string[]): string[] => a.filter((x) => b.includes(x));

/** What one source, or the play's words, reach: null where they set no limit gw can read. */
interface Aim {
  sizes: SizeRange[] | null;
  countries: string[] | null;
  industries: string[] | null;
  /** Named, where more than that gets through. */
  also: { sizes: SizeRange[]; countries: string[]; industries: string[] };
}
function aimOf(n: Node, about: (part: Part) => (field: string) => boolean): Aim {
  const sizes = reach(n, sizeLeaf, about("size"), meetSizes);
  const countries = reach(n, nameLeaf(countryKey), about("countries"), meetNames);
  const industries = reach(n, nameLeaf(valueKey), about("industries"), meetNames);
  const limit = <T>(r: Reach<T>) => (r.whole ? r.seen : null);
  const more = <T>(r: Reach<T>) => (r.whole ? [] : r.seen);
  return { sizes: limit(sizes), countries: limit(countries), industries: limit(industries), also: { sizes: more(sizes), countries: more(countries), industries: more(industries) } };
}

function json(dir: string, file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown>;
  } catch {
    return null; // missing, or reported by its own check
  }
}
function textOf(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** Every filter and search the play's records come from, as its files hold them. */
function sources(dir: string, planFile: string): Node[] {
  const rows = (file: string, key: string) => ((x) => (Array.isArray(x) ? (x as Array<Record<string, unknown> | null>) : []))(json(dir, file)?.[key]).filter((x) => x?.role === "source");
  const cut = (x: Record<string, unknown> | null): Node[] => (x?.filter && typeof x.filter === "object" ? [ofFilter(x.filter)] : typeof x?.query === "string" ? [ofQuery(x.query)] : []);
  const made = rows("prereqs.json", "audiences").flatMap(cut);
  const plan = textOf(planFile);
  const own = [...cut(json(dir, "segment.json")), ...cut(json(dir, "search.json")), ...made, ...[...plan.matchAll(/`\s*(select\s+from\s+(?:companies|people)\b[^`]*)`/gi)].map((m) => ofQuery(m[1]!))];
  if (made.length) return own;
  // An audience that is already there: the cut Research matched it to, else its saved filter.
  const matched = rows("audiences.json", "roles").flatMap((x) => (x?.target ? [ofFilter(x.target)] : []));
  if (matched.length) return [...own, ...matched];
  const ids = audienceTable(section(plan, "## Audiences")).rows.filter((r) => /^source$/i.test(r.role)).flatMap(rowAudienceIds);
  const saved = Object.values(readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"))?.audiences ?? {}).flat();
  return [...own, ...saved.filter((a) => ids.includes(a.id) && a.filter).map((a) => ofFilter(a.filter))];
}

/** What a play says it aims at, with the answers it points to: "the answer to Q1". */
function saidIn(dir: string, answer: string): string {
  const questions = json(dir, "questions.json")?.questions;
  const asked = (Array.isArray(questions) ? questions : []) as Array<{ id?: unknown; answer?: unknown; default?: unknown } | null>;
  return [answer, ...(answer.match(/\bQ\d+\b/g) ?? []).map((id) => ((q) => q?.answer ?? q?.default ?? "")(asked.find((x) => x?.id === id)))].join("\n");
}

const LABEL: Record<Part, string> = { size: "size", countries: "country", industries: "industry" };
const span = (sizes: readonly SizeRange[]): string => {
  const mins = sizes.map((s) => s.min ?? 0);
  const maxs = sizes.map((s) => s.max ?? Infinity);
  const [min, max] = [Math.min(...mins), Math.max(...maxs)];
  return min || max < Infinity ? sizeWords({ min: min || null, max: max === Infinity ? null : max }) : "any size";
};

/** How a play leaves a profile. `aims`: its filters go there. `may`: only its words, or a filter that sets no such limit. `unread`: parts nothing tells of. */
export interface Departure {
  aims: string[];
  may: string[];
  unread: string[];
}
export function departureOf(dir: string, planFile: string, answer: string, rule: Rule, ids: FieldIds): Departure {
  const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"));
  const titles = new Map(Object.values(facts?.fields ?? {}).flat().map((x) => [x.id, x.name]));
  const about = (part: Part) => (field: string) => {
    const id = field.split(".").at(-1)!;
    return id === ids[part] || [id, titles.get(id) ?? ""].some((x) => NAMES[part].test(x.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_")));
  };
  const aims = sources(dir, planFile).map((n) => aimOf(n, about)).filter((a) => a.sizes ?? a.countries ?? a.industries ?? (a.also.sizes.length || a.also.countries.length || a.also.industries.length ? a : null));
  // "New Jersey" is no country.
  const { items } = new Masked(saidIn(dir, answer).replace(/\bnew (?:jersey|mexico)\b/gi, " "), rule.industries ?? []);
  const said = {
    sizes: sizesOf(items), countries: [...new Set(items.filter((i) => i.kind === "countries").flatMap((i) => i.values))],
    industries: items.filter((i) => i.kind === "industries").flatMap((i) => i.values), regions: items.filter((i) => i.kind === "region").map((i) => i.raw),
  };
  const wide = (sizes: readonly SizeRange[]) => (rule.size && sizes.some((s) => sizeInside({ lo: s.min ?? 0, hi: s.max ?? Infinity }, rule.size!) !== true) ? [span(sizes)] : []);
  const other = (part: "countries" | "industries", xs: readonly string[]) => (rule[part] ? [...new Set(xs)].filter((x) => !rule[part]!.includes(x)) : []);

  const out: Departure = { aims: [], may: [], unread: [] };
  const by = (pick: (a: Aim) => string[]) => [...new Set(aims.flatMap(pick))];
  const [sizes, countries, industries] = [by((a) => wide([...(a.sizes ?? []), ...a.also.sizes])), by((a) => other("countries", [...(a.countries ?? []), ...a.also.countries])), by((a) => other("industries", [...(a.industries ?? []), ...a.also.industries]))];
  out.aims = [...sizes, ...(countries.length ? [orList(countries)] : []), ...(industries.length ? [orList(industries.map((x) => `"${x}"`))] : [])];
  const named = [...wide(said.sizes), ...other("countries", said.countries), ...(rule.countries ? new Set(said.regions) : [])].filter((x) => !sizes.includes(x) && !countries.includes(x));
  if (named.length) out.may.push(`its answer names ${andList(named)}`);
  const limits: Record<Part, (a: Aim) => boolean> = { size: (a) => a.sizes !== null, countries: (a) => a.countries !== null, industries: (a) => a.industries !== null };
  const open = PARTS.filter((p) => rule[p] && aims.some((a) => !limits[p](a)));
  if (open.length) out.may.push(`its source filter sets no ${orList(open.map((p) => LABEL[p]))} limit that gw can read`);
  const tells: Record<Part, boolean> = { size: said.sizes.length > 0, countries: said.countries.length + said.regions.length > 0, industries: said.industries.length > 0 };
  out.unread = PARTS.filter((p) => rule[p] && !aims.length && !tells[p]).map((p) => LABEL[p]);
  return out;
}
