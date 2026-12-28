import { z } from "zod";
import {
  bare, barsIn, blocksAlone, type Block, covers, denies, doubtfulSign, type Got, isAboutBuyers, isBare, isFiller, isListHeading, isMarket, type Item, kept, leaveOut, type Line, Masked, namesSomething, NEGATION, ONLY, ONLY_EXAMPLES, type Part, PARTS, parsedBlocks, readBlock, sentencesIn, type Settled, sizesOf, type Stated, isOneGroup, labelOf, linesOf, NOUN, type Piece, plainPieces, shapeOf, together, tokens, wanted, wordsOf as keptWords,
} from "./icp-read.ts";
import { andList, countryKey, crmLabel, isCountry, type Labels, orList, parseSize, type SizeRange, sizeWords, valueKey } from "./icp-rule.ts";

/**
 * The onboarding agent's reading of the client's own words, checked (ORCHID-745). An agent understands what no word list
 * can ("DTC brands", "running ServiceTitan"), and can be wrong with confidence. So it only proposes, and only for the
 * blocks gw can't read by itself (icp-read.ts): what a quote targets, and what it rules out. gw refuses a proposal that
 * leaves a "no" unexplained anywhere in the block, and takes a limit only from a sentence it understands whole: "music,
 * entertainment and firms that run events" says nothing about who is out when Clay has no name for the last. Such a
 * sentence stays the person's question, quoted whole. A person sees every line of the client's whole, with its heading, what
 * was made of it and what was left out; a target whose line says more than gw can read is set apart, to check first.
 */

const Entry = z.object({
  /** Words of one line, copied exactly. */
  quote: z.string().min(1),
  means: z.enum(["target", "never", "note"]),
  countries: z.array(z.string()).default([]),
  industries: z.array(z.string()).default([]),
  /** "50-500", "200+": the numbers the quote gives. */
  size: z.string().nullish(),
  /** What it is about when the client's data has no name for it. */
  about: z.array(z.enum(PARTS)).default([]),
});
type Entry = z.infer<typeof Entry>;
/** What the onboarding agent writes as icp-reading.json. */
export const AgentReading = z.object({ clauses: z.array(Entry).max(300) });

/** One line of the client's, for a person to compare with what was made of it. */
export const ReadLine = z.object({
  heading: z.string().nullable(), line: z.string(), says: z.array(z.string()),
  /** gw reads its own lines alone, and only where they can't be read two ways. */
  by: z.enum(["agent", "gw"]).default("agent"),
  /** What to check before a yes: it targets something in a line that says more than gw can read. */
  check: z.string().nullable().default(null),
});
export type ReadLine = z.infer<typeof ReadLine>;

export interface AgentStated extends Stated {
  settled: Settled[];
  /** Every line that is settled, each whole. */
  lines: ReadLine[];
  /** Why some of it is still a question, for the agent to mend. */
  problems: string[];
}

interface Word {
  text: string;
  start: number;
  end: number;
}
const wordsOf = (text: string): Word[] => [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ text: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length }));

/** An entry where its quote stands. */
interface Placed {
  e: Entry;
  block: Block;
  line: Line;
  /** The quote, with the signs beside it: "200+", "Canada 👎". */
  from: number;
  to: number;
  quote: string;
  size: SizeRange | null;
  countries: string[];
  industries: string[];
}

