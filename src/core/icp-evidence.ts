import { type Rule, sizeInside, type SizeRange } from "./icp-rule.ts";

/**
 * What won and lost companies say about a stated customer profile (ORCHID-745): pure arithmetic, no Clay and no files.
 * A proposal can widen the profile (add where the wins are) or focus it (also drop where the client keeps losing).
 * A wrong drop hides a market from every play and nobody notices, so dropping needs the most evidence.
 */

/** Every number a proposal rests on, in one place. docs/concepts.mdx explains them to a person. */
export const ICP_LIMITS = {
  /** One year: long enough to hold a full sales cycle and every season, short enough to be who the client sells to now. */
  windowDays: 365,
  /** Fewer known companies than this is a small sample. At 30, a share can be off by 18 points either way; below it, a few deals decide the answer. Nothing stated is ever dropped on fewer. */
  minCompanies: 30,
  /** A profile that holds 80% of the wins describes the business. Below that, more than one win in five is a company every play would skip. */
  holds: 0.8,
  /** An added country or industry has to hold 5% of the wins, so a one-off win never widens the profile. */
  minShare: 0.05,
  /** "Far less often" is under half the win rate, with 95% ranges that don't overlap. A smaller gap is ordinary variation between markets. */
  poorRate: 0.5,
  /** A small group can be added to a focused profile, never dropped, from 10 companies: its range then has to clear everyone else's, which only a lopsided record does (22 won and 2 lost: at least 74%). */
  minClear: 10,
  /** The rest has to have 5 wins and 5 losses: with none recorded, there is nothing to compare with. */
  minOutcomes: 5,
  /** Quarters of the period with a closed deal in the group. Fewer is a new market, where the quick answers are mostly no. */
  minQuarters: 3,
  /** A focused profile is recommended only if it still holds half of all the wins, and 80% (`holds`) of those the stated one had. */
  focusHolds: 0.5,
  /** Company records read: 50 calls. A win rate from 5,000 companies is within about 1.5 points. More are sampled at random. */
  maxCompanies: 5_000,
  /** Deal records read to see how many have no company: 10 calls, within about 3 points. */
  maxDeals: 1_000,
  /** Ids listed per question to Clay. */
  maxIds: 50_000,
} as const;

export const PARTS = ["size", "countries", "industries"] as const;
export type Part = (typeof PARTS)[number];
export type Band = { lo: number; hi: number };
export interface Tally {
  won: number;
  lost: number;
}
/** Companies a rule holds, doesn't hold, and can't be placed (a blank field, or a band across its edge). */
export interface Measure {
  inside: Tally;
  outside: Tally;
  unknown: Tally;
}

export const QUARTERS = 4;
export interface Company {
  won: boolean;
  /** How it ended in each quarter of the period, latest first: true won, false lost, null no closed deal. */
  quarters: Array<boolean | null>;
  size: Band | null;
  countries: string | null;
  industries: string | null;
}

export const zero = (): Tally => ({ won: 0, lost: 0 });
export const add = (t: Tally, c: { won: boolean }) => (c.won ? t.won++ : t.lost++);
export const sum = (t: Tally) => t.won + t.lost;
const rate = (t: Tally) => (sum(t) ? t.won / sum(t) : 0);
export const tallyOf = (companies: readonly Company[]): Tally => companies.reduce((t, c) => (add(t, c), t), zero());

/** The range the real share is in, 19 times out of 20 (Wilson): wide for a few companies, narrow for many. */
export function shareRange(hits: number, of: number): { low: number; high: number } {
  if (!of) return { low: 0, high: 1 };
  const z2 = 1.96 ** 2;
  const p = hits / of;
  const mid = p + z2 / (2 * of);
  const half = 1.96 * Math.sqrt((p * (1 - p)) / of + z2 / (4 * of * of));
  return { low: (mid - half) / (1 + z2 / of), high: (mid + half) / (1 + z2 / of) };
}

export function placed(c: Company, rule: Rule, part: Part): boolean | null {
  if (!rule[part]) return true;
  if (part === "size") return c.size ? sizeInside(c.size, rule.size!) : null;
  return c[part] === null ? null : rule[part]!.includes(c[part]!);
}

function measure(companies: readonly Company[], rule: Rule, parts: readonly Part[]): Measure {
  const m: Measure = { inside: zero(), outside: zero(), unknown: zero() };
  for (const c of companies) {
    const at = parts.map((p) => placed(c, rule, p));
    add(at.includes(false) ? m.outside : at.includes(null) ? m.unknown : m.inside, c);
  }
  return m;
}
export const measures = (companies: readonly Company[], rule: Rule) => ({ size: measure(companies, rule, ["size"]), countries: measure(companies, rule, ["countries"]), industries: measure(companies, rule, ["industries"]), all: measure(companies, rule, PARTS) });

