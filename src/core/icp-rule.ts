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
/** "No more than 500" is a most, not a least: a negation before these words is part of them or stops them. */
const OVER = String.raw`(?<!\b(?:no|not|never)\s)(no less than|no fewer than|not less than|not fewer than|not under|not below|at least|minimum of|minimum|min\.?|more than|over|above|>=|≥|>)\s*${NUM}`;
const UNDER = String.raw`(?<!\b(?:no|not|never)\s)(no more than|not more than|not over|not above|up to|at most|maximum of|maximum|max\.?|fewer than|less than|under|below|<=|≤|<)\s*${NUM}`;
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
  // "Over 50 and under 500" is one range; "under 50 or over 5,000" is two.
  if (ranges.length === 2 && a!.max === null && b!.min === null && a!.min! <= b!.max!) return [{ min: a!.min, max: b!.max }];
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

/** Whatever a person types for one size: "100-1,000", "200+", "up to 500 employees". Null unless the whole text is one range. */
export function parseSize(text: string): SizeRange | null {
  const t = squash(text);
  const scan = new Scan(/[a-z]$/i.test(t.replace(/k$/i, "")) ? t : `${t} employees`);
  const ranges = takeSizes(scan);
  // "not 51-200" and "51-200, and email everyone" both hold a range, and mean something else.
  const whole = !/[^\s¦.,]/.test(scan.text.replace(/\b(?:about|around|roughly|and|but|with|companies|of)\b/gi, ""));
  const r = whole && ranges.length === 1 ? ranges[0]! : null;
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
}

/** What the profile rules out. Nothing here is ever proposed. */
export interface Bars {
  countries: string[];
  industries: string[];
  sizes: SizeRange[];
  /** The first exclusion that isn't wholly a known country, industry or size: any value might be what it means. */
  unsettled: string | null;
}

