/**
 * How a client's own words about its customers are read (ORCHID-745). A clause is a target only when gw knows every word
 * in it. These check both sides of that rule: what may never become a target, or be suggested as one, and the ordinary
 * sentences that must still be understood.
 */
import { expect, test } from "bun:test";
import { type Company, extend } from "../src/core/icp-evidence.ts";
import { barsIn, exclusionsIn, isKnownWord, parseStated } from "../src/core/icp-read.ts";
import { ruleSentence } from "../src/core/icp-rule.ts";

const US = "United States";
const CA = "Canada";
const [CO, RE, SW] = ["construction", "retail", "computer software"] as const;
const INDUSTRIES = [CO, RE, SW, "field services"];
const read = (text: string) => parseStated(text, INDUSTRIES);
const bars = (...words: string[]) => barsIn(words, INDUSTRIES);

/** A CRM where every market wins half its deals, so anything the words leave open is added. */
const EVERYWHERE: Company[] = [CO, RE, SW].flatMap((industries) =>
  [US, CA, "France"].flatMap((countries) =>
    [20, 120, 250, 800, 20_000].flatMap((size) => Array.from({ length: 12 }, (_, i) => ({ won: i % 2 === 0, quarters: [true, true, true, true], size: { lo: size, hi: size }, countries, industries })))),
);
const BANDS = [[1, 49], [50, 199], [200, 300], [301, 500], [501, 9_999], [10_000, Infinity]].map(([lo, hi]) => ({ lo: lo!, hi: hi! }));
/** Every market the finished profile holds: what was read as a target, and what gw would add to it. */
function offered(text: string) {
  const { rule } = read(text);
  const got = extend(EVERYWHERE, rule, BANDS, barsIn(rule.also, INDUSTRIES));
  return { read: rule, final: got.rule, added: got.added.length, markets: [...(got.rule.countries ?? []), ...(got.rule.industries ?? [])] };
}

test("the CRM used here does get markets added, when the words leave them open", () => {
  expect(offered("Construction in the United States, 50-500 employees").markets.sort()).toEqual([US, CA, "France", CO, RE, SW].sort());
});