/** The sample is big enough, and even at the lucky end of its range the profile holds too few of the wins. */
export const tooFew = (m: Measure): boolean => {
  const of = m.inside.won + m.outside.won;
  return of >= ICP_LIMITS.minCompanies && shareRange(m.inside.won, of).high < ICP_LIMITS.holds;
};

/** The first group is won under half as often as the second, beyond what chance explains. Says nothing about how many there are. */
const farBelow = (a: Tally, b: Tally): boolean => rate(a) < ICP_LIMITS.poorRate * rate(b) && shareRange(a.won, sum(a)).high < shareRange(b.won, sum(b)).low;

/** `farBelow`, on enough companies of both. */
export const wonFarLess = (a: Tally, b: Tally): boolean => Math.min(sum(a), sum(b)) >= ICP_LIMITS.minCompanies && farBelow(a, b);

/**
 * No single quarter explains a gap already proven on the whole period. With any one left out, the low side is still won
 * under half as often; the group closed deals in most quarters; and no quarter holds more than half of them. One bad
 * quarter, or a market just entered, fails this.
 */
function steady(group: readonly Company[], low: readonly Company[], high: readonly Company[]): boolean {
  const quarters = Array.from({ length: QUARTERS }, (_, q) => q);
  const closed = quarters.map((q) => group.filter((c) => c.quarters[q] !== null).length);
  if (closed.filter(Boolean).length < ICP_LIMITS.minQuarters || Math.max(...closed) > group.length / 2) return false;
  return quarters.every((out) => {
    const without = (cs: readonly Company[]) => {
      const t = zero();
      for (const c of cs) {
        const left = c.quarters.filter((x, q) => q !== out && x !== null);
        if (left.length) add(t, { won: left.includes(true) });
      }
      return rate(t);
    };
    return without(low) < ICP_LIMITS.poorRate * without(high);
  });
}

/** What the evidence says of one stated group: won far less often than the rest all year, low because of one quarter or a short record, too few to judge, or fine. */
type Verdict = "poor" | "unsteady" | "few" | "fine";
function verdict(group: readonly Company[], rest: readonly Company[]): Verdict {
  const [a, b] = [tallyOf(group), tallyOf(rest)];
  if (sum(a) < ICP_LIMITS.minCompanies) return "few";
  if (Math.min(b.won, b.lost) < ICP_LIMITS.minOutcomes || !wonFarLess(a, b)) return "fine";
  return steady(group, group, rest) ? "poor" : "unsteady";
}

/** A group clearly won more often than the rest. It may be small: its whole range has to clear theirs, so size is already paid for. */
function wins(group: readonly Company[], rest: readonly Company[]): boolean {
  const [a, b] = [tallyOf(group), tallyOf(rest)];
  return sum(a) >= ICP_LIMITS.minClear && sum(b) >= ICP_LIMITS.minCompanies && Math.min(b.won, b.lost) >= ICP_LIMITS.minOutcomes && farBelow(b, a) && steady(group, rest, group);
}

/** Whether any stated part is low enough to be worth reading when its deals closed. */
export function mayDrop(companies: readonly Company[], stated: Rule, bands: readonly Band[]): boolean {
  const low = (group: Company[], rest: Company[]) => wonFarLess(tallyOf(group), tallyOf(rest)) && Math.min(...Object.values(tallyOf(rest))) >= ICP_LIMITS.minOutcomes;
  const split = (all: readonly Company[], test: (c: Company) => boolean): [Company[], Company[]] => [all.filter(test), all.filter((c) => !test(c))];
  const sized = companies.filter((c) => c.size);
  return (
    (["countries", "industries"] as const).some((p) => stated[p]?.some((g) => low(...split(companies.filter((c) => c[p] !== null), (c) => c[p] === g)))) ||
    (stated.size !== null && rangesOf(stated.size, bands).some((r) => low(...split(sized, (c) => sizeInside(c.size!, stated.size!) === true && sizeInside(c.size!, r) === false))))
  );
}

const rangesOf = (stated: SizeRange, bands: readonly Band[]): SizeRange[] => {
  const lows = [...new Set([stated.min ?? 1, ...bands.map((b) => b.lo)])];
  const highs = [...new Set([stated.max ?? Infinity, ...bands.map((b) => b.hi)])];
  return lows.flatMap((lo) => highs.flatMap((hi) => (hi >= lo ? [{ min: lo <= 1 ? null : lo, max: hi === Infinity ? null : hi }] : [])));
};
const inBand = (size: Band, b: Band) => b.lo <= size.lo && size.hi < b.hi + 1;

