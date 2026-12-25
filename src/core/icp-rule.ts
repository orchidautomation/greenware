/**
 * An ideal customer profile as a rule a play can run (ORCHID-745): a company size range, countries and industries, plus
 * what the client says that no Clay field can check. This file only reads and writes such rules: a stated profile's text
 * into one, and one into a sentence, a savable filter AST and the same cut as a DSL query. No model is involved.
 */

export interface SizeRange {
  min: number | null;
  max: number | null;
}

/** Null: no limit. Countries and industries are the keys `countryKey` and `valueKey` give a stored value. */
export interface Rule {
  size: SizeRange | null;
  countries: string[] | null;
  industries: string[] | null;
  /** The stated profile's other conditions, in its own words: kept in the rule, never counted. */
  also: string[];
}

export const hasLimit = (r: Rule): boolean => Boolean(r.size || r.countries || r.industries);

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Countries: a CRM holds "US", "USA" and "United States" for one country.

const NOT_COUNTRIES = new Set(["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"]);
const COUNTRY_ALIASES: Record<string, string> = {
  usa: "US", "u.s.": "US", "u.s.a.": "US", "united states of america": "US", "great britain": "GB", england: "GB", "u.k.": "GB", gbr: "GB", can: "CA", uae: "AE",
  holland: "NL", "the netherlands": "NL", "czech republic": "CZ", "republic of korea": "KR", "korea, republic of": "KR", turkey: "TR", "viet nam": "VN", "hong kong": "HK", "russian federation": "RU",
};
const COUNTRIES: ReadonlyMap<string, string> = (() => {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  const out = new Map<string, string>();
  for (const code of letters.flatMap((a) => letters.map((b) => a + b))) {
    const name = names.of(code);
    if (!name || name === code || NOT_COUNTRIES.has(code)) continue;
    out.set(code.toLowerCase(), name);
    out.set(name.toLowerCase(), name);
  }
  for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) out.set(alias, names.of(code)!);
  return out;
})();

/** One name per country, however it is spelled; a value that is no known country stays as it is. */
export const countryKey = (value: string): string => COUNTRIES.get(squash(value).toLowerCase()) ?? squash(value);
/** One key per industry, whatever its case. */
export const valueKey = (value: string): string => squash(value).toLowerCase();

const named = (...codes: string[]) => codes.map((c) => COUNTRIES.get(c)!);
/** Regions with a settled list. Any other ("EMEA") is reported, never guessed. */
const REGIONS: ReadonlyArray<[RegExp, string[]]> = [
  [/\bnorth america\b/gi, named("us", "ca")],
  [/\bDACH\b/g, named("de", "at", "ch")],
  [/\bbenelux\b/gi, named("be", "nl", "lu")],
  [/\bnordics?\b/gi, named("dk", "fi", "is", "no", "se")],
  [/\bANZ\b/g, named("au", "nz")],
];
const UNLISTED_REGION = /\b(?:EMEA|APAC|LATAM|EU|MENA|europe|european union|asia(?:[ -]pacific)?|latin america|south america|middle east|africa)\b/gi;
/** Two and three letters read as a country only in capitals: "us" is a word. */
const SHORT_COUNTRIES: ReadonlyArray<[RegExp, string]> = [
  [/(?<![\w.])(?:USA|US|U\.S\.A\.|U\.S\.?)(?!\w)/g, COUNTRIES.get("us")!],
  [/(?<![\w.])(?:UK|U\.K\.?)(?!\w)/g, COUNTRIES.get("gb")!],
  [/(?<![\w.])UAE(?!\w)/g, COUNTRIES.get("ae")!],
];
const COUNTRY_NAMES = [...COUNTRIES.entries()].filter(([k]) => k.length > 3 && !k.includes(".")).sort(([a], [b]) => b.length - a.length);

// Sizes.

