import { ALSO_PREFIX, COUNTRY_FORMS, exclusionSizes, industryForm, LIMITS_WIN, overlaps, type Rule, ruleSentence, SIZE_FORMS, type SizeRange, US_STATE } from "./icp-rule.ts";

/**
 * How gw reads a customer profile a client states in its own words (ORCHID-745). Code can't read free text safely: a "no"
 * can stand anywhere near the market it means, and "we are based in Canada" wants nothing there. So gw reads a market as a
 * target by itself only when its whole block, all that is between two headings, is a bare list of markets and sizes: no
 * word that relates them to anything, and no sign that could deny, limit or doubt. What is under a heading like "Never"
 * is all ruled out. Any other block is in doubt as a whole: it gives no target, and its lines are shown in full with one
 * question, for a person or the onboarding agent (icp-reading.ts). An example is no limit: "include", "such as" or "etc"
 * says that there are others, so it is in none of the lists below that a plain line may use.
 */

export const PARTS = ["size", "countries", "industries"] as const;
export type Part = (typeof PARTS)[number];

/** Lines nobody has settled yet, as the client wrote them. */
export interface Doubt {
  heading: string | null;
  lines: string[];
  /** The same as a rule keeps them, once somebody said what they mean. */
  words: string[];
}
export interface Stated {
  rule: Rule;
  /** Why a part of it isn't settled. That part is then no evidence against it. */
  unread: { size?: string; countries?: string; industries?: string };
  doubt: Doubt[];
}

/** What the profile's own words rule out. Nothing here is ever proposed. */
export interface Bars {
  countries: string[];
  industries: string[];
  sizes: SizeRange[];
  /** "US only": the parts where nothing else may be added, and what is named there. */
  only: { size?: true | undefined; countries?: string[] | undefined; industries?: string[] | undefined };
  /** Words that may rule out something gw can't name, so nothing is suggested beside them. */
  unsettled: string[];
}

/** What a person agreed kept words mean. `vague`: they rule out something no value names. */
export interface Settled {
  words: string;
  countries: string[];
  industries: string[];
  sizes: SizeRange[];
  vague: boolean;
  only: Bars["only"];
}

type Kind = "size" | "countries" | "industries" | "region" | "money";
export interface Item {
  kind: Kind;
  raw: string;
  size?: SizeRange;
  values: string[];
  /** Read from a region that stands for a list of countries. */
  list?: true;
  /** A US state, or "Georgia", which may be one: no country, and nothing a filter holds. */
  state?: true;
}

const set = (words: string) => new Set(words.split(" "));
/** The words that name a part, or a company. A label is made of them: "Company size", "Industry or vertical". */
const LISTING = set(
  "a all an and any approximately around attribute attributes business businesses companies company countries country criteria criterion employee employees firm firms firmographic firmographics fte ftes geo geographic geographies geography geos headcount industries industry or organisation organisations organization organizations people region regions revenue revenues sector sectors size sized sizes staff the turnover value values vertical verticals",
);
/** What the heading of such a list may add. "Company profile" and "Customers" are about the client. */
const WANTED = set("core customer customers fit good icp icps ideal inclusion inclusions market markets primary profile profiles prospect prospects segment segments target targeted targeting targets");
const ABOUT_CLIENT = /^(?!.*\b(?:ideal|target\w*|icps?)\b)(?=.*\b(?:customers|profiles?|fits?)\b)(?!.*\b(?:customer profiles?|good fits?)\b)/i;
/** A heading of these words alone may be about the client as well: "Company", "Staff", "Core business". */
const MAY_BE_CLIENT = set("a all an any the core primary business businesses companies company customer customers employee employees firm firms fte ftes organisation organisations organization organizations people staff");
/** Words that say nothing of which companies a line is about, so a line made of them is kept nowhere. They relate a market to something, so none may stand in a list. */
const FILLER = set(
  "a about all also an and any approximately are around as at based be being best billing business businesses by client clients companies company countries country customer customers each either employee employees firm firms fit focus focused focuses focusing for from fte ftes full geography good have having headcount headquartered hq icp ideal in industries industry is it its key located location market markets of on operating or organisation organisations organization organizations our people perfect primary profile prospect prospects region regions roughly sector sectors sell selling sells serve serves serving size sized sizes staff target targeting targets that the their them these they this time to vertical verticals want we which who whose with within work working works across between those",
);
/** They name no market either, and say that what they stand by isn't all of it. */
const NOT_ALL = set("etc ideally include included includes including like mainly mostly primarily such typically usually");
/** The same inside a quote of the onboarding agent's, which vouches for its other words. */
export const ONLY_EXAMPLES = /\b(?:includ(?:es?|ed|ing)|such as|like|etc|e\.?g|(?:for|as an) (?:example|instance)|especially|particularly|mostly|mainly|typically)\b/i;
/** Labels and headings of an ordinary profile. */
const LABELS = set("account accounts attribute attributes characteristics core criteria criterion definition description details firmographic firmographics geo geographic geographies geos headquarters inclusion inclusions locations overview requirements revenue segment segments stated summary territories territory value values");
const SIZE_NAMES = set("smb smbs sme smes small midsize midsized mid medium large larger enterprise enterprises");
/** They narrow a market and never turn it round. */
const NARROWING = set("b2b b2c saas commercial residential independent private privately public publicly owned family operated regional local national growing funded venture backed bootstrapped startup startups multi site");
/** Who to reach there: no market. */
const PERSONA = set(
  "vp vps svp evp vice president presidents director directors head heads chief officer officers manager managers owner owners founder founders ceo coo cfo cto cio cro cmo lead leads leader leaders executive executives buyer buyers persona personas title titles contact contacts decision maker makers champion champions user users operations ops revops marketing sales finance engineering procurement hr senior seniority",
);
/** "Champion is normally the ops lead", "Buyers: founders": who to reach there, by title alone. */
const TITLES = /^(?:(?:the|our|main|typical|usual|key|economic|primary)\s+)*(?:champions?|buyers?|personas?|contacts?|users?|titles?|decision[- ]makers?)\b/i;
/** Whether a line is only about whom to reach, so it is no reason to doubt a market beside it. One that points back ("buyers there"), or says no, may be. */
export const isAboutBuyers = (line: string, industries: readonly string[]): boolean => {
  const text = bare(line);
  const said = TITLES.exec(text);
  const m = new Masked(text, industries);
  return said !== null && !m.items.length && !denies(text) && !doubtfulSign(text) && !/\b(?:there|here|these|those|this|that|them|they|their|it|its)\b/i.test(text) && tokens(text.slice(said[0].length)).some((w) => PERSONA.has(w));
};
/** What a block under one of these is about: how to reach a company, never which one. */
const REACH = set("signal signals trigger triggers tech technology technographic technographics stack tools pain pains points challenges need needs budget cycle");
/** Whether a line can be left out of the rule without losing anything. */
export const isFiller = (w: string): boolean => FILLER.has(w) || LABELS.has(w) || LISTING.has(w);
export const unreadWords = (line: string): number => tokens(line).filter((w) => !isFiller(w)).length;
/** Words that name no market and no "no". */
export const isKnownWord = (w: string): boolean => FILLER.has(w) || NOT_ALL.has(w) || LABELS.has(w) || SIZE_NAMES.has(w) || NARROWING.has(w) || PERSONA.has(w);
/** Words around a "no" that name nothing themselves: "we don't sell to these", "is not a good fit". */
const POINTING = set("allowed anymore anyone anything approach been candidate candidates consider considered contact currently do does ever fits here interested just longer look now one ones please presently pursue reach relevant right should so suitable supported the there today under us very was were will would must can may out scope");