/**
 * The size range that holds the most wins for the fewest losses, among those the evidence allows. Neighbouring bands are
 * judged together, because size is one scale: what is cut from the stated range has to be poor as a whole, and no band in
 * it may look fine by itself. What is added has to be clearly better than what stays outside.
 */
function focusSize(companies: readonly Company[], stated: SizeRange, bands: readonly Band[]): SizeRange {
  const known = companies.filter((c) => c.size);
  const all = tallyOf(known);
  const inStated = new Map(known.map((c) => [c, sizeInside(c.size!, stated)]));
  const touches = (b: Band, r: SizeRange) => (r.min ?? 1) <= b.hi && b.lo <= (r.max ?? Infinity);
  let best = { range: stated, score: -Infinity, change: Infinity };
  for (const range of [stated, ...rangesOf(stated, bands)]) {
    const inside = known.filter((c) => sizeInside(c.size!, range) === true);
    const outside = known.filter((c) => sizeInside(c.size!, range) === false);
    const t = tallyOf(inside);
    const score = t.won / Math.max(1, all.won) - t.lost / Math.max(1, all.lost);
    // Between ranges that hold the same companies, the one nearest what was stated: a size nobody bought at yet is no reason to cut it.
    const change = bands.filter((b) => touches(b, range) !== touches(b, stated)).length;
    if (score < best.score || (score === best.score && change >= best.change)) continue;
    const cut = outside.filter((c) => inStated.get(c) === true);
    const added = inside.filter((c) => inStated.get(c) === false);
    if (cut.length) {
      const gone = new Set(cut);
      const rest = known.filter((c) => !gone.has(c));
      const bar = ICP_LIMITS.poorRate * rate(tallyOf(rest));
      if (bands.some((b) => ((x) => sum(x) > 0 && rate(x) >= bar)(tallyOf(cut.filter((c) => inBand(c.size!, b)))))) continue;
      if (verdict(cut, rest) !== "poor") continue;
    }
    if (added.length && !wins(added, outside)) continue;
    best = { range, score, change };
  }
  return best.range;
}

/** One stated group and its record, for a person to read. `key` is a value's key; for size, the range. */
export interface Judged {
  key: string | SizeRange;
  won: number;
  lost: number;
}
export interface PartJudged {
  dropped: Judged[];
  added: Judged[];
  few: Judged[];
  unsteady: Judged[];
}
export interface Focus {
  /** The stated profile without what keeps losing, plus what clearly wins. Null when nothing is to be dropped. */
  rule: Rule | null;
  /** The evidence is clear enough to recommend it. */
  clear: boolean;
  /** Most of what is dropped is outside on another part too, so the deals can't say which of them is the cause. */
  tangled: boolean;
  parts: Record<Part, PartJudged>;
}

/** Nothing judged: there was no evidence to judge by. */
export const noFocus = (): Focus => ({ rule: null, clear: false, tangled: false, parts: { size: nothing(), countries: nothing(), industries: nothing() } });
const nothing = (): PartJudged => ({ dropped: [], added: [], few: [], unsteady: [] });

/** The part of the stated range a narrower one leaves out, as ranges a person can read. */
function cutRanges(stated: SizeRange, kept: SizeRange): SizeRange[] {
  const [sLo, sHi, kLo, kHi] = [stated.min ?? 1, stated.max ?? Infinity, kept.min ?? 1, kept.max ?? Infinity];
  const range = (lo: number, hi: number): SizeRange[] => (lo <= hi ? [{ min: lo <= 1 ? null : lo, max: hi === Infinity ? null : hi }] : []);
  return kHi < sLo || kLo > sHi ? [stated] : [...range(sLo, kLo - 1), ...range(kHi + 1, sHi)];
}

/**
 * Judges each stated part, and proposes the profile that is left once what keeps losing is dropped: with the clear winners
 * added, or, when that is too thin and the wins are spread out, `wider` without what was dropped.
 */
