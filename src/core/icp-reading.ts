import { z } from "zod";
import {
  bare, barsIn, type Block, covers, denies, doubtfulSign, type Got, isAboutBuyers, isBare, isFiller, isListHeading, isMarket, type Item, kept, leaveOut, type Line, Masked, namesSomething, NEGATION, ONLY, type Part, PARTS, parsedBlocks, readBlock, type Settled, sizesOf, type Stated, together, tokens, wordsOf as keptWords,
} from "./icp-read.ts";
import { andList, countryKey, crmLabel, isCountry, type Labels, orList, parseSize, type SizeRange, sizeWords, valueKey } from "./icp-rule.ts";

/**
 * The onboarding agent's reading of the client's own words, checked (ORCHID-745). An agent understands what no word list
 * can ("DTC brands", "running ServiceTitan"), and can be wrong with confidence. So it only proposes, and only for the
 * blocks gw can't read by itself (icp-read.ts): what a quote targets, and what it rules out. gw refuses a proposal that
 * leaves a "no" unexplained anywhere in the block. A person sees every line of the client's whole, with its heading, what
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
  /** What it targets that the client's data has no name for. */
  nameless: Array<{ quote: string; about: Part[] }>;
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
    // Numbers of money are masked: no size is made of them.
    if (given.length ? !given.some((s) => same(s, p.size!)) : digits(e.size).some((x) => !digits(m.text).includes(x))) return `it doesn't give the size ${said(e.size)}`;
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
const saysMore = (text: string, industries: readonly string[]) => tokens(new Masked(text, industries).text).some((w) => !isFiller(w));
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

