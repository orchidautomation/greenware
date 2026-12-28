/**
 * An ideal customer profile as a rule a play can run (ORCHID-745): a company size range, countries and industries, plus
 * what the client says that no Clay field can check. This file holds how each of them is spelled, and turns a rule into a
 * sentence, a savable filter AST and the same cut as a DSL query. icp-read.ts reads one from a client's own words.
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

/** The longest industry names CRMs ship are under 60 characters. */
const MAX_VALUE = 80;
/**
 * A CRM value as a rule may name it, or null when it must be left out: anyone who can write to the CRM can write here,
 * and every stage's agent reads the rule. What is left is one short line, which the sentence quotes as data.
 */
export function crmLabel(value: string): string | null {
  const raw = value.trim();
  const text = squash(raw);
  const unsafe = /[\p{C}\p{Zl}\p{Zp}`"\\<>{}]/u.test(raw) || /https?:|www\.|\S@\S|\b[\w-]{2,}\.[a-z]{2,}\b/i.test(text);
  return text && text.length <= MAX_VALUE && !unsafe ? text : null;
}

// Countries: a CRM holds "US", "USA" and "United States" for one country.

const NOT_COUNTRIES = new Set(["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"]);
const COUNTRY_ALIASES: Record<string, string> = {
  usa: "US", "u.s.": "US", "u.s.a.": "US", "united states of america": "US", "great britain": "GB", england: "GB", "u.k.": "GB", gbr: "GB", can: "CA", uae: "AE",
  holland: "NL", "the netherlands": "NL", "czech republic": "CZ", "republic of korea": "KR", "korea, republic of": "KR", turkey: "TR", "viet nam": "VN", "hong kong": "HK", "russian federation": "RU",
};
/** Countries that share their name with a place in the US, so the name alone may be either. */
const SHARED = ["Georgia", "Jersey", "Lebanon"];
/** And those where the name alone is the country, and "Peru, US" may be the place. */
const SHARED_IN_US = ["Angola", "Brazil", "Chile", "China", "Cuba", "Denmark", "Holland", "Jordan", "Malta", "Norway", "Panama", "Peru", "Poland", "Turkey"];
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
  for (const name of [...SHARED, ...SHARED_IN_US].map((x) => x.toLowerCase())) for (const said of [`the country ${name}`, `${name} (the country)`, `${name} (country)`]) out.set(said, out.get(name)!);
  return out;
})();

/** One name per country, however it is spelled; a value that is no known country stays as it is. */
export const countryKey = (value: string): string => COUNTRIES.get(squash(value).toLowerCase()) ?? squash(value);
export const isCountry = (value: string): boolean => COUNTRIES.has(squash(value).toLowerCase());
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
/** Two and three letters read as a country only in capitals: "us" is a word. */
const SHORT_COUNTRIES: ReadonlyArray<[RegExp, string]> = [
  [/(?<![\w.])(?:USA|US|U\.S\.A\.|U\.S\.?)(?!\w)/g, COUNTRIES.get("us")!],
  [/(?<![\w.])(?:UK|U\.K\.?)(?!\w)/g, COUNTRIES.get("gb")!],
  [/(?<![\w.])UAE(?!\w)/g, COUNTRIES.get("ae")!],
];
/** A US state is no country, so no filter here holds one. A name that is a country's too is a question, until somebody says which. */
export const US_STATE = new RegExp(String.raw`(?<![\w-])(?:(?<!\bthe country )(?:${SHARED.join("|")}|(?:${SHARED_IN_US.join("|")})(?=,?\s+(?:the )?(?:USA?|U\.S\.|United States)(?!\w)))(?! \((?:the )?country\))|Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New (?:Hampshire|Jersey|Mexico|York)|(?:North|South) (?:Carolina|Dakota)|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|Tennessee|Texas|Utah|Vermont|(?:West )?Virginia|Washington|Wisconsin|Wyoming)(?!\w)`, "gi");
/** Whether a name alone may be a country or a place in the US. */
export const isShared = (name: string): boolean => SHARED.some((x) => x.toLowerCase() === squash(name).toLowerCase());
/** How a country is written where a person or gw reads it back: "Georgia" alone would be asked about again. */
export const countryName = (key: string): string => (isShared(key) ? `the country ${key}` : key);
/** Which of the two a name is, as a question. */
export const whichPlace = (name: string): string => `"${name}": the ${name === "Georgia" ? "US state or the country" : "country, or the place in the US"}?`;
/** Every way to write a country. `list`: a region that stands for several. The names are one pattern, longest first. */
export const COUNTRY_FORMS: ReadonlyArray<{ re: RegExp; countries: (said: string) => string[]; list?: true }> = [
  ...REGIONS.map(([re, countries]) => ({ re, countries: () => countries, list: true as const })),
  ...SHORT_COUNTRIES.map(([re, country]) => ({ re, countries: () => [country] })),
  {
    re: new RegExp(`(?<![\\w])(?:${[...COUNTRIES.keys()].filter((k) => k.length > 3 && !k.includes(".") && k !== "georgia").sort((a, b) => b.length - a.length).map(escapeRe).join("|")})(?![\\w])`, "gi"),
    countries: (said) => [COUNTRIES.get(said.toLowerCase())!],
  },
];
/** An industry's name in a text, singular or plural, with "&" or "and". */
export function industryForm(value: string): RegExp {
  const words = escapeRe(value).replace(/\s*&\s*|\s+and\s+/g, "\\s*(?:&|and)\\s*").replace(/s$/i, "");
  return new RegExp(`(?<![\\w])${words}s?(?![\\w])`, "gi");
}

// Sizes.

const NUM = String.raw`(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k\b)?`;
const UNIT = String.raw`\s*(?:full[- ]time\s+)?(?:employees?|people|staff|headcount|ftes?)\b`;
const LABEL = String.raw`\b(?:headcount|employees|employee count|(?:company|team|staff|employee|firm|business) size|(?<![\w-][ \t])size)\s*(?:of|between|from|is|:)?\s*(?:about|around|roughly|~)?\s*`;
const BETWEEN = String.raw`(?:between\s+|from\s+)?${NUM}\s*(?:-|–|—|to|and)\s*${NUM}`;
/** "No more than 500" is a most, not a least: a negation before these words is part of them or stops them. */
const OVER = String.raw`(?<!\b(?:no|not)\s)(no less than|no fewer than|no smaller than|not less than|not fewer than|not under|not below|at least|minimum of|minimum|min\.?|more than|larger than|bigger than|greater than|over|above|>=|≥|>)\s*${NUM}`;
const UNDER = String.raw`(?<!\b(?:no|not)\s)(no more than|no larger than|no bigger than|not more than|not over|not above|up to|at most|maximum of|maximum|max\.?|fewer than|less than|smaller than|under|below|<=|≤|<)\s*${NUM}`;
const PLUS = String.raw`${NUM}\s*(?:\+|or more)`;
const withUnit = (body: string) => new RegExp(`(?:${LABEL}${body}(?:${UNIT})?|${body}${UNIT})`, "gi");
const number = (digits: string, k: string | undefined) => Number(digits.replaceAll(",", "")) * (k ? 1000 : 1);
const EXCLUSIVE = /^(?:(?:more|larger|bigger|greater|fewer|less|smaller) than|over|above|>|under|below|<)$/i;

/** Each form has its groups twice, with a label before and with a unit after; an optional "k" that is absent keeps its place. */
const half = (groups: string[]): string[] => (groups[0] !== undefined ? groups.slice(0, groups.length / 2) : groups.slice(groups.length / 2));
export const SIZE_FORMS: ReadonlyArray<[RegExp, (groups: string[]) => SizeRange]> = [
  [withUnit(BETWEEN), (g) => (([a, ak, b, bk]) => ({ min: number(a!, ak), max: number(b!, bk) }))(half(g))],
  [withUnit(OVER), (g) => (([word, n, k]) => ({ min: number(n!, k) + (EXCLUSIVE.test(word!) ? 1 : 0), max: null }))(half(g))],
  [withUnit(UNDER), (g) => (([word, n, k]) => ({ min: null, max: number(n!, k) - (EXCLUSIVE.test(word!) ? 1 : 0) }))(half(g))],
  [withUnit(PLUS), (g) => (([n, k]) => ({ min: number(n!, k), max: null }))(half(g))],
];

/** Whatever a person types for one size: "100-1,000", "200+", "up to 500 employees". Null unless the whole text is one range. */
export function parseSize(text: string): SizeRange | null {
  const t = squash(text);
  let left = /[a-z]$/i.test(t.replace(/k$/i, "")) ? t : `${t} employees`;
  const ranges: SizeRange[] = [];
  for (const [re, make] of SIZE_FORMS) {
    left = left.replace(re, (...m: unknown[]) => {
      ranges.push(make(m.slice(1, m.findIndex((x) => typeof x === "number")) as string[]));
      return " ";
    });
  }
  const [a, b] = ranges;
  if (ranges.length === 2 && a!.max === null && b!.min === null) ranges.splice(0, 2, { min: a!.min, max: b!.max });
  // "not 51-200" and "51-200, and email everyone" both hold a range, and mean something else.
  const whole = !/[^\s.,]/.test(left.replace(/\b(?:about|around|roughly|and|but|with|companies|of)\b/gi, ""));
  const r = whole && ranges.length === 1 ? ranges[0]! : null;
  return r && (r.min === null || r.max === null || r.min <= r.max) ? r : null;
}

/** The size an exclusion names, with or without "employees": "exclude 1-49", "but not 200-300". */
export function exclusionSizes(text: string): SizeRange[] {
  const t = squash(text.replace(/\b(?:compan(?:y|ies)|firms?|business(?:es)?|any(?:one|thing)?|those|with|of|sized?|a|the|but|we|do|target)\b/gi, " "));
  const r = /\d/.test(t) ? parseSize(t) : null;
  return r ? [r] : [];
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

export const ALSO_PREFIX = "Also, as stated and not checked against deals";
/** The words are kept whole, so a line can still hold the number a person corrected. A "no" in them still counts. */
export const LIMITS_WIN = "(the limits above win over any other target or number here; whatever is ruled out here stays ruled out)";
export const overlaps = (a: SizeRange, b: SizeRange): boolean => (a.min ?? 0) <= (b.max ?? Infinity) && (b.min ?? 0) <= (a.max ?? Infinity);

// A rule in words.

const n = (x: number) => x.toLocaleString("en-US");

export function sizeWords(s: SizeRange): string {
  if (s.min !== null && s.max !== null) return `${n(s.min)}–${n(s.max)} employees`;
  return s.min !== null ? `${n(s.min)} or more employees` : `up to ${n(s.max!)} employees`;
}

export const andList = (xs: readonly string[]): string => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
export const orList = (xs: readonly string[]): string => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);

/** The spelling a person sees for each key. */
export type Labels = Record<string, string>;
const label = (labels: Labels) => (key: string) => labels[key] ?? key;

/** The limits alone, for a question or an option: "51–2,000 employees; United States or Canada". */
export function limitWords(r: Rule, labels: Labels = {}): string {
  const parts = [r.size ? sizeWords(r.size) : "", r.countries ? orList(r.countries.map(label(labels))) : "", r.industries ? orList(r.industries.map(label(labels))) : ""].filter(Boolean);
  return parts.join("; ") || "any size, country and industry";
}

/** What a play targets, with every limit the rule doesn't have said too: a missing one would read as "same as before". */
export const targetWords = (r: Rule, labels: Labels = {}): string =>
  [r.size ? sizeWords(r.size) : "any size", r.countries ? orList(r.countries.map(label(labels))) : "any country", r.industries ? orList(r.industries.map(label(labels))) : "any industry"].join("; ");

/** Countries that take "the" in a sentence. */
const THE = /^(?:United |Netherlands$|Philippines$|Bahamas$|Maldives$|Gambia$|Czech Republic$|Dominican Republic$|.* Islands$)/;
/** The whole rule as the client's standard states it. Agents read it, so what only the CRM says is quoted as data. */
export function ruleSentence(r: Rule, labels: Labels = {}): string {
  const data = (key: string) => `"${label(labels)(key)}"`;
  const country = (key: string) => (COUNTRIES.has(key.toLowerCase()) ? `${THE.test(key) ? "the " : ""}${countryName(key)}` : data(key));
  const parts = [r.size ? `with ${sizeWords(r.size)}` : "", r.countries ? `based in ${orList(r.countries.map(country))}` : "", r.industries ? `whose industry is ${orList(r.industries.map(data))}` : ""].filter(Boolean);
  return `${parts.length ? `Companies ${parts.join(", ")}` : "Any company"}.${r.also.length ? ` ${ALSO_PREFIX} ${LIMITS_WIN}: ${r.also.join("; ")}.` : ""}`;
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
/** Every stage of every play reads the rule. Longer words are refused, never shortened: an exclusion could be what is cut. */
const MAX_WORDS = 4_000;
export const isNumeric = (f: { dataType: string }): boolean => /^(?:number|currency)$/.test(f.dataType);

const leaf = (id: string, operator: string, value: unknown) => ({ type: "BinOp", key: id, dataPath: ["account_entity_field_values", "field", id], operator, value, entityType: "ACCOUNT" });

/** The rule as a filter, or why it can't be one. */
export function ruleCut(r: Rule, fields: CutFields): Cut | { problem: string } {
  const said = r.also.join("; ").length;
  if (said > MAX_WORDS) return { problem: `what the profile says beyond size, country and industry is ${n(said)} characters, and every play has to read it whole (${n(MAX_WORDS)} at most)` };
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