/** What each rules out, and what may never be a target or a suggestion. */
const RULED_OUT: Array<[text: string, never: string[]]> = [
  ["Construction, 50-500 employees, everywhere but Canada", [CA]],
  ["Construction, 50-500 employees, anywhere but Canada", [CA]],
  ["Non-US construction companies, 50-500 employees", [US]],
  ["Construction, 50-500 employees, ex-US", [US]],
  ["United States, 50-500 employees, with the exception of retail", [RE]],
  ["United States, 50-500 employees; construction excluded", [CO]],
  ["United States; construction is excluded", [CO]],
  ["Construction in the United States; Canada is off limits", [CA]],
  ["Canada, France are off limits; construction in the United States", [CA, "France"]],
  ["Construction in the United States, 50-500 employees, unless they are retail", [RE]],
  ["United States; anything but construction", [CO]],
  ["United States; skip construction", [CO]],
  ["United States. Stay away from construction", [CO]],
  ["United States minus construction", [CO]],
  ["United States, apart from construction", [CO]],
  ["United States, aside from retail", [RE]],
  ["Construction rather than retail, United States", [RE]],
  ["Construction instead of retail, United States", [RE]],
  ["United States. Construction is not a fit", [CO]],
  ["United States; construction is out of scope", [CO]],
  ["United States; retail isn’t a good fit", [RE]],
  ["Construction in the United States. We don't sell to retail", [RE]],
  ["Construction in the United States (no retail)", [RE]],
  ["Neither retail nor construction, United States", [RE, CO]],
  ["Construction, 50-500 employees; exclude software", [SW]],
  ["Construction in the United States. Canada is a stretch", [CA]],
  ["Construction in the United States. We lose in Canada", [CA]],
  ["Formerly retail; construction in the United States", [RE]],
  ["Negative ICP: retail; construction", [RE]],
  ["Poor fit: retail, Canada", [RE, CA]],
  ["Do-not-target: retail", [RE]],
  ["Red flags: Canada", [CA]],
  ["Disqualifiers: retail", [RE]],
  ["Avoid: Canada", [CA]],
  ["Construction in the United States, 50-500 employees. Not a fit\nRetail", [RE]],
  ["Construction, United States\nRed flags\nRetail\nCanada", [RE, CA]],
  // A heading gw doesn't know says nothing good about its lines.
  ["- Construction, United States\n\n**Not a fit**\n- Retail\n- Canada", [RE, CA]],
  ["- Construction, United States\n\n**Exclusions**\n- Retail\n- Canada", [RE, CA]],
  ["- Construction, United States\n\nWe lose here\n- Retail\n- Canada", [RE, CA]],
  ["- Construction, United States\n\n## Graveyard\nRetail\n\nCanada", [RE, CA]],
  ["- Construction, United States\n- Tier 3\n  - Retail\n  - Canada", [RE, CA]],
  ["Tier 1: construction, United States. Tier 3: retail, Canada", [RE, CA]],
  ["| Attribute | Target | Avoid |\n|---|---|---|\n| Industry | Construction | Retail |\n| Country | US | Canada |", [RE, CA]],
  ["| Attribute | Target | Someday |\n|---|---|---|\n| Industry | Construction | Retail |\n| Country | US | Canada |", [RE, CA]],
  // Laid out so the "no" and what it rules out are apart.
  ["Construction companies in the United States, 50-500 employees.\n\nNot a fit:\n\nRetail, Canada", [RE, CA]],
  ["Construction, United States.\n\nNot a fit:\n\nRetail\n\nCanada", [RE, CA]],
  ["Construction, United States.\n\nTier 3:\n\nRetail\n- Canada", [RE, CA]],
  ["Construction, United States.\nWe do not sell to companies in retail,\nCanada or France.", [RE, CA, "France"]],
  ["Construction, United States.\nWe do not sell to companies in\nretail or\n\nCanada.", [RE, CA]],
  ["Construction, United States.\nWe never sell to anyone in the wide world of retail, whoever asks\nCanada and France come up often", [RE, CA, "France"]],
  ["- Construction, United States\n- Never retail,\n  Canada", [RE, CA]],
  ["Construction, United States\nNo retail\nCanada", [RE, CA]],
  ["- Construction, United States\n- Avoid:\n- Retail\n- Canada", [RE, CA]],
  ["- Construction\n- Avoid:\n- Retail\n- Countries: Canada", [RE, CA]],
  ["- Construction, United States\n- Avoid:\n  - Retail\n- Canada", [RE, CA]],
  ["Avoid:\n- Retail\nCanada", [RE, CA]],
  ["Construction in the United States. North America excl. Canada", [CA]],
  ["Construction. North America ex. Canada", [CA]],
  ["Construction, excl. Canada", [CA]],
  ["Construction in the United States, 50-500 employees. Retail. Not a fit.", [RE]],
  ["Construction in the United States, 50-500 employees. Not a fit. Retail.", [RE]],
  ["Construction in the United States.\nRetail.\nNot a fit.", [RE]],
  ["Construction in the United States.\n\nNever.\nRetail and Canada", [RE, CA]],
  ["- Construction in the United States\n- Canada\n- Not a fit", [CA]],
  ["Construction in the United States. Retail. We don't sell to them.", [RE]],
  ["Construction in the United States. Retail. Hard pass.", [RE]],
  ["| Industry | Sell? |\n|---|---|\n| Construction | yes |\n| Retail | no |", [RE]],
];

test("a market the words rule out, or may, is never a target and never suggested", () => {
  const wrong = RULED_OUT.flatMap(([text, never]) => offered(text).markets.filter((m) => never.includes(m)).map((m) => `${m} from: ${text}`));
  expect(wrong).toEqual([]);
});

