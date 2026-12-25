import { z } from "zod";
import { barsIn, covers, isFiller, isHeading, isKnownWord, isMarket, kept, Masked, NEGATION, onlyInside, plainly, readStated, rulesOut, type Settled, type Stated } from "./icp-read.ts";
import { countryKey, crmLabel, isCountry, type Labels, orList, parseSize, type Rule, type SizeRange, sizeWords, valueKey } from "./icp-rule.ts";

/**
 * The onboarding agent's reading of the client's own words, checked (ORCHID-745). An agent understands what no word list
 * can ("DTC brands", "running ServiceTitan"), and can be wrong with confidence. So it only proposes: for each clause,
 * quoted exactly, what it targets or rules out. gw refuses what the words can't mean, icp-read.ts reads the same words on
 * its own, and where only the agent understood a clause a person is asked. Nothing gw is sure is ruled out can be read away.
 */

const PARTS = ["size", "countries", "industries"] as const;
type Part = (typeof PARTS)[number];

const Entry = z.object({
  /** The clause, copied exactly. */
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
export const AgentReading = z.object({ clauses: z.array(Entry).min(1).max(300) });

/** One clause as read, for a person to look at. Values are the keys a rule uses. */
export const ClauseSchema = z.object({
  quote: z.string(),
  means: z.enum(["target", "never", "note"]),
  countries: z.array(z.string()),
  industries: z.array(z.string()),
  size: z.object({ min: z.number().nullable(), max: z.number().nullable() }).nullable(),
  about: z.array(z.enum(PARTS)),
  /**
   * `sure`: gw reads the same from the words alone. `asked`: only the agent understood it. `nameless`: the client's data has
   * no name for what it targets. `refused`: the words can't mean what the agent says, or gw reads them another way.
   */
  is: z.enum(["sure", "asked", "nameless", "refused"]),
  /** Why it is refused, in plain words. */
  why: z.string().nullable(),
});
export type Clause = z.infer<typeof ClauseSchema>;

export interface AgentStated extends Stated {
  clauses: Clause[];
  settled: Settled[];
  /** The clauses nobody can act on until a person says what they mean. */
  unclear: string[];
}

interface Word {
  text: string;
  start: number;
  end: number;
}
const wordsOf = (text: string): Word[] => [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
type Span = [from: number, to: number];
const overlap = (a: Span, b: Span) => a[0] < b[1] && b[0] < a[1];

function find(all: readonly string[], wanted: readonly string[], from = 0): number {
  if (!wanted.length) return -1;
  for (let i = from; i + wanted.length <= all.length; i++) if (wanted.every((w, k) => all[i + k] === w)) return i;
  return -1;
}

/** Where each quote is in the text, in order. Every word has to be in one, but for headings gw knows and words that say nothing. */
function quotesIn(text: string, entries: readonly Entry[], industries: readonly string[]): { spans: Span[]; quotes: string[]; problems: string[] } {
  const words = wordsOf(text);
  const all = words.map((w) => w.text);
  const spans: Span[] = [];
  const problems: string[] = [];
  let from = 0;
  for (const { quote } of entries) {
    const wanted = wordsOf(quote).map((w) => w.text);
    const at = find(all, wanted, from);
    if (at < 0) {
      problems.push(find(all, wanted) < 0 ? `"${short(quote)}" isn't in the profile word for word` : `"${short(quote)}" is out of order, or quoted twice`);
      continue;
    }
    spans.push([at, (from = at + wanted.length)]);
  }
  if (problems.length) return { spans, quotes: [], problems };
  // From the text itself, with the signs that belong to its first and last word: "<50", "200+", "non-".
  const quotes = spans.map(([a, b]) => {
    const before = text.slice(a ? words[a - 1]!.end : 0, words[a]!.start);
    const after = text.slice(words[b - 1]!.end, words[b]?.start);
    const lead = /(?:[<>≤≥=~]\s*|[^\s,;:.|*_#`]*)$/.exec(before)![0];
    return `${lead}${text.slice(words[a]!.start, words[b - 1]!.end)}${/^[^\s,;:.|*_#`]*/.exec(after)![0]}`.replace(/[*_`]{1,2}/g, "").replace(/\s+/g, " ").trim();
  });
  // What no quote covers, line by line.
  const covered = (i: number) => spans.some(([a, b]) => i >= a && i < b);
  for (let i = 0; i < words.length; i++) {
    if (covered(i)) continue;
    let to = i;
    while (to + 1 < words.length && !covered(to + 1) && !text.slice(words[to]!.end, words[to + 1]!.start).includes("\n")) to++;
    const run = text.slice(words[i]!.start, words[to]!.end);
    const startsLine = i === 0 || text.slice(words[i - 1]!.end, words[i]!.start).includes("\n");
    const after = text.slice(words[to]!.end, words[to + 1]?.start);
    const heads = (startsLine && (to + 1 === words.length || after.includes("\n"))) || /^[*_\s]*:/.test(after);
    if (!isFiller(run) && !(heads && isHeading(run, industries))) problems.push(`no quote covers "${short(run)}"`);
    i = to;
  }
  return { spans, quotes, problems };
}
const short = (x: string) => (x.length > 120 ? `${x.slice(0, 120)}…` : x).replace(/\s+/g, " ");

const same = (a: SizeRange, b: SizeRange) => (a.min ?? 0) === (b.min ?? 0) && a.max === b.max;
const digits = (text: string) => [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k\b)?/gi)].map((m) => Number(m[1]!.replaceAll(",", "")) * (m[2] ? 1000 : 1));
/** A word that turns the market right after it round, and that no list of ways to say no holds. */
const TURNED = /\b(?:non|ex|anti|outside(?: of)?|beyond)[\s.-]*[\uE000-\uF8FF]/i;
/** Whether a clause gw kept says no. A size's own words ("no more than 500") don't. */
const saysNo = (words: string, industries: readonly string[]) => NEGATION.test(new Masked(plainly(words), industries).text) || (rulesOut(words) && !NEGATION.test(words)) || TURNED.test(new Masked(words, industries).text);