export function focusOn(companies: readonly Company[], stated: Rule, wider: Rule, bands: readonly Band[], barred: (key: string) => boolean): Focus {
  const { parts } = noFocus();
  const rule: Rule = { ...stated, also: [...stated.also] };

  for (const p of ["countries", "industries"] as const) {
    if (!stated[p]) continue;
    const known = companies.filter((c) => c[p] !== null);
    const of = (key: string) => known.filter((c) => c[p] === key);
    const seen = (key: string): Judged => ({ key, ...tallyOf(of(key)) });
    const verdicts = stated[p]!.map((key) => ({ key, is: verdict(of(key), known.filter((c) => c[p] !== key)) }));
    const which = (is: Verdict) => verdicts.filter((v) => v.is === is).map((v) => seen(v.key));
    parts[p] = { dropped: which("poor"), added: [], few: which("few"), unsteady: which("unsteady") };
    // The strongest first, each against what is left: a second winner isn't hidden by the first.
    const total = tallyOf(known).won;
    const open = [...new Set(known.map((c) => c[p]!))].filter((k) => !stated[p]!.includes(k) && !barred(k)).map(seen).filter((g) => g.won >= ICP_LIMITS.minShare * total);
    open.sort((a, b) => shareRange(b.won, sum(b)).low - shareRange(a.won, sum(a)).low);
    const taken = new Set<string>();
    for (const g of open) {
      if (!wins(of(g.key as string), known.filter((c) => c[p] !== g.key && !taken.has(c[p]!)))) continue;
      taken.add(g.key as string);
      parts[p].added.push(g);
    }
    const kept = [...stated[p]!.filter((k) => !parts[p].dropped.some((d) => d.key === k)), ...taken];
    // A limit with nothing left in it is no profile: what was stated stays.
    if (kept.length) rule[p] = kept;
    else parts[p].dropped = [];
  }

  const sizeRecord = (range: SizeRange): Judged => ({ key: range, ...tallyOf(companies.filter((c) => c.size && sizeInside(c.size, range) === true)) });
  if (stated.size) {
    rule.size = focusSize(companies, stated.size, bands);
    const cut = companies.filter((c) => c.size && sizeInside(c.size, stated.size!) === true && sizeInside(c.size, rule.size!) === false);
    if (cut.length) parts.size.dropped = cutRanges(stated.size, rule.size).map(sizeRecord).filter((x) => sum(x));
    else if (verdict(companies.filter((c) => placed(c, stated, "size") === true), companies.filter((c) => placed(c, stated, "size") === false)) === "unsteady") parts.size.unsteady = [sizeRecord(stated.size)];
    const whole = sizeRecord(stated.size);
    if (sum(whole) < ICP_LIMITS.minCompanies) parts.size.few = [whole];
  }

  // Something dropped for its record overall may do fine in the companies the focus keeps: then it wasn't the cause, and it stays.
  for (let again = true; again; ) {
    again = false;
    const base = rate(measure(companies, rule, PARTS).inside);
    for (const p of PARTS) {
      const others = PARTS.filter((x) => x !== p);
      const fine = (d: Judged) => {
        const t = tallyOf(companies.filter((c) => (p === "size" ? c.size && sizeInside(c.size, d.key as SizeRange) === true : c[p] === d.key) && others.every((x) => placed(c, rule, x) === true)));
        return t.won > 0 && rate(t) >= ICP_LIMITS.poorRate * base;
      };
      const back = parts[p].dropped.filter(fine);
      if (!back.length) continue;
      again = true;
      parts[p].dropped = parts[p].dropped.filter((d) => !back.includes(d));
      if (p === "size") {
        const ends = [rule.size!, ...back.map((d) => d.key as SizeRange)];
        rule.size = { min: ends.some((e) => e.min === null) ? null : Math.min(...ends.map((e) => e.min!)), max: ends.some((e) => e.max === null) ? null : Math.max(...ends.map((e) => e.max!)) };
      } else rule[p] = [...stated[p]!.filter((k) => rule[p]!.includes(k) || back.some((d) => d.key === k)), ...rule[p]!.filter((k) => !stated[p]!.includes(k))];
    }
  }

  const drops = PARTS.filter((p) => parts[p].dropped.length);
  if (!drops.length) return { rule: null, clear: false, tangled: false, parts };
  const before = measure(companies, stated, PARTS).inside;
  const isClear = (r: Rule) => {
    const inside = companies.filter((c) => PARTS.every((p) => placed(c, r, p) === true));
    const outside = companies.filter((c) => PARTS.some((p) => placed(c, r, p) === false));
    const [a, b] = [tallyOf(inside), tallyOf(outside)];
    return wonFarLess(b, a) && steady(inside, outside, inside) && a.won >= ICP_LIMITS.focusHolds * (a.won + b.won) && a.won >= ICP_LIMITS.holds * before.won;
  };
  const lost = companies.filter((c) => PARTS.every((p) => placed(c, stated, p) === true) && drops.some((p) => placed(c, rule, p) === false));
  const twice = lost.filter((c) => drops.filter((p) => placed(c, rule, p) === false).length > 1);
  const tangled = drops.length > 1 && twice.length >= ICP_LIMITS.holds * lost.length;
  if (isClear(rule)) return { rule, clear: true, tangled, parts };
  const without = (p: "countries" | "industries") => wider[p]?.filter((k) => !parts[p].dropped.some((d) => d.key === k)) ?? null;
  const spread: Rule = { ...rule, size: parts.size.dropped.length ? rule.size : wider.size, countries: without("countries"), industries: without("industries") };
  return isClear(spread) ? { rule: spread, clear: true, tangled, parts } : { rule, clear: false, tangled, parts };
}
