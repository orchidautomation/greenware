/** What the deals can and can't settle about a stated customer profile (ORCHID-745): the judging alone, with no Clay. */
import { expect, test } from "bun:test";
import { type Band, clear, type Company, extend, ICP_LIMITS, judge, shareRange, without } from "../src/core/icp-evidence.ts";
import { type Bars, barsIn } from "../src/core/icp-read.ts";
import type { Rule } from "../src/core/icp-rule.ts";

const BANDS: Band[] = [{ lo: 1, hi: 50 }, { lo: 51, hi: 200 }, { lo: 201, hi: 500 }, { lo: 501, hi: 1000 }, { lo: 1001, hi: 5000 }];
const group = (industry: string, size: number, won: number, lost: number, more: Partial<Company> = {}): Company[] =>
  Array.from({ length: won + lost }, (_, i) => ({ won: i < won, quarters: [0, 1, 2, 3].map((q) => (q === i % 4 ? i < won : null)), size: { lo: size, hi: size }, countries: "US", industries: industry, ...more }));
const rule = (over: Partial<Rule>): Rule => ({ size: null, countries: null, industries: null, also: [], ...over });
const AB = rule({ industries: ["a", "b"] });
const deals = { priced: false, untyped: [] };
const drops = (companies: Company[], stated: Rule, read: Parameters<typeof judge>[3] = deals) => judge(companies, stated, BANDS, read).dropped.map((x) => x.key);
const why = (companies: Company[], stated: Rule, read: Parameters<typeof judge>[3] = deals) => judge(companies, stated, BANDS, read).kept.map((x) => [x.key, x.why]);
const NONE: Bars = barsIn([], []);
const adds = (companies: Company[], stated: Rule, bars = NONE) => extend(companies, stated, BANDS, bars).added.map((x) => x.key);

test("29 companies are never dropped, however bad; 30 are", () => {
  const rest = group("a", 100, 40, 40);
  expect(drops([...rest, ...group("b", 100, 0, 29)], AB)).toEqual([]);
  expect(why([...rest, ...group("b", 100, 0, 29)], AB)).toEqual([["b", "few"]]);
  expect(drops([...rest, ...group("b", 100, 0, 30)], AB)).toEqual(["b"]);
});

test("a weaker industry, won over half as often as the rest, is ordinary variation", () => {
  expect(drops([...group("a", 100, 200, 200), ...group("b", 100, 108, 292)], AB)).toEqual([]);
  expect(drops([...group("a", 100, 200, 200), ...group("b", 100, 80, 320)], AB)).toEqual(["b"]);
});

test("a group isn't judged against others with no losses recorded", () => {
  expect(drops([...group("a", 100, 60, 0), ...group("b", 100, 6, 50)], AB)).toEqual([]);
});

test("a gap that chance could explain drops nothing", () => {
  // 7% against 25%, on 30 and 80 companies: the two ranges overlap. On ten times as many they don't.
  const at = (times: number) => drops([...group("a", 100, 20 * times, 60 * times), ...group("b", 100, 2 * times, 28 * times)], AB);
  expect(at(1)).toEqual([]);
  expect(at(10)).toEqual(["b"]);
});

test("one bad quarter among ordinary ones drops nothing", () => {
  const bad = group("b", 100, 0, 22).map((c) => ({ ...c, quarters: [null, false, null, null] }));
  expect(why([...group("a", 100, 70, 30), ...group("b", 100, 18, 30), ...bad], AB)).toEqual([["b", "unsteady"]]);
});

const inCanada = { countries: "CA" };
const TWO = rule({ industries: ["a", "b"], countries: ["US", "CA"] });
test("each drop is judged outside the others, and stays when fewer than 30 companies are left", () => {
  const base = [...group("a", 100, 60, 40), ...group("b", 100, 3, 70), ...group("b", 100, 2, 60, inCanada)];
  expect(drops([...base, ...group("a", 100, 0, 29, inCanada)], TWO)).toEqual(["b"]);
  expect(why([...base, ...group("a", 100, 0, 29, inCanada)], TWO)).toEqual([["CA", "shadowed"]]);
  // With 60 companies of its own that lose as well, Canada is poor by itself.
  expect(drops([...base, ...group("a", 100, 2, 58, inCanada)], TWO)).toEqual(["b", "CA"]);
});

