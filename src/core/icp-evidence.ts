import type { Bars } from "./icp-read.ts";
import { overlaps, type Rule, sizeInside, type SizeRange } from "./icp-rule.ts";

/**
 * What won and lost companies say about a stated customer profile (ORCHID-745): pure arithmetic, no Clay and no files.
 * A proposal can drop what the client keeps losing (`judge`) and add where its wins are (`extend`). When the deals can't
 * settle something, what the client said stays: a missed improvement costs less than confident bad advice, and a wrong
 * drop hides a market from every play without anybody noticing.
 */

/** Every number a proposal rests on, in one place. docs/concepts.mdx explains them to a person. */
export const ICP_LIMITS = {
  /** One year: long enough to hold a full sales cycle and every season, short enough to be who the client sells to now. */
  windowDays: 365,
  /** Fewer known companies than this is a small sample. At 30, a share can be off by 18 points either way; below it, a few deals decide the answer. Nothing stated is ever dropped on fewer. */
  minCompanies: 30,
  /** A profile that holds 80% of the wins describes the business. Below that, more than one win in five is a company every play would skip. */
  holds: 0.8,
  /** A stated profile that holds under 20% of the wins gw can place isn't who the client sells to now. It may still be who it wants next, so only a person says so. */
  fits: 0.2,
  /** An added country or industry has to hold 5% of the wins, so a one-off win never widens the profile. */
  minShare: 0.05,
  /** "Far less often" is under half the win rate, with 95% ranges that don't overlap. A smaller gap is ordinary variation between markets. */
  poorRate: 0.5,
  /** An added country, industry or size needs 10 companies of its own that closed a deal: enough to see that it isn't mostly lost. */
  minAdded: 10,
  /** The rest has to have 5 wins and 5 losses: with none recorded, there is nothing to compare with. */
  minOutcomes: 5,
  /** Quarters of the period with a closed deal in the group. Fewer is a new market, where the quick answers are mostly no. */
  minQuarters: 3,
  /** A focused profile is recommended only if it still holds half of all the wins, and 80% (`holds`) of those the stated one had. */
  focusHolds: 0.5,
  /** More than 5% of the companies unread is a failed read, not chance: whole pages of one market may be missing. */
  maxUnread: 0.05,
  /** With a blank size, country or industry on more than one won company in five, the blanks could change any answer about it. */
  maxBlank: 0.2,
  /** Queries that find each company's largest won deal, each at twice the amount of the last. Won value is right within a factor of 1.5. */
  moneySteps: 16,
  /** Company records read: 50 calls. A win rate from 5,000 companies is within about 1.5 points. More are sampled at random. */
  maxCompanies: 5_000,
  /** Deal records read to see how many have no company: 10 calls, within about 3 points. */
  maxDeals: 1_000,
  /** Ids listed per question to Clay. */
  maxIds: 50_000,
  /** The most ids one page of `audiences records search-ids` holds (its --help). Each page waits for the one before it. */
  pageIds: 10_000,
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
  /** The amount of its largest won deal, when Clay has one. */
  value?: number;
  /** Lost by its known deals, and won by one with no known type. */
  maybeWon?: true;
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

/** `farBelow`, on enough companies of both, and with wins and losses to compare with. */
const low = (group: readonly Company[], rest: readonly Company[]): boolean => {
  const [a, b] = [tallyOf(group), tallyOf(rest)];
  return Math.min(sum(a), sum(b)) >= ICP_LIMITS.minCompanies && Math.min(b.won, b.lost) >= ICP_LIMITS.minOutcomes && farBelow(a, b);
};

/**
 * No single quarter explains a gap already proven on the whole period. With any one left out, the low side is still won
 * under half as often; the group closed deals in most quarters; and no quarter holds more than half of them. One bad
 * quarter, or a market just entered, fails this.
 */
function steady(group: readonly Company[], poor: readonly Company[], good: readonly Company[]): boolean {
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
    return without(poor) < ICP_LIMITS.poorRate * without(good);
  });
}

