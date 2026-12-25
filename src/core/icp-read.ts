import { COUNTRY_FORMS, exclusionSizes, industryForm, type Rule, SIZE_FORMS, type SizeRange, overlaps, orList, sizeWords, ALSO_PREFIX } from "./icp-rule.ts";

/**
 * How gw reads a customer profile a client states in its own words (ORCHID-745). One rule decides: a clause is a target
 * only when gw knows every word in it. A country, industry or size beside any other word ("Canada is a stretch", "non-US")
 * may be ruled out, so it is no target, it is kept in words, and nothing is added to the profile. A list of the ways to
 * say no could never be finished; the list of words that are certain to say yes can be short.
 */

export interface Stated {
  rule: Rule;
  /** Why a part of it couldn't be read as a limit. That part is then no evidence against it. */
  unread: { size?: string; countries?: string; industries?: string };
  /** Headings, labels and table columns gw doesn't know. Nothing under them is a target. */
  headings: string[];
}

/** What the profile's own words rule out. Nothing here is ever proposed. */
export interface Bars {
  countries: string[];
  industries: string[];
  sizes: SizeRange[];
  /** What it says it wants and nothing else ("US only"): no other one is ever proposed. Empty when gw can't list it ("EMEA"). */
  only: { countries?: string[]; industries?: string[]; size?: true };
  /** What gw can't tell the meaning of. While there is any, nothing is added. */
  unsettled: string[];
}

/** What a person agreed a clause means, where gw can't tell from the words alone. `vague`: it rules out something no value names. */
export interface Settled {
  words: string;
  countries: string[];
  industries: string[];
  sizes: SizeRange[];
  vague: boolean;
}

type Kind = "size" | "countries" | "industries" | "region" | "money";
interface Item {
  kind: Kind;
  raw: string;
  size?: SizeRange;
  values: string[];
  /** Read from a region that stands for a list of countries. */
  list?: true;
}

const set = (words: string) => new Set(words.split(" "));
/** Words that say nothing, or say yes. Each is here because no sentence it is in with a market can mean "not this market". */
const FILLER = set(
  "a about all also an and any approximately are around as at based be being best billing business businesses by client clients companies company countries country customer customers each either employee employees etc firm firms fit focus focused focuses focusing for from fte ftes full geography good have having headcount headquartered hq icp ideal ideally in include included includes including industries industry is it its key like located location mainly market markets mostly of on operating or organisation organisations organization organizations our people perfect primarily primary profile prospect prospects region regions roughly sector sectors sell selling sells serve serves serving size sized sizes staff such target targeting targets that the their them these they this time to typically usually vertical verticals want we which who whose with within work working works across between those",
);
const SIZE_NAMES = set("smb smbs sme smes small midsize midsized mid medium large larger enterprise enterprises");
/** They narrow a market and never turn it round. Kept in the rule as words. */
const NARROWING = set("b2b b2c saas commercial residential independent private privately public publicly owned family operated regional local national growing funded venture backed bootstrapped startup startups multi site location franchise");
NARROWING.delete("franchise");
/** Who to reach there: no market. */
const PERSONA = set(
  "vp vps svp evp vice president presidents director directors head heads chief officer officers manager managers owner owners founder founders ceo coo cfo cto cio cro cmo lead leads leader leaders executive executives buyer buyers persona personas title titles contact contacts decision maker makers champion champions user users operations ops revops marketing sales finance engineering procurement hr senior seniority",
);
export const isKnownWord = (w: string): boolean => FILLER.has(w) || SIZE_NAMES.has(w) || NARROWING.has(w) || PERSONA.has(w);
/** In an exclusion, what is beside the thing ruled out: "we don't sell to", "is not a good fit". */
const REFUSING = set("allowed anyone anything approach been but candidate candidates considered consider contact do does ever interested longer look need pursue reach relevant right should supported suitable will would must can may please currently presently right was were pay");
REFUSING.delete("pay");

export const NEGATION =
  /\b(?:exclud\w*|excl|exclusions?|except\w*|never|not?|none|nothing|nobody|nowhere|zero|neither|nor|with the exception of|without|avoid\w*|cannot|\w+n['’]t|dont|wont|cant|doesnt|isnt|arent|disqualif\w*|(?:other|rather) than|instead of|(?:apart|aside) from|(?:every\w*|any\w*|all(?:\s+\S+){0,2}) but|rul(?:e|es|ed|ing) out|steer\w* clear(?: of)?|(?:stay|keep|shy)\w* away(?: from)?|off[- ]limits|out of scope|skip(?:s|ped|ping)?|minus|ignor(?:es?|ed|ing)|omit(?:s|ted|ting)?|unless|refus(?:es?|ed|ing)|reject(?:s|ed|ing)?|ban(?:s|ned|ning)?|block(?:s|ed|ing)?|drop(?:s|ped|ping)?|remov(?:es?|ed|ing)|outside(?: of)?(?!\s+(?:sales|reps?)\b))(?![\w'’])/i;