const squash = (x: string) => x.replace(/\s+/g, " ").trim();
const short = (x: string) => (x.length > 120 ? `${x.slice(0, 120)}…` : x).replace(/\s+/g, " ");
/** Finds each quote in one line, after the one before it when it can. */
function place(blocks: readonly Block[], entries: readonly Entry[]): { placed: Placed[]; problems: string[] } {
  const lines = blocks.flatMap((block) => block.lines.map((line) => ({ block, line, words: wordsOf(line.text) })));
  const used = lines.map(() => new Set<number>());
  const problems: string[] = [];
  let last = [0, 0] as [number, number];
  const placed = entries.filter((e) => e.means !== "note").flatMap((e): Placed[] => {
    const wanted = wordsOf(e.quote).map((w) => w.text);
    const at = (from: [number, number]): [number, number] | null => {
      for (let l = from[0]; wanted.length && l < lines.length; l++) {
        const { words } = lines[l]!;
        for (let i = l === from[0] ? from[1] : 0; i + wanted.length <= words.length; i++) if (wanted.every((w, k) => words[i + k]!.text === w && !used[l]!.has(i + k))) return [l, i];
      }
      return null;
    };
    const found = at(last) ?? at([0, 0]);
    // The heading of what is ruled out anyway, quoted to account for its "no".
    const says = ` ${wanted.join(" ")} `;
    if (!found && wanted.length && e.means === "never" && !e.countries.length && !e.industries.length && !e.size && blocks.some((b) => b.is === "never" && b.over.some((h) => ` ${wordsOf(h).map((w) => w.text).join(" ")} `.includes(says)))) return [];
    if (!found) return problems.push(`"${short(e.quote)}" isn't in one line of the profile word for word, or is quoted twice`), [];
    const [l, i] = found;
    for (let k = 0; k < wanted.length; k++) used[l]!.add(i + k);
    last = [l, i + wanted.length];
    const { block, line, words } = lines[l]!;
    const [first, end] = [words[i]!, words[i + wanted.length - 1]!];
    const before = line.text.slice(words[i - 1]?.end ?? 0, first.start);
    const after = line.text.slice(end.end, words[i + wanted.length]?.start);
    const from = first.start - /(?:[<>≤≥=~]\s*|[^\s,;:.|*_#`()]*)$/.exec(before)![0].length;
    const to = end.end + /^[^\s,;:.|*_#`()]*/.exec(after)![0].length;
    return [{ e, block, line, from, to, quote: bare(line.text.slice(from, to)), size: e.size ? parseSize(e.size) : null, countries: [...new Set(e.countries.map(countryKey))], industries: [...new Set(e.industries.map(valueKey))] }];
  });
  return { placed, problems };
}

const same = (a: SizeRange, b: SizeRange) => (a.min ?? 0) === (b.min ?? 0) && a.max === b.max;
const digits = (text: string) => [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k\b)?/gi)].map((m) => Number(m[1]!.replaceAll(",", "")) * (m[2] ? 1000 : 1));
const kinds = (p: Placed) => Number(p.countries.length > 0) + Number(p.industries.length > 0) + Number(p.size !== null);
const valuesOf = (i: Item, p: Placed) => (i.kind === "size" ? p.size !== null && same(i.size!, p.size) : i.kind === "region" ? false : i.values.every((v) => (i.kind === "countries" ? p.countries : p.industries).includes(v)));

const OF_MONEY = /\b(?:revenues?|turnover|arr|sales|deals?|contracts?|budgets?|spend|orders?)\b/i;
/** Why one entry can't mean what the agent says it does. */
function refusal(p: Placed, industries: readonly string[]): string | null {
  const { e, quote } = p;
  const said = (raw: string) => (crmLabel(raw) ? `"${crmLabel(raw)}"` : "one of its values");
  const m = new Masked(quote, industries);
  const country = e.countries.find((x) => !isCountry(x));
  if (country !== undefined) return `${said(country)} is no country gw knows`;
  const industry = e.industries.find((x) => !industries.includes(valueKey(x)));
  if (industry !== undefined) return `no company in Clay has the industry ${said(industry)}`;
  if (e.size) {
    if (!p.size) return `${said(e.size)} isn't one size range`;
    const given = sizesOf(m.items);
    // Numbers of money are masked: no size is made of them, and none of "Revenue size: 50-500".
    if (given.length ? !given.some((s) => same(s, p.size!)) : digits(e.size).some((x) => !digits(m.text).includes(x))) return `it doesn't give the size ${said(e.size)}`;
    if (!given.length && [p.line.text.slice(0, p.from).split(/[,;.]/).at(-1)!, quote, p.block.over.at(-1) ?? ""].some((x) => OF_MONEY.test(x))) return `"${short(quote)}" isn't said to be employees`;
  }
  if (e.means === "never") return kinds(p) || namesSomething(quote, industries) ? null : "it says no without saying to what: give the countries, industries or size it is about";
  if (p.block.is === "never") return `it is under "${p.block.heading}"`;
  const above = [...p.block.over, ...p.line.under].find((x) => x !== p.line.text && (denies(new Masked(x, industries).text) || doubtfulSign(x)));
  if (above !== undefined) return `it is under "${short(bare(above))}"`;
  const named = m.items.filter((i) => i.kind === "countries").flatMap((i) => i.values);
  const more = named.length && !m.items.some((i) => i.kind === "region") ? p.countries.filter((c) => !named.includes(c)) : [];
  if (more.length) return `it doesn't name ${orList(more)}`;
  return kinds(p) || e.about.length ? null : "it names no size, country or industry to target";
}

/** "Retail | small", in a column that says how well it fits. */
const RATED_LOW = /[|:]\s*(?:small|low|weak|poor|minor|limited)\s*(?=[|,;]|$)/i;
/** The first "no", or word or sign of doubt, in a line that nothing in the reading explains. A target may hold only an "only". */
function unexplained(line: Line, its: readonly Placed[], industries: readonly string[]): string | null {
  let text = line.text;
  for (const p of [...its].sort((a, b) => b.from - a.from)) {
    const inside = p.e.means === "never" ? " " : text.slice(p.from, p.to).replace(ONLY, " ");
    // A sign beside what is ruled out belongs to it: "❌ Canada".
    const [from, to] = p.e.means === "never" ? [text.slice(0, p.from).replace(/[^\p{L}\p{N})(|,;]+$/u, "").length, p.to + /^[^\p{L}\p{N}()|,;]*/u.exec(text.slice(p.to))![0].length] : [p.from, p.to];
    text = `${text.slice(0, from)}${p.e.means === "never" ? " ; " : ""}${inside}${text.slice(to)}`;
  }
  const m = new Masked(bare(text), industries);
  if (!denies(m.text) && !doubtfulSign(m.text) && !(m.items.some(isMarket) && RATED_LOW.test(m.text))) return null;
  return NEGATION.exec(m.text)?.[0] ?? "a word or sign of doubt";
}

/** Whether words say more than which markets they name: "Commercial HVAC contractors" is more than Construction. */
const saysMore = (text: string, industries: readonly string[]) => tokens(new Masked(text, industries).text).some((w) => /[\p{L}\p{N}]/u.test(w) && !isFiller(w));
const quoted = (xs: readonly string[]) => [...new Set(xs)].map((x) => `"${x}"`).join(", ");
const headingOver = (b: Block, l: Line): string | null => [...(b.heading === null || b.heading === bare(l.text) ? [] : [b.heading]), ...l.under.map(bare)].join(" > ") || null;

/** The lines gw reads by itself, so that every line of the client's is on the page. */
export function linesAlone(blocks: readonly Block[], industries: readonly string[]): ReadLine[] {
  const says = { plain: "target", never: "never", reach: "kept in words only", doubt: "" };
  return blocks.filter((b) => b.is !== "doubt").flatMap((b) => b.lines.map((l): ReadLine => ({
    heading: headingOver(b, l), line: l.text, by: "gw", check: null,
    says: [b.is === "plain" && !new Masked(l.text, industries).items.some(isMarket) ? "no limit in it" : says[b.is]],
  })));
}

/** "Roofing contractors" is a name. A longer line, or one that adds words to a market, says something and is checked by itself. */
const NAME_WORDS = 3;
/** What the agent made of one line. */
interface Made {
  line: ReadLine;
  l: Line;
  /** What it targets, by name. */
  targets: string[];
  nevers: string[];
  missed: string[];
  /** It says more than gw can read. */
  more: boolean;
  /** It is one short name, all of which the agent took as a target: "Plumbers". */
  name: boolean;
}
const isBullet = (text: string) => /^\s*(?:[-•*–]|\d+[.)])\s/.test(text);
/**
 * Sets apart each target whose line, or heading, says more than gw can read, with the lines that belong to it: what is
 * nested under it, or runs on from it. "Canada" and, below it, "handed to a reseller" are one thing.
 */