/** One block as the agent reads it: what it gives, and each line with what was made of it; or why it stays a question. */
function readWith(b: Block, its: readonly Placed[], industries: readonly string[], labels: Labels): { got: Got; lines: ReadLine[]; nameless: AgentStated["nameless"] } | { problems: string[] } {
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
  const nameless: AgentStated["nameless"] = [];
  const names = (keys: readonly string[]) => keys.map((k) => labels[k] ?? k);
  const read = b.is === "never" ? b.lines.filter((l) => its.some((p) => p.line === l)) : b.lines;
  const made = read.map((l): Made => {
    const own = its.filter((p) => p.line === l).sort((x, y) => x.from - y.from);
    const says: string[] = [];
    const targets: string[] = [];
    const nevers: Array<{ p: Placed; words: string; whole: boolean; pointed: boolean }> = [];
    const wordy: string[] = [];
    const only: Settled["only"] = {};
    for (const p of own) {
      const values = [...(p.size ? [sizeWords(p.size)] : []), ...names(p.countries), ...names(p.industries)];
      const m = new Masked(p.quote, industries);
      if (p.e.means === "target") {
        if (!kinds(p)) nameless.push({ quote: p.quote, about: p.e.about });
        says.push(values.length ? `target: ${andList(values)}, from "${p.quote}"` : `target: "${p.quote}", which no company in Clay is named after`);
        targets.push(...(values.length ? values : [`"${p.quote}"`]));
        if (p.size) got.items.push({ kind: "size", raw: p.quote, size: p.size, values: [] });
        if (p.countries.length) got.items.push({ kind: "countries", raw: p.quote, values: p.countries });
        if (p.industries.length) got.items.push({ kind: "industries", raw: p.quote, values: p.industries });
        if (p.quote.search(ONLY) >= 0) {
          if (p.size) only.size = true;
          if (p.countries.length) only.countries = [...(only.countries ?? []), ...p.countries];
          if (p.industries.length) only.industries = [...(only.industries ?? []), ...p.industries];
          says.push(`never: any other ${orList([...(p.size ? ["size"] : []), ...(p.countries.length ? ["country"] : []), ...(p.industries.length ? ["industry"] : [])])}`);
        }
        if (!kinds(p) || saysMore(p.quote.replace(ONLY, " "), industries)) wordy.push(p.quote);
        continue;
      }
      // Values rule out by themselves only when they are all the words name: "freight brokers under 20 people" says nothing against small companies.
      const pointed = !namesSomething(p.quote, industries);
      const whole = pointed || (kinds(p) === 1 && !p.e.about.length && m.items.filter(isMarket).every((i) => valuesOf(i, p)));
      nevers.push({ p, whole, pointed, words: pointed ? `exclude ${andList(values)}` : b.is === "never" || denies(p.quote) ? leaveOut(kept(p.quote)) : `Not a fit: ${kept(p.quote)}` });
      says.push(whole ? `never: ${andList(values)}, from "${p.quote}"` : `never, in words only, because no filter checks it: "${p.quote}"`);
    }
    // Whatever nobody used is named, a market first.
    let left = l.text;
    for (const p of [...own].reverse()) left = `${left.slice(0, p.from)};${left.slice(p.to)}`;
    const missed = [...new Set([...own.filter((p) => p.e.means === "target").map((p) => p.quote), left].flatMap((x) => new Masked(x, industries).items.filter(isMarket)).filter((i) => !its.some((p) => valuesOf(i, p))).map((i) => i.raw))];
    if (missed.length) says.push(`left out: ${quoted(missed)}, no target and not ruled out`);
    const loose = [...wordy, ...bare(left).split(/[;|]/).map(kept).filter((x) => saysMore(x, industries) || new Masked(x, industries).items.length)];
    const [words] = keptWords(b, [l]);
    // A line that says more than what was taken from it is kept whole: a piece of it could mean something else.
    const whole = (loose.length > 0 || Object.keys(only).length > 0) && words !== undefined;
    if (loose.length) says.push(own.length ? `in words only: ${quoted(loose)}` : "left out, and kept in words only");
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
  const shown = b.is === "never" ? made.map((x) => x.line) : checked(b, made, industries);
  return { got, nameless, lines: b.is === "never" ? b.lines.flatMap((l) => shown[read.indexOf(l)] ?? linesAlone([{ ...b, lines: [l] }], industries)) : shown };
}

/**
 * The client's words as gw and the agent read them together. gw reads the plain blocks by itself and rules out what is
 * under a "no"; a block in doubt is what the agent proposes, or stays a question. Null when a quote isn't in the words.
 */
export function readTogether(text: string, entries: readonly Entry[], industries: readonly string[], labels: Labels = {}): AgentStated | null {
  const { blocks, also } = parsedBlocks(text, industries);
  const { placed, problems } = place(blocks, entries);
  if (problems.length) return null;
  const read = blocks.map((b): { b: Block; got: Got | null; lines: ReadLine[]; nameless: AgentStated["nameless"]; problems: string[] } => {
    const its = placed.filter((p) => p.block === b);
    const alone = (wrong: string[] = []) => ({ b, got: b.is === "doubt" ? null : readBlock(b, industries), lines: linesAlone([b], industries), nameless: [], problems: wrong });
    if (b.is === "doubt" || (b.is === "never" && its.length)) {
      const r = readWith(b, its, industries, labels);
      return "problems" in r ? alone(r.problems) : { b, ...r, problems: [] };
    }
    // gw is sure of a plain target; an agent that rules it out may know why.
    const against = its.filter((p) => p.e.means === "never");
    return against.length ? { ...alone(against.map((p) => `"${short(p.quote)}" (never): gw reads a plain target there`)), got: null } : alone();
  });

  // Nothing both wanted and ruled out, and one size: where the words say two things, a person says which.
  const good = read.flatMap((r) => r.got ?? []);
  const items = good.flatMap((g) => g.items);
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
  const settledBy = all ? [] : read.filter((r) => r.got);
  const doubt = all ? blocks : read.flatMap((r) => (r.got ? [] : [r.b]));
  const stated = together([...settledBy.map((r) => r.got!), { items: [], also, settled: [] }], doubt, industries);
  const nameless = settledBy.flatMap((r) => r.nameless);
  for (const n of nameless) for (const p of n.about) if (!stated.rule[p]) stated.unread[p] ??= `Clay's companies have no name for "${n.quote}"`;
  return { ...stated, lines: settledBy.flatMap((r) => r.lines), nameless, problems: [...read.flatMap((r) => r.problems), ...torn] };
}

/** What stops a reading from being used at all, for the agent to mend. */
export const quoteProblems = (text: string, entries: readonly Entry[], industries: readonly string[]): string[] => place(parsedBlocks(text, industries).blocks, entries).problems;
