import { z } from "zod";
import {
  bare, barsIn, type Block, covers, denies, doubtfulSign, type Got, isKnownWord, isMarket, type Item, kept, leaveOut, type Line, Masked, namesSomething, NEGATION, ONLY, type Part, PARTS, parsedBlocks, readBlock, type Settled, sizesOf, type Stated, together, tokens,
} from "./icp-read.ts";
import { countryKey, crmLabel, isCountry, type Labels, orList, parseSize, type SizeRange, sizeWords, valueKey } from "./icp-rule.ts";

/**
 * The onboarding agent's reading of the client's own words, checked (ORCHID-745). An agent understands what no word list
 * can ("DTC brands", "running ServiceTitan"), and can be wrong with confidence. So it only proposes, and only for the
 * blocks gw can't read by itself (icp-read.ts): what a quote targets, and what it rules out. gw refuses a proposal that
 * leaves a "no" unexplained anywhere in the block, and a person sees each line whole, with its heading, what was made of
 * it and what was left out.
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

/** One line of the client's as the agent read it, for a person to compare with what it says. */
export const ReadLine = z.object({ heading: z.string().nullable(), line: z.string(), says: z.array(z.string()) });
export type ReadLine = z.infer<typeof ReadLine>;

export interface AgentStated extends Stated {
  settled: Settled[];
  /** The lines the agent read, each whole. */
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
  if (!denies(m.text) && !doubtfulSign(m.text)) return null;
  return NEGATION.exec(m.text)?.[0] ?? "a word or sign of doubt";
}

/** What a target's own words say beyond the names in it: "Commercial HVAC contractors" is more than Construction. */
const saysMore = (text: string, industries: readonly string[]) => tokens(new Masked(text, industries).text).some((w) => !isKnownWord(w));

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
  const names = (keys: readonly string[]) => orList(keys.map((k) => labels[k] ?? k));
  const lines = b.lines.map((l): ReadLine => {
    const own = its.filter((p) => p.line === l).sort((x, y) => x.from - y.from);
    const says: string[] = [];
    const loose: string[] = [];
    for (const p of own) {
      const values = [...(p.size ? [sizeWords(p.size)] : []), ...(p.countries.length ? [names(p.countries)] : []), ...(p.industries.length ? [names(p.industries)] : [])];
      const m = new Masked(p.quote, industries);
      if (p.e.means === "target") {
        if (!kinds(p)) nameless.push({ quote: p.quote, about: p.e.about });
        says.push(values.length ? `target: ${values.join("; ")}, from "${p.quote}"` : `target: "${p.quote}", which no company in Clay is named after`);
        if (p.size) got.items.push({ kind: "size", raw: p.quote, size: p.size, values: [] });
        if (p.countries.length) got.items.push({ kind: "countries", raw: p.quote, values: p.countries });
        if (p.industries.length) got.items.push({ kind: "industries", raw: p.quote, values: p.industries });
        const only = p.quote.search(ONLY) >= 0;
        if (only) {
          const at = { ...(p.size ? { size: true as const } : {}), ...(p.countries.length ? { countries: p.countries } : {}), ...(p.industries.length ? { industries: p.industries } : {}) };
          got.also.push(p.quote);
          got.settled.push({ words: p.quote, countries: [], industries: [], sizes: [], vague: !kinds(p), only: at });
          says.push(`never: any other ${orList([...(p.size ? ["size"] : []), ...(p.countries.length ? ["country"] : []), ...(p.industries.length ? ["industry"] : [])])}`);
        } else if (!kinds(p) || saysMore(p.quote, industries)) loose.push(p.quote);
        continue;
      }
      // Values rule out by themselves only when they are all the words name: "freight brokers under 20 people" says nothing against small companies.
      const pointed = !namesSomething(p.quote, industries);
      const whole = pointed || (kinds(p) === 1 && !p.e.about.length && m.items.filter(isMarket).every((i) => valuesOf(i, p)));
      const words = pointed ? `exclude ${values.join(" and ")}` : b.is === "never" || denies(p.quote) ? leaveOut(kept(p.quote)) : `Not a fit: ${kept(p.quote)}`;
      got.also.push(words);
      got.settled.push({ words, countries: whole ? p.countries : [], industries: whole ? p.industries : [], sizes: whole && p.size ? [p.size] : [], vague: !whole, only: {} });
      says.push(whole ? `never: ${values.join("; ")}, from "${p.quote}"` : `never, in words only, because no filter checks it: "${p.quote}"`);
    }
    // Whatever nobody used is named, a market first.
    let left = l.text;
    for (const p of [...own].reverse()) left = `${left.slice(0, p.from)};${left.slice(p.to)}`;
    const missed = [...own.filter((p) => p.e.means === "target").map((p) => p.quote), left].flatMap((x) => new Masked(x, industries).items.filter(isMarket)).filter((i) => !its.some((p) => valuesOf(i, p)));
    if (missed.length) says.push(`left out: ${[...new Set(missed.map((i) => i.raw))].map((x) => `"${x}"`).join(", ")}, no target and not ruled out`);
    const rest = bare(left).split(/[;|]/).map(kept).filter((x) => saysMore(x, industries) || new Masked(x, industries).items.length);
    if (b.is !== "never") loose.push(...rest);
    if (loose.length) (got.also.push(...loose), says.push(`only in words: ${loose.map((x) => `"${x}"`).join(", ")}`));
    const under = [...(b.heading === null || b.heading === bare(l.text) ? [] : [b.heading]), ...l.under.map(bare)].join(" > ");
    return { heading: under || null, line: l.text, says };
  });
  // Under "Never", what the agent has no name for is kept as gw reads it.
  if (b.is === "never") for (const w of readBlock({ ...b, lines: b.lines.filter((l) => !its.some((p) => p.line === l)) }, industries).also) got.also.push(w);
  return { got, lines: lines.filter((l) => l.says.length), nameless };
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
    const alone = (wrong: string[] = []) => ({ b, got: b.is === "doubt" ? null : readBlock(b, industries), lines: [], nameless: [], problems: wrong });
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