/** Between a market and one of these, the market is still wanted: "construction without a marketing team". */
const ATTACHED = /^(?:except\w*|excluding|excl\b|without|with the exception of|(?:other|rather) than|instead of|(?:apart|aside) from|minus|unless)/i;
/** A second one of these turns an exclusion round again: "no agencies unless they are in retail". */
const TURNS = /\b(?:unless|except\w*|excluding|excl|with the exception of|without|(?:other|rather) than|instead of|(?:apart|aside) from|outside|beyond|but|minus|not in|only|if|until|when|non|ex)\b/i;
const OUTSIDE = /\b(?:outside(?: of)?|beyond|not (?:(?:based|located|headquartered) )?in)\b/i;
const ONLY = /\b(?:only|exclusively|solely|strictly)\b/gi;
/** Lists every client keeps apart from its profile: they name no market, size or place. */
const NO_MARKET = /\b(?:do[- ]not[- ](?:contact|target|call)|suppression)\s+lists?\b|\b(?:(?:our|existing|current|active|past|former|open)\s+)*(?:customers?|clients?|competitors?|partners?|opportunit(?:y|ies)|deals?)\b/i;
/** What a company must have or use: no market, and no list ruled out. */
const HAS = /^\W*(?:(?:and|ideally|they|companies|accounts|that|who|which)\s+)*(?:(?:must|should|needs? to|has to|have to)\s+)*(?:at least (?:\d+|one|two|three|four|five|ten)|us(?:e|es|ing)|run(?:s|ning)?|ha(?:s|ve|ving)|own(?:s|ing)?|hir(?:e|es|ing)|raised|with)\s/i;

const MONEY = /(?:(?:over|under|above|below|up to|at least|more than|less than|between)\s+)?[$€£]\s?\d[\d,.]*\s*(?:k|mm?|bn?|million|billion)?\+?(?:\s*(?:-|–|to|and)\s*[$€£]?\s?\d[\d,.]*\s*(?:k|mm?|bn?|million|billion)?\+?)?(?:\s+(?:in\s+)?(?:annual(?:ly)?\s+|yearly\s+)?(?:revenues?|arr|turnover))?/gi;
const UNLISTED_REGION = /\b(?:EMEA|APAC|LATAM|EU|MENA|europe|european union|asia(?:[ -]pacific)?|latin america|south america|middle east|africa)\b/gi;

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const FIRST = 0xe000;
const LAST = 0xf8ff;
const ITEM = "[\uE000-\uF8FF]";

/** A text with every market in it replaced by one character, so what is left is the words around them. */
export class Masked {
  readonly items: Item[] = [];
  text: string;
  constructor(text: string, industries: readonly string[]) {
    this.text = text.replace(new RegExp(ITEM, "g"), "?");
    this.take(MONEY, (raw) => ({ kind: "money", raw, values: [] }));
    for (const [re, make] of SIZE_FORMS) this.take(re, (raw, groups) => ({ kind: "size", raw, size: make(groups), values: [] }));
    for (const { re, countries, list } of COUNTRY_FORMS) this.take(re, (raw) => ({ kind: "countries", raw, values: countries, ...(list ? { list } : {}) }));
    this.take(UNLISTED_REGION, (raw) => ({ kind: "region", raw, values: [] }));
    for (const value of [...industries].filter((v) => v.length > 2).sort((a, b) => b.length - a.length)) this.take(industryForm(value), (raw) => ({ kind: "industries", raw, values: [value] }));
  }
  private take(re: RegExp, make: (raw: string, groups: string[]) => Item): void {
    this.text = this.text.replace(re, (...m: unknown[]) => {
      const raw = m[0] as string;
      if (this.items.length > LAST - FIRST) return raw;
      const at = m.findIndex((x) => typeof x === "number");
      const before = (m[at + 1] as string).slice(0, m[at] as number);
      const item = make(raw.trim(), m.slice(1, at) as string[]);
      // "VP of Marketing" is a person, whatever industries the CRM holds.
      if (item.kind === "industries" && /\b(?:vp|director|head|chief|manager|officer|leader|president)s?\s+(?:of\s+)?$/i.test(before)) return raw;
      // A form can start or end with the space around it.
      const [, lead, , tail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw)!;
      return `${lead}${String.fromCharCode(FIRST + this.items.push(item) - 1)}${tail}`;
    });
  }
  in(part: string): Item[] {
    return [...part].flatMap((c) => this.items[c.charCodeAt(0) - FIRST] ?? []);
  }
  words(part: string): string {
    return squash([...part].map((c) => this.items[c.charCodeAt(0) - FIRST]?.raw ?? c).join(""));
  }
}

export const isMarket = (i: Item) => i.kind !== "money";
const tokens = (part: string): string[] => {
  const minus = new RegExp(`(^|[\\s,(])[-–−](?=${ITEM})`).test(part) ? ["-"] : [];
  return [...minus, ...part.replace(/['’](?:s|re|ve|ll)\b/gi, " ").replace(new RegExp(ITEM, "g"), " ").toLowerCase().split(/[\s,()"“”.:;&/+–—'‘’-]+/).filter(Boolean)];
};
const unknownIn = (part: string, also: (w: string) => boolean = () => false): string[] => tokens(part).filter((w) => !isKnownWord(w) && !also(w));

/** The markets a phrase wants, or null when it holds a word that could turn it round. */
function wanted(m: Masked, part: string): { items: Item[]; only: boolean; kept: string } | null {
  if (NEGATION.test(part)) return null;
  const bare = part.replace(ONLY, " ");
  const items = m.in(part);
  if (!items.some(isMarket) || unknownIn(bare).length) return null;
  // What narrows it, or says who to reach, stays in the rule as words.
  const kept = bare.split(new RegExp(`${ITEM}|[,()]`)).map((x) => trimmed(x)).filter((x) => tokens(x).some((w) => NARROWING.has(w) || PERSONA.has(w) || SIZE_NAMES.has(w))).join(" ");
  return { items, only: bare !== part, kept: squash([kept, ...items.filter((i) => i.kind === "money").map((i) => i.raw)].filter(Boolean).join(", ")) };
}