export const NEGATION =
  /\b(?:exclud\w*|excl|exclusions?|except\w*|never|not?|none|nothing|nobody|nowhere|zero|neither|nor|with the exception of|without|avoid\w*|cannot|\w+n['’]t|dont|wont|cant|doesnt|isnt|arent|disqualif\w*|(?:other|rather) than|instead of|(?:apart|aside) from|(?:every\w*|any\w*|all(?:\s+\S+){0,2}) but|rul(?:e|es|ed|ing) out|steer\w* clear(?: of)?|(?:stay|keep|shy)\w* away(?: from)?|off[- ]limits|out of scope|skip(?:s|ped|ping)?|minus|ignor(?:es?|ed|ing)|omit(?:s|ted|ting)?|unless|refus(?:es?|ed|ing)|reject(?:s|ed|ing)?|ban(?:s|ned|ning)?|block(?:s|ed|ing)?|drop(?:s|ped|ping)?|remov(?:es?|ed|ing)|outside(?: of)?(?!\s+(?:sales|reps?)\b))(?![\w'’])/i;
/** Words that deny, limit or doubt. Only what an agent or a person said of them settles a block that holds one. */
const DOUBTING = /\b(?:only|exclusively|solely|strictly|but|instead|despite|maybe|perhaps|possibly|might|later|someday|eventually|future|stretch|former|formerly|ex|non|anti|if|until|beyond|depends|declin\w*|stop(?:s|ped|ping)?|lost|lose|losing|hard pass|pass on|red flags?|(?:bad|poor|negative|worst|wrong|small|low|weak|minor|partial) (?:fits?|icp|customers?|prospects?|accounts?))\b|(?:^|[^\w])anti-/i;
export const ONLY = /\b(?:only|exclusively|solely|strictly)\b/gi;
export const denies = (text: string): boolean => NEGATION.test(text) || DOUBTING.test(text);
const noes = (text: string): string[] => [NEGATION, DOUBTING].flatMap((re) => text.match(new RegExp(re, "gi")) ?? []);
/** A sign that can say no: any gw doesn't know, a strike-through, a question mark, or a dash or a blank cell where an answer would stand. Dots in a row say that there is more, as "…" does. */
const signs = (text: string, known: RegExp): boolean => known.test(text) || /\.(?:\s*\.)+/.test(text) || /\|\s*\|/.test(text) || /[-–—−](?=\s*(?:$|[|)]))/.test(text) || /[\s,(|][-−](?=[\p{L}\uE000-\uF8FF])/u.test(text) || /(?:^|[\s,(|])!\s*(?=[\p{L}\uE000-\uF8FF])/u.test(text) || /[,:|]\s*[-–—−]+\s*(?=[,:|]|$)/.test(text);
const PLAIN_SIGNS = /[^\s\p{L}\p{M}\p{N}\uE000-\uF8FF,.;:&/()"“”'‘’\-–—|]/u;
const TEXT_SIGNS = /~~|<\/?(?:s|del|strike)>|[^\s\p{L}\p{M}\p{N}\uE000-\uF8FF,.;:&/()"“”'‘’\-–—|•*#_`$€£%<>≤≥=@!+~]/iu;
export const doubtfulSign = (text: string): boolean => signs(text, TEXT_SIGNS);

/** Lists every client keeps apart from its profile: they name no market, size or place. */
const NO_MARKET = /\b(?:do[- ]not[- ](?:contact|target|call)|suppression)\s+lists?\b|\b(?:(?:our|existing|current|active|past|former|open)\s+)*(?:customers?|clients?|competitors?|partners?|opportunit(?:y|ies)|deals?)\b/i;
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
    this.take(US_STATE, (raw) => ({ kind: "region", raw, values: [], state: true }));
    for (const { re, countries, list } of COUNTRY_FORMS) this.take(re, (raw) => ({ kind: "countries", raw, values: countries(raw), ...(list ? { list } : {}) }));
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
const ITEMS = new RegExp(ITEM, "g");
export const tokens = (part: string): string[] => part.replace(/['’](?:s|re|ve|ll)\b/gi, " ").replace(ITEMS, " ").toLowerCase().split(/[\s,()"“”.:;&/|+–—'‘’-]+/).filter(Boolean);
/** Whether words say what they are about: "no dropshippers" does, "we don't sell to these" doesn't. */
export const namesSomething = (text: string, industries: readonly string[]): boolean => {
  const m = new Masked(text, industries);
  return m.items.some(isMarket) || tokens(m.text.replace(new RegExp(NEGATION, "gi"), " ").replace(new RegExp(DOUBTING, "gi"), " ").replace(new RegExp(REFUSES, "gi"), " ")).some((w) => !isKnownWord(w) && !POINTING.has(w));
};

const BULLET = /^\s*(?:[-•*–]|\d+[.)])\s+/;
/** Without its bullet and the marks that only change how it looks. */
export const bare = (line: string): string => squash(line.replace(BULLET, "").replace(/^\s*#{1,6}\s+/, "").replace(/(\*\*|__|`)(?=\S)(.*?\S)\1/g, "$2").replace(/(?<![\w*])\*(?=\S)([^*]*\S)\*(?![\w*])/g, "$1"));
/** A clause as it is kept: as it was said, without the punctuation around it. */
export const kept = (text: string): string => squash(text).replace(/^[\s,;:.–—]+|[\s,;:–—]+$/g, "").replace(/^(?:and|but)\s+/i, "").replace(/(?<!\b[A-Za-z])\.$/, "").replace(/^([^(]*)\)$/, "$1");

// What kept words rule out.

/** The one shape of a "no" gw reads by itself: "exclude retail", "never France", "not in the US". */
const NO_TO = /^(?:we\s+)?(?:exclud(?:e|es|ing)|never|no|not|avoid|skip|(?:do not|don['’]t)\s+(?:sell to|target|contact|serve))\b/i;
function ruledOut(said: string, industries: readonly string[]): Bars {
  const bars: Bars = { countries: [], industries: [], sizes: [], only: {}, unsettled: [] };
  const unsettled = { ...bars, unsettled: [said] };
  const alone = withoutOnly(said, industries);
  if (alone) {
    const of = (kind: Kind) => [...new Set(alone.items.filter((i) => i.kind === kind).flatMap((i) => i.values))];
    const [countries, named] = [of("countries"), of("industries")];
    return { ...bars, only: { ...(alone.items.some((i) => i.kind === "size") ? { size: true as const } : {}), ...(countries.length ? { countries } : {}), ...(named.length ? { industries: named } : {}) } };
  }
  const m = new Masked(said, industries);
  if (!denies(m.text) && !doubtfulSign(m.text)) return m.items.some(isMarket) && tokens(m.text).some((w) => !isKnownWord(w)) ? unsettled : bars;
  const no = NO_TO.exec(m.text);
  if (!no) return NO_MARKET.test(m.text) && !m.items.some(isMarket) ? bars : unsettled;
  const rest = m.text.slice(no[0].length).replace(new RegExp(NO_MARKET, "gi"), " ");
  if (denies(rest) || doubtfulSign(rest)) return unsettled;
  const sizes = m.items.some(isMarket) ? [] : exclusionSizes(m.words(rest));
  const items = m.items.filter(isMarket);
  if (sizes.length) return { ...bars, sizes };
  if (items.some((i) => i.kind === "region" || i.kind !== items[0]!.kind) || tokens(rest).some((w) => !FILLER.has(w) && !NOT_ALL.has(w))) return unsettled;
  return {
    ...bars, countries: items.filter((i) => i.kind === "countries").flatMap((i) => i.values), sizes: items.flatMap((i) => i.size ?? []),
    // "Exclude software" also means the CRM's "Computer Software".
    industries: industries.filter((v) => items.some((i) => i.kind === "industries" && i.values.some((x) => v === x || industryForm(x).test(v)))),
  };
}

/** What a profile's own words rule out. `industries` are the keys of the industries the client's Clay records hold. */
export function barsIn(words: readonly string[], industries: readonly string[], settled: readonly Settled[] = []): Bars {
  const all = words.map((w): Bars => {
    const s = settled.find((x) => x.words === w);
    return s ? { ...s, unsettled: s.vague ? [w] : [] } : ruledOut(w, industries);
  });
  const only: Bars["only"] = {};
  for (const x of all) {
    if (x.only.size) only.size = true;
    for (const p of ["countries", "industries"] as const) if (x.only[p]) only[p] = [...(only[p] ?? []), ...x.only[p]];
  }
  return { countries: all.flatMap((x) => x.countries), industries: all.flatMap((x) => x.industries), sizes: all.flatMap((x) => x.sizes), only, unsettled: [...new Set(all.flatMap((x) => x.unsettled))] };
}
/** Where a sentence ends. The point of an abbreviation ends none, and neither does a comma or a semicolon. */
const SENTENCE_END = /(?<!(?:^|[\s(.])(?:[a-z]|inc|incl|excl|ex|ltd|co|corp|vs|etc|approx|min|max|est|govt|mfg|e\.g|i\.e))[.!?]+["”')\]]*(?=\s+\S)/gi;
/** Where each sentence of a line stands. */
export function sentencesIn(line: string): Array<[from: number, to: number]> {
  const ends = [...line.matchAll(SENTENCE_END)].map((m) => m.index + m[0].length);
  return [...ends, line.length].map((to, i): [number, number] => [ends[i - 1] ?? 0, to]).filter(([from, to]) => line.slice(from, to).trim());
}
/** The clauses of a free text (how a rule is applied) that rule something out. An abbreviation's point ends none. */
export const exclusionsIn = (text: string): string[] => text.split(/\n|;|(?<!\b(?:[a-z]|inc|incl|excl|ex|ltd|co|corp|vs|etc|approx|min|max|est|govt|mfg|e\.g|i\.e))\.(?=\s|$)/i).map(kept).filter(denies);
/** Whether a clause says no to anything. */
export const rulesOut = (words: string): boolean => NEGATION.test(words);
/** The same, also in the words a heading says it with: "Disqualifiers", "Poor fit", "Red flags". */
export const saysNo = (words: string): boolean => rulesOut(words) || REFUSES.test(words);

// Blocks.

/** What a line stands under: a heading, or the bullet it is nested in. Two that read alike are still two. */
export interface Head {
  text: string;
}
export interface Line extends Head {
  /** All it stands under, outermost first. */
  in?: readonly Head[];
  /** The bullets it is nested under, outermost first. */
  under: string[];
  /** An empty line stands before it, so it goes on with nothing. */
  apart?: true;
}
export interface Block {
  /** The headings it is under, for a person to read. */
  heading: string | null;
  over: string[];
  lines: Line[];
  /** `reach`: about buyers or signals, and names no market. */
  is: "plain" | "never" | "reach" | "doubt";
}
type Mode = "wants" | "never" | "reach" | "unknown";
const REFUSES = /disqualif\w*|exclu\w*|\banti\b|\bavoid\w*|\b(?:bad|poor|negative|worst|wrong)\b|red flags?|suppress\w*|unfit/i;
/** "We target Canada" under "Never" is a new thought, not one more thing ruled out. */
const WANTS = /\b(?:we\s+(?:also\s+)?(?:target|sell|want|love|serve|work|focus|like|win)|ideal|target|great|best|good fit)\b/i;
const EMPTY = /^(?:none|n\/?a|tbd|unknown|-|–)?\.?$/i;

/** What a heading says of the lines under it: they are wanted, ruled out, about buyers, or nobody can tell. */
export function headingMode(text: string): Mode {
  // "Or", or "and", over a list joins it to the one before.
  if (signs(text, PLAIN_SIGNS) || /^(?:and|or)\b|\b(?:and|or)$/i.test(text.trim())) return "unknown";
  const said = new Set([...noes(text), ...(text.match(new RegExp(REFUSES, "gi")) ?? [])].map((x) => x.toLowerCase()));
  if (said.size || denies(text)) {
    const left = tokens([...said].reduce((t, x) => t.toLowerCase().replace(x, " "), text));
    return said.size === 1 && left.every((w) => isKnownWord(w) || POINTING.has(w)) ? "never" : "unknown";
  }
  const words = tokens(text);
  if (words.every((w) => MAY_BE_CLIENT.has(w))) return "unknown";
  if (words.every((w) => LISTING.has(w) || WANTED.has(w))) return ABOUT_CLIENT.test(words.join(" ")) ? "unknown" : "wants";
  return words.every((w) => isKnownWord(w) || REACH.has(w)) && words.some((w) => PERSONA.has(w) || REACH.has(w)) ? "reach" : "unknown";
}

/** `#` headings by their level, then lines that are all bold, then lines that end in a colon. A bullet is never one: what it says stays beside its neighbours. */
function headingOf(line: string): { rank: number; text: string } | null {
  const hash = /^\s{0,3}(#{1,6})\s+/.exec(line);
  const bold = /^\s*(\*\*|__)(?:(?!\1).)+\1\s*:?\s*$/.test(line);
  const colon = !BULLET.test(line) && !line.includes("|") && /:\s*$/.test(bare(line));
  return hash || bold || colon ? { rank: hash ? hash[1]!.length : bold ? 7 : 8, text: bare(line).replace(/\s*:\s*$/, "") } : null;
}

/** A line as words: a table's row reads as its cells. Null when a cell is blank. */
function wordsIn(line: string): string | null {
  if (!/^\s*\|.*\|\s*$/.test(line)) return bare(line);
  const cells = line.trim().slice(1, -1).split("|").map(bare);
  return cells.some((c) => !c) ? null : cells.length === 2 ? `${cells[0]}: ${cells[1]}` : cells.join(", ");
}
/** Each kind of market as one capital letter, so that a text is read by the words and signs around them. */
const LETTERS: Record<Kind, string> = { size: "S", countries: "C", industries: "I", money: "M", region: "?" };
const CALLED: ReadonlyArray<[letter: string, names: string]> = [["S", "(?:company )?sizes?|headcount|employees|staff"], ["C", "country|countries|regions?|geos?|geograph(?:y|ies)|locations?|territor(?:y|ies)"], ["I", "industry|industries|sectors?|verticals?"], ["M", "revenues?|turnover"]];
export const NOUN = "(?:compan(?:y|ies)|firms?|business(?:es)?|organi[sz]ations?)";
const isNoun = new RegExp(`^${NOUN}$`);
export const shapeOf = (m: Masked, text = m.text): string => [...text].map((c) => (m.in(c)[0] ? LETTERS[m.in(c)[0]!.kind] : c.toLowerCase())).join("");
/** The kinds a text names in its order, each run of one kind once. */
const runsIn = (shape: string): string => shape.replace(/[^A-Z]/g, "").replace(/(.)\1+/g, "$1");
const partsNamed = (label: string): string[] => CALLED.filter(([, names]) => new RegExp(`\\b(?:${names})\\b`, "i").test(label)).map(([letter]) => letter);
/** Whether a phrase about two kinds or more says "companies" once at most, and of the industry when it names one: "Retail companies, software in the US" is two groups. */
function namesOnce(piece: string): boolean {
  const nouns = [...piece.matchAll(new RegExp(`\\b${NOUN}\\b`, "g"))];
  if (nouns.length !== 1) return !nouns.length;
  const [before, after] = [piece.slice(0, nouns[0]!.index), piece.slice(nouns[0]!.index)];
  const [own, next] = [/([A-Z])[^A-Z,;.()]*$/.exec(before)?.[1], /[A-Z]/.exec(after)?.[0]];
  // Said of what stands before it, or of all that follows.
  const of = own ?? (/[A-Z]/.test(before) ? undefined : next);
  return of !== undefined && (of === "I" || !piece.includes("I")) && own !== next;
}
/** Something said of who is wanted: its kinds as letters among its words, and what it stands under, its own label last. */
export interface Piece {
  said: string;
  in: readonly Head[];
}
/**
 * The names of one kind, and the only labels that say what is under them (ORCHID-745). A label is one of these as a whole
 * and to the letter, so "Or country", "Industry or country" and "Core segment industry" are none: a word left out of
 * account is how an "or" was lost.
 */
const KIND_NAMES: Record<string, ReadonlySet<string>> = Object.fromEntries(([
  ["I", ["industry", "industries", "sector", "sectors", "vertical", "verticals", "industry/vertical", "target industry", "target industries", "target sector", "target sectors", "target vertical", "target verticals"]],
  ["C", ["country", "countries", "region", "regions", "geo", "geos", "geography", "geographies", "location", "locations", "territory", "territories", "country/region", "target country", "target countries", "target region", "target regions", "target geography", "target geographies"]],
  ["S", ["size", "sizes", "company size", "company sizes", "headcount", "employees", "employee count", "number of employees", "target size", "target company size"]],
  ["M", ["revenue", "revenues", "annual revenue", "company revenue", "turnover"]],
] as const).map(([letter, names]) => [letter, new Set<string>(names)]));
const plainName = (text: string): string => squash(bare(text).replace(/[*_`~]/g, "")).replace(/\s*:$/, "").toLowerCase();
/** The one kind a label names, as its letter. */
const kindOf = (text: string): string | undefined => Object.keys(KIND_NAMES).find((letter) => KIND_NAMES[letter]!.has(plainName(text)));
/** The only headings that may stand over limits of different kinds: each names one profile, as a whole. "Segments", or "Any of these", may be one each. */
const TITLES_OF_ONE: ReadonlySet<string> = new Set([
  "target", "targeting", "icp", "our icp", "the icp", "core icp", "primary icp", "target icp", "icp definition", "icp criteria", "icp summary", "ideal customer", "ideal customers", "our ideal customer", "our ideal customers", "ideal company", "ideal companies", "ideal customer profile", "our ideal customer profile", "ideal customer profile (icp)", "ideal company profile",
  "target customer", "target customers", "target company", "target companies", "target account", "target accounts", "target market", "our target market", "target profile", "target segment", "core segment", "primary segment", "firmographic", "firmographics", "firmographic criteria",
]);
const isTitle = (h: Head): boolean => TITLES_OF_ONE.has(plainName(h.text));
/**
 * Whether what is wanted is shown to be one group of companies, so that one filter can hold it (ORCHID-745). Limits of
 * different kinds (industry, country, size) are joined only when gw has read them so:
 * - each kind stands under a label that is one name of that kind ("Industry:", "Country:"), side by side; or
 * - they stand in one phrase that ties them ("retail companies in Canada with 200+ employees").
 * Nothing else may be said there (`other`), and nothing but the title of one profile may stand over them. Anything else,
 * a comma between two kinds too, may be two groups, and is a question.
 */
export function isOneGroup(pieces: readonly Piece[], other = false): boolean {
  const named = pieces.filter((x) => runsIn(x.said));
  const kinds = named.map((x) => runsIn(x.said));
  const all = kinds.join("").replace(/(.)\1+/g, "$1");
  if (new Set(all).size < all.length) return false;
  const labels = new Set(named.map((x) => x.in.at(-1)));
  const labelled = named.every((x, i) => x.in.length > 0 && kindOf(x.in.at(-1)!.text) === kinds[i]) && new Set(named.map((x) => x.in.at(-2))).size === 1;
  if (all.length < 2) return named.every((x, i) => x.in.every((h) => ((parts) => !parts.length || parts.includes(kinds[i]!))(partsNamed(h.text)))) && (labels.size < 2 || (labelled && labels.size === 1));
  if (other) return false;
  if (named.length === 1) return named[0]!.in.every(isTitle) && namesOnce(named[0]!.said);
  return labelled && labels.size === all.length && named.every((x, i) => x.in.slice(0, -1).every(isTitle) && (kinds[i] === "I" || !new RegExp(`\\b${NOUN}\\b`).test(x.said)));
}
const AND = String.raw`(?:\s*[,/&]\s*|(?:\s*,)?\s+(?:and/or|and|or)\s+)`;
const listOf = (item: string): string => `${item}(?:${AND}${item})*`;
const NAMES = listOf("I");
const PLACES = `(?:(?:based )?in )?${listOf("(?:the )?C")}`;
const NUMBERS = "(?:with )?(?:S|M)";
const ANY_LIST = `(?:${NAMES}|${PLACES}|${NUMBERS})`;
/** One line of a list, about one kind: "Retail companies and software companies", "in the US or Canada". */
const LIST = new RegExp(`^(?:${listOf(`I(?: ${NOUN})?`)}|${PLACES}|${NUMBERS})$`);
/** All of it about one kind: "Any company in the US". */
const ONE_KIND = new RegExp(`^(?:(?:(?:any|all) )?${NOUN} (?=in |based |with )${ANY_LIST}|${ANY_LIST}(?: ${NOUN})?)(?:\\s*,\\s*${ANY_LIST}| (?=in |based |with )${ANY_LIST})*$`);
/** Several of one kind as a phrase holds them: "retail or software", "the US, the UK and Canada". "Retail, software in the US" may be two things. */
const several = (item: string): string => `${item}(?:(?:\\s*[,/&]\\s*${item})*(?:\\s*,)?\\s+(?:and/or|and|or)\\s+${item}|(?:\\s*[/&]\\s*${item})+)?`;
/** Limits of different kinds in one phrase, each tied to the one before by "in" or "with": "US retail or software companies with 50-500 employees". No comma: that may start another group. */
const PHRASE = new RegExp(`^(?:(?:(?:any|all) )?${NOUN}|(?:C )?${several("I")}(?: ${NOUN})?|C ${NOUN}|S)(?: (?:(?:based )?in ${several("(?:the )?C")}|with [SM]))+$|^C ${several("I")} ${NOUN}$`);
/** The label words start with, before a colon. */
export const labelOf = (text: string): string | undefined => /^([^:]{1,40}):\s*\S/.exec(text)?.[1];
const HEAD_OF_NAMES = set("attribute attributes criterion criteria");
type Said = Required<Pick<Line, "text" | "in">>;
/**
 * What plain lines list. Every word and sign has a place in LIST or PHRASE, or in a label before a colon. Null for any
 * other, also when a person would understand it: one question too many costs less than a wrong limit.
 */
export function plainPieces(lines: readonly Said[], industries: readonly string[]): Piece[] | null {
  const pieces: Piece[] = [];
  for (const line of lines) {
    const m = new Masked(line.text, industries);
    if (signs(m.text, PLAIN_SIGNS) || denies(m.text)) return null;
    const sizes = m.in(m.text).filter((i) => i.kind === "size");
    for (const piece of shapeOf(m).split(/;|\.(?=\s|$)|,(?=[^,:()A-Z]+:)/).map(squash).filter(Boolean)) {
      const [, label, rest] = /^(?:([^:A-Z]*):)? ?(.*)$/.exec(piece)!;
      const words = tokens(label ?? "");
      const named = partsNamed(label ?? "");
      // A table's head: "Attribute | Value".
      if (label !== undefined && words.length === 1 && HEAD_OF_NAMES.has(words[0]!) && /^(?:values?|definitions?|details|criteri(?:a|on))$/.test(rest!)) continue;
      if (label !== undefined && kindOf(label) === undefined) return null;
      // "Any size" is a part without a limit, so nothing else may be said of that part.
      const said = CALLED.reduce((x, [letter, names]) => x.replace(new RegExp(`\\b(?:any|all) (?:${names})\\b`, "g"), `${letter}*`), named.length === 1 && /^(?:any|all)$/.test(rest!) ? `${named[0]}*` : rest!);
      if (!runsIn(said) && tokens(said).length && tokens(said).every((w) => LISTING.has(w) && !isNoun.test(w) && !/^(?:any|all|and|or)$/.test(w))) continue;
      // "Size: 50-500 employees" is a size with its label in it.
      const own = label ?? labelOf(said.includes("S") ? sizes.splice(0, said.split("S").length - 1)[0]?.raw ?? "" : "");
      pieces.push({ said, in: own === undefined ? line.in : [...line.in, { text: own }] });
    }
  }
  const all = pieces.map((x) => x.said).join("\n");
  if ([...all.matchAll(/([A-Z])\*/g)].some(([, letter]) => all.split(letter!).length > 2)) return null;
  const read = pieces.map((x) => ({ ...x, said: x.said.replaceAll("*", "") }));
  return read.every((x) => LIST.test(x.said) || (read.length === 1 && (runsIn(x.said).length < 2 ? ONE_KIND : PHRASE).test(x.said))) ? read : null;
}
const isPlain = (lines: readonly Said[], industries: readonly string[]): boolean => ((pieces) => pieces !== null && isOneGroup(pieces))(plainPieces(lines, industries));
/** "US only", "Only US companies with 200 to 2,000 employees": what a line lists when its one "only" is all it adds. Null for any other. */
function withoutOnly(text: string, industries: readonly string[]): Masked | null {
  const rest = text.replace(/^(?:only|exclusively|solely|strictly)\s+(?=\S)|[\s,(]+(?:only|exclusively)[).]*$/i, "");
  if (rest === text) return null;
  const m = new Masked(rest, industries);
  return m.items.some(isMarket) && isPlain([{ text: rest, in: [] }], industries) ? m : null;
}
/** Whether a line, or the heading over one, says nothing beside its markets and sizes. */
export const isBare = (line: string, industries: readonly string[]): boolean => {
  const words = wordsIn(line);
  return words !== null && isPlain([{ text: words, in: [] }], industries);
};
export const isListHeading = (text: string, industries: readonly string[]): boolean => headingMode(text) === "wants" || (isBare(text, industries) && new Masked(text, industries).items.some(isMarket));

/** Lines as they are read: a table's row as its cells, and "US only" as the "US" it lists. */
export const linesOf = (lines: readonly Line[], industries: readonly string[]): Said[] => lines.map((l) => ({ text: ((words) => ((m) => m?.words(m.text) ?? words)(withoutOnly(words, industries)))(wordsIn(l.text) ?? ""), in: l.in ?? [] }));
/** The blocks that say who is wanted. */
export const wanted = (b: Block): boolean => b.is === "plain" || b.is === "doubt";

/** The text cut at its headings, each piece judged as a whole. */
export function blocksOf(text: string, industries: readonly string[]): Block[] {
  const marketIn = (x: string) => new Masked(x, industries).items.some(isMarket);
  interface Above extends Head {
    rank: number;
    mode: Mode;
  }
  interface Open {
    rank: number;
    mode: Mode;
    /** It names a market itself, so everything below it is about that market. */
    market: boolean;
    heading: string | null;
    lines: Line[];
    /** Headings above that still hold. */
    above: Above[];
    /** All its lines stand under. */
    in: readonly Head[];
    /** A bold line or a label came after a "no": does it end it? Nobody can tell. */
    loose: string | null;
  }
  const open: Open[] = [{ rank: 0, mode: "wants", market: false, heading: null, lines: [], above: [], in: [], loose: null }];
  let nested: Array<{ indent: number; line: Line }> = [];
  /** The last heading with nothing of its own under it, which says no part: "Primary segment" over "Industry" at the same level. */
  let over: Head | undefined;
  let gap = false;
  for (const line of text.replace(/\*\*\(confirm\)\*\*:?|\(confirm\):?/gi, "").split("\n")) {
    if (!line.trim()) gap = true;
    if (!line.trim() || /^\s*([-=*_])\1{2,}\s*$/.test(line) || /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(line)) continue;
    const now = open.at(-1)!;
    const h = headingOf(line);
    if (h && !(now.market && h.rank > now.rank)) {
      const own = now.in.at(-1) as Above | undefined;
      const chain = [...now.above, ...(own ? [own] : [])];
      if (own && !now.lines.length && !partsNamed(own.text).length) over = own;
      const above = chain.filter((x) => x.rank < h.rank);
      const market = marketIn(h.text);
      // What stands under "Retail" is about retail alone.
      const mode = market ? "unknown" : headingMode(h.text);
      const head: Above = { rank: h.rank, mode, text: h.text };
      open.push({ rank: h.rank, mode, market, heading: h.text, lines: market ? [{ text: line.trim(), under: [] }] : [], above, in: [...above, ...(over ? [over] : []), head], loose: h.rank > 6 ? (now.loose ?? chain.slice(above.length).find((x) => x.mode === "never" || x.mode === "unknown")?.text ?? null) : null });
      nested = [];
      continue;
    }
    const indent = /^\s*/.exec(line)![0].replace(/\t/g, "    ").length;
    nested = nested.filter((x) => x.indent < indent);
    const l: Line = { text: line.trim(), under: nested.map((x) => x.line.text), in: [...now.in, ...nested.map((x) => x.line)], ...(gap ? { apart: true } : {}) };
    now.lines.push(l);
    gap = false;
    nested.push({ indent, line: l });
  }

  let whole = false;
  const blocks = open.flatMap((o, i): Block[] => {
    const next = open[i + 1];
    const over = [...o.above.map((x) => x.text), ...(o.heading === null ? [] : [o.heading])];
    const heading = over.length ? `${over.join(" > ")}${o.loose === null ? "" : ` (after "${o.loose}")`}` : null;
    // A "no" with nothing under it is about something else on the page.
    if (o.lines.length === (o.market ? 1 : 0) && !(next && next.rank > o.rank)) {
      if (o.mode === "wants" && !o.market) return [];
      if (o.mode === "reach") return [];
      whole = true;
      return [{ heading: over.slice(0, -1).join(" > ") || null, over: over.slice(0, -1), lines: [{ text: o.heading!, under: [] }], is: "doubt" }];
    }
    if (!o.lines.length) return [];
    const modes = [...o.above.map((x) => x.mode), o.mode];
    const read = o.lines.map((l) => ({ words: wordsIn(l.text), raw: l.text }));
    const each = read.map(({ words, raw }) => ({ raw, words, m: new Masked(words ?? raw, industries) }));
    const no = (x: (typeof each)[number]) => denies(x.m.text) || doubtfulSign(x.m.text);
    const has = (x: (typeof each)[number]) => x.m.items.some(isMarket);
    const is = (): Block["is"] => {
      if (modes.includes("unknown") || (o.loose !== null && each.some((x) => has(x) || no(x)))) return "doubt";
      if (modes.includes("never")) return each.some((x) => x.words === null || (has(x) && no(x)) || WANTS.test(x.raw)) ? "doubt" : "never";
      if (modes.includes("reach")) return each.some((x) => has(x) || (no(x) && !namesSomething(x.raw, industries))) ? "doubt" : "reach";
      // "US only" is a limit where no other line names a country: beside "Canada", nobody can tell.
      const alone = each.map((x) => (x.words === null ? null : withoutOnly(x.words, industries)));
      const others = (i: number) => each.flatMap((x, j) => (j === i ? [] : (alone[j] ?? x.m).items.map((y) => y.kind)));
      const clear = each.every((x) => x.words !== null) && alone.every((m, i) => !m || !m.items.some((y) => others(i).includes(y.kind)));
      return clear && isPlain(linesOf(o.lines, industries), industries) && sizesOf(each.flatMap((x, i) => (alone[i] ?? x.m).items)).length < 2 ? "plain" : "doubt";
    };
    const block: Block = { heading, over, lines: o.lines, is: is() };
    // So is one in a block that names no market: "We no longer sell to these."
    if (block.is === "doubt" && each.some(no) && !each.some(has)) whole = true;
    return [block];
  });
  return whole ? blocks.map((b) => ({ ...b, is: "doubt" as const })) : blocks;
}

/** The sizes a text names, each once. "Over 50 and under 500 employees" is one; one that ends before it starts is as good as two. */
export function sizesOf(items: readonly Item[]): SizeRange[] {
  const sizes = [...new Map(items.flatMap((i) => (i.size ? [i.size] : [])).map((s) => [`${s.min}-${s.max}`, s])).values()];
  const [least, most] = [sizes.find((s) => s.max === null)?.min, sizes.find((s) => s.min === null)?.max];
  if (sizes.length === 2 && typeof least === "number" && typeof most === "number" && least <= most) return [{ min: least, max: most }];
  return sizes.some((s) => s.min !== null && s.max !== null && s.min > s.max) ? [...sizes, ...sizes] : sizes;
}

/** What one block gives a profile. */
export interface Got {
  items: Item[];
  also: string[];
  settled: Settled[];
}
/** The clause as a play is told to leave it out. */
export const leaveOut = (said: string): string => (denies(said) ? (NO_TO.test(said) ? said : `Not a fit: ${said}`) : `exclude ${said}`);

/** The lines of a block as a rule keeps them, with the heading they are under. */
export const wordsOf = (b: Block, lines: readonly Line[] = b.lines): string[] => lines.map((l) => kept(bare(l.text))).filter(Boolean).map((x) => (b.heading && x !== b.heading ? `${b.heading}: ${x}` : x));
/** What gw reads in a block by itself: nothing in one that is in doubt. */
export function readBlock(b: Block, industries: readonly string[]): Got {
  const lines = b.lines.map((l) => kept(bare(l.text))).filter((x) => !EMPTY.test(x));
  if (b.is === "doubt") return { items: [], also: [], settled: [] };
  if (b.is === "reach") return { items: [], also: lines.map((x) => `${b.heading}: ${x}`), settled: [] };
  if (b.is === "never") {
    // "Retail, Canada" is a list of two.
    const also = lines.flatMap((x) => {
      const parts = x.split(/,(?!\d{3}(?!\d))/).map(squash);
      return parts.length > 1 && parts.every((p) => !ruledOut(`exclude ${p}`, industries).unsettled.length) ? parts : [x];
    }).map(leaveOut);
    return { items: [], also, settled: [] };
  }
  const items = b.lines.flatMap((l) => new Masked(wordsIn(l.text)!, industries).items);
  // No filter holds revenue, or an "only".
  return { items, also: b.lines.filter((l) => withoutOnly(wordsIn(l.text)!, industries) || new Masked(l.text, industries).items.some((i) => i.kind === "money")).map((l) => kept(bare(l.text))), settled: [] };
}

/** One profile from what its blocks gave. A block in doubt leaves the parts it may be about open. */
export function together(got: readonly Got[], doubt: readonly Block[], industries: readonly string[]): Stated & { settled: Settled[] } {
  const items = got.flatMap((g) => g.items);
  const sizes = sizesOf(items);
  const words = got.flatMap((g) => g.also);
  const settled = got.flatMap((g) => g.settled);
  const bars = barsIn(words, industries, settled);
  // "North America", and Canada under "Never": the rest of the region.
  const countries = [...new Set(items.filter((i) => i.kind === "countries").flatMap((i) => (i.list ? i.values.filter((c) => !bars.countries.includes(c)) : i.values)))];
  const named = [...new Set(items.filter((i) => i.kind === "industries").flatMap((i) => i.values))];
  const size = sizes.length === 1 ? sizes[0]! : null;
  const rule = { size, countries: countries.length ? countries : null, industries: named.length ? named : null };
  const unread: Stated["unread"] = {};
  if (sizes.length > 1) unread.size = "it states more than one size";
  const about = new Masked(doubt.flatMap((b) => b.lines.map((l) => bare(l.text))).join("\n"), industries).items;
  if (doubt.length) for (const p of PARTS) if (!rule[p] || about.some((i) => i.kind === p || (i.kind === "region" && p === "countries"))) unread[p] ??= "which of these lines are targets isn't settled";
  const also = [...new Set(words)];
  return { rule: { ...rule, also }, unread, doubt: doubt.map((b) => ({ heading: b.heading, lines: b.lines.map((l) => l.text), words: wordsOf(b) })), settled };
}

/** The template's own last label, left blank, says nothing. */
const BLANK = /\n?^- (?:Disqualifiers|Firmographics \(industry, headcount, geography, revenue\)):[ \t]*$(?![\s\S]*\S)/m;
/** The text without the template's blank labels, and what gw itself wrote after a rule's limits. */
export function statedIn(text: string): { text: string; also: string[] } {
  let rest = text;
  while (BLANK.test(rest)) rest = rest.replace(BLANK, "");
  const start = `${ALSO_PREFIX} ${LIMITS_WIN}:`;
  const at = rest.indexOf(start);
  if (at < 0) return { text: rest, also: [] };
  return { text: rest.slice(0, at), also: rest.slice(at + start.length).split(";").map(kept).filter(Boolean) };
}
/** Whether words gw kept in a rule can be read as they are: all but the ones that may be about its limits. */
const stands = (w: string, industries: readonly string[]) => !barsIn([w], industries).unsettled.length || (/^exclude /i.test(w) && !denies(w.slice(8)) && !new Masked(w, industries).items.some(isMarket));
/** Whether a text is, to the letter, what gw itself writes for the limits in it. */
function isOwn(text: string, industries: readonly string[]): boolean {
  const m = new Masked(text, industries);
  const items = m.in(m.text);
  const of = (kind: Kind) => [...new Set(items.filter((i) => i.kind === kind).flatMap((i) => i.values))];
  const [countries, named] = [of("countries"), of("industries")];
  const own = ruleSentence({ size: sizesOf(items)[0] ?? null, countries: countries.length ? countries : null, industries: named.length ? named : null, also: [] });
  return own.toLowerCase() === squash(text).toLowerCase();
}
/** The blocks to read, and the words that stand beside them whatever they say. */
export function parsedBlocks(text: string, industries: readonly string[]): { blocks: Block[]; also: string[] } {
  const s = statedIn(text);
  if (s.also.every((w) => stands(w, industries))) return { blocks: isOwn(s.text, industries) ? [{ heading: null, over: [], lines: [{ text: s.text.trim(), under: [] }], is: "plain" }] : blocksOf(s.text, industries), also: s.also };
  return { blocks: [{ heading: null, over: [], lines: [s.text.trim(), ...s.also].filter(Boolean).map((x) => ({ text: x, under: [] })), is: "doubt" }], also: [] };
}

/** The blocks as gw reads them alone: all that is wanted is one plain profile, or all of it is a question. */
export function blocksAlone(text: string, industries: readonly string[]): ReturnType<typeof parsedBlocks> {
  const { blocks, also } = parsedBlocks(text, industries);
  const wants = blocks.filter(wanted);
  const whole = wants.every((b) => b.is === "plain") && (wants.length < 2 || isPlain(linesOf(wants.flatMap((b) => b.lines), industries), industries));
  return { blocks: whole ? blocks : blocks.map((b) => (wanted(b) ? { ...b, is: "doubt" } : b)), also };
}

/** Read a stated profile. `industries` as in `barsIn`: only a whole match is one. */
export function parseStated(text: string, industries: readonly string[] = []): Stated {
  const { blocks, also } = blocksAlone(text, industries);
  const { settled: _, ...stated } = together([...blocks.map((b) => readBlock(b, industries)), { items: [], also, settled: [] }], blocks.filter((b) => b.is === "doubt"), industries);
  return stated;
}

/** Whether an exclusion of a size leaves nothing of a range. */
export const covers = (sizes: readonly SizeRange[], range: SizeRange): boolean => sizes.some((s) => overlaps(s, range) && (s.min ?? 0) <= (range.min ?? 0) && (s.max ?? Infinity) >= (range.max ?? Infinity));
