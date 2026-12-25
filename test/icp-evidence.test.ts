/** What may be dropped from a stated customer profile, and when dropping is recommended (ORCHID-745). */
import { afterAll, afterEach, expect, test } from "bun:test";
import { type Factory, loadClient } from "../src/core/factory.ts";
import { approvedProfile, ICP_STANDARD, icpPart } from "../src/core/icp.ts";
import { type Band, type Company, focusOn, ICP_LIMITS, shareRange } from "../src/core/icp-evidence.ts";
import type { Rule } from "../src/core/icp-rule.ts";
import { setStandard } from "../src/core/standards.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";
import { fakeCrm, type Scenario } from "./icp-clay.ts";

const made: TempFactory[] = [];
const before = process.env.GW_CLAY_BIN;
afterEach(() => {
  if (before === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = before;
});
afterAll(() => made.forEach((t) => t.cleanup()));

async function read(name: Scenario["name"], stated: string): Promise<{ f: Factory; collect: () => Promise<string[]>; fact: (key: string) => { says: string; evidence: string; ask?: { question: string; options: string[]; recommended: string } } }> {
  const t = tempFactory();
  made.push(t);
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeCrm(t.f.root, { name }).bin;
  setStandard(t.f, "acme", { key: ICP_STANDARD, rule: stated });
  const collect = () => icpPart.collect(t.f, loadClient(t.f, "acme"));
  await collect();
  return { f: t.f, collect, fact: (key) => icpPart.section(t.f, "acme")!.facts.find((x) => x.key === key)! };
}

test("a stated industry and size that lose all year: focus is recommended, beside the wider and the stated profile, each with its numbers", async () => {
  const { f, collect, fact } = await read("losesWhereItSays", "Construction, 200-2,000 employees");
  const ask = fact("rule").ask!;
  expect(ask.options).toEqual([
    "Focus on where it wins: 51–200 employees; Field Services or Hospital and Health Care. Holds 88% of past wins (51 of 58) and wins 62% of the companies inside (51 of 82).",
    "Widen the stated profile: 51–2,000 employees; Construction or Hospital and Health Care. Holds 81% of past wins (47 of 58) and wins 28% of the companies inside (47 of 167).",
    "Keep the stated profile: 200–2,000 employees; Construction. Holds 12% of past wins (7 of 58) and wins 7% of the companies inside (7 of 97).",
  ]);
  expect(ask.recommended).toBe(ask.options[0]!);
  expect(ask.question).toBe("Acme wins far less often in part of its stated profile: Construction and 201–2,000 employees. Most of its wins come from 51–200 employees; Field Services or Hospital and Health Care. Is the gap on purpose, such as moving upmarket, or should plays follow the wins?");
  expect(fact("industries").evidence).toContain("Won far less often than the rest, all year: Construction (7 won, 90 lost). Won far more often: Field Services (11 won, 1 lost), Hospital and Health Care (40 won, 30 lost). Field Services is a small group, but clearly ahead even allowing for chance.");
  expect(fact("rule").evidence).toContain("The sizes and industries it wins least in are mostly the same companies, so the deals can't say which of them is the cause.");
  // A person may take any of the three. What they turned down isn't asked again, nor is widening the narrow one they chose.
  icpPart.accept(f, "acme", { rule: "wider" }, "dana");
  expect(approvedProfile(f, "acme")!.rule).toMatchObject({ size: { min: 51, max: 2000 } });
  await collect();
  expect(fact("rule").ask).toBeUndefined();
  icpPart.accept(f, "acme", { rule: "focus" }, "dana");
  expect(approvedProfile(f, "acme")).toMatchObject({ rule: { size: { min: 51, max: 200 }, industries: ["hospital and health care", "field services"] }, cut: { count: 82 } });
  await collect();
  expect(fact("rule").ask).toBeUndefined();
});

test("a person who chose the narrow profile isn't asked to widen it at the next reading", async () => {
  const { f, collect, fact } = await read("twoMarkets", "Construction, 200-2,000 employees");
  expect(fact("rule").ask!.recommended).toStartWith("Focus on where it wins: 51–200 employees; Hospital and Health Care. Holds 54% of past wins");
  icpPart.accept(f, "acme", { rule: fact("rule").ask!.recommended }, "dana");
  await collect();
  expect(fact("rule")).toMatchObject({ says: "Companies with 51–200 employees; industry: Hospital and Health Care." });
  expect(fact("rule").ask).toBeUndefined();
});

const keeps: Array<[string, Scenario["name"], string, { size?: [number, number]; industries: string[]; note?: string }]> = [
  ["a market just entered, with nine closed deals", "newMarket", "Hospital and Health Care, 1,000-5,000 employees", { size: [1000, 5000], industries: ["Hospital and Health Care"], note: "Too few to judge, so kept: Hospital and Health Care (1 won, 8 lost)." }],
  ["a market entered five months ago, with many quick losses", "newMarketFast", "Hospital and Health Care, 1,000-5,000 employees", { size: [1000, 5000], industries: ["Hospital and Health Care"], note: "one quarter explains it or its deals are too recent, so kept: Hospital and Health Care (2 won, 48 lost)" }],
  ["losses that all came in one bad quarter", "badQuarter", "Construction, 200-2,000 employees", { size: [200, 2000], industries: ["Construction"], note: "so kept: Construction (9 won, 54 lost)" }],
  ["a bad quarter among ordinary ones", "badQuarterMild", "Construction, 200-2,000 employees", { size: [200, 2000], industries: ["Construction"], note: "so kept: Construction (18 won, 52 lost)" }],
  ["only won deals recorded", "wonOnly", "Construction, 200-2,000 employees", { size: [200, 2000], industries: ["Construction"] }],
  ["losses recorded by one team only", "lossesInOnePlace", "Field Services or Construction", { industries: ["Field Services", "Construction"] }],
  ["15 closed deals", "fifteen", "Construction, 200-2,000 employees", { size: [200, 2000], industries: ["Construction"] }],
  ["a stated profile that is right, one half weaker than the other", "right", "Field Services or Construction, 200-2,000 employees", { size: [200, 2000], industries: ["Field Services", "Construction"] }],
];
for (const [what, scenario, stated, kept] of keeps) {
  test(`never proposes dropping what was stated: ${what}`, async () => {
    const { f, fact } = await read(scenario, stated);
    expect((fact("rule").ask?.options ?? []).filter((o) => o.startsWith("Focus"))).toEqual([]);
    if (kept.note) expect(fact("industries").evidence).toContain(kept.note);
    icpPart.accept(f, "acme", {}, "dana");
    const rule = approvedProfile(f, "acme")!.rule;
    for (const x of kept.industries) expect(rule.industries).toContain(x.toLowerCase());
    if (kept.size) expect([rule.size!.min! <= kept.size[0], rule.size!.max! >= kept.size[1]]).toEqual([true, true]);
  });
}

test("a profile nothing could be judged against says why, and counts nothing as judged", async () => {
  expect((await read("wonOnly", "Construction")).fact("rule").evidence).toContain("Nothing stated was judged for dropping: no lost deals are recorded.");
  const few = await read("fifteen", "Construction");
  expect(few.fact("rule").evidence).toContain("with 15 companies that closed a deal, there are too few to judge");
  expect(few.fact("industries").evidence).not.toContain("Too few to judge");
  expect((await read("opaqueTypes", "200-2,000 employees")).fact("rule").evidence).toContain("renewals and expansions may be mixed in");
});

test("a country whose losses come from an industry that is dropped anyway is kept when its other companies buy", async () => {
  const { fact } = await read("notTheCause", "Field Services or Construction in the United States or Canada");
  expect(fact("rule").ask!.recommended).toStartWith("Focus on where it wins: United States or Canada; Field Services. Holds 96% of past wins");
});

// The judging alone: no Clay.

const BANDS: Band[] = [{ lo: 1, hi: 50 }, { lo: 51, hi: 200 }, { lo: 201, hi: 500 }, { lo: 501, hi: 1000 }, { lo: 1001, hi: 5000 }];
const group = (industry: string, size: number, won: number, lost: number): Company[] =>
  Array.from({ length: won + lost }, (_, i) => ({ won: i < won, quarters: [0, 1, 2, 3].map((q) => (q === i % 4 ? i < won : null)), size: { lo: size, hi: size }, countries: "US", industries: industry }));
const rule = (over: Partial<Rule>): Rule => ({ size: null, countries: null, industries: null, also: [], ...over });
const focus = (companies: Company[], stated: Rule, wider = stated, barred: (k: string) => boolean = () => false) => focusOn(companies, stated, wider, BANDS, barred);

test("29 companies are never dropped, however bad; 30 are", () => {
  const rest = group("a", 100, 40, 40);
  const few = focus([...rest, ...group("b", 100, 0, 29)], rule({ industries: ["a", "b"] }));
  expect(few.rule).toBeNull();
  expect(few.parts.industries.few).toEqual([{ key: "b", won: 0, lost: 29 }]);
  expect(focus([...rest, ...group("b", 100, 0, 30)], rule({ industries: ["a", "b"] })).rule!.industries).toEqual(["a"]);
});

test("a weaker industry, won over half as often as the rest, is ordinary variation", () => {
  expect(focus([...group("a", 100, 200, 200), ...group("b", 100, 108, 292)], rule({ industries: ["a", "b"] })).rule).toBeNull();
  expect(focus([...group("a", 100, 200, 200), ...group("b", 100, 80, 320)], rule({ industries: ["a", "b"] })).rule!.industries).toEqual(["a"]);
});

test("a group isn't judged against others with no losses recorded", () => {
  expect(focus([...group("a", 100, 60, 0), ...group("b", 100, 6, 50)], rule({ industries: ["a", "b"] })).rule).toBeNull();
});

test("a focus that would leave out most of the wins is shown, not recommended", () => {
  const f = focus([...group("a", 100, 2, 60), ...group("b", 100, 30, 5), ...["c", "d", "e"].flatMap((k) => group(k, 100, 15, 45))], rule({ industries: ["a", "b"] }));
  expect(f).toMatchObject({ clear: false, rule: { industries: ["b"] } });
});

test("a gap that chance could explain drops nothing", () => {
  // 7% against 25%, on 30 and 80 companies: the two ranges overlap. On ten times as many they don't.
  const at = (times: number) => focus([...group("a", 100, 20 * times, 60 * times), ...group("b", 100, 2 * times, 28 * times)], rule({ industries: ["a", "b"] })).rule;
  expect(at(1)).toBeNull();
  expect(at(10)!.industries).toEqual(["a"]);
});

test("a small group is added only when its record is lopsided, never when it is excluded or tiny", () => {
  const base = [...group("a", 100, 30, 60), ...group("b", 100, 2, 60)];
  const with_ = (won: number, lost: number, barred?: (k: string) => boolean) => focus([...base, ...group("c", 100, won, lost)], rule({ industries: ["a", "b"] }), undefined, barred).parts.industries.added.map((x) => x.key);
  expect(with_(22, 2)).toEqual(["c"]);
  // Over twice the others' rate, on 12 companies: chance could do that.
  expect(with_(6, 6)).toEqual([]);
  expect(with_(9, 0)).toEqual([]);
  expect(with_(22, 2, (k) => k === "c")).toEqual([]);
});

test("the size range follows where wins outnumber losses, not the span from the smallest win to the largest", () => {
  const companies = [...group("a", 20, 1, 10), ...group("a", 120, 40, 30), ...group("a", 300, 1, 11), ...group("a", 800, 2, 24), ...group("a", 1500, 4, 50)];
  expect(focus(companies, rule({ size: { min: 200, max: 2000 } })).rule!.size).toEqual({ min: 51, max: 200 });
  // A band in the middle that does fine is not swept out with its poor neighbours.
  const fine = [...group("a", 120, 40, 30), ...group("a", 300, 1, 40), ...group("a", 800, 6, 5), ...group("a", 1500, 1, 40)];
  const kept = focus(fine, rule({ size: { min: 201, max: 2000 } }));
  expect(kept.rule!.size!.max).toBe(1000);
});

test("dropping an industry doesn't widen the sizes unless the new ones win far more often", () => {
  const companies = [...group("a", 300, 40, 60), ...group("a", 100, 12, 15), ...group("b", 300, 2, 60)];
  expect(focus(companies, rule({ size: { min: 201, max: 1000 }, industries: ["a", "b"] })).rule).toMatchObject({ industries: ["a"], size: { min: 201, max: 1000 } });
});

test("a stated size with no closed deals is never cut by itself", () => {
  // 501–1,000 and 1,001–5,000 have none; 201–500 loses and 51–200 wins.
  const b = [...group("b", 100, 2, 60)];
  expect(focus([...group("a", 300, 40, 60), ...b], rule({ size: { min: 51, max: 5000 }, industries: ["a", "b"] })).rule!.size!.max).toBe(5000);
});

test("when the wins are spread out, what is recommended is the wider profile without what was dropped", () => {
  const spread = ["b", "c", "d", "e"].flatMap((k) => group(k, 100, 20, 30));
  const f = focus([...group("a", 100, 2, 60), ...spread], rule({ industries: ["a", "b"] }), rule({ industries: ["a", "b", "c", "d", "e"] }));
  expect(f).toMatchObject({ clear: true, rule: { industries: ["b", "c", "d", "e"] } });
  // Too little left to stand on: shown, not recommended.
  expect(focus([...group("a", 100, 2, 60), ...spread], rule({ industries: ["a", "b"] })).clear).toBe(false);
});

test("a profile with nothing left after dropping stays as stated", () => {
  const f = focus([...group("a", 100, 2, 60), ...["b", "c", "d"].flatMap((k) => group(k, 100, 15, 25))], rule({ industries: ["a"] }));
  expect(f.rule).toBeNull();
});

test("the range of a share narrows with the sample", () => {
  const [few, many] = [shareRange(15, 30), shareRange(500, 1000)];
  expect(few.high - few.low).toBeGreaterThan(0.3);
  expect(many.high - many.low).toBeLessThan(0.07);
  expect(shareRange(0, 0)).toEqual({ low: 0, high: 1 });
  // What the comment on minClear says.
  expect(shareRange(22, 24).low).toBeGreaterThan(0.74);
  expect(ICP_LIMITS.minClear).toBe(10);
});