const joins = (w: string) => /^(?:in|and|or|but|with|of|about|at|from|the|based|that|have|is|located|primarily|mainly|mostly)$/i.test(w) || !/[a-z0-9]/i.test(w);
function trimmed(text: string): string {
  const words = squash(text).split(" ").filter(Boolean);
  while (words.length && joins(words[0]!)) words.shift();
  while (words.length && joins(words.at(-1)!)) words.pop();
  return words.join(" ");
}
/** A clause as it is kept: as it was said, without the punctuation around it. */
export const kept = (text: string): string => squash(text).replace(/^[\s,;:.–—]+|[\s,;:–—]+$/g, "").replace(/^(?:and|but)\s+/i, "").replace(/(?<!\b[A-Za-z])\.$/, "").replace(/^([^(]*)\)$/, "$1");

/** "No companies outside the US" wants the US and nothing else. */
export function onlyInside(m: Masked, part: string): Item[] | null {
  const not = NEGATION.exec(part);
  if (!not || /^outside/i.test(not[0])) return null;
  const rest = part.slice(not.index + not[0].length);
  const out = OUTSIDE.exec(rest);
  if (!out) return null;
  const [lead, after] = [`${part.slice(0, not.index)} ${rest.slice(0, out.index)}`, rest.slice(out.index + out[0].length)];
  const items = m.in(after);
  const plain = !m.in(lead).length && !unknownIn(lead, (w) => REFUSING.has(w)).length && !NEGATION.test(lead) && !NEGATION.test(after) && !unknownIn(after).length;
  return plain && items.length && items.every((i) => i.kind === "size" || i.kind === "countries" || i.kind === "industries") ? items : null;
}

/** What is before a trailing "is off limits": "Canada is", without its verb. */
const subject = (pre: string) => pre.replace(/\b(?:is|are|was|were|will|would|we|be|do|does|must|should|can)\b/gi, " ");
const saysMore = (m: Masked, rest: string) => m.in(rest).some(isMarket) || unknownIn(rest, (w) => REFUSING.has(w)).length > 0;

/** What a clause kept in words rules out, and whether gw knows all of it. */
function ruledOut(said: string, industries: readonly string[]): Bars {
  const bars: Bars = { countries: [], industries: [], sizes: [], only: {}, unsettled: [] };
  const unsettled = (): Bars => ({ countries: [], industries: [], sizes: [], only: {}, unsettled: [said] });
  const label = /^([^:]{1,60}):\s+/.exec(said);
  let text = said;
  if (label) {
    const mode = headingMode(label[1]!, industries);
    if (mode === "unknown") return unsettled();
    // "Signals: hiring recruiters" is about reaching a company, not about which ones.
    if (mode === "reach" && !NEGATION.test(said) && !new Masked(said, industries).items.some(isMarket)) return bars;
    text = `${mode === "refuses" ? "exclude " : ""}${said.slice(label[0].length)}`;
  }
  const m = new Masked(text, industries);
  const t = m.text;
  const close = (items: Item[]) => {
    for (const i of items) {
      if (i.kind === "size") bars.only.size = true;
      if (i.kind === "countries") bars.only.countries = [...(bars.only.countries ?? []), ...i.values];
      if (i.kind === "industries") bars.only.industries = [...(bars.only.industries ?? []), ...i.values];
      if (i.kind === "region") bars.only.countries ??= [];
    }
  };
  const inside = onlyInside(m, t);
  if (inside) return close(inside), bars;
  const not = NEGATION.exec(t);
  if (!not) {
    const w = wanted(m, t);
    if (w) return w.only || w.items.some((i) => i.kind === "region") ? (close(w.only ? w.items : w.items.filter((i) => i.kind === "region")), bars) : unsettled();
    return (HAS.test(t) && !m.in(t).some(isMarket)) || !unknownIn(t).length ? bars : unsettled();
  }
  const [pre, rest] = [t.slice(0, not.index), t.slice(not.index + not[0].length)];
  const each = (part: string) => {
    const first = m.in(part.split(",")[0]!).find(isMarket)?.kind;
    // "Exclude construction and schools" is two; one that gw knows is ruled out whatever the other is.
    for (const one of part.replace(new RegExp(NO_MARKET, "gi"), " ").split(/,(?!\d{3}(?!\d))|\band\b|\bor\b|\bnor\b|[&/;]/i)) {
      const items = m.in(one);
      const sizes = items.some(isMarket) ? [] : exclusionSizes(m.words(one).replace(new RegExp(NEGATION, "gi"), " "));
      if (sizes.length) bars.sizes.push(...sizes);
      // "Exclude retail, United States": one list, or a limit after it.
      else if (first && part.includes(",") && items.some((i) => isMarket(i) && i.kind !== first) && !new RegExp(`${ITEM}[^,]*\\b(?:and|or|nor|in)\\b[^,]*${one.match(new RegExp(ITEM))![0]}`).test(part)) bars.unsettled = [said];
      else if (items.some((i) => i.kind === "region" || i.kind === "money") || unknownIn(one.replace(new RegExp(NEGATION, "gi"), " "), (w) => REFUSING.has(w)).length) bars.unsettled = [said];
      else for (const i of items) {
        if (i.kind === "size") bars.sizes.push(i.size!.min !== null && i.size!.max !== null && i.size!.min > i.size!.max ? { min: i.size!.max, max: i.size!.min } : i.size!);
        else if (i.kind === "countries") bars.countries.push(...i.values);
        // "Exclude software" also means the CRM's "Computer Software".
        else bars.industries.push(...industries.filter((v) => i.values.some((x) => v === x || industryForm(x).test(v))));
      }
    }
  };
  const about = subject(pre);
  if (!saysMore(m, rest)) {
    // "Canada is off limits". In a list before it, how much of the list is meant is anybody's guess.
    if (!m.in(pre).some(isMarket) || pre.replace(/,\s*$/, "").includes(",") || unknownIn(about).length) return /\S/.test(rest) && NO_MARKET.test(rest) && !unknownIn(about).length ? bars : unsettled();
    return each(about), bars;
  }
  if (m.in(pre).some(isMarket) || TURNS.test(rest) || unknownIn(about, (w) => REFUSING.has(w)).length) return unsettled();
  return each(rest), bars;
}