const NUM = String.raw`(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k\b)?`;
const UNIT = String.raw`\s*(?:full[- ]time\s+)?(?:employees?|people|staff|headcount|ftes?)\b`;
const LABEL = String.raw`\b(?:headcount|employees|employee count|company size|team size|size)\s*(?:of|between|from|is|:)?\s*(?:about|around|roughly|~)?\s*`;
const BETWEEN = String.raw`(?:between\s+|from\s+)?${NUM}\s*(?:-|–|—|to|and)\s*${NUM}`;
const OVER = String.raw`(at least|minimum of|minimum|min\.?|more than|over|above|>=|≥|>)\s*${NUM}`;
const UNDER = String.raw`(up to|at most|maximum of|maximum|max\.?|fewer than|less than|under|below|<=|≤|<)\s*${NUM}`;
const PLUS = String.raw`${NUM}\s*(?:\+|or more)`;
const withUnit = (body: string) => new RegExp(`(?:${LABEL}${body}(?:${UNIT})?|${body}${UNIT})`, "gi");
const number = (digits: string, k: string | undefined) => Number(digits.replaceAll(",", "")) * (k ? 1000 : 1);
const EXCLUSIVE = /^(?:more than|over|above|>|fewer than|less than|under|below|<)$/i;

const SIZE_FORMS: ReadonlyArray<[RegExp, (g: string[]) => SizeRange]> = [
  [withUnit(BETWEEN), ([a, ak, b, bk]) => ({ min: number(a!, ak), max: number(b!, bk) })],
  [withUnit(OVER), ([word, n, k]) => ({ min: number(n!, k) + (EXCLUSIVE.test(word!) ? 1 : 0), max: null })],
  [withUnit(UNDER), ([word, n, k]) => ({ min: null, max: number(n!, k) - (EXCLUSIVE.test(word!) ? 1 : 0) })],
  [withUnit(PLUS), ([n, k]) => ({ min: number(n!, k), max: null })],
];

/** Takes what it recognises out of a text, so what is left is what it didn't. */
class Scan {
  constructor(public text: string) {}
  take(re: RegExp, found: (groups: string[]) => void): void {
    // Each form repeats its groups (with a label before, with a unit after); an optional "k" that is absent keeps its place.
    this.text = this.text.replace(re, (...m: unknown[]) => {
      const groups = m.slice(1, m.findIndex((x) => typeof x === "number")) as string[];
      const half = groups.length / 2;
      found(groups[0] !== undefined || groups.length < 2 ? groups.slice(0, half || undefined) : groups.slice(half));
      return " ¦ ";
    });
  }
  each(re: RegExp, found: () => void): void {
    this.text = this.text.replace(re, () => (found(), " ¦ "));
  }
}

function takeSizes(scan: Scan): SizeRange[] {
  const ranges: SizeRange[] = [];
  for (const [re, make] of SIZE_FORMS) scan.take(re, (g) => ranges.push(make(g)));
  const [a, b] = ranges;
  if (ranges.length === 2 && a!.max === null && b!.min === null) return [{ min: a!.min, max: b!.max }];
  return ranges;
}

function takeCountries(scan: Scan): string[] {
  const found = new Set<string>();
  for (const [re, countries] of REGIONS) scan.each(re, () => countries.forEach((c) => found.add(c)));
  for (const [re, country] of SHORT_COUNTRIES) scan.each(re, () => found.add(country));
  for (const [name, country] of COUNTRY_NAMES) scan.each(new RegExp(`(?<![\\w])${escapeRe(name)}(?![\\w])`, "gi"), () => found.add(country));
  return [...found];
}

function takeIndustries(scan: Scan, known: readonly string[]): string[] {
  const found = new Set<string>();
  for (const value of [...known].filter((v) => v.length > 2).sort((a, b) => b.length - a.length)) {
    const words = escapeRe(value).replace(/\s*&\s*|\s+and\s+/g, "\\s*(?:&|and)\\s*").replace(/s$/i, "");
    scan.each(new RegExp(`(?<![\\w])${words}s?(?![\\w])`, "gi"), () => found.add(value));
  }
  return [...found];
}