/** A clause on the way to being read: what the agent said, and what gw finds in the same words. */
interface Draft extends Clause {
  span: Span;
  /** "Not a fit", with nothing of its own: gw reads what it stands over or beside. */
  heading: boolean;
  /** What the words themselves name. */
  names: { countries: string[]; industries: string[]; sizes: SizeRange[]; region: boolean };
  /** The clauses gw kept in words that these words are in. */
  kept: string[];
}

/** The words gw kept, each with where it is in the text. A clause gw put together from several places is found by its rarer words. */
function placesOf(also: readonly string[], text: string): Array<{ words: string; spans: Span[] }> {
  const all = wordsOf(text).map((w) => w.text.toLowerCase());
  return also.map((words) => {
    const bare = words.replace(/^exclude\s+/i, "");
    for (const x of [words, bare, words.replace(/^[^:]{1,60}:\s*/, ""), bare.replace(/^[^:]{1,60}:\s*/, "")]) {
      const wanted = wordsOf(x).map((w) => w.text.toLowerCase());
      const spans: Span[] = [];
      for (let at = find(all, wanted); at >= 0; at = find(all, wanted, at + 1)) spans.push([at, at + wanted.length]);
      if (spans.length) return { words, spans };
    }
    const own = wordsOf(words).map((w) => w.text.toLowerCase());
    const rare = own.filter((w) => !isKnownWord(w));
    return { words, spans: all.flatMap((w, i): Span[] => ((rare.length ? rare : own).includes(w) ? [[i, i + 1]] : [])) };
  });
}

/** What was agreed can't be read any more, or why not: whole-text problems, for the agent to mend. */
export const quoteProblems = (text: string, entries: readonly Entry[], industries: readonly string[]): string[] => quotesIn(text, entries, industries).problems;

/**
 * The client's words as the agent and gw read them together, or null when the quotes don't add up to the text. gw's own
 * reading stays the base: its targets, its exclusions and every word it kept. The agent adds what gw couldn't tell.
 */