function checked(b: Block, made: readonly Made[], industries: readonly string[]): ReadLine[] {
  const owns = new Map<Made, Made[]>(made.filter((x) => x.targets.length).map((x) => [x, [x]]));
  const head = made[0] && bare(made[0].l.text).replace(/\s*:$/, "") === b.over.at(-1) ? made[0] : undefined;
  const checkOf = new Map<Made, string>();
  for (const [i, x] of made.entries()) {
    if (x.targets.length || !x.more) continue;
    // A bullet with targets nested under it is named as their heading.
    if (made.some((y) => y.targets.length && y.l.under.includes(x.l.text))) continue;
    const before = made.slice(0, i).reverse();
    const next = made[i + 1];
    if (isAboutBuyers(x.l.text, industries) && !x.l.under.length) continue;
    const runsOn = !x.nevers.length && !isBullet(x.l.text);
    const to = before.find((y) => owns.has(y) && x.l.under.includes(y.l.text)) ?? (runsOn ? before.find((y) => owns.has(y)) ?? (next && owns.has(next) && !isBullet(next.l.text) ? next : undefined) : undefined) ?? (head && owns.has(head) ? head : undefined);
    if (to) owns.get(to)!.push(x);
  }
  const listed = !b.heading?.includes(" (after \"") && b.over.every((x) => x === b.lines[0]!.text || isListHeading(x, industries));
  const under = (x: Made) => (x.line.heading && !(listed && x.l.under.every((y) => isBare(y, industries))) ? x.line.heading : null);
  const because = (xs: readonly Made[], heading: string | null): string => {
    const targets = [...new Set(xs.flatMap((x) => x.targets))];
    const [nevers, missed] = [xs.flatMap((x) => x.nevers), xs.flatMap((x) => x.missed)];
    return `${andList(targets)} ${targets.length === 1 ? "is a target" : "are targets"} only because the agent read ${xs.length === 1 ? "this line" : "these lines"}${heading ? ` under "${heading}"` : ""} so: ${xs.map((x) => `"${kept(bare(x.l.text))}"${xs.length > 1 && x.name && x.more ? ` as ${andList(x.targets)}` : ""}`).join(" / ")}${nevers.length ? `. It took this for a "never": ${quoted(nevers)}` : ""}${missed.length ? `. It left out ${quoted(missed)}` : ""}.`;
  };
  // Bare names under one unread heading are one thing to check, each with what the agent made of it.
  const quiet = [...owns].filter(([x, own]) => (!x.more || x.name) && !x.nevers.length && own.length === 1 && under(x)).map(([x]) => x);
  for (const [x, own] of owns) {
    const why = quiet.includes(x) ? because(quiet.filter((y) => under(y) === under(x)), under(x)) : x.more || x.nevers.length || own.length > 1 ? because(own, under(x)) : null;
    if (why) for (const y of own) checkOf.set(y, why);
  }
  return made.map((x) => ({ ...x.line, check: checkOf.get(x) ?? null }));
}

/** Whether a quote lists something gw reads beside something no value of the reading explains: "dental clinics and construction firms", as Construction. Cut up to judge it, never to show it. */
function halfRead(p: Placed, industries: readonly string[]): boolean {
  const m = new Masked(p.quote, industries);
  const pieces = m.text.split(/[,;/&]|\b(?:and|or)\b/i);
  const read = m.items.flatMap((i) => i.values);
  const own = [...p.countries, ...p.industries].some((v) => !read.includes(v));
  return !own && pieces.some((x) => m.in(x).some(isMarket)) && pieces.some((x) => !m.in(x).length && saysMore(x, industries));
}
/** The kinds a quote is about: what it names itself, and what the agent worked out. */
const kindsIn = (p: Placed, m: Masked): string => [p.size || m.items.some((i) => i.kind === "size") ? "S" : "", p.countries.length || m.items.some((i) => i.kind === "countries" || i.kind === "region") ? "C" : "", p.industries.length || m.items.some((i) => i.kind === "industries") ? "I" : ""].join("");
const JOINS = "(?:and|or|both|either|plus|also|too|well|then)";
/** Any sign or word that may stand between two things: all but those inside a name. */
const SEVERAL = new RegExp(`[^\\s\\w.:'’-]|\\s-|-\\s|\\b${JOINS}\\b`);
/** A word that may say how things go together, in a name an agent vouches for. "Medical practices and clinics" is one list. */
const COMBINES = /\b(?:nor|any\w*|either|neither|both|one|ones|each|every\w*|all|some|alternative\w*|otherwise|else|which\w*|what\w*|whether|instead|plus|also|too|then|versus|vs|enough|option\w*|prefer\w*|ideally|maybe)\b/i;
const TIED = "(?:(?:based|located|headquartered) )?(?:in|with|of|from|across|between) (?:the )?";
/**
 * A quote as its kinds and its "companies", or null when it may be about two groups by itself. It is held to the client's
 * own words: a quote about two kinds is one phrase only where "in" or "with" ties them ("DTC brands in Canada"), and
 * "Retail, Canada" is two things. One that starts or ends with "and" is half of something.
 */