/** What a profile's own words rule out. `industries` are the keys of the industries the client's Clay records hold. What gw is sure of holds whatever was agreed. */
export function barsIn(words: readonly string[], industries: readonly string[], settled: readonly Settled[] = []): Bars {
  const all = words.map((w) => {
    const own = ruledOut(w, industries);
    const s = settled.find((x) => x.words === w);
    return s ? { countries: [...own.countries, ...s.countries], industries: [...own.industries, ...s.industries], sizes: [...own.sizes, ...s.sizes], only: own.only, unsettled: s.vague ? [w] : [] } : own;
  });
  const only: Bars["only"] = {};
  for (const x of all) {
    if (x.only.size) only.size = true;
    for (const p of ["countries", "industries"] as const) if (x.only[p]) only[p] = [...(only[p] ?? []), ...x.only[p]!];
  }
  return { countries: all.flatMap((x) => x.countries), industries: all.flatMap((x) => x.industries), sizes: all.flatMap((x) => x.sizes), only, unsettled: [...new Set(all.flatMap((x) => x.unsettled))] };
}
/** The clauses of a free text (how a rule is applied) that rule something out. */
export const exclusionsIn = (text: string): string[] => text.split("\n").flatMap(sentences).map(kept).filter((x) => NEGATION.test(x) || x.search(ONLY) >= 0);
/** Whether a clause says no to anything. */
export const rulesOut = (words: string): boolean => NEGATION.test(words) || (/^[^:]{1,60}:/.test(words) && headingMode(words.split(":")[0]!, []) === "refuses");

// Headings, labels and columns.