test("\"US only\", \"only in Canada\" and \"outside the US\" mean that place and no other", () => {
  for (const [text, only] of [
    ["Construction, 50-500 employees, US only", US], ["Construction, 50-500 employees, only in Canada", CA], ["Construction, exclusively in the United States", US],
    ["Construction in the United States. We do not work with companies outside the US", US], ["US construction companies; no companies outside the US", US],
    ["Construction, 50-500 employees; exclude companies outside Canada", CA], ["Construction. Never sell to companies not based in the US", US],
  ] as const) expect([text, offered(text).final.countries]).toEqual([text, [only]]);
  expect(offered("Construction only, United States").final.industries).toEqual([CO]);
  expect(offered("Construction, 50-500 employees only").final.size).toEqual({ min: 50, max: 500 });
  // It closes the places alone: another industry is still open.
  const usOnly = read("Construction, 50-500 employees, US only").rule.also;
  expect([bars(...usOnly).only, bars(...usOnly).unsettled]).toEqual([{ countries: [US] }, []]);
  expect(offered("Construction, 50-500 employees, US only").final.industries).toContain(RE);
  // A region gw has no list for: said, and no country is suggested in its place.
  expect(read("Construction in EMEA").unread.countries).toBe('it names a region, "EMEA", without its countries');
  expect(offered("Construction in EMEA").final.countries).toBeNull();
});

test("an excluded size never becomes the limit, moves it or comes back as a suggestion", () => {
  for (const [text, size, out] of [
    ["Construction, 50-500 employees; exclude 1-49", { min: 50, max: 500 }, { min: 1, max: 49 }],
    ["Construction, 50-500 employees but not 200-300", { min: 50, max: 500 }, { min: 200, max: 300 }],
    ["Construction, 50-500 employees; exclude 10,000+ employees", { min: 50, max: 500 }, { min: 10_000, max: null }],
    ["Construction, 200+ employees; exclude companies under 500 employees", { min: 200, max: null }, { min: null, max: 499 }],
    ["Construction, over 50 employees. Never over 5,000 employees", { min: 51, max: null }, { min: 5_001, max: null }],
  ] as const) {
    const { rule } = read(text);
    expect([text, rule.size, bars(...rule.also).sizes]).toEqual([text, size, [out]] as never);
    const { min, max } = offered(text).final.size!;
    if (out.max !== null && out.max < size.min) expect(min!).toBeGreaterThan(out.max);
    if (out.min !== null && size.max !== null && out.min > size.max) expect(max ?? Infinity).toBeLessThan(out.min);
  }
  expect(bars("exclude companies under 50 employees or over 5,000 employees").sizes).toEqual([{ min: null, max: 49 }, { min: 5001, max: null }]);
});

/** Ordinary sentences: every one has to be understood in full, with nothing left in doubt. */
const ORDINARY: Array<[text: string, limits: string]> = [
  ["Construction companies in the United States with 50 to 500 employees", `50-500 | ${US} | ${CO}`],
  ["We sell to construction and retail companies in the US and Canada", ` | ${US},${CA} | ${CO},${RE}`],
  ["US-based construction firms, 51-500 employees", `51-500 | ${US} | ${CO}`],
  ["Our ideal customers are retail businesses headquartered in Canada.", ` | ${CA} | ${RE}`],
  ["Mid-market construction companies in the US, 200-2,000 employees", `200-2000 | ${US} | ${CO}`],
  ["Construction or retail, 50+ employees, US and Canada", `50-null | ${US},${CA} | ${CO},${RE}`],
  ["We focus on the construction industry in North America, typically 100 to 1,000 employees", `100-1000 | ${US},${CA} | ${CO}`],
  ["Industries: construction, retail\nGeography: US, Canada\nEmployees: 50-500", `50-500 | ${US},${CA} | ${CO},${RE}`],
  ["**Industry:** Construction\n**HQ country:** United States\n**Company size:** 50-500 employees", `50-500 | ${US} | ${CO}`],
  ["## Target\n- Construction\n- United States\n- 50-500 employees", `50-500 | ${US} | ${CO}`],
  ["**Ideal customers**\n- Construction\n- Retail\n\n**Locations**\n- Canada", ` | ${CA} | ${CO},${RE}`],
  ["| Attribute | Value |\n|---|---|\n| Industry | Construction |\n| Employees | 50-500 |\n| Country | US |", `50-500 | ${US} | ${CO}`],
  ["- Firmographics: field services, 200–2,000 employees, US and Canada.\n- Disqualifiers: existing customers", `200-2000 | ${US},${CA} | field services`],
  ["Not only construction but also retail in the United States", ` | ${US} | ${CO},${RE}`],
  ["no more than 500 employees, construction", `null-500 | | ${CO}`],
  ["Less than 500 employees, no fewer than 50 employees", "50-499 | | "],
  ["Construction, 50-500 employees, without an in-house marketing team, in the United States", `50-500 | ${US} | ${CO}`],
  ["We sell to construction companies in the\nUnited States with 50-500 employees", `50-500 | ${US} | ${CO}`],
  ["Construction and retail companies with 50-500 employees that are based\nin the United States or Canada.", `50-500 | ${US},${CA} | ${CO},${RE}`],
  ["Construction\nUnited States\n50-500 employees", `50-500 | ${US} | ${CO}`],
  ["- Avoid:\n- existing customers\n\nTarget:\n- Construction\n- United States", ` | ${US} | ${CO}`],
  ["VP Operations at US construction companies with 50-500 employees", `50-500 | ${US} | ${CO}`],
  ["Construction in the United States, 50-500 employees; must run Salesforce; at least two depots", `50-500 | ${US} | ${CO}`],
];
const limitsOf = ({ size, countries, industries }: ReturnType<typeof read>["rule"]) => `${size ? `${size.min}-${size.max}` : ""} | ${countries ?? ""} | ${industries ?? ""}`.replace(/ \|  \|/, " | |");