function phraseOf(p: Placed, m: Masked, industries: readonly string[]): string | null {
  const kinds = kindsIn(p, m);
  const shape = shapeOf(m).replace(/([A-Z])(?:(?:\s*[,/&]\s*|,?\s+(?:and|or)\s+)\1)+/g, "$1");
  if (new RegExp(`(?:^|:)\\W*${JOINS}\\b|\\b${JOINS}\\W*$`).test(shape)) return null;
  // So does a sign at its end, or a word that joins it to something: "Retail, any of".
  if (/(?:^|:)\s*[,;/|&+]|[,;/|&+]\s*$/.test(shape) || COMBINES.test(shape)) return null;
  // "Startups in Canada", given as Canada: nothing says what became of the startups.
  if (!kinds.includes("I") && saysMore(shape.replace(ONLY, " ").replace(/[A-Z]/g, " "), industries)) return null;
  const own = squash(shape.replace(ONLY, " ").replace(/^\((.*)\)$/, "$1"));
  // "DTC brands and SaaS startups", "law firms or accounting firms": what stands beside it in a sentence may be about the last alone.
  const several = SEVERAL.test(own) || [...own.matchAll(new RegExp(`\\b${NOUN}\\b`, "g"))].length > 1;
  // The word that ties it to what stands before it stays, also where the agent quoted it.
  const tie = new RegExp(`^${TIED}`).exec(own)?.[0] ?? "";
  if (kinds.length < 2) return `${tie}${several || new RegExp(`^${NOUN}\\b`).test(own) ? "companies " : ""}${kinds}${several || new RegExp(`.\\b${NOUN}$`).test(own) ? " companies" : ""}`;
  // What it names first, with the agent's word for the industry, and then only what is tied to it.
  const [, first, rest] = new RegExp(`^(.*?)((?: ${TIED}[A-Z]| \\([A-Z]\\))*)$`).exec(own.slice(tie.length))!;
  const letters = own.replace(/[^A-Z]/g, "");
  const unnamed = [...kinds].filter((k) => !letters.includes(k)).join("");
  if (SEVERAL.test(first!) || first!.includes(":") || /\.\s/.test(first!) || !["", "I"].includes(unnamed) || !/^(?:C?I?|S)$/.test(first!.replace(/[^A-Z]/g, "")) || new Set(letters).size < letters.length) return null;
  if (!/[A-Z]/.test(first!) && !unnamed && !new RegExp(`^${NOUN}$`).test(first!)) return null;
  const left = [...`${unnamed}${own}`.matchAll(new RegExp(`[A-Z]|\\b${NOUN}\\b`, "g"))].map((x) => (x[0].length > 1 ? "companies" : x[0]));
  return `${tie}${left.join("+")}`;
}
const PART = "(?:companies[ +])?[A-Z](?:[ +]companies)?(?:\\+[A-Z](?:\\+companies)?)*";
/** Quotes that one sentence ties to one group: "I companies in the C with S", "C I companies". No comma: that may start another group. */
const ONE_SENTENCE = new RegExp(`^${PART.replace("[A-Z]", "(?:C )?[A-Z]")}(?: ${NOUN})?(?:(?: ?\\((?:${TIED})?${PART}\\)| (?:(?:that|which|who) (?:are|have) )?(?:${TIED})${PART}))*(?: ${NOUN})?[ .,;]*$`);
/** What may stand before the first of them: it says whose they are, and nothing of how they go together. */
const LEADS = /^(?:|in|with|of|from|(?:we (?:sell to|target|serve|work with|focus on)|(?:our|the) (?:(?:ideal|target|best|typical) )?(?:customers?|clients?|market|icp|profile|customer profile) (?:is|are)|target|targeting|companies)(?: the| in| in the| with)?)$/;
/** Words about how the limits are met, and not about a company: "no need to match both". */
const OF_CONDITIONS = /\b(?:need\w*|match\w*|meet\w*|fulfil\w*|satisf\w*|requir\w*|necessar\w*|mandatory|must|qualif\w*|criteri\w*|condition\w*|limit\w*|filter\w*|boxe?s?|tick\w*|single|same|time|once|together|combin\w*|two|three|half)\b/i;
/** Whether a sentence beside the targets is read as something else: whom to reach there, or companies the client's own words rule out. Any other may say how the limits go together. */
const isApart = (text: string, own: readonly Placed[], industries: readonly string[]): boolean =>
  isAboutBuyers(text, industries) ||
  (own.length > 0 && !COMBINES.test(text) && !OF_CONDITIONS.test(text) && own.every((p) => p.e.means === "never" && (kinds(p) > 0 || p.e.about.length > 0) && namesSomething(p.quote, industries) && (denies(p.quote) || new Masked(p.quote, industries).items.some(isMarket))));