type Mode = "wants" | "refuses" | "unknown" | "reach";
const REFUSES = /disqualif|exclu|\banti\b|avoid|\bnever\b|\bnot?\b|n['’]t\b|\b(?:bad|poor|negative|worst|wrong)\b|red flags?|skip|out of scope|off[- ]limits|block|suppress|ignore|\bdo not\b|reject|without|unfit/i;
const HEADINGS = set("account accounts attributes characteristics core criteria criterion definition description details firmographic firmographics geo geographic geographies geos headquarters inclusion inclusions locations must overview requirements revenue scope segment segments stated summary sweet spot territories territory value values you sale");
const REACH = set("signal signals trigger triggers tech technology technographic technographics stack tools pain pains points challenges need needs budget cycle");

function headingMode(text: string, industries: readonly string[]): Mode {
  if (REFUSES.test(text)) return "refuses";
  const words = tokens(text);
  if (words.every((w) => isKnownWord(w) || HEADINGS.has(w))) return words.some((w) => PERSONA.has(w)) ? "reach" : "wants";
  if (words.every((w) => isKnownWord(w) || HEADINGS.has(w) || REACH.has(w))) return "reach";
  return wanted(new Masked(text, industries), new Masked(text, industries).text) ? "wants" : "unknown";
}
const worst = (modes: Mode[]): Mode => (["refuses", "unknown", "reach", "wants"] as const).find((m) => modes.includes(m)) ?? "wants";

/** A heading, label or empty phrase that says nothing by itself: no market, and no word gw doesn't know. */
export function isHeading(text: string, industries: readonly string[]): boolean {
  if (new Masked(text, industries).items.length) return false;
  const mode = headingMode(text, industries);
  return mode === "refuses" ? !unknownIn(text.replace(new RegExp(`\\w*(?:${REFUSES.source})\\w*`, "gi"), " ").replace(new RegExp(NEGATION, "gi"), " "), (w) => REFUSING.has(w) || POINTS.has(w) || HEADINGS.has(w)).length : mode !== "unknown";
}
/** Words that say nothing at all, wherever they are. */
export const isFiller = (text: string): boolean => tokens(text).every((w) => FILLER.has(w));
/** "Not only construction but also retail" says no to nothing. */
export const plainly = (text: string): string => text.replace(/\bnot (?:only|just)\s+/gi, "").replace(/\bbut also\b/gi, "and");

/** Sentences and clauses. An abbreviation's point ends none. */
const sentences = (line: string): string[] => line.split(/;|(?<!\b(?:[a-z]|inc|incl|excl|ex|ltd|co|corp|vs|etc|approx|min|max|est|govt|mfg|e\.g|i\.e))\.(?=\s|$)/i);
/** Words that point at what was said before or comes after, and name nothing themselves. */
const POINTS = set("it its they them these those this that ever us our out out-of ones one here there anymore now moment today work also just simply really very at all so");
/** "Not a fit." names nothing, so what it is about is the sentence beside it. */
const saysNo = (clause: string): boolean => {
  const bare = clause.replace(new RegExp(REFUSES, "gi"), " ").replace(new RegExp(NEGATION, "gi"), " ");
  return (NEGATION.test(clause) || REFUSES.test(clause)) && !clause.includes(":") && !unknownIn(bare, (w) => REFUSING.has(w) || POINTS.has(w)).length && !NO_MARKET.test(clause);
};
const BULLET = /^\s*(?:[-•*–]|\d+[.)])\s+/;
/** A line that is never the rest of the one before it: a heading, a table, or what gw wrote itself. */
const HARD = /^\s*(?:#{1,6}\s|\||(?:\*\*|__)[^*_]+(?:\*\*|__)\s*:?\s*$)/;
const LABELLED = /^\s*(?:\*\*|__)?[^:*_]{1,60}(?:\*\*|__)?:/;
/** A line that can't end where it does: "in retail,", "Canada or". */
const UNFINISHED = /(?:[,(/&–—]|\b(?:and|or|nor|but|in|of|the|an?|to|with|from|for|than|not|no|non|excl\.?|ex|excluding|except|exclude|avoid|outside|unless|only|like|such as))\s*$/i;
/** Joins a sentence that was wrapped over several lines, before anything is read from half of it. */
function unwrapped(lines: readonly string[]): string[] {
  const out: string[] = [];
  let gap = 0;
  for (const line of lines) {
    if (!line.trim()) {
      out.push(line);
      gap++;
      continue;
    }
    const at = out.length - 1 - gap;
    const before = out[at];
    const fresh = BULLET.test(line) || HARD.test(line) || line.includes(`${ALSO_PREFIX}:`);
    const goesOn = before !== undefined && !fresh && !HARD.test(before) && !/:\s*$/.test(before) &&
      (UNFINISHED.test(before) || (!gap && !LABELLED.test(line) && !/[.;!?]\s*$/.test(before) && (/^\s*[a-z(]/.test(line) || before.trim().length >= WRAPPED)));
    if (goesOn) out.splice(at, out.length - at, `${before.trimEnd()} ${line.trim()}`);
    else out.push(line);
    gap = 0;
  }
  return out;
}
/** A line this long without a full stop was wrapped, not ended. */
const WRAPPED = 60;
/** Starts by saying what isn't wanted. */
const REFUSED = /^(?:exclud(?:es?|ed|ing)|avoid(?:s|ing)?|skip|reject|ignore|omit|block|remove|never|(?:we\s+)?(?:do not|don['’]t|won['’]t|cannot|can['’]t)\s+(?:sell|work|target|serve|pursue|contact|take|want|approach))\b/i;
const EMPTY = /^(?:none|n\/?a|tbd|unknown|-|–)?\.?$/i;

/** Read a stated profile. `industries` as in `barsIn`: only a whole match is one. */
export function parseStated(text: string, industries: readonly string[] = []): Stated {
  const { rule, unread, headings } = readStated(text, industries);
  return { rule, unread, headings };
}
/** The same, with the clauses that have a "no" of its own beside them ("Retail. Not a fit."). */
export function readStated(text: string, industries: readonly string[]): Stated & { beside: string[] } {
  const turnedBy: string[] = [];
  const found: Item[] = [];
  /** Everything that is no limit, in the order it was said: an exclusion's list means nothing apart from it. */
  const words: string[] = [];
  const unread: Stated["unread"] = {};
  /** What a doubtful phrase named. It matters only where nothing clear is said of the same thing. */
  const doubts: Stated["unread"] = {};
  const headings: string[] = [];
  const keep = (said: string) => void (kept(said) && words.push(kept(said)));
  const doubted = (items: Item[], said: string) => {
    for (const i of items) if (i.kind === "size" || i.kind === "countries" || i.kind === "industries") doubts[i.kind] ??= `gw can't tell what "${kept(said)}" means`;
  };

  /** One clause: each phrase between its commas, and what a no before it still covers. */
  const read = (said: string) => {
    const m = new Masked(plainly(said), industries);
    const taken: Array<{ items: Item[]; text: string; bare: boolean }> = [];
    let open = null as { text: string; kinds: Set<Kind> } | null;
    /** The no is inside brackets, and ends with them: "construction (no retail), United States". */
    let aside = false;
    const kinds = (part: string) => m.in(part).filter(isMarket).map((i) => i.kind);
    const start = (part: string) => (open = { text: part, kinds: new Set(kinds(part)) });
    const close = () => {
      if (open) {
        // What came after the comma is as much in doubt as what came before it.
        if (!NEGATION.test(open.text)) doubted(m.in(open.text), m.words(open.text));
        keep(m.words(open.text));
      }
      open = null;
    };
    /** "Canada, Mexico are off limits": what came just before as part of the same list goes with it. */
    const withList = (part: string, trailing: boolean): string => {
      const many = trailing && /\b(?:and|or|are|were|both|all)\b/i.test(part);
      let whole = part;
      for (let last = taken.at(-1); last?.bare && (last.items.some((i) => kinds(part).includes(i.kind)) || (many && !last.items.some((i) => i.kind === "size"))); last = taken.at(-1)) {
        taken.pop();
        whole = `${last.text},${whole}`;
        doubted(last.items, m.words(whole));
      }
      return whole;
    };
    const take = (w: NonNullable<ReturnType<typeof wanted>>, part: string) => {
      taken.push({ items: w.items, text: part, bare: !tokens(part).some((x) => !/^(?:and|or|the)$/.test(x)) });
      const region = w.items.find((i) => i.kind === "region");
      if (region) unread.countries ??= `it names a region, "${region.raw}", without its countries`;
      if (w.only || region) keep(m.words(part));
      else if (w.kept) keep(m.words(w.kept));
    };
    for (const part of m.text.split(/(?<!\d),|,(?!\d{3}(?!\d))/)) {
      if (open && aside && open.text.includes(")")) close();
      const w = wanted(m, part);
      if (open) {
        // A comma goes on with the list, unless a limit of another kind starts there: "without a marketing team, in the US".
        const resumes = w && !kinds(part).some((k) => open!.kinds.has(k)) && (kinds(part).every((k) => k === "size") || /^\s*(?:(?:and|but)\s+)?(?:(?:based|located|headquartered)\s+)?(?:in|with|between)\b/i.test(part));
        if (!resumes) {
          open.text += `,${part}`;
          for (const k of kinds(part)) open.kinds.add(k);
          if (aside && part.includes(")")) close();
          continue;
        }
        close();
      }
      const inside = onlyInside(m, part);
      if (inside) {
        taken.push({ items: inside, text: part, bare: false });
        keep(m.words(part));
        continue;
      }
      if (w) {
        take(w, part);
        continue;
      }
      const not = NEGATION.exec(part);
      if (not) {
        const [pre, rest] = [part.slice(0, not.index), part.slice(not.index + not[0].length)];
        aside = pre.lastIndexOf("(") > pre.lastIndexOf(")");
        if (!m.in(pre).some(isMarket)) {
          start(saysMore(m, rest) ? part : withList(part, true));
          continue;
        }
        if (!saysMore(m, rest) && !unknownIn(subject(pre)).length) {
          start(withList(part, true));
          continue;
        }
        const lead = pre.replace(/(?:[\s,(–—-]|\b(?:but|and|or|(?:that|who|which)(?:\s+(?:are|is|do|does|have|has))?|with)\b)+$/i, "");
        const joined = lead !== pre.trimEnd() || ATTACHED.test(not[0]) || (/^not?$/i.test(not[0]) && new RegExp(`^\\s*(?:(?:in|the)\\s+)*${ITEM}`).test(rest));
        const first = joined && saysMore(m, rest) ? wanted(m, lead) : null;
        if (first) {
          take(first, lead);
          start(part.slice(lead.length).replace(/^[\s(–—-]+/, ""));
          open!.kinds = new Set(kinds(rest));
          continue;
        }
      }
      if (m.in(part).some(isMarket)) {
        const lastItem = part.search(new RegExp(`${ITEM}(?![\\s\\S]*${ITEM})`));
        const whole = withList(part, unknownIn(part.slice(lastItem + 1)).length > 0 || not !== null);
        doubted(m.in(part), m.words(whole));
        start(whole);
        continue;
      }
      // No market in it. "Steer well clear of recruiters, retail" goes on after the comma; "field service contractors, US" doesn't.
      if (/\b(?:of|from|to|on|than|for)\b/i.test(part) && unknownIn(part).length && !HAS.test(part)) start(part);
      else if (unknownIn(part).length || tokens(part).some((x) => NARROWING.has(x) || PERSONA.has(x) || SIZE_NAMES.has(x)) || m.in(part).length) keep(m.words(part));
    }
    close();
    const sizes = taken.flatMap((t) => t.items.filter((i) => i.kind === "size"));
    // "Over 50 and under 500 employees" is one range; "under 50 or over 5,000" is two.
    const [least, most] = [sizes.find((i) => i.size!.max === null)?.size?.min, sizes.find((i) => i.size!.min === null)?.size?.max];
    if (sizes.length === 2 && typeof least === "number" && typeof most === "number" && least <= most) for (const i of sizes) i.size = { min: least, max: most };
    found.push(...taken.flatMap((t) => t.items));
  };

  /** One line or cell under what its headings say of it. */
  const readUnder = (line: string, mode: Mode, under: string, beside: { before?: boolean; after?: boolean; doubt?: boolean } = {}) => {
    const clauses = sentences(line).map(squash).filter(Boolean);
    const marketless = (x: string | undefined) => x !== undefined && !new Masked(x, industries).items.some(isMarket);
    const no = clauses.map((x) => marketless(x) && saysNo(x));
    /** "Retail. Hard pass." */
    const curt = (i: number) => marketless(clauses[i]) && clauses[i]!.split(" ").length <= 4 && unknownIn(clauses[i]!).length > 0 && !HAS.test(clauses[i]!) && !/[:\d]/.test(clauses[i]!) && !NEGATION.test(clauses[i]!);
    const bare = (x: string) => new Masked(x, industries).items.length === 1 && !unknownIn(new Masked(x, industries).text).length && !tokens(new Masked(x, industries).text).some((w) => !/^(?:and|or|the|in)$/.test(w));
    for (const [i, said] of clauses.entries()) {
      let clause = said;
      const turned = beside.doubt || no[i - 1] || no[i + 1] || (i === 0 && beside.before) || (i === clauses.length - 1 && beside.after) || (bare(said) && curt(i + 1));
      if (turned && kept(said)) turnedBy.push(kept(said));
      if (mode === "wants" && turned && !marketless(said) && !NEGATION.test(said)) {
        doubted(new Masked(said, industries).items, said);
        keep(said);
        continue;
      }
      // Research's own note to a person ("confirm the size band with a backtest") is no condition.
      if (EMPTY.test(clause) || (/^confirm\b/i.test(clause) && !NEGATION.test(clause))) continue;
      const label = /^([^:]{1,60}):(?=\s|$)\s*/.exec(clause);
      if (label) {
        const its = headingMode(label[1]!, industries);
        mode = worst([mode === "unknown" && under !== line ? mode : its, its]);
        if (its === "unknown") headings.push(kept(label[1]!));
        if (its !== "wants") under = kept(label[1]!);
        // "Employees: 200-2,000" needs its label to read as a size.
        if (its !== "wants" || !/employee|headcount|size/i.test(label[1]!)) clause = clause.slice(label[0].length);
        if (EMPTY.test(squash(clause))) continue;
      }
      if (mode === "wants") read(clause);
      else if (mode === "refuses") {
        // Under "Not a fit", "exclude retail" is said twice, and "no sales team" is itself the reason: only its heading says which.
        const said = REFUSED.test(clause) ? clause : NEGATION.exec(clause)?.index === 0 && !/^outside/i.test(clause) ? `${under || "Not a fit"}: ${clause}` : `exclude ${clause}`;
        const m = new Masked(said, industries);
        found.push(...(onlyInside(m, m.text) ?? []));
        // Under a heading, "Retail, Canada" is one list of what isn't wanted: said one by one, nothing else can be read in it.
        const parts = clause.split(/,(?!\d{3}(?!\d))/);
        const each = parts.map((x) => new Masked(x, industries));
        if (parts.length > 1 && !NEGATION.test(clause) && each.every((x) => x.items.some(isMarket) && !unknownIn(x.text).length)) for (const x of parts) keep(`exclude ${squash(x)}`);
        else keep(said);
      } else keep(mode === "unknown" || (under && unknownIn(new Masked(clause, industries).text).length) ? `${under}: ${clause}` : clause);
    }
  };

  const lines = unwrapped(text.replace(/\*\*\(confirm\)\*\*:?|\(confirm\)/gi, ";").replace(/`/g, "").split("\n"));
  const plain = (l: string) => l.replace(/\*\*|__/g, "").replace(/(?<![\w*])\*(?=\S)|(?<=\S)\*(?![\w*])/g, "");
  const indent = (l: string) => /^\s*/.exec(l)![0].replace(/\t/g, "    ").length;
  /** The headings a line is under, outermost first: `#` ones, then bold ones, then short lines, then bullets by their indent. */
  let above: Array<{ level: number; mode: Mode; text: string; said: boolean }> = [];
  /** Blank lines and bullets beside it don't end a "no", or a heading gw can't read: only the next heading does. */
  const holds = (h: { mode: Mode; said: boolean }) => h.mode === "refuses" || (h.mode === "unknown" && h.said);
  const isPlain = (l: string) => Boolean(l.trim()) && !BULLET.test(l) && !HARD.test(l);
  let ended = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      ended = true;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[][] = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!); i++) rows.push(plain(lines[i]!).trim().slice(1, -1).split("|").map(squash));
      i--;
      readTable(rows, worst(above.map((h) => h.mode)));
      continue;
    }
    const said = lines[i]!.indexOf(`${ALSO_PREFIX}:`);
    if (said >= 0) {
      // What gw itself wrote after the limits is only ever words.
      for (const x of line.slice(said + ALSO_PREFIX.length + 1).split(";")) keep(x);
      if (line.slice(0, said).trim()) readUnder(plain(line.slice(0, said)), worst(above.map((h) => h.mode)), above.at(-1)?.text ?? "");
      continue;
    }
    const hash = /^\s*(#{1,6})\s+(.*)$/.exec(line);
    const bold = /^\s*(?:\*\*|__)([^*_]+)(?:\*\*|__)\s*:?\s*$/.exec(line);
    const bullet = BULLET.test(line);
    const next = lines.slice(i + 1).find((l) => l.trim()) ?? "";
    const content = squash(plain((hash ? hash[2]! : line).replace(BULLET, "")));
    const above_ = BULLET.test(next) && (bullet ? indent(next) > indent(line) : content.length <= 80 || REFUSES.test(content) || /\b(?:these|following|below)\b/i.test(content));
    const heads = Boolean(hash || bold || /:$/.test(content) || above_);
    const level = hash ? hash[1]!.length : bold ? 7 : bullet ? 10 + indent(line) : 8;
    if (heads) {
      const name = kept(content);
      // "Retail" above a bullet is one more thing under "Not a fit", not the start of something else.
      const market = new Masked(name, industries).items.some(isMarket);
      above = above.filter((h) => h.level < level || (market && holds(h)));
      const mode = headingMode(name, industries);
      const list = worst([...above.map((h) => h.mode), mode]);
      if (mode === "unknown") headings.push(name);
      // A heading that names markets wants or refuses them itself.
      const m = new Masked(name, industries);
      if (m.items.some(isMarket)) readUnder(name, mode === "refuses" ? "wants" : list, name);
      above.push({ level, mode, text: name, said: true });
      ended = false;
      continue;
    }
    // A short line's list ends with its bullets; a `#` or bold heading holds until the next one.
    const under = above.filter((h) => (bullet ? h.level < 10 + indent(line) : h.level < 8 || (h.level === 8 && !ended)));
    const strict = worst(under.map((h) => h.mode));
    above = above.filter((h) => under.includes(h) || holds(h));
    let mode = worst(above.map((h) => h.mode));
    const by = above.filter((h) => h.mode === mode).at(-1)?.text ?? "";
    // "- Avoid:" and then "- Countries: US" beside it: under it, or the next part of the profile? Nobody can tell.
    const label = /^([^:]{1,60}):\s/.exec(content);
    if (mode === "refuses" && strict !== "refuses" && label && headingMode(label[1]!, industries) === "wants") mode = "unknown";
    // The line a "no" without a market is on its own beside, and one that goes on from a "no" with no full stop between.
    const near = (step: 1 | -1) => {
      let j = i + step;
      while (lines[j] !== undefined && !lines[j]!.trim()) j += step;
      const at = lines[j];
      if (at === undefined || HARD.test(at)) return false;
      const all = sentences(plain(at.replace(BULLET, ""))).filter((x) => x.trim());
      const x = squash((step === 1 ? all[0] : all.at(-1)) ?? "");
      const alone = /[.;!]\s*$/.test(plain(at)) || all.length > 1 || !lines.slice(j + 1).some((l) => l.trim());
      return Boolean(x) && alone && saysNo(x) && !new Masked(x, industries).items.some(isMarket);
    };
    const last_ = lines[i - 1] ?? "";
    const goesOn = isPlain(line) && isPlain(last_) && !/[.;:!?]\s*$/.test(plain(last_)) && !label && NEGATION.test(sentences(plain(last_)).at(-1) ?? "");
    readUnder(content, mode, by, { before: near(-1), after: near(1), doubt: goesOn });
    ended = false;
    // "…, 50-500 employees. Not a fit" and then "Retail": a line can end with what the next ones are about.
    const last = kept(sentences(content).filter((x) => x.trim()).at(-1) ?? "");
    if (!last || last.length > 60 || /[.;]$/.test(content) || new Masked(last, industries).items.some(isMarket) || HAS.test(last)) continue;
    const about = headingMode(last, industries);
    const names = last.replace(new RegExp(NEGATION, "gi"), " ").replace(new RegExp(REFUSES, "gi"), " ");
    // "Exclude our customers" says what it rules out; "Not a fit" leaves that to the lines below.
    if (about === "refuses" && !unknownIn(names).length && !NO_MARKET.test(last)) {
      above.push({ level: 7, mode: about, text: last, said: true });
      if (words.at(-1) === last) words.pop();
    }
    else if ((about === "unknown" || (about === "refuses" && !NEGATION.test(last))) && !bullet && last === kept(content) && lines[i + 1]?.trim()) (above.push({ level: 8, mode: "unknown", text: last, said: false }), headings.push(last));
  }

  function readTable(rows: string[][], outer: Mode): void {
    const ruled = rows[1]?.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s/g, "")));
    const head = ruled ? rows[0]! : rows[0]!.map(() => "?");
    const named = /^(?:attributes?|criteria|criterion|dimensions?|fields?|category|factors?|characteristics?)?$/i;
    const modes = head.map((h, c) => (c === 0 && named.test(h) ? "wants" : headingMode(h, industries)));
    head.forEach((h, c) => modes[c] === "unknown" && headings.push(h));
    for (const row of rows.slice(ruled ? 2 : 0)) {
      const labelled = named.test(head[0]!);
      const own = labelled ? headingMode(row[0]!, industries) : "wants";
      if (own === "unknown") headings.push(row[0]!);
      const cells = row.map((text, c) => ({ text, name: labelled ? row[0]! : (head[c] ?? ""), mode: worst([outer, own, modes[c] ?? "unknown"]) })).slice(labelled ? 1 : 0).filter((x) => !EMPTY.test(x.text));
      const wants = cells.filter((x) => x.mode !== "refuses");
      // One cell gw can't read ("no", under "Fit?") can turn the whole row round.
      const clear = wants.every((x) => x.mode === "reach" || (x.mode === "wants" && !NEGATION.test(x.text) && !unknownIn(new Masked(sized(x), industries).text).length));
      for (const x of cells.filter((y) => y.mode === "refuses")) readUnder(x.text, "refuses", x.name);
      if (clear) for (const x of wants) readUnder(sized(x), x.mode, x.name);
      else if (wants.length) keep((labelled ? row : wants.map((x) => x.text)).filter(Boolean).join(" | "));
    }
  }

  for (const k of ["size", "countries", "industries"] as const) if (doubts[k] && !found.some((i) => i.kind === k)) unread[k] ??= doubts[k];
  const sizes = [...new Map(found.flatMap((i) => (i.size ? [i.size] : [])).map((s) => [`${s.min}-${s.max}`, s])).values()];
  const one = sizes.length === 1 && (sizes[0]!.min === null || sizes[0]!.max === null || sizes[0]!.min <= sizes[0]!.max) ? sizes[0]! : null;
  if (sizes.length > 1) unread.size = `it states ${sizes.length} different sizes (${sizes.map(sizeWords).join("; ")})`;
  else if (sizes.length && !one) unread.size = "its size range ends before it starts";
  // What couldn't become a limit stays in the rule as words, so approving never drops it.
  if (sizes.length && !one) words.unshift(orList(sizes.map(sizeWords)));
  const bars = barsIn(words, industries);
  // "North America except Canada" is the rest of the region.
  const countries = [...new Set(found.filter((i) => i.kind === "countries").flatMap((i) => (i.list ? i.values.filter((c) => !bars.countries.includes(c)) : i.values)))];
  const named = [...new Set(found.filter((i) => i.kind === "industries").flatMap((i) => i.values))];
  if (unread.countries && countries.length) words.unshift(`in ${orList(countries)}`);
  // Beside a size range, "mid-market" is that range's name, and would contradict a corrected one.
  const also = [...new Set(words.filter((w) => !one || !tokens(w).every((x) => SIZE_NAMES.has(x) || x === "market")))];
  return { rule: { size: one, countries: unread.countries || !countries.length ? null : countries, industries: unread.industries || !named.length ? null : named, also }, unread, headings: [...new Set(headings)], beside: turnedBy };
}
const sized = (x: { text: string; name: string }) => (/employee|headcount|size/i.test(x.name) && /^\W*\d/.test(x.text) ? `size: ${x.text}` : x.text);

/** Whether an exclusion of a size leaves nothing of a range. */
export const covers = (sizes: readonly SizeRange[], range: SizeRange): boolean => sizes.some((s) => overlaps(s, range) && (s.min ?? 0) <= (range.min ?? 0) && (s.max ?? Infinity) >= (range.max ?? Infinity));