export function readTogether(text: string, entries: readonly Entry[], industries: readonly string[]): AgentStated | null {
  const { spans, quotes, problems } = quotesIn(text, entries, industries);
  if (problems.length) return null;
  const own = readStated(text, industries);
  const turned = placesOf(own.beside, text).flatMap((p) => p.spans);
  const places = placesOf(own.rule.also, text);
  const sure = barsIn(own.rule.also, industries);
  const isOpen = (words: string) => barsIn([words], industries).unsettled.length > 0;

  const drafts = entries.map((e, i): Draft => {
    const quote = quotes[i]!;
    const m = new Masked(plainly(quote), industries);
    const of = (k: "countries" | "industries") => [...new Set(m.items.filter((x) => x.kind === k).flatMap((x) => x.values))];
    const sizes = m.items.flatMap((x) => (x.kind === "size" ? [x.size!] : []));
    const [least, most] = [sizes.find((x) => x.max === null)?.min, sizes.find((x) => x.min === null)?.max];
    const draft: Draft = {
      quote, means: e.means, countries: [...new Set(e.countries.map(countryKey))], industries: [...new Set(e.industries.map(valueKey))], size: null, about: [...new Set(e.about)],
      is: "asked", why: null, span: spans[i]!, heading: saysNo(quote, industries) && isHeading(quote, industries) && !e.countries.length && !e.industries.length && !e.size,
      names: { countries: of("countries"), industries: of("industries"), sizes: sizes.length === 2 && typeof least === "number" && typeof most === "number" && least <= most ? [{ min: least, max: most }] : sizes, region: m.items.some((x) => x.kind === "region") },
      kept: places.filter((p) => p.spans.some((s) => overlap(s, spans[i]!))).map((p) => p.words),
    };
    draft.why = refusal(draft, e, m, industries, sure, isOpen) ?? (draft.means === "target" && !draft.heading && turned.some((s) => overlap(s, draft.span)) ? "a \"no\" stands beside it" : null);
    return draft;
  });
  const refuse = (d: Draft, why: string) => (d.why ??= why);
  const stands = (means: Clause["means"]) => drafts.filter((d) => !d.why && !d.heading && d.means === means);

  // One size, and nothing both wanted and ruled out.
  const sizes = [...stands("target").flatMap((d) => d.size ?? []), ...(own.rule.size ? [own.rule.size] : [])].filter((x, i, all) => all.findIndex((y) => same(x, y)) === i);
  if (sizes.length > 1) for (const d of stands("target")) if (d.size) refuse(d, `the profile states ${sizes.length} different sizes`);
  const size = sizes.length === 1 ? sizes[0]! : null;
  const targets = { countries: [] as string[], industries: [] as string[] };
  const both = new Set<Part>();
  const barring = () => stands("never").filter((d) => barred(d));
  for (const p of ["countries", "industries"] as const) {
    const wanted = [...new Set([...(own.rule[p] ?? []), ...stands("target").flatMap((d) => d[p])])];
    const clash = wanted.filter((v) => barring().some((d) => d[p].includes(v)));
    for (const v of clash) for (const d of drafts) if (!d.why && d.means !== "note" && d[p].includes(v)) refuse(d, "other words of the profile say the opposite");
    if (clash.length) both.add(p);
    targets[p] = [...new Set([...(own.rule[p] ?? []), ...stands("target").flatMap((d) => d[p])])].filter((v) => !clash.includes(v));
  }
  if (size) for (const d of barring()) if (d.size && covers([d.size], size)) (refuse(d, "other words of the profile say the opposite"), both.add("size"));
  // A market that is only noted has to be said plainly somewhere else.
  for (const d of stands("note")) {
    const elsewhere = (p: "countries" | "industries") => [...stands("target"), ...barring()].flatMap((x) => x[p]);
    const missing = [...d.names.countries.filter((v) => !elsewhere("countries").includes(v)), ...d.names.industries.filter((v) => !elsewhere("industries").includes(v)), ...d.names.sizes.filter((s) => !stands("target").some((x) => x.size && same(x.size, s))).map(sizeWords)];
    if (missing.length || d.names.region) refuse(d, `it names ${missing.length ? orList(missing) : "a region"}, so it is more than a note`);
  }
  for (const d of drafts) d.is = d.why ? "refused" : isNameless(d) ? "nameless" : isSure(d, own.rule, sure, isOpen) ? "sure" : "asked";

  // What still has no answer, part by part.
  const stuck = drafts.filter((d) => d.is === "refused" || d.is === "nameless");
  const touches = (d: Draft, p: Part) => d.about.includes(p) || (p === "size" ? d.names.sizes.length > 0 || d.size !== null : d.names[p].length > 0 || d[p].length > 0 || (p === "countries" && d.names.region));
  const value = { size: both.has("size") ? null : size, countries: targets.countries.length ? targets.countries : null, industries: targets.industries.length ? targets.industries : null };
  const unread: Stated["unread"] = {};
  for (const p of PARTS) {
    const at = stuck.find((d) => touches(d, p) && d.means !== "never") ?? stuck.find((d) => touches(d, p));
    // Doubt about one market matters only where nothing clear is said of the same thing; a region, or two sizes, always does.
    if (at && (both.has(p) || !value[p] || (own.unread[p] && !own.unread[p]!.startsWith("gw can't tell")))) {
      const never = at.means === "never" && !both.has(p) && !own.unread[p];
      if (!never) unread[p] = p === "size" && sizes.length > 1 ? (own.unread.size ?? `it states ${sizes.length} different sizes (${sizes.map(sizeWords).join("; ")})`) : at.is === "nameless" ? `Clay's companies have no name for "${at.quote}"` : `gw can't tell what "${at.quote}" means`;
    }
  }

  const cleared = (p: Part) => own.unread[p] !== undefined && unread[p] === undefined;
  /** What gw wrote for a part it couldn't read, now that it is read. */
  const written = (w: string) => cleared("countries") && /^in\s/.test(w) && !wordsOf(new Masked(w.slice(3), industries).text.replace(/\bor\b/g, " ")).some((x) => !/[\uE000-\uF8FF]/.test(x.text));
  const also = own.rule.also.filter((w) => !written(w));
  const settled: Settled[] = [];
  const settle = (words: string, by: Draft[]) => {
    const nevers = by.filter((d) => d.means === "never" && !d.heading);
    const bars = nevers.filter(barred);
    const s = { words, countries: bars.flatMap((d) => d.countries), industries: bars.flatMap((d) => d.industries), sizes: bars.flatMap((d) => d.size ?? []), vague: isOpen(words) && nevers.some((d) => !barred(d)) };
    if (isOpen(words) || s.countries.length + s.industries.length + s.sizes.length) settled.push(s);
  };
  const loose: string[] = [];
  for (const w of also) {
    const by = drafts.filter((d) => d.kept.includes(w));
    if (!by.length) isOpen(w) && loose.push(w);
    else if (!by.some((d) => d.is === "refused")) settle(w, by);
  }
  // An exclusion is never lost, even one gw saw nothing in.
  for (const d of drafts) if (d.means === "never" && !d.heading && !d.why && !d.kept.length) {
    const words = `Not a fit: ${kept(d.quote)}`;
    also.push(words);
    settle(words, [d]);
  }
  const rule: Rule = { size: unread.size ? null : value.size, countries: unread.countries ? null : value.countries, industries: unread.industries ? null : value.industries, also: [...new Set(also)] };
  return {
    rule, unread, headings: stuck.length || loose.length ? own.headings : [], settled, unclear: [...stuck.map((d) => d.quote), ...loose],
    clauses: drafts.filter((d) => !d.heading).map(({ quote, means, countries, industries: ind, size: s, about, is, why }) => ({ quote, means, countries, industries: ind, size: s, about, is, why })),
  };
}