test("plain target sentences are understood in full", () => {
  for (const [text, limits] of ORDINARY) {
    const { rule, unread, headings } = read(text);
    const doubts = bars(...rule.also).unsettled;
    expect([text, limitsOf(rule), unread, headings, doubts]).toEqual([text, limits, {}, [], text.includes("marketing team") ? ["without an in-house marketing team"] : []]);
  }
});

/** The same words every run: a failure has to come back. */
function randomWords(count: number): string[] {
  let x = 745;
  const next = (n: number) => (x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0) % n;
  return Array.from({ length: count }, () => Array.from({ length: 3 + next(7) }, () => String.fromCharCode(97 + next(26))).join(""));
}

test("any word gw doesn't know, beside a market, keeps that market out and stops every suggestion", () => {
  const sentences: Array<[string, Record<string, string>]> = [
    ["{Construction} companies in the {United States} with 50-500 employees", { Construction: CO, "United States": US }],
    ["We sell to {construction} firms, 50-500 employees, in {Canada}", { construction: CO, Canada: CA }],
    ["Industry: {retail}\nCountry: {US}", { retail: RE, US }],
  ];
  const real = ["barely", "hardly", "unlike", "despite", "formerly", "someday", "stretch", "pass", "bye", "lost", "stopped", "pausing", "versus", "beware", "nope", "franchise", "pre", "post", "anti", "ex", "non"];
  const words = [...real, ...randomWords(60)].filter((w) => !isKnownWord(w));
  expect(words.length).toBeGreaterThan(75);
  const wrong: string[] = [];
  let tried = 0;
  for (const word of words) {
    for (const [sentence, markets] of sentences) {
      for (const [market, key] of Object.entries(markets)) {
        for (const placed of [`${word} ${market}`, `${market} ${word}`, `${word}-${market}`]) {
          tried++;
          const text = sentence.replace(`{${market}}`, placed).replace(/[{}]/g, "");
          const got = offered(text);
          if (got.added || got.markets.includes(key)) wrong.push(text);
        }
      }
    }
  }
  expect(tried).toBeGreaterThan(1_300);
  expect(wrong).toEqual([]);
}, 60_000);

test("what can't be read as a limit says why, and is kept in words", () => {
  expect(read("B2B software or fintech, 50-1,000 employees, billing country US or Canada; exclude agencies, education and government").rule).toEqual({
    size: { min: 50, max: 1000 }, countries: [US, CA], industries: null, also: ["B2B software or fintech", "exclude agencies, education and government"],
  });
  // The blank template states nothing; "us" is a word.
  expect(read("- Firmographics (industry, headcount, geography, revenue):\n- Disqualifiers:")).toEqual({ rule: { size: null, countries: null, industries: null, also: [] }, unread: {}, headings: [] });
  expect(read("Companies that buy from us").rule.countries).toBeNull();
  const two = read("SMB 10-50 employees; enterprise 1,000+ employees in EMEA");
  expect(two.unread).toEqual({ size: "it states 2 different sizes (10–50 employees; 1,000 or more employees)", countries: 'it names a region, "EMEA", without its countries' });
  expect(two.rule).toMatchObject({ size: null, countries: null });
  expect(two.rule.also).toContain("10–50 employees or 1,000 or more employees");
  // Doubt about one market takes nothing from what another clause says plainly.
  expect(read("We lose in Canada; construction in the United States").rule).toMatchObject({ countries: [US], industries: [CO] });
  // A heading gw doesn't know is named, with what it was about.
  const tiers = read("Tier 1\n- Construction\nTier 3\n- Retail");
  expect([tiers.headings, tiers.rule]).toEqual([["Tier 1", "Tier 3"], { size: null, countries: null, industries: null, also: ["Tier 1: Construction", "Tier 3: Retail"] }]);
});