test("two that lose only together both stay: the deals can't say which is the reason", () => {
  const companies = [...group("a", 100, 60, 40), ...group("b", 100, 2, 80, inCanada)];
  expect(drops(companies, TWO)).toEqual([]);
  expect(why(companies, TWO)).toEqual([["b", "shadowed"], ["CA", "shadowed"]]);
});

test("a country that loses because of its industries stays, stated or not", () => {
  const companies = [...group("a", 100, 60, 40), ...group("b", 100, 1, 20), ...group("b", 100, 2, 60, inCanada), ...group("a", 100, 6, 4, inCanada)];
  expect(why(companies, rule({ countries: ["US", "CA"] }))).toEqual([["CA", "explained"]]);
});

test("a drop says when another part of the profile can't be told apart from it", () => {
  const { dropped } = judge([...group("a", 100, 60, 40), ...group("b", 800, 4, 80)], AB, BANDS, deals);
  expect(dropped.map((x) => [x.key, x.by])).toEqual([["b", "size"]]);
  expect(judge([...group("a", 100, 60, 40), ...group("b", 100, 4, 80)], AB, BANDS, deals).dropped[0]!.by).toBeUndefined();
});

test("what brings half as much money for each company as the rest stays", () => {
  const worth = (value: number) => [...group("a", 100, 40, 40).map((c) => ({ ...c, value: 1000 })), ...group("b", 100, 4, 76).map((c) => ({ ...c, value }))];
  expect(drops(worth(4_000), AB, { ...deals, priced: true })).toEqual(["b"]);
  expect(why(worth(6_000), AB, { ...deals, priced: true })).toEqual([["b", "money"]]);
  // With no amounts read, the money can't speak.
  expect(drops(worth(6_000), AB)).toEqual(["b"]);
});

test("wins with no known type stop a drop when they could turn it", () => {
  const companies = [...group("a", 100, 40, 40), ...group("b", 100, 4, 76)];
  expect(drops(companies, AB, { ...deals, untyped: group("b", 100, 5, 0) })).toEqual(["b"]);
  expect(why(companies, AB, { ...deals, untyped: group("b", 100, 40, 0) })).toEqual([["b", "untyped"]]);
  // The same when they are companies already counted as lost.
  expect(why(companies.map((c, i) => (c.industries === "b" && !c.won && i % 2 ? { ...c, maybeWon: true as const } : c)), AB)).toEqual([["b", "untyped"]]);
});

test("a stated range is cut only where the rest of it does well", () => {
  const size = (min: number, max: number) => rule({ size: { min, max } });
  expect(drops([...group("a", 120, 40, 30), ...group("a", 300, 40, 40), ...group("a", 800, 3, 60)], size(201, 1000))).toEqual([{ min: 501, max: 1000 }]);
  // All of it is poor: dropping half of a losing range is no profile.
  expect(drops([...group("a", 120, 40, 30), ...group("a", 300, 2, 40), ...group("a", 800, 3, 60)], size(201, 1000))).toEqual([]);
  // A band in the middle that does fine isn't swept out with its poor neighbours.
  const fine = [...group("a", 120, 40, 30), ...group("a", 300, 1, 40), ...group("a", 800, 6, 5), ...group("a", 1500, 1, 40)];
  expect(without(size(51, 5000), judge(fine, size(51, 5000), BANDS, deals).dropped).size!.max).toBeGreaterThanOrEqual(1000);
  // Nobody bought at 501–5,000 yet: no reason to cut it.
  expect(drops([...group("a", 300, 40, 60), ...group("b", 300, 2, 60)], rule({ size: { min: 51, max: 5000 }, industries: ["a", "b"] }))).toEqual(["b"]);
});