/** Won value for each company that closed a deal: a rare large win can be worth more than many small ones. */
const worth = (cs: readonly Company[]) => cs.reduce((s, c) => s + (c.won ? (c.value ?? 0) : 0), 0) / Math.max(1, cs.length);

/** What a value of a part is called, a size being a range. */
export type Key = string | SizeRange;
/**
 * Why something that looks poor stays: too few companies; one quarter explains it; what is dropped anyway explains it
 * (`shadowed`), or another part of the profile does (`explained`); it holds much of the money; or deals with no known
 * type could reverse it. For something not added: too few, poor by itself, or ruled out by the client's words.
 */
export type Why = "few" | "unsteady" | "shadowed" | "explained" | "money" | "untyped" | "poor" | "barred" | "unsettled";
export interface Judged extends Tally {
  part: Part;
  key: Key;
  why?: Why;
  /** The part that explains it, or that the deals can't tell apart from it. */
  by?: Part;
  /**
   * The counts still allow the opposite. For something dropped: how often it may win after all, which is at least half as
   * often as the rest. For something added: how seldom, which is under half as often. Such a change is only suggested.
   */
  may?: number;
}

/** Something that looks poor by itself. */
interface Suspect {
  part: Part;
  keys: Key[];
  has: (c: Company) => boolean;
  knows: (c: Company) => boolean;
}
const inRange = (c: Company, r: SizeRange) => c.size !== null && sizeInside(c.size, r) === true;

const rangesOf = (stated: SizeRange, bands: readonly Band[]): SizeRange[] => {
  const lows = [...new Set([stated.min ?? 1, ...bands.map((b) => b.lo)])].filter((x) => x >= (stated.min ?? 1));
  const highs = [...new Set([stated.max ?? Infinity, ...bands.map((b) => b.hi)])].filter((x) => x <= (stated.max ?? Infinity));
  return lows.flatMap((lo) => highs.flatMap((hi) => (hi >= lo ? [{ min: lo <= 1 ? null : lo, max: hi === Infinity ? null : hi }] : [])));
};
const inBand = (size: Band, b: Band) => b.lo <= size.lo && size.hi < b.hi + 1;

/**
 * The part of the stated range that holds the most wins for the fewest losses, or null when none of it is poor. Bands
 * are judged together, because size is one scale: what is cut has to be poor as a whole, no band of it may look fine,
 * and what stays has to be good by itself.
 */
function betterRange(companies: readonly Company[], stated: SizeRange, bands: readonly Band[]): SizeRange | null {
  const known = companies.filter((c) => c.size);
  const inside = known.filter((c) => inRange(c, stated));
  const all = tallyOf(inside);
  const touches = (b: Band, r: SizeRange) => overlaps({ min: b.lo, max: b.hi }, r);
  let best: { range: SizeRange; score: number; change: number } | null = null;
  for (const range of rangesOf(stated, bands)) {
    const cut = inside.filter((c) => sizeInside(c.size!, range) === false);
    const stays = inside.filter((c) => inRange(c, range));
    if (!cut.length || !low(cut, stays)) continue;
    const t = tallyOf(stays);
    const score = t.won / Math.max(1, all.won) - t.lost / Math.max(1, all.lost);
    // Between ranges that hold the same companies, the one nearest what was stated: a size nobody bought at yet is no reason to cut it.
    const change = bands.filter((b) => touches(b, range) !== touches(b, stated)).length;
    if (best && (score < best.score || (score === best.score && change >= best.change))) continue;
    const bar = ICP_LIMITS.poorRate * rate(t);
    if (bands.some((b) => ((x) => sum(x) > 0 && rate(x) >= bar)(tallyOf(cut.filter((c) => inBand(c.size!, b)))))) continue;
    if (!low(cut, known.filter((c) => !cut.includes(c)))) continue;
    best = { range, score, change };
  }
  return best && best.range;
}