test("every condition is kept in full, however many and however long, and a saved sentence reads back as its rule", () => {
  const long = `never contact union contractors, ${"or anyone who has asked us to stop writing to them, ".repeat(12)}or their parent companies`;
  const many = ["exclude agencies", "exclude schools", "no resellers", "must run Salesforce", "has a fleet", "owns its depots", "private equity backed", "US only", "no companies outside the US", long, "Tier 3: Canada"];
  const { rule } = read(`51-500 employees, ${US}; ${many.join("; ")}`);
  expect(rule.also).toEqual(many);
  const sentence = ruleSentence(rule);
  for (const x of many) expect(sentence).toContain(x);
  expect(read(sentence).rule.also).toEqual(many);
  for (const [text] of [...ORDINARY, ...RULED_OUT]) {
    const { rule: before } = read(text);
    const again = read(ruleSentence(before)).rule;
    expect([text, limitsOf(again), again.also]).toEqual([text, limitsOf(before), before.also]);
  }
});

test("what is under a \"no\" keeps it, whatever its own first word is", () => {
  expect(read("Construction. Not a fit: dropshippers, marketplaces").rule.also).toEqual(["exclude dropshippers, marketplaces"]);
  expect(read("Construction\n\nNot a fit:\n- blockchain startups\n- Without a sales team\n- no website\n- Exclude agencies").rule.also).toEqual(["exclude blockchain startups", "Not a fit: Without a sales team", "Not a fit: no website", "Exclude agencies"]);
  // Signs to reach a company by are no limit, and no line among them heads the next.
  const signs = read("**Industry**: Construction\n\n**Signals**\n- Recently raised funding\n- Hiring SDRs");
  expect([signs.rule.also, signs.headings, bars(...signs.rule.also).unsettled]).toEqual([["Signals: Recently raised funding", "Signals: Hiring SDRs"], [], []]);
});

test("an exclusion ends where a new limit starts, and keeps what it is about", () => {
  expect(read(`construction, 51-500 employees without an in-house marketing team, in the ${US}`).rule).toEqual({ size: { min: 51, max: 500 }, countries: [US], industries: [CO], also: ["without an in-house marketing team"] });
  expect(read("51-500 employees in Canada, not in the US").rule).toMatchObject({ countries: [CA], also: ["not in the US"] });
  expect(read("Buyers must not use Oracle").rule.also).toEqual(["Buyers must not use Oracle"]);
});

test("an exclusion is settled only by whole, known names", () => {
  expect(bars("not in the US")).toMatchObject({ countries: [US], unsettled: [] });
  expect(bars("exclude construction and Germany")).toMatchObject({ countries: ["Germany"], industries: [CO], unsettled: [] });
  expect(bars("exclude our customers and competitors").unsettled).toEqual([]);
  // One that gw knows is ruled out whatever the other is.
  expect(bars("exclude construction and schools")).toMatchObject({ industries: [CO], unsettled: ["exclude construction and schools"] });
  for (const x of ["exclude healthcare", "no agencies", "never union contractors", "Canada is a stretch", "with retail partners"]) expect(bars(x).unsettled).toEqual([x]);
  expect(bars("must run Salesforce", "VP Operations", "$10M+ revenue").unsettled).toEqual([]);
  // The same answer however often it is asked.
  for (let i = 0; i < 3; i++) expect(bars("exclude our customers").unsettled).toEqual([]);
});

test("how a rule is applied is searched for what it rules out", () => {
  expect(exclusionsIn("Audience aud_1 minus the Do Not Target list; never include franchises.\nUse the size field. US only")).toEqual(["Audience aud_1 minus the Do Not Target list", "never include franchises", "US only"]);
  expect(exclusionsIn("Filter on employee count and country")).toEqual([]);
});