const kinds = (d: Pick<Clause, "countries" | "industries" | "size">) => Number(d.countries.length > 0) + Number(d.industries.length > 0) + Number(d.size !== null);
/** Values rule out by themselves only when the clause is about one thing: "freight brokers under 20 people" is no word against small companies. */
const barred = (d: Draft) => kinds(d) === 1 && !leftOut(d).length;
const isNameless = (d: Draft) => !d.heading && d.means === "target" && !kinds(d);

/** What the quote names and the agent doesn't. */
const leftOut = (d: Draft): string[] => [...d.names.countries.filter((v) => !d.countries.includes(v)), ...d.names.industries.filter((v) => !d.industries.includes(v)), ...(d.size ? [] : d.names.sizes.map(sizeWords))];

function isSure(d: Draft, rule: Rule, sure: ReturnType<typeof barsIn>, isOpen: (w: string) => boolean): boolean {
  if (d.heading) return true;
  if (d.kept.some(isOpen)) return false;
  if (d.means === "note") return true;
  const within = (p: "countries" | "industries", all: readonly string[] | null) => d[p].every((v) => all?.includes(v));
  if (d.means === "target") return within("countries", rule.countries) && within("industries", rule.industries) && (!d.size || Boolean(rule.size && same(d.size, rule.size)));
  return within("countries", sure.countries) && within("industries", sure.industries) && (!d.size || sure.sizes.some((s) => same(s, d.size!)));
}