test("each market is added for its own record, never on the strength of another", () => {
  const stated = rule({ countries: ["US"] });
  const at = (country: string, won: number, lost: number) => group("a", 100, won, lost, { countries: country });
  const base = [...at("US", 40, 60), ...at("DE", 29, 10)];
  expect(adds([...base, ...at("FR", 30, 200)], stated)).toEqual(["DE"]);
  expect(adds([...base, ...at("FR", 30, 60)], stated)).toEqual(["FR", "DE"]);
  // A poor market with many wins doesn't stand in for a good one with fewer.
  expect(adds([...at("US", 40, 60), ...at("DE", 15, 5), ...at("FR", 45, 400)], stated)).toEqual(["DE"]);
  // Nine companies that all bought are too few to see that the rest wouldn't.
  expect(adds([...at("US", 40, 60), ...at("DE", 9, 0), ...at("FR", 30, 200)], stated)).toEqual([]);
});

test("a country whose wins are all in one industry isn't added beside another", () => {
  const stated = rule({ countries: ["US"], industries: ["a"] });
  const companies = [...group("a", 100, 60, 40), ...group("b", 100, 5, 20), ...group("b", 100, 40, 10, { countries: "DE" }), ...group("a", 100, 1, 30, { countries: "DE" })];
  // Germany wins on "b" alone. If "b" can't come in, neither can Germany.
  expect(extend(companies, stated, BANDS, { ...NONE, industries: ["b"] }).rule).toMatchObject({ countries: ["US"], industries: ["a"] });
  expect(extend(companies, stated, BANDS, NONE).rule).toMatchObject({ countries: ["US", "DE"], industries: ["a", "b"] });
});

test("sizes are added only while each does well by itself", () => {
  const stated = rule({ size: { min: 201, max: 500 } });
  const reach = (companies: Company[]) => extend(companies, stated, BANDS, NONE).rule.size;
  expect(reach([...group("a", 300, 10, 20), ...group("a", 100, 40, 60)])).toEqual({ min: 51, max: 500 });
  expect(reach([...group("a", 300, 10, 20), ...group("a", 100, 40, 900)])).toEqual({ min: 201, max: 500 });
  // The band beyond holds many wins too, at a rate nobody would choose.
  expect(reach([...group("a", 300, 10, 20), ...group("a", 100, 40, 60), ...group("a", 800, 30, 800)])).toEqual({ min: 51, max: 500 });
});

test("nothing ruled out is added, and nothing at all when an exclusion can't be matched", () => {
  const stated = rule({ industries: ["a"] });
  const companies = [...group("a", 100, 20, 20), ...group("b", 100, 30, 10), ...group("c", 100, 30, 10)];
  const known = ["a", "b", "c", "software"];
  expect(adds(companies, stated)).toEqual(["b", "c"]);
  expect(adds(companies, stated, { ...NONE, industries: ["b"] })).toEqual(["c"]);
  expect(adds(companies, stated, barsIn(["never software or our customers"], known))).toEqual(["b", "c"]);
  const { refused, added } = extend(companies, stated, BANDS, barsIn(["exclude agencies"], known));
  expect([added, refused.map((x) => [x.key, x.why])]).toEqual([[], [["b", "unsettled"], ["c", "unsettled"]]]);
  const sizes = [...group("a", 300, 10, 20), ...group("a", 100, 40, 60)];
  expect(adds(sizes, rule({ size: { min: 201, max: 500 } }), barsIn(["never under 100 employees"], known))).toEqual([]);
});

test("what was dropped never comes back as an addition", () => {
  const companies = [...group("a", 100, 10, 200), ...group("b", 100, 40, 20), ...group("c", 100, 9, 120)];
  const { dropped } = judge(companies, rule({ industries: ["a"] }), BANDS, deals);
  expect(dropped.map((x) => x.key)).toEqual(["a"]);
  const { rule: next, refused } = extend(companies, without(rule({ industries: ["a"] }), dropped), BANDS, NONE, { dropped });
  // Nor as something that wasn't good enough to add.
  expect([next.industries, refused.map((x) => x.key)]).toEqual([["b"], ["c"]]);
});