const NEGATION = /\b(?:exclud\w*|except\b|never\b|not?\b(?!\s+(?:(?:more|less|fewer)\s+than|over|under|above|below)\s+\d)|none\b|neither\b|nor\b|without\b|avoid\w*|cannot\b|dont\b|\w+n['’]t\b|disqualif\w*|other than\b|rul(?:e|es|ed|ing) out\b|outside\b(?!\s+(?:sales|reps?)\b))/i;
/** A heading or label whose list is what the client doesn't want. */
const RULES_OUT = /disqualif|exclu|anti|avoid|never|not? (?:a )?(?:good )?(?:fit|go)|bad fit|out of scope|n['’]t\b|do not/i;
/** After an exclusion, a comma and one of these start a limit again: "without a marketing team, in the United States". */
const RESUMES = /,\s*(?=(?:(?:and|but)\s+)?(?:(?:based|located|headquartered)\s+)?in\s|(?:with|between|at least|up to|over)\s+\d|\d[\d,.]*k?\s*(?:-|–|to|\+)\s*\d*)/i;
/** Lists every client keeps apart from its profile: they name no market, size or place. */
const NO_MARKET = /\b(?:(?:our|existing|current|active|past|former|open)\s+)*(?:customers?|clients?|competitors?|partners?|opportunit(?:y|ies)|deals?)\b/gi;
const FILLER = new Set(
  "a about any account accounts an and approximately around based billing businesses business companies company countries country employee employees firm firms firmographics from geography have having headcount hq in industries industry is located mainly mostly of only or primarily region size that the their we with".split(" "),
);
const REFUSING = new Set("all are be but contact do does email located need reach sell should target to work".split(" "));
const SIZE_NAME = /^(?:smbs?|smes?|small|mid[- ]?(?:market|size[d]?)|enterprises?)$/i;
export const ALSO_PREFIX = "Also, as stated and not checked against deals";

const filler = (w: string) => FILLER.has(w.toLowerCase().replace(/[^a-z]/g, "")) || !/[a-z]/i.test(w);
const joins = (w: string) => /^(?:in|and|or|but|with|of|about|from|the|based|that|have|is|located|primarily|mainly|mostly|only)$/i.test(w) || !/[a-z0-9]/i.test(w);
/** Without the joining words around it; empty when it says nothing by itself. */
function trimmed(text: string, both = true): string {
  const words = squash(text).split(" ").filter(Boolean);
  // "Field service companies" keeps its noun; only a clause of nothing but filler goes.
  if (words.every(filler)) return "";
  while (joins(words[0]!)) words.shift();
  while (both && joins(words.at(-1)!)) words.pop();
  return words.join(" ").replace(/[.:]+$/, "");
}
/** What is left of a clause: whole when nothing was taken from it. */
const leftover = (text: string): string[] => (text.includes("¦") ? text.split(/[¦,()]/) : [text]).map((x) => trimmed(x)).filter(Boolean);
const countriesIn = (text: string) => takeCountries(new Scan(text));
const sizesIn = (text: string) => takeSizes(new Scan(text));

/** Read a stated profile. `industries` are the keys of the industries the client's Clay records hold. */
export function parseStated(text: string, industries: readonly string[] = []): Stated {
  const plain = text.replace(/\*\*\(confirm\)\*\*:?|\(confirm\)/gi, ";").replace(/[*`_]{1,3}/g, "");
  const sizes: SizeRange[] = [];
  const countries = new Set<string>();
  const found = new Set<string>();
  /** Everything that is no limit, in the order it was said: an exclusion's list means nothing apart from it. */
  const words: string[] = [];
  const unread: Stated["unread"] = {};

  const read = (said: string) => {
    const clause = said.replace(/\bnot (?:only|just)\s+|\bbut also\b/gi, (x) => (/^not/i.test(x) ? "" : "and"));
    const not = NEGATION.exec(clause);
    const scan = new Scan(not ? clause.slice(0, not.index) : clause);
    sizes.push(...takeSizes(scan));
    takeCountries(scan).forEach((c) => countries.add(c));
    const region = scan.text.match(UNLISTED_REGION)?.[0];
    if (region) unread.countries ??= `it names a region, "${region}", without its countries`;
    takeIndustries(scan, industries).forEach((i) => found.add(i));
    if (!not) return void words.push(...leftover(scan.text));
    // "Buyers must not use Oracle": what the exclusion is about goes with it.
    const at = Math.max(scan.text.lastIndexOf("¦"), scan.text.lastIndexOf(","));
    words.push(...leftover(scan.text.slice(0, at + 1)));
    let refused = clause.slice(not.index);
    const more = RESUMES.exec(refused);
    if (more) {
      const [before, after] = [refused.slice(0, more.index), refused.slice(more.index + 1)];
      if (countriesIn(before).length && countriesIn(after).length) unread.countries ??= `it isn't clear which countries "${refused}" rules out`;
      else if (!(sizesIn(before).length && sizesIn(after).length)) {
        refused = before;
        words.push(trimmed(`${scan.text.slice(at + 1)}${refused}`, false));
        return read(after.trim());
      }
    }
    words.push(trimmed(`${scan.text.slice(at + 1)}${refused}`, false));
  };

  let refusing = false;
  for (const line of plain.split("\n")) {
    const bullet = /^\s*(?:[-•]|\d+\.)\s+/.test(line);
    const heading = /^\s*#+\s/.test(line) || /:\s*$/.test(line);
    if (heading) refusing = RULES_OUT.test(line);
    // A heading with nothing after it is no condition; its list ends at the first line that isn't one of it.
    if (heading || !line.trim()) continue;
    if (!bullet) refusing = false;
    let labelled = refusing;
    for (const raw of line.replace(/^\s*(?:[-•]|\d+\.)\s+/, "").split(/;|(?<!\b(?:[a-z]|inc|ltd|co|corp|vs|etc|e\.g|i\.e))\.(?=\s|$)/i)) {
      let clause = squash(raw).replace(new RegExp(`^${ALSO_PREFIX}:`, "i"), "").trim();
      // Research's own note to a person ("confirm the size band with a backtest") is no condition.
      if (!clause || (/^confirm\b/i.test(clause) && !NEGATION.test(clause))) continue;
      const label = /^([A-Za-z][\w /'’-]*(?:\([^)]*\))?):\s*/.exec(clause);
      if (label) {
        labelled = RULES_OUT.test(label[1]!);
        // "Employees: 200-2,000" needs its label to read as a size.
        if (labelled || !/employee|headcount|size/i.test(label[1]!)) clause = squash(clause.slice(label[0].length));
        if (!clause) continue;
      }
      if (labelled) words.push(NEGATION.test(clause) ? clause : `exclude ${clause}`);
      else read(clause);
    }
  }

  const distinct = [...new Map(sizes.map((s) => [`${s.min}-${s.max}`, s])).values()];
  const one = distinct.length === 1 ? distinct[0]! : null;
  if (distinct.length > 1) unread.size = `it states ${distinct.length} different sizes (${distinct.map(sizeWords).join("; ")})`;
  else if (one && one.min !== null && one.max !== null && one.min > one.max) unread.size = "its size range ends before it starts";
  else if (one && barsIn(words, []).sizes.some((b) => overlaps(b, one))) unread.size = "it also excludes some of those sizes";
  // What couldn't become a limit stays in the rule as words, so approving never drops it.
  if (unread.size && distinct.length) words.unshift(orList(distinct.map(sizeWords)));
  if (unread.countries && countries.size) words.unshift(`in ${orList([...countries])}`);
  // Beside a size range, "mid-market" is that range's name, and would contradict a corrected one.
  const also = [...new Set(words.filter((a) => a && (!one || !SIZE_NAME.test(a))))];
  return { rule: { size: unread.size ? null : one, countries: unread.countries || !countries.size ? null : [...countries], industries: found.size ? [...found] : null, also }, unread };
}

export const overlaps = (a: SizeRange, b: SizeRange): boolean => (a.min ?? 0) <= (b.max ?? Infinity) && (b.min ?? 0) <= (a.max ?? Infinity);
export const rulesOut = (words: string): boolean => NEGATION.test(words);

/** What a profile's own words rule out. `industries` as in `parseStated`: only a whole, exact match settles an exclusion. */
export function barsIn(words: readonly string[], industries: readonly string[]): Bars {
  const bars: Bars = { countries: [], industries: [], sizes: [], unsettled: null };
  for (const w of words) {
    const not = NEGATION.exec(w);
    if (!not) continue;
    const scan = new Scan(w.slice(not.index + not[0].length));
    bars.sizes.push(...takeSizes(scan).map((s) => (s.min !== null && s.max !== null && s.min > s.max ? { min: s.max, max: s.min } : s)));
    bars.countries.push(...takeCountries(scan));
    bars.industries.push(...takeIndustries(scan, industries));
    const left = scan.text.replace(NO_MARKET, " ").replace(new RegExp(NEGATION, "gi"), " ").replace(/[¦,()]/g, " ").split(/\s+/).filter((x) => x && !filler(x) && !REFUSING.has(x.toLowerCase()));
    if (left.length) bars.unsettled ??= w;
  }
  return bars;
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

/** The whole rule as the client's standard states it. Agents read it, so what only the CRM says is quoted as data. */
export function ruleSentence(r: Rule, labels: Labels = {}): string {
  const data = (key: string) => `"${label(labels)(key)}"`;
  const country = (key: string) => (COUNTRIES.has(key.toLowerCase()) ? label(labels)(key) : data(key));
  const parts = [r.size ? `with ${sizeWords(r.size)}` : "", r.countries ? `country: ${orList(r.countries.map(country))}` : "", r.industries ? `industry: ${orList(r.industries.map(data))}` : ""].filter(Boolean);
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