/** The part of the stated range a narrower one leaves out, as ranges a person can read. */
function cutRanges(stated: SizeRange, kept: SizeRange): SizeRange[] {
  const [sLo, sHi, kLo, kHi] = [stated.min ?? 1, stated.max ?? Infinity, kept.min ?? 1, kept.max ?? Infinity];
  const range = (lo: number, hi: number): SizeRange[] => (lo <= hi && lo < Infinity ? [{ min: lo <= 1 ? null : lo, max: hi === Infinity ? null : hi }] : []);
  return [...range(sLo, kLo - 1), ...range(kHi + 1, sHi)];
}

/** What is stated and won far less often than the rest, on the counts alone. The reads `judge` needs are made only when there is any. */
export function suspects(companies: readonly Company[], stated: Rule, bands: readonly Band[]): Suspect[] {
  const values = (["industries", "countries"] as const).flatMap((part) =>
    (stated[part] ?? []).map((key): Suspect => ({ part, keys: [key], has: (c) => c[part] === key, knows: (c) => c[part] !== null })),
  );
  const range = stated.size && betterRange(companies, stated.size, bands);
  const size: Suspect[] = range ? [{ part: "size", keys: cutRanges(stated.size!, range), has: (c) => inRange(c, stated.size!) && sizeInside(c.size!, range) === false, knows: (c) => c.size !== null }] : [];
  return [...values.filter((d) => low(companies.filter(d.has), companies.filter((c) => d.knows(c) && !d.has(c)))), ...size];
}

/** How a group differs from the rest on another part of the profile. */
function mixOf(group: readonly Company[], rest: readonly Company[], by: Part, bands: readonly Band[]): "explains" | "inseparable" | null {
  const kind = (c: Company) => (by === "size" ? (c.size ? bands.findIndex((b) => inBand(c.size!, b)) : null) : c[by]);
  const others = new Map<unknown, Tally>();
  for (const c of rest) add(others.get(kind(c)) ?? others.set(kind(c), zero()).get(kind(c))!, c);
  const known = group.filter((c) => kind(c) !== null);
  // Only where enough others of the same kind closed a deal is there anything to compare with.
  const alike = known.filter((c) => sum(others.get(kind(c)) ?? zero()) >= ICP_LIMITS.minAdded);
  if (alike.length >= ICP_LIMITS.minCompanies) {
    // The wins it would have if it won as often as the others of its own kind.
    const expected = alike.reduce((s, c) => s + rate(others.get(kind(c))!), 0);
    return tallyOf(alike).won >= ICP_LIMITS.poorRate * expected ? "explains" : null;
  }
  return known.length >= group.length / 2 && alike.length < known.length * (1 - ICP_LIMITS.holds) ? "inseparable" : null;
}

export interface DealsRead {
  /** Most won companies have an amount. */
  priced: boolean;
  /** Companies won only by deals with no known type: in none of the counts. */
  untyped: readonly Company[];
}

/**
 * Which suspects to drop. Each has to be poor by its own record: outside everything else that is dropped, whatever sizes,
 * countries and industries its companies happen to have, and whichever way the deals with no known type would fall.
 */