test("a profile that would leave out most of the wins, or of the money, isn't clear enough to recommend", () => {
  const companies = [...group("a", 100, 2, 60), ...group("b", 100, 30, 5), ...["c", "d", "e"].flatMap((k) => group(k, 100, 15, 45))];
  expect(clear(companies, rule({ industries: ["b"] }), AB, false)).toBe(false);
  const most = [...group("a", 100, 2, 60), ...group("b", 100, 40, 20)];
  expect(clear(most, rule({ industries: ["b"] }), AB, false)).toBe(true);
  expect(clear(most.map((c) => ({ ...c, value: c.industries === "a" ? 90_000 : 1000 })), rule({ industries: ["b"] }), AB, true)).toBe(false);
});

test("the range of a share narrows with the sample", () => {
  const [few, many] = [shareRange(15, 30), shareRange(500, 1000)];
  expect(few.high - few.low).toBeGreaterThan(0.3);
  expect(many.high - many.low).toBeLessThan(0.07);
  expect(shareRange(0, 0)).toEqual({ low: 0, high: 1 });
  expect(ICP_LIMITS.minAdded).toBe(10);
});

test("a drop is only suggested when its own win rate could still be half the rest's, whatever its size", () => {
  const may = (companies: Company[]) => judge(companies, AB, BANDS, deals).dropped.map((x) => [x.key, x.may && Math.round(100 * x.may)]);
  // Up to 22%, where the rest could be as low as 36%: still half as often.
  expect(may([...group("a", 100, 16, 14), ...group("b", 100, 3, 32)])).toEqual([["b", 22]]);
  // As few companies, and settled; more of them, and not.
  expect(may([...group("a", 100, 80, 20), ...group("b", 100, 0, 30)])).toEqual([["b", undefined]]);
  expect(may([...group("a", 100, 200, 200), ...group("b", 100, 80, 320)])).toEqual([["b", 24]]);
});

test("an addition is only suggested when it could win under half as often as the profile", () => {
  const added = (b: Company[]) => extend([...group("a", 100, 18, 18), ...b], rule({ industries: ["a"] }), BANDS, NONE).added.map((x) => [x.key, x.may && Math.round(100 * x.may)]);
  expect(added(group("b", 100, 26, 70))).toEqual([["b", 19]]);
  expect(added(group("b", 100, 20, 20))).toEqual([["b", undefined]]);
});

test("a part the client closes, or nothing it says for sure, is never added to", () => {
  const companies = [...group("a", 100, 20, 20), ...group("b", 100, 40, 40), ...group("a", 3000, 40, 40), ...group("a", 100, 40, 40, inCanada)];
  const stated = rule({ industries: ["a"], countries: ["US"], size: { min: 51, max: 200 } });
  expect(extend(companies, stated, BANDS, NONE).added.map((x) => x.part).sort()).toEqual(["countries", "industries", "size"]);
  const only = (over: Bars["only"]) => extend(companies, stated, BANDS, { ...NONE, only: over }).added.map((x) => x.part).sort();
  expect([only({ countries: ["US"] }), only({ industries: ["a"] }), only({ size: true })]).toEqual([["industries", "size"], ["countries", "size"], ["countries", "industries"]]);
  expect(extend(companies, stated, BANDS, { ...NONE, unsettled: ["b is a stretch"] }).added).toEqual([]);
  // With nothing stated as a limit, the words still hold.
  const fresh = (bars: Bars) => extend(companies, rule({}), BANDS, bars, { fresh: true }).rule;
  expect(fresh({ ...NONE, unsettled: ["b is a stretch"] })).toEqual(rule({}));
  expect(fresh({ ...NONE, sizes: [{ min: 1, max: null }] }).size).toBeNull();
});