/** Whatever a person types for one size: "100-1,000", "200+", "up to 500 employees". Null when it is no single range. */
export function parseSize(text: string): SizeRange | null {
  const t = squash(text);
  const ranges = takeSizes(new Scan(/[a-z]$/i.test(t.replace(/k$/i, "")) ? t : `${t} employees`));
  const r = ranges.length === 1 ? ranges[0]! : null;
  return r && (r.min === null || r.max === null || r.min <= r.max) ? r : null;
}

/** A stored size: 200, "200", "51-200 employees", "10,001+". Null for a blank, a zero or anything that isn't a size. */
export function storedSize(value: unknown): { lo: number; hi: number } | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const text = squash(String(value)).replace(/,(?=\d{3})/g, "");
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) > 0 ? { lo: Number(text), hi: Number(text) } : null;
  const r = parseSize(text);
  return r && (r.max === null || r.max > 0) ? { lo: r.min ?? 1, hi: r.max ?? Infinity } : null;
}

/** Whether a stored size is inside a range. Null when a stored band straddles its edge: nobody can say. */
export function sizeInside(size: { lo: number; hi: number }, range: SizeRange): boolean | null {
  // "201-500" is inside a stated 200-500 and "1-200" ends where 201 starts: a difference of one is only spelling.
  const slack = size.lo === size.hi ? 0 : 1;
  const min = range.min ?? 0;
  const max = range.max ?? Infinity;
  if (size.lo >= min - slack && size.hi <= max + slack) return true;
  return size.hi < min + slack || size.lo > max - slack ? false : null;
}

// A stated profile.

export interface Stated {
  rule: Rule;
  /** Why a part of it couldn't be read as a rule, by part. That part is then no evidence against it. */
  unread: { size?: string; countries?: string };
  /** What its exclusions say, to never propose a value they name. */
  excludes: string;
}

const NEGATION = /\b(?:exclud\w*|except|never|not|no|without|avoid\w*)\b/i;
const FILLER = new Set(
  "a about any account accounts an and approximately around based billing businesses business companies company countries country employee employees firm firms firmographics from geography have having headcount hq in industries industry is located mainly mostly of only or primarily region size that the their we with".split(" "),
);
const SIZE_NAME = /^(?:smbs?|smes?|small|mid[- ]?(?:market|size[d]?)|enterprises?)$/i;
const MAX_ALSO = 6;
const MAX_ALSO_CHARS = 400;
export const ALSO_PREFIX = "Also, as stated and not checked against deals";

/** What is left of a clause, without the joining words around it; empty when it says nothing by itself. */
function leftover(text: string): string[] {
  return text.split(/[¦,()]/).flatMap((part) => {
    const words = squash(part).split(" ").filter(Boolean);
    const filler = (w: string) => FILLER.has(w.toLowerCase().replace(/[^a-z]/g, "")) || !/[a-z]/i.test(w);
    // "Field service companies" keeps its noun; only a clause of nothing but filler goes.
    if (words.every(filler)) return [];
    const joins = (w: string) => /^(?:in|and|or|with|of|about|from|the|based|that|have|is|located|primarily|mainly|mostly|only)$/i.test(w) || !/[a-z0-9]/i.test(w);
    while (joins(words[0]!)) words.shift();
    while (joins(words.at(-1)!)) words.pop();
    return [words.join(" ").replace(/[.:]+$/, "")];
  });
}