export function judge(companies: readonly Company[], stated: Rule, bands: readonly Band[], deals: DealsRead): { dropped: Judged[]; kept: Judged[] } {
  const found = suspects(companies, stated, bands);
  const kept: Judged[] = [];
  const show = (d: Suspect, more: Partial<Judged> = {}) =>
    d.keys.map((key): Judged => ({ part: d.part, key, ...tallyOf(companies.filter((c) => (typeof key === "string" ? d.has(c) : d.has(c) && inRange(c, key)))), ...more }));

  const verdict = (ds: Suspect[], others: Suspect[]): { why: Why; by?: Part } | null => {
    const [d] = ds;
    const has = (c: Company) => ds.some((x) => x.has(c));
    const open = companies.filter((c) => !others.some((o) => o.has(c)));
    const [group, rest] = [open.filter(has), open.filter((c) => d!.knows(c) && !has(c))];
    if (!low(group, rest)) return { why: "shadowed", by: others[0]?.part };
    if (ds.length > 1) return null;
    if (!steady(group, group, rest)) return { why: "unsteady" };
    const by = PARTS.find((p) => p !== d!.part && mixOf(group, rest, p, bands) === "explains");
    if (by) return { why: "explained", by };
    if (deals.priced && worth(group) >= ICP_LIMITS.poorRate * worth(rest)) return { why: "money" };
    const flipped = group.filter((c) => c.maybeWon).length;
    const t = tallyOf(group);
    const worst = { won: t.won + flipped + deals.untyped.filter(has).length, lost: t.lost - flipped };
    return farBelow(worst, tallyOf(rest)) ? null : { why: "untyped" };
  };

  // Whole parts first: a country that is poor only where an industry is goes, before the two hide each other.
  let left = found.filter((d) => {
    const others = found.filter((o) => o.part !== d.part);
    const why = others.length ? verdict(found.filter((o) => o.part === d.part), others) : null;
    if (why && !verdict([d], others)) return true;
    if (why) kept.push(...show(d, why));
    return !why;
  });
  for (let again = true; again; ) {
    const failed = left.flatMap((d) => {
      const why = verdict([d], left.filter((o) => o !== d));
      return why ? [{ d, why }] : [];
    });
    kept.push(...failed.flatMap(({ d, why }) => show(d, why)));
    left = left.filter((d) => !failed.some((x) => x.d === d));
    again = failed.length > 0;
  }
  const dropped = left.flatMap((d) => {
    const open = companies.filter((c) => !left.some((o) => o !== d && o.has(c)));
    const [group, rest] = [open.filter(d.has), open.filter((c) => d.knows(c) && !d.has(c))];
    const by = PARTS.find((p) => p !== d.part && mixOf(group, rest, p, bands) === "inseparable");
    const [a, b] = [tallyOf(group), tallyOf(rest)];
    const may = shareRange(a.won, sum(a)).high;
    return show(d, { ...(by ? { by } : {}), ...(may >= ICP_LIMITS.poorRate * shareRange(b.won, sum(b)).low ? { may } : {}) });
  });
  // Said, so nobody reads its silence as a verdict.
  for (const part of ["industries", "countries"] as const) {
    for (const key of stated[part] ?? []) {
      const [group, rest] = [companies.filter((c) => c[part] === key), companies.filter((c) => c[part] !== null && c[part] !== key)];
      const t = tallyOf(group);
      if (sum(t) && sum(t) < ICP_LIMITS.minCompanies && rate(t) < ICP_LIMITS.poorRate * rate(tallyOf(rest))) kept.push({ part, key, ...t, why: "few" });
    }
  }
  return { dropped, kept };
}

/** The stated profile without what was dropped. A part with nothing left is empty until `extend` fills it. */
export function without(stated: Rule, dropped: readonly Judged[]): Rule {
  const gone = (p: Part) => dropped.filter((d) => d.part === p).map((d) => d.key);
  const values = (p: "countries" | "industries") => stated[p] && stated[p].filter((k) => !gone(p).includes(k));
  const cut = gone("size") as SizeRange[];
  let size = stated.size;
  for (const c of cut) size = (c.min ?? 1) <= (size!.min ?? 1) ? { min: c.max! + 1, max: size!.max } : { min: size!.min, max: c.min! - 1 };
  return { size, countries: values("countries"), industries: values("industries"), also: [...stated.also] };
}

/** The companies every part of a rule holds. */
const within = (companies: readonly Company[], rule: Rule, parts: readonly Part[] = PARTS) => companies.filter((c) => parts.every((p) => placed(c, rule, p) === true));