/**
 * Whether all that the client is taken to want is shown to be one group, by the same rule as for what gw reads by itself
 * (`isOneGroup`). The agent vouches for what a quote names, and for no more: how the quotes go together is read from the
 * client's own words around them. No two quotes share a kind, and one phrase ties them, or each stands under its own
 * label. A US state in it is a question too: a filter for its country is wider than what was said.
 */
function isOneProfile(text: string, blocks: readonly Block[], placed: readonly Placed[], industries: readonly string[]): boolean {
  const wants = blocks.filter(wanted);
  if (wants.every((b) => b.is === "plain")) return blocksAlone(text, industries).blocks.every((b) => b.is !== "doubt");
  const targets = placed.filter((p) => p.e.means === "target");
  const heads = new Set(targets.flatMap((p) => p.line.in ?? []));
  const pieces: Piece[] = [];
  /** What stands before the first quote of each sentence. */
  const leads: string[] = [];
  let [quotedKinds, plainKinds] = ["", ""];
  /** Something else was said since the last target; and anywhere beside them. */
  let [between, other] = [false, false];
  for (const b of wants) for (const line of b.lines) {
    if (b.is === "plain") {
      const own = plainPieces(linesOf([line], industries), industries) ?? [];
      if (own.length && between && pieces.length) return false;
      plainKinds += own.map((x) => x.said.replace(/[^A-Z]/g, "")).join("");
      pieces.push(...own);
      continue;
    }
    for (const [from, to] of sentencesIn(line.text)) {
      const own = placed.filter((p) => p.line === line && p.from < to && p.to > from).sort((x, y) => x.from - y.from);
      let left = line.text.slice(from, to);
      for (const [k, p] of [...own.entries()].reverse()) left = `${left.slice(0, Math.max(0, p.from - from))}${p.e.means === "never" ? " " : `\u0001${k}\u0001`}${left.slice(Math.max(0, p.to - from))}`;
      left = bare(left);
      if (/^\s*\|.*\|\s*$/.test(line.text)) left = left.replace(/^\s*\|\s*|\s*\|\s*$/g, "").replace(/^([^|\u0001]*)\|/, "$1:").replaceAll("|", ",");
      const wantedHere = own.filter((p) => p.e.means === "target");
      const quotes = wantedHere.map((p) => new Masked(p.quote, industries));
      if ([new Masked(left, industries), ...quotes].some((m) => m.items.some((i) => i.state))) return false;
      if (!wantedHere.length) {
        if (!bare(line.text.slice(from, to)) || heads.has(line)) continue;
        if (/[\p{L}\p{N}]/u.test(left)) between = true;
        if (!isApart(line.text.slice(from, to), own, industries) || (own.length > 0 && /[\p{L}\p{N}]/u.test(left))) other = true;
        continue;
      }
      if (between && pieces.length) return false;
      between = false;
      const phrases = wantedHere.map((p, i) => phraseOf(p, quotes[i]!, industries));
      if (phrases.includes(null)) return false;
      quotedKinds += wantedHere.map((p, i) => kindsIn(p, quotes[i]!)).join("");
      // In brackets after a list of several, a size or a place may be about the last alone.
      if ([...left.matchAll(/\u0001(\d+)\u0001\s*\([^)]*\u0001/g)].some(([, k]) => own[Number(k)]!.countries.length > 1 || own[Number(k)]!.industries.length > 1)) return false;
      const [, label, lead, rest] = /^(?:([^\u0001]*):)?([^\u0001]*)([\s\S]*)$/.exec(left.toLowerCase())!;
      const said = squash(`${new RegExp(`\\b${NOUN}\\b`).test(lead!) ? "companies " : ""}${rest!}`.replace(/\u0001(\d+)\u0001/g, (_, k: string) => phrases[wantedHere.indexOf(own[Number(k)]!)]!));
      // "Industry: Logistics", quoted whole.
      const over = label ?? (lead ? undefined : labelOf(wantedHere[0]!.quote));
      // Words before the first of them may say how they go together: "a fit is any of".
      if (!LEADS.test(squash(lead!))) other = true;
      if (!ONE_SENTENCE.test(said) || saysMore(lead!, industries) || /[^\s\w.'’-]|\b(?:both|either)\b/.test(lead!)) return false;
      pieces.push({ said, in: [...(line.in ?? []), ...(over === undefined ? [] : [{ text: over }])] });
      leads.push(squash(lead!));
    }
  }
  if ([...quotedKinds].some((k, i) => quotedKinds.indexOf(k) < i || plainKinds.includes(k))) return false;
  // Two sentences may be about two groups: "Our primary segment is …", "Our core segment is …".
  return isOneGroup(pieces, other) && (pieces.length < 2 || leads.every((x) => /^(?:in|with|of|from)?(?: the)?$/.test(x)));
}
interface Sentence {
  line: Line;
  from: number;
  to: number;
  text: string;
}
/**
 * The sentences of a block that are read together or not at all: one that runs over several lines, and the bullets of
 * one list, unless each says what it is about ("Size: 50-500").
 */
function togetherIn(b: Block): Sentence[][] {
  const units: Sentence[][] = [];
  const lists = new Map<string, Sentence[]>();
  const isRow = (text: string) => /^\s*\|/.test(text);
  for (const [i, line] of b.lines.entries()) {
    const own = sentencesIn(line.text).map(([from, to]): Sentence => ({ line, from, to, text: line.text.slice(from, to).trim() }));
    const before = b.lines[i - 1];
    const labelled = /^[^:]{1,40}:/.test(bare(line.text));
    const list = isBullet(line.text) && !labelled ? line.under.join("\n") : null;
    const runsOn = before && !line.apart && !isBullet(line.text) && !isRow(line.text) && !isRow(before.text) && !labelled && !/[.!?:]["”')\]]*\s*$/.test(before.text);
    const unit = list !== null ? lists.get(list) : runsOn ? units.at(-1) : undefined;
    for (const [k, x] of own.entries()) {
      if (k || !unit) units.push([x]);
      else unit.push(x);
      if (!k && list !== null && !unit) lists.set(list, units.at(-1)!);
    }
  }
  return units;
}

/** What a block's sentences leave open: the ones a target was taken from that nobody understands whole, and the ones nothing was taken from. */
interface Open {
  unread: Array<{ sentence: Sentence; its: Placed[] }>;
  loose: Sentence[];
}
function openIn(b: Block, its: readonly Placed[], industries: readonly string[], one: boolean): Open {
  const open: Open = { unread: [], loose: [] };
  const own = (text: string) => b.lines.some((l) => bare(l.text) === bare(text) && its.some((p) => p.line === l));
  /** A heading is the start of what stands under it: "Strong fits", then "Music". */
  const headed = (l: Line) => {
    const over = [...b.over.slice(-1), ...l.under].filter((x) => bare(x) !== bare(l.text) && !own(x)).map(bare);
    return over.some((x) => saysMore(x, industries)) || b.over.some((x) => ONLY_EXAMPLES.test(x));
  };
  for (const unit of togetherIn(b)) {
    const read = unit.map((sentence) => {
      const own = its.filter((p) => p.line === sentence.line && p.from < sentence.to && p.to > sentence.from).sort((x, y) => x.from - y.from);
      let left = sentence.line.text.slice(sentence.from, sentence.to);
      for (const p of [...own].reverse()) left = `${left.slice(0, Math.max(0, p.from - sentence.from))} ; ${left.slice(Math.max(0, p.to - sentence.from))}`;
      const targets = own.filter((p) => p.e.means === "target");
      // Whatever a "no" says is out is settled by it, and whom to reach there is no market.
      const loose = new Masked(left, industries).items.filter((i) => !its.some((p) => p.e.means === "never" && valuesOf(i, p)));
      const said = !own.some((p) => p.e.means === "never") || targets.length > 0 || loose.some(isMarket);
      const more = !(isAboutBuyers(sentence.text, industries) && !sentence.line.under.length) && said && (saysMore(left, industries) || loose.length > 0);
      return { sentence, own, targets, more, vague: targets.some((p) => !kinds(p) || ONLY_EXAMPLES.test(p.quote) || halfRead(p, industries) || headed(p.line)) };
    });
    const wants = read.some((x) => x.targets.length);
    if (wants && (!one || read.some((x) => x.more || x.vague))) open.unread.push(...read.filter((x) => x.targets.length || x.more).map((x) => ({ sentence: x.sentence, its: x.targets })));
    else if (!wants) open.loose.push(...read.filter((x) => x.more).map((x) => x.sentence));
  }
  return open;
}
const rulesSomethingOut = (x: Settled): boolean => x.vague || x.countries.length + x.industries.length + x.sizes.length + Object.keys(x.only).length > 0;
/** The sentences as a block of their own, for the one question about them. */
const asked = (b: Block, sentences: readonly Sentence[]): Block => ({ ...b, is: "doubt", lines: sentences.map((x) => ({ text: x.text, under: x.line.under })) });

/** One block as the agent reads it: what it gives, and each line with what was made of it; or why it stays a question. */
function readWith(b: Block, its: readonly Placed[], industries: readonly string[], labels: Labels, one: boolean): { got: Got; lines: ReadLine[]; open: Open } | { problems: string[] } {
  const problems = its.flatMap((p) => {
    const why = refusal(p, industries);
    return why ? [`"${short(p.quote)}" (${p.e.means}): ${why}`] : [];
  });
  for (const l of b.lines) {
    const word = b.is === "never" ? null : unexplained(l, its.filter((p) => p.line === l), industries);
    if (word) problems.push(`"${short(bare(l.text))}": it has "${word}" in it, and the reading doesn't say what that is about`);
  }
  if (problems.length) return { problems };

  const got: Got = { items: [], also: [], settled: [] };
  const open: Open = b.is === "never" ? { unread: [], loose: [] } : openIn(b, its, industries, one);
  const taken = its.filter((p) => !open.unread.some((x) => x.its.includes(p)));
  const names = (keys: readonly string[]) => keys.map((k) => labels[k] ?? k);
  const read = b.is === "never" ? b.lines.filter((l) => its.some((p) => p.line === l)) : b.lines;
  const made = read.map((l): Made => {
    const own = taken.filter((p) => p.line === l).sort((x, y) => x.from - y.from);
    const ask = open.unread.filter((x) => x.sentence.line === l).map((x) => x.sentence);
    const says: string[] = [];
    const targets: string[] = [];
    const nevers: Array<{ p: Placed; words: string; whole: boolean; pointed: boolean }> = [];
    const wordy: string[] = [];
    const only: Settled["only"] = {};
    for (const p of own) {
      const values = [...(p.size ? [sizeWords(p.size)] : []), ...names(p.countries), ...names(p.industries)];
      const m = new Masked(p.quote, industries);
      if (p.e.means === "target") {
        says.push(`target: ${andList(values)}, from "${p.quote}"`);
        targets.push(...values);
        if (p.size) got.items.push({ kind: "size", raw: p.quote, size: p.size, values: [] });
        if (p.countries.length) got.items.push({ kind: "countries", raw: p.quote, values: p.countries });
        if (p.industries.length) got.items.push({ kind: "industries", raw: p.quote, values: p.industries });
        if (p.quote.search(ONLY) >= 0) {
          if (p.size) only.size = true;
          if (p.countries.length) only.countries = [...(only.countries ?? []), ...p.countries];
          if (p.industries.length) only.industries = [...(only.industries ?? []), ...p.industries];
          says.push(`never: any other ${orList([...(p.size ? ["size"] : []), ...(p.countries.length ? ["country"] : []), ...(p.industries.length ? ["industry"] : [])])}`);
        }
        if (saysMore(p.quote.replace(ONLY, " "), industries)) wordy.push(p.quote);
        continue;
      }
      // Values rule out by themselves only when they are all the words name: "freight brokers under 20 people" says nothing against small companies.
      const pointed = !namesSomething(p.quote, industries);
      const whole = pointed || (kinds(p) === 1 && !p.e.about.length && m.items.filter(isMarket).every((i) => valuesOf(i, p)));
      nevers.push({ p, whole, pointed, words: pointed ? `exclude ${andList(values)}` : b.is === "never" || denies(p.quote) ? leaveOut(kept(p.quote)) : `Not a fit: ${kept(p.quote)}` });
      says.push(whole ? `never: ${andList(values)}, from "${p.quote}"` : `never, in words only, because no filter checks it: "${p.quote}"`);
    }
    // Whatever nobody used is named, a market first. A sentence that is asked about is in the question, whole.
    const blank = (text: string, x: { from: number; to: number }, by: string) => `${text.slice(0, x.from)}${by.padEnd(x.to - x.from)}${text.slice(x.to)}`;
    const rest = ask.reduce((text, x) => blank(text, x, ""), l.text);
    const left = own.reduce((text, p) => blank(text, p, ask.some((x) => p.from < x.to && p.to > x.from) ? "" : ";"), rest);
    const missed = [...new Set([...own.filter((p) => p.e.means === "target").map((p) => p.quote), left].flatMap((x) => new Masked(x, industries).items.filter(isMarket)).filter((i) => !its.some((p) => valuesOf(i, p))).map((i) => i.raw))];
    if (missed.length) says.push(`left out: ${quoted(missed)}, no target and not ruled out`);
    const more = (x: string) => saysMore(x, industries) || new Masked(x, industries).items.length > 0;
    // Each sentence whole: a piece of one, cut out of a list, means something else.
    const loose = sentencesIn(l.text).filter(([from, to]) => more(left.slice(from, to))).map(([from, to]) => kept(bare(l.text.slice(from, to))));
    const [words] = keptWords(b, [{ ...l, text: rest }]);
    // A line that says more than what was taken from it is kept whole: a piece of it could mean something else.
    const whole = (loose.length + wordy.length > 0 || Object.keys(only).length > 0) && words !== undefined;
    if (loose.length) says.push(own.length || ask.length ? `in words only: ${quoted(loose)}` : "left out, and kept in words only");
    if (ask.length) says.push(`asked about, because not all of it can be read: ${quoted(ask.map((x) => bare(x.text)))}`);
    if (whole) {
      const inIt = nevers.filter((n) => !n.pointed && (b.is === "never" || denies(n.p.quote)));
      const line = b.is === "never" ? leaveOut(kept(bare(l.text))) : words;
      got.also.push(line);
      const given = inIt.filter((n) => n.whole).map((n) => n.p);
      if (inIt.length || !missed.length) got.settled.push({ words: line, countries: given.flatMap((p) => p.countries), industries: given.flatMap((p) => p.industries), sizes: given.flatMap((p) => p.size ?? []), vague: missed.length > 0 || inIt.some((n) => !n.whole), only });
      nevers.splice(0, nevers.length, ...nevers.filter((n) => !inIt.includes(n)));
    }
    for (const { p, words: said, whole: all } of nevers) {
      got.also.push(said);
      got.settled.push({ words: said, countries: all ? p.countries : [], industries: all ? p.industries : [], sizes: all && p.size ? [p.size] : [], vague: !all, only: {} });
    }
    const seen = new Masked(l.text, industries).items;
    return {
      l, targets: [...new Set(targets)], nevers: own.filter((p) => p.e.means === "never").map((p) => p.quote), missed,
      // A name the agent worked out itself is no word of the client's.
      more: !isBare(l.text, industries) || own.some((p) => p.e.means === "target" && [...p.countries, ...p.industries].some((v) => !seen.some((i) => i.values.includes(v)))),
      name: own.length === 1 && own[0]!.e.means === "target" && kept(own[0]!.quote) === kept(bare(l.text)) && !seen.length && tokens(bare(l.text)).length <= NAME_WORDS && !denies(l.text),
      line: { heading: headingOver(b, l), line: l.text, says: says.length ? says : ["no limit in it"], by: "agent", check: null },
    };
  });
  // Under "Never", what the agent said nothing of is kept as gw reads it.
  if (b.is === "never") got.also.push(...readBlock({ ...b, lines: b.lines.filter((l) => !read.includes(l)) }, industries).also);
  // A line that is all question is under the question, and nowhere else.
  const asks = (x: Made) => !x.targets.length && !x.nevers.length && open.unread.some((y) => y.sentence.line === x.l) && x.line.says.length === 1;
  const shown = b.is === "never" ? made.map((x) => x.line) : checked(b, made.filter((x) => !asks(x)), industries);
  return { got, open, lines: b.is === "never" ? b.lines.flatMap((l) => shown[read.indexOf(l)] ?? linesAlone([{ ...b, lines: [l] }], industries)) : shown };
}

/**
 * The client's words as gw and the agent read them together. gw reads the plain blocks by itself and rules out what is
 * under a "no"; a block in doubt is what the agent proposes, or stays a question. Null when a quote isn't in the words.
 */
export function readTogether(text: string, entries: readonly Entry[], industries: readonly string[], labels: Labels = {}): AgentStated | null {
  const { blocks, also } = parsedBlocks(text, industries);
  const { placed, problems } = place(blocks, entries);
  if (problems.length) return null;
  const none: Open = { unread: [], loose: [] };
  /** `one`: what is wanted is one group. If not, no limit comes of any of it, and what is ruled out still is. */
  const readAs = (one: boolean) => blocks.map((b): { b: Block; got: Got | null; lines: ReadLine[]; open: Open; problems: string[] } => {
    const its = placed.filter((p) => p.block === b);
    const alone = (wrong: string[] = []) => ({ b, got: b.is === "doubt" ? null : readBlock(b, industries), lines: linesAlone([b], industries), open: none, problems: wrong });
    if (b.is === "doubt" || (b.is === "never" && its.length)) {
      const r = readWith(b, its, industries, labels, one);
      return "problems" in r ? alone(r.problems) : { b, ...r, problems: [] };
    }
    // gw is sure of a plain target; an agent that rules it out may know why.
    const against = its.filter((p) => p.e.means === "never");
    return against.length ? { ...alone(against.map((p) => `"${short(p.quote)}" (never): gw reads a plain target there`)), got: null } : { ...alone(), ...(one || b.is === "never" ? {} : b.is === "plain" ? { got: null, lines: [] } : {}) };
  });
  const first = readAs(isOneProfile(text, blocks, placed, industries));
  const read = first.some((r) => !r.got && wanted(r.b)) ? readAs(false) : first;

  // Nothing both wanted and ruled out, and one size: where the words say two things, a person says which.
  const good = read.flatMap((r) => r.got ?? []);
  const asks = read.flatMap((r) => (r.got ? r.open.unread.flatMap((x) => x.its) : []));
  const items = [...good.flatMap((g) => g.items), ...asks.flatMap((p): Item[] => [...(p.size ? [{ kind: "size" as const, raw: p.quote, size: p.size, values: [] }] : []), { kind: "countries", raw: p.quote, values: [...p.countries, ...p.industries] }])];
  const bars = barsIn([...good.flatMap((g) => g.also), ...also], industries, good.flatMap((g) => g.settled));
  const sizes = sizesOf(items);
  const clash = [...new Set(items.filter((i) => !i.list).flatMap((i) => i.values))].filter((v) => bars.countries.includes(v) || bars.industries.includes(v));
  const torn = [
    ...(clash.length ? [`the reading both targets and rules out ${orList(clash)}`] : []),
    ...(sizes.length > 1 ? ["the reading targets more than one size"] : []),
    ...(sizes.length === 1 && covers(bars.sizes, sizes[0]!) ? [`the reading both targets and rules out ${sizeWords(sizes[0]!)}`] : []),
  ];
  // A "no" may point at another block, so where every block is in doubt they are settled together or not at all.
  const all = torn.length > 0 || (read.some((r) => !r.got) && blocks.every((b) => b.is === "doubt"));
  const kept = all ? [] : read.filter((r) => r.got);
  // No limit came of any of it: then the client's lines are one question, whole, and never a profile without limits.
  const nothing = !all && !kept.some((r) => r.got!.items.length) && kept.length === read.length;
  const back = (r: (typeof read)[number]) => nothing && r.open.loose.length + r.open.unread.length > 0 && !r.got!.settled.some((x) => rulesSomethingOut(x));
  const settledBy = kept.filter((r) => !back(r));
  const partly = settledBy.flatMap((r) => ((xs) => (xs.length ? [asked(r.b, xs)] : []))([...r.open.unread.map((x) => x.sentence), ...(nothing ? r.open.loose : [])]));
  const doubt = [...(all ? blocks : read.filter((r) => !r.got || back(r)).map((r) => r.b)), ...partly];
  const stated = together([...settledBy.map((r) => r.got!), { items: [], also, settled: [] }], doubt, industries);
  // What such a sentence wants has no name here, so a limit another line gives would leave it out.
  for (const p of settledBy.flatMap((r) => r.open.unread.flatMap((x) => x.its))) {
    const has = { size: p.size !== null && stated.rule.size !== null && same(p.size, stated.rule.size), countries: p.countries.every((x) => stated.rule.countries?.includes(x)), industries: p.industries.every((x) => stated.rule.industries?.includes(x)) };
    const wants = { size: p.size !== null, countries: p.countries.length > 0, industries: p.industries.length > 0 };
    for (const part of PARTS) if (wants[part] ? !has[part] : !kinds(p) && p.e.about.includes(part)) {
      stated.rule[part] = null;
      stated.unread[part] = "not all of the sentence about it can be read";
    }
  }
  return { ...stated, lines: settledBy.flatMap((r) => r.lines), problems: [...read.flatMap((r) => r.problems), ...torn] };
}

/** What stops a reading from being used at all, for the agent to mend. */
export const quoteProblems = (text: string, entries: readonly Entry[], industries: readonly string[]): string[] => place(parsedBlocks(text, industries).blocks, entries).problems;