/** Read a stated profile. `industries` are the keys of the industries the client's Clay records hold. */
export function parseStated(text: string, industries: readonly string[] = []): Stated {
  const plain = text.replace(/\*\*\(confirm\)\*\*:?|\(confirm\)/gi, ";").replace(/[*`_]{1,3}/g, "").replace(/^\s*(?:[-•]|\d+\.)\s+/gm, "");
  const sizes: SizeRange[] = [];
  const countries = new Set<string>();
  const found = new Set<string>();
  const also: string[] = [];
  const excluded: string[] = [];
  let unlisted: string | undefined;
  for (const raw of plain.split(/\n|;|\.(?=\s|$)/)) {
    let clause = squash(raw).replace(new RegExp(`^${ALSO_PREFIX}:`, "i"), "").trim();
    // Research's own note to a person ("confirm the size band with a backtest") is no condition.
    if (!clause || /^confirm\b/i.test(clause)) continue;
    const label = /^([A-Za-z][\w /-]*(?:\([^)]*\))?):\s*/.exec(clause);
    if (label && /disqualif|exclu|anti|not a fit/i.test(label[1]!)) {
      const what = squash(clause.slice(label[0].length));
      if (what) excluded.push(`exclude ${what}`);
      continue;
    }
    if (label && label[0].trim() === clause) continue; // a heading with nothing after it
    // "Employees: 200-2,000" needs its label to read as a size.
    if (label && !/employee|headcount|size/i.test(label[1]!)) clause = clause.slice(label[0].length);
    const not = NEGATION.exec(clause);
    if (not) excluded.push(clause.slice(not.index));
    const scan = new Scan(not ? clause.slice(0, not.index) : clause);
    sizes.push(...takeSizes(scan));
    takeCountries(scan).forEach((c) => countries.add(c));
    unlisted ??= scan.text.match(UNLISTED_REGION)?.[0];
    takeIndustries(scan, industries).forEach((i) => found.add(i));
    also.push(...leftover(scan.text));
  }
  const unread: Stated["unread"] = {};
  const distinct = [...new Map(sizes.map((s) => [`${s.min}-${s.max}`, s])).values()];
  if (distinct.length > 1) unread.size = `it states ${distinct.length} different sizes (${distinct.map(sizeWords).join("; ")})`;
  else if (distinct[0] && distinct[0].min !== null && distinct[0].max !== null && distinct[0].min > distinct[0].max) unread.size = "its size range ends before it starts";
  const excludes = excluded.join("; ");
  if (takeSizes(new Scan(excludes)).length) unread.size = "it also excludes companies by size";
  // What couldn't become a limit stays in the rule as words, so approving never drops it.
  if (unread.size && distinct.length) also.unshift(orList(distinct.map(sizeWords)));
  if (unlisted) unread.countries = `it names a region, "${unlisted}", without its countries`;
  // Beside a size range, "mid-market" is that range's name, and would contradict a corrected one.
  let rest = [...new Set([...also.filter((a) => distinct.length !== 1 || !SIZE_NAME.test(a)), ...excluded])];
  // A page of prose is not a rule: point at it instead of copying it into every play.
  if (rest.length > MAX_ALSO || rest.join("; ").length > MAX_ALSO_CHARS) rest = ["what the client's own profile says beyond size, country and industry (CLAUDE.md, ICP)"];
  return {
    rule: { size: unread.size ? null : (distinct[0] ?? null), countries: unread.countries || !countries.size ? null : [...countries], industries: found.size ? [...found] : null, also: rest },
    unread,
    excludes,
  };
}

/** Whether the profile's exclusions name this value. */
export function excludesValue(excludes: string, label: string): boolean {
  return Boolean(excludes) && new RegExp(`(?<![\\w])${escapeRe(label).replace(/s$/i, "")}s?(?![\\w])`, "i").test(excludes);
}

// A rule in words.

const n = (x: number) => x.toLocaleString("en-US");

export function sizeWords(s: SizeRange): string {
  if (s.min !== null && s.max !== null) return `${n(s.min)}–${n(s.max)} employees`;
  return s.min !== null ? `${n(s.min)} or more employees` : `up to ${n(s.max!)} employees`;
}

export const orList = (xs: readonly string[]): string => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);

/** The spelling a person sees for each key. */
export type Labels = Record<string, string>;
const label = (labels: Labels) => (key: string) => labels[key] ?? key;

/** The limits alone, for a question or an option: "51–2,000 employees; United States or Canada". */
export function limitWords(r: Rule, labels: Labels = {}): string {
  const parts = [r.size ? sizeWords(r.size) : "", r.countries ? orList(r.countries.map(label(labels))) : "", r.industries ? orList(r.industries.map(label(labels))) : ""].filter(Boolean);
  return parts.join("; ") || "any size, country and industry";
}

/** The whole rule as the client's standard states it. */
export function ruleSentence(r: Rule, labels: Labels = {}): string {
  const parts = [r.size ? `with ${sizeWords(r.size)}` : "", r.countries ? `country: ${orList(r.countries.map(label(labels)))}` : "", r.industries ? `industry: ${orList(r.industries.map(label(labels)))}` : ""].filter(Boolean);
  return `${parts.length ? `Companies ${parts.join("; ")}` : "Any company"}.${r.also.length ? ` ${ALSO_PREFIX}: ${r.also.join("; ")}.` : ""}`;
}

// A rule as a cut.

/** A company field, with every value it holds when the rule has to list them (all but a numeric size). */
export interface CutField {
  id: string;
  name: string;
  dataType: string;
  values?: string[];
}
export interface CutFields {
  size?: CutField;
  countries?: CutField;
  industries?: CutField;
}
export interface Cut {
  /** Savable as an audience, for `prereqs.json` and `segment.json`. */
  filter: { type: "GroupOp"; combinationMode: "And"; items: unknown[] };
  /** The same cut in Clay's query language. */
  query: string;
}

/** More values than this make no filter anyone can review. */
const MAX_VALUES = 200;
export const isNumeric = (f: { dataType: string }): boolean => /^(?:number|currency)$/.test(f.dataType);

const leaf = (id: string, operator: string, value: unknown) => ({ type: "BinOp", key: id, dataPath: ["account_entity_field_values", "field", id], operator, value, entityType: "ACCOUNT" });

/** The rule as a filter, or why it can't be one. */
export function ruleCut(r: Rule, fields: CutFields): Cut | { problem: string } {
  const items: unknown[] = [];
  const where: string[] = [];
  const oneOf = (field: CutField, wanted: (value: string) => boolean, what: string): string | null => {
    const values = (field.values ?? []).filter(wanted);
    if (!values.length) return `no company in Clay has ${what} (${field.name})`;
    if (values.length > MAX_VALUES) return `${what} is ${n(values.length)} different values of ${field.name}, too many for one filter`;
    const leaves = values.map((v) => leaf(field.id, "Equal", v));
    items.push(leaves.length === 1 ? leaves[0] : { type: "GroupOp", combinationMode: "Or", items: leaves });
    where.push(`${field.id} in (${values.map((v) => JSON.stringify(v)).join(", ")})`);
    return null;
  };
  const missing = (what: string) => ({ problem: `Clay's companies have no ${what} field to filter on` });
  if (r.size) {
    const field = fields.size;
    if (!field) return missing("employee count");
    if (isNumeric(field)) {
      if (r.size.min !== null) (items.push(leaf(field.id, "GreaterThanOrEqual", r.size.min)), where.push(`${field.id} >= ${r.size.min}`));
      if (r.size.max !== null) (items.push(leaf(field.id, "LessThanOrEqual", r.size.max)), where.push(`${field.id} <= ${r.size.max}`));
    } else {
      const inside = (v: string) => {
        const s = storedSize(v);
        return Boolean(s && sizeInside(s, r.size!));
      };
      const problem = oneOf(field, inside, sizeWords(r.size));
      if (problem) return { problem };
    }
  }
  for (const [part, what, key] of [["countries", "country", countryKey], ["industries", "industry", valueKey]] as const) {
    const wanted = r[part];
    if (!wanted) continue;
    const field = fields[part];
    if (!field) return missing(what);
    const problem = oneOf(field, (v) => wanted.includes(key(v)), `${what} ${orList(wanted)}`);
    if (problem) return { problem };
  }
  if (!items.length) return { problem: "it sets no size, country or industry limit" };
  return { filter: { type: "GroupOp", combinationMode: "And", items }, query: `count from companies where ${where.join(" and ")}` };
}