/**
 * The rule with as few countries, industries and sizes added as it takes to hold the wins, in the parts that don't. Each
 * is added for its own record, and stays only if it does well inside the finished rule too. `fresh`: nothing is stated,
 * so the parts with no limit get one, if a few values hold the wins. What was `dropped` never comes back this way, and
 * what the client's own words close, or may close, is never opened.
 */
export function extend(companies: readonly Company[], rule: Rule, bands: readonly Band[], bars: Bars, { fresh = false, dropped = [] }: { fresh?: boolean; dropped?: readonly Judged[] } = {}): { rule: Rule; added: Judged[]; refused: Judged[] } {
  const out: Rule = { ...rule, also: [...rule.also] };
  const added: Judged[] = [];
  const refused: Judged[] = [];
  const bar = ICP_LIMITS.poorRate * Math.max(rate(tallyOf(within(companies, rule))), rate(tallyOf(companies)));
  const short = (p: Part) => (rule[p] ? tooFew(measure(companies, rule, [p])) : fresh && companies.filter((c) => c.won && c[p] !== null).length >= ICP_LIMITS.minCompanies);

  for (const part of ["industries", "countries"] as const) {
    if (!short(part)) continue;
    const known = companies.filter((c) => c[part] !== null);
    const all = tallyOf(known).won;
    const groups = [...new Set(known.map((c) => c[part]!))].map((key): Judged & { key: string } => ({ part, key, ...tallyOf(known.filter((c) => c[part] === key)) }));
    const took: Judged[] = [];
    let held = groups.filter((g) => rule[part]?.includes(g.key)).reduce((s, g) => s + g.won, 0);
    for (const g of groups.sort((a, b) => b.won - a.won || a.key.localeCompare(b.key))) {
      if (held >= ICP_LIMITS.holds * all || g.won < ICP_LIMITS.minShare * all) break;
      if (rule[part]?.includes(g.key) || dropped.some((d) => d.key === g.key)) continue;
      const why: Why | null = bars.only[part] || bars[part].includes(g.key) ? "barred" : sum(g) < ICP_LIMITS.minAdded ? "few" : rate(g) < bar ? "poor" : bars.unsettled.length ? "unsettled" : null;
      if (why) {
        refused.push({ ...g, why });
        continue;
      }
      took.push(g);
      held += g.won;
    }
    if (rule[part] || held >= ICP_LIMITS.holds * all) {
      out[part] = [...(rule[part] ?? []), ...took.map((g) => g.key as string)];
      added.push(...took);
    }
  }

  if (short("size")) {
    const known = companies.filter((c) => c.size);
    const won = known.filter((c) => c.won);
    const stated = rule.size;
    const lows: Array<number | null> = stated ? [stated.min, ...bands.map((b) => b.lo).filter((lo) => lo < (stated.min ?? 0)).sort((a, b) => b - a)] : bands.map((b) => b.lo);
    const highs: Array<number | null> = stated ? [stated.max, ...bands.map((b) => b.hi).filter((hi) => hi > (stated.max ?? Infinity)).sort((a, b) => a - b)] : bands.map((b) => b.hi);
    const isNew = (c: Company) => !stated || sizeInside(c.size!, stated) === false;
    let best: { range: SizeRange; steps: number; held: number; enough: boolean } | null = null;
    let blocked: Judged | null = null;
    for (const [i, lo] of lows.entries()) {
      for (const [j, hi] of highs.entries()) {
        if (!stated && j < i) continue;
        const range = { min: lo !== null && lo <= 1 ? null : lo, max: hi === Infinity ? null : hi };
        const more = known.filter((c) => isNew(c) && inRange(c, range));
        const ruledOut = (at: SizeRange) => Boolean(bars.only.size) || bars.sizes.some((b) => overlaps(b, at));
        if (!stated && (ruledOut(range) || bars.unsettled.length)) continue;
        if (stated && (i || j)) {
          const groups = bands.map((b) => tallyOf(more.filter((c) => inBand(c.size!, b)))).filter((t) => sum(t) >= ICP_LIMITS.minAdded);
          const t = tallyOf(more);
          const newRanges = cutRanges(range, stated);
          if (dropped.some((d) => d.part === "size" && newRanges.some((r) => overlaps(r, d.key as SizeRange)))) continue;
          const why: Why | null = newRanges.some(ruledOut) ? "barred" : sum(t) < ICP_LIMITS.minAdded ? "few" : rate(t) < bar || groups.some((g) => rate(g) < bar) ? "poor" : bars.unsettled.length ? "unsettled" : null;
          if (why) {
            if (newRanges.length === 1 && t.won >= ICP_LIMITS.minShare * won.length && (!blocked || t.won > blocked.won)) blocked = { part: "size", key: newRanges[0]!, ...t, why };
            continue;
          }
        }
        const held = won.filter((c) => inRange(c, range)).length;
        const x = { range, steps: stated ? i + j : j - i, held, enough: held >= ICP_LIMITS.holds * won.length };
        const better = !best || (x.enough !== best.enough ? x.enough : x.enough ? x.steps < best.steps || (x.steps === best.steps && x.held > best.held) : x.held > best.held);
        if (better) best = x;
      }
    }
    if (best && (best.range.min !== null || best.range.max !== null)) out.size = best.range;
    if (stated) for (const key of cutRanges(out.size!, stated)) added.push({ part: "size", key, ...tallyOf(known.filter((c) => isNew(c) && inRange(c, key))) });
    if (blocked && !best?.enough) refused.push(blocked);
  }

  // A country can look good for its industries alone: inside the finished rule each has to hold up without them.
  const has = (c: Company, x: Judged) => (x.part === "size" ? inRange(c, x.key as SizeRange) : c[x.part] === x.key);
  for (let i = 0; !fresh && i < added.length; ) {
    const x = added[i]!;
    const inside = within(companies, out);
    const [own, others] = [tallyOf(inside.filter((c) => has(c, x))), tallyOf(inside.filter((c) => !has(c, x)))];
    if (sum(own) >= ICP_LIMITS.minAdded && rate(own) >= ICP_LIMITS.poorRate * rate(others)) {
      i++;
      continue;
    }
    added.splice(i, 1);
    refused.push({ ...x, why: sum(own) < ICP_LIMITS.minAdded ? "few" : "poor" });
    if (x.part === "size") out.size = rule.size;
    else out[x.part] = out[x.part]!.filter((k) => k !== x.key);
    if (x.part === "size") for (let k = added.length - 1; k >= 0; k--) if (added[k]!.part === "size") added.splice(k, 1);
    i = 0;
  }
  for (const x of fresh ? [] : added) {
    const may = shareRange(x.won, sum(x)).low;
    if (may < bar) x.may = may;
  }
  return { rule: out, added, refused };
}

/** A profile with something dropped is clear enough to recommend: what is left wins far more often, all year, and still holds most of the wins and of the money. */
export function clear(companies: readonly Company[], rule: Rule, stated: Rule, priced: boolean): boolean {
  const inside = within(companies, rule);
  const outside = companies.filter((c) => PARTS.some((p) => placed(c, rule, p) === false));
  const [a, b] = [tallyOf(inside), tallyOf(outside)];
  const total = (cs: readonly Company[]) => worth(cs) * cs.length;
  return low(outside, inside) && steady(inside, outside, inside) && a.won >= ICP_LIMITS.focusHolds * (a.won + b.won) && a.won >= ICP_LIMITS.holds * tallyOf(within(companies, stated)).won
    && (!priced || total(inside) >= ICP_LIMITS.focusHolds * (total(inside) + total(outside)));
}