/** Why a clause can't mean what the agent says it does, or null. Sets the size it names. */
function refusal(d: Draft, e: Entry, m: Masked, industries: readonly string[], sure: ReturnType<typeof barsIn>, isOpen: (w: string) => boolean): string | null {
  if (d.heading) return null;
  const said = (raw: string) => (crmLabel(raw) ? `"${crmLabel(raw)}"` : "one of its values");
  const country = e.countries.find((x) => !isCountry(x));
  if (country !== undefined) return `${said(country)} is no country gw knows`;
  const industry = e.industries.find((x) => !industries.includes(valueKey(x)));
  if (industry !== undefined) return `no company in Clay has the industry ${said(industry)}`;
  if (e.size) {
    d.size = parseSize(e.size);
    if (!d.size) return `${said(e.size)} isn't one size range`;
    const given = d.size;
    // Numbers of money are masked: no size is made of them.
    if (d.names.sizes.length ? !d.names.sizes.some((s) => same(s, given)) : digits(e.size).some((x) => !digits(m.text).includes(x))) return `it doesn't give the size ${said(e.size)}`;
  }
  // "No companies outside the US": gw reads that one itself, and it is a no and a target at once.
  const inside = onlyInside(m, m.text);
  if (inside) return kinds(d) && d.means === "never" ? "it rules out everything else, not what it names" : null;
  const no = saysNo(d.quote, industries) || d.kept.some((w) => saysNo(w, industries));
  if (d.means === "note") return no ? "it says no to something, so it is more than a note" : null;
  const missing = leftOut(d);
  if (d.means === "never") return missing.length && !d.kept.some(isOpen) ? `it names ${orList(missing)}, which the reading leaves out` : null;
  if (no) return "it says no, so it can't be a target";
  const out = [...d.countries.filter((v) => sure.countries.includes(v) || (sure.only.countries?.length && !sure.only.countries.includes(v))), ...d.industries.filter((v) => sure.industries.includes(v) || (sure.only.industries?.length && !sure.only.industries.includes(v)))];
  if (out.length) return `other words of the profile rule out ${orList(out)}`;
  if (missing.length) return `it names ${orList(missing)}, which the reading leaves out`;
  if (d.names.sizes.length > 1) return "it states more than one size";
  const more = d.names.countries.length && !d.names.region ? d.countries.filter((v) => !d.names.countries.includes(v)) : [];
  if (more.length) return `it doesn't name ${orList(more)}`;
  return !kinds(d) && !d.about.length ? "it names no size, country or industry to target" : null;
}

const and = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const NAMES: Record<Part, string> = { size: "a size", countries: "a country", industries: "an industry" };

/** What a clause does, after its quote: "targets Retail; United States", "ruled out, in words only". */
export function clauseWords(c: Clause, labels: Labels): string {
  const values = [...(c.size ? [sizeWords(c.size)] : []), ...(c.countries.length ? [orList(c.countries.map((k) => labels[k] ?? k))] : []), ...(c.industries.length ? [orList(c.industries.map((k) => labels[k] ?? k))] : [])];
  const says = c.means === "note" ? "a note, no limit" : c.means === "target" ? (values.length ? `targets ${values.join("; ")}` : `a target, but no company in Clay has ${c.about.length ? `${orList(c.about.map((p) => NAMES[p]))} by that name` : "it by name"}`)
    : values.length === 1 ? `never ${values[0]}` : "never, in words only: no filter checks it";
  return c.is === "refused" ? `the agent reads it as ${c.means === "note" ? "a note" : c.means === "never" ? `ruled out${values.length ? ` (${values.join("; ")})` : ""}` : `a target${values.length ? ` (${values.join("; ")})` : ""}`}, but ${c.why}` : says;
}
export const quoted = (cs: readonly Clause[]): string => and(cs.map((c) => `"${c.quote}"`));
