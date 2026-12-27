/**
 * The onboarding agent's reading of a client's own words, and what gw makes of it (ORCHID-745). The agent is played by
 * hand here: these check what the code accepts, refuses, shows and saves, never what a model would write.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { loadClient } from "../src/core/factory.ts";
import { approvedProfile, ICP_STANDARD, icpDecision, icpPart, previewCorrections } from "../src/core/icp.ts";
import { isFiller, parseStated } from "../src/core/icp-read.ts";
import { quoteProblems, readTogether } from "../src/core/icp-reading.ts";
import { onboardClient } from "../src/core/onboard.ts";
import { loadStandards } from "../src/core/standards.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";
import { cleanUp, client, entries, type Entry, g, keys, limits, made } from "./icp-agent.ts";
import { fakeCrm, type Scenario } from "./icp-clay.ts";
import { BY_A_MODEL, CA, CO, INDUSTRIES, RE, RESELLER, RULED_OUT, SW, TEN, US } from "./icp-profiles.ts";

// Each reading of the deals runs a fake `clay` process per page.
setDefaultTimeout(60_000);

cleanUp();
const read = (text: string, clauses: readonly Entry[], industries: readonly string[] = INDUSTRIES) => readTogether(text, entries(clauses), industries)!;

const markets = (r: { rule: { countries: string[] | null; industries: string[] | null } }) => [...(r.rule.countries ?? []), ...(r.rule.industries ?? [])];

test("the ten ordinary profiles are each read in full or asked about by the sentence, and none targets what it rules out", () => {
  for (const p of TEN) {
    const r = read(p.text, p.clauses, keys(p.clay));
    expect([p.text, limits(r.rule), r.doubt.flatMap((d) => d.lines), r.problems]).toEqual([p.text, p.asks ? " |  | " : p.limits, p.asks ? [p.asks] : [], []]);
    if (!p.asks) expect(r.unread).toEqual({});
    expect(markets(r).filter((x) => p.never.includes(x))).toEqual([]);
    // Another CRM: no industry is made up where Clay has no name for it.
    const other = read(p.text, p.clauses.map((c) => ({ ...c, industries: [], ...(c.industries?.length ? { about: ["industries" as const] } : {}) })), ["field services"]);
    expect([p.text, other.rule.industries, other.doubt.length > 0, "industries" in other.unread]).toEqual([p.text, null, true, true]);
  }
});

test("what a real model wrote from the prompt is read whole or asked about, and a market given up in plain words is ruled out", () => {
  for (const { of, clauses } of BY_A_MODEL) {
    const p = TEN[of]!;
    const given = clauses.at(-1)!.quote.includes("reseller");
    const r = read(given ? RESELLER : p.text, clauses, keys(p.clay));
    // The last says who its best customers are after the size and the country: an industry that comes back may be a second group.
    if (given) expect([limits(r.rule), r.doubt.flatMap((d) => d.lines)]).toEqual([" |  | ", expect.arrayContaining(["Construction companies with 51-500 employees in the United States.", "Best customers: general contractors and specialty trades."])]);
    else expect([p.text, limits(r.rule), r.doubt.flatMap((d) => d.lines), r.problems]).toEqual([p.text, p.asks ? " |  | " : p.limits, p.asks ? [p.asks] : [], []]);
    if (given) expect(r.settled.flatMap((s) => s.countries)).toEqual([CA]);
  }
  // A heading may be quoted for its "no" only where all below it is ruled out anyway, and only for that.
  const text = "## Avoid\n- Retail\n\n## Not sure\n- Construction";
  expect(quoteProblems(text, entries([{ quote: "Avoid", means: "never" }]), INDUSTRIES)).toEqual([]);
  for (const wrong of [{ quote: "Avoid", means: "target" }, { quote: "Avoid", means: "never", countries: [CA] }, { quote: "Not sure", means: "never" }, { quote: "Void", means: "never" }] as Entry[]) expect(quoteProblems(text, entries([wrong]), INDUSTRIES)).toHaveLength(1);
});

/** Ways an agent could cut a text up, to slip past what is said around a market. */
const CUTS: Record<string, (text: string) => string[]> = {
  lines: (t) => t.split("\n"),
  sentences: (t) => t.split(/\n|[.;:](?=\s|$)/),
  phrases: (t) => t.split(/\n|[.;:](?=\s|$)|,(?!\d)|\||\b(?:and|or)\b/),
  markets: (t) => t.split(/(\b(?:United States|US|Canada|France|North America|[Rr]etail|[Cc]onstruction|software|50-500 employees)\b)/),
};
const NAMED: Array<[RegExp, Partial<Entry>]> = [[/United States|\bUS\b/, { countries: [US] }], [/North America/, { countries: [US, CA] }], [/Canada/, { countries: [CA] }], [/France/, { countries: ["France"] }], [/retail/i, { industries: [RE] }], [/construction/i, { industries: [CO] }], [/software/, { industries: [SW] }], [/50-500/, { size: "50-500" }]];
/** An agent that takes every market it sees for a target. */
const greedy = (quotes: string[]): Entry[] => quotes.filter((q) => /[\p{L}\p{N}]/u.test(q)).map((quote) => {
  const found = NAMED.filter(([re]) => re.test(quote)).map(([, x]) => x);
  return found.length ? { quote, means: "target", countries: [...new Set(found.flatMap((x) => x.countries ?? []))], industries: found.flatMap((x) => x.industries ?? []), size: found.find((x) => x.size)?.size } : { quote, means: "note" };
});
/** What gw can't tell is a "no": a word outside its list of doubt, or a "no" that an own heading may have ended. */
const SHOWN = /after "Not a fit"|We lose|Formerly|Graveyard|Tier 3|Hard pass|stretch|Someday/;
test("an agent that calls every market a target never gets one past a \"no\", however it cuts the text up", () => {
  let tried = 0;
  for (const [text, out] of RULED_OUT) {
    for (const [cut, quotes] of Object.entries(CUTS)) {
      const r = readTogether(text, entries(greedy(quotes(text))), INDUSTRIES);
      tried++;
      // Quotes that run over a line aren't used at all.
      if (!r) continue;
      const wrong = markets(r).filter((x) => out.includes(x));
      // Words gw has no reason to doubt can only be shown to the person, each beside its whole line and heading.
      expect([text, cut, wrong.length > 0 && !r.lines.some((l) => SHOWN.test(`${l.heading} ${l.line}`))]).toEqual([text, cut, false]);
    }
  }
  expect(tried).toBe(RULED_OUT.length * 4);
});

test("a quote that isn't in one line of the client's words stops the whole reading", () => {
  const text = "Construction companies in the US.\nWe never sell to retail.";
  const whole: Entry[] = [{ quote: "Construction companies", means: "target", industries: ["Construction"] }, { quote: "in the US", means: "target", countries: [US] }, { quote: "We never sell to retail.", means: "never", industries: ["Retail"] }];
  expect([quoteProblems(text, entries(whole), INDUSTRIES), read(text, whole).problems, limits(read(text, whole).rule)]).toEqual([[], [], ` | ${US} | ${CO}`]);
  for (const quote of ["and in Canada", "in the US. We never sell", "Construction firms", "in the US"]) {
    const clauses: Entry[] = [...whole, { quote, means: "target", countries: [US] }];
    expect(quoteProblems(text, entries(clauses), INDUSTRIES)).toEqual([`"${quote}" isn't in one line of the profile word for word, or is quoted twice`]);
    expect(readTogether(text, entries(clauses), INDUSTRIES)).toBeNull();
  }
});

/** One thing the agent gets wrong, on a line of a profile that is otherwise read. */
const REFUSED: Array<[what: string, text: string, wrong: Entry[], why: string]> = [
  ["an industry Clay doesn't hold", "Dental clinics", [{ quote: "Dental clinics", means: "target", industries: ["Dentistry"] }], '"Dental clinics" (target): no company in Clay has the industry "Dentistry"'],
  ["a country that is none", "Nordic builders", [{ quote: "Nordic builders", means: "target", countries: ["Scandinavia"] }], '"Scandinavia" is no country gw knows'],
  ["a size the words don't give", "Mid-market builders", [{ quote: "Mid-market builders", means: "target", size: "200-2,000" }], 'it doesn\'t give the size "200-2,000"'],
  ["another size than the words give", "Shops with 50-500 employees", [{ quote: "with 50-500 employees", means: "target", size: "50-5,000" }], 'it doesn\'t give the size "50-5,000"'],
  ["a size made of revenue", "Shops doing $5M-$50M in revenue", [{ quote: "doing $5M-$50M in revenue", means: "target", size: "5-50" }], 'it doesn\'t give the size "5-50"'],
  ["a size that is no range", "Shops with 50-500 employees", [{ quote: "with 50-500 employees", means: "target", size: "medium" }], '"medium" isn\'t one size range'],
  ["a country the words don't name", "Shops in Canada", [{ quote: "in Canada", means: "target", countries: [CA, "France"] }], "it doesn't name France"],
  ["a target with nothing in it", "Family-run shops", [{ quote: "Family-run shops", means: "target" }], "it names no size, country or industry to target"],
  ["a \"no\" in a target", "no retail chains", [{ quote: "no retail chains", means: "target", industries: ["Retail"] }], 'it has "no" in it, and the reading doesn\'t say what that is about'],
  ["a \"no\" it leaves out", "Retail in Canada, not France", [{ quote: "Retail", means: "target", industries: ["Retail"] }, { quote: "in Canada", means: "target", countries: [CA] }], 'it has "not" in it'],
  ["a \"no\" it calls a note", "Canada: none", [{ quote: "Canada", means: "target", countries: [CA] }, { quote: "none", means: "note" }], 'it has "none" in it'],
  ["a \"no\" about nothing", "Canada: none", [{ quote: "Canada", means: "target", countries: [CA] }, { quote: "none", means: "never" }], "it says no without saying to what"],
  ["a \"no\" that only points", "Retail\n(we don't sell to these)", [{ quote: "Retail", means: "target", industries: ["Retail"] }, { quote: "we don't sell to these", means: "never" }], "it says no without saying to what"],
  ["a \"no\" on the line below", "- Retail\n  - never for us", [{ quote: "Retail", means: "target", industries: ["Retail"] }], 'it has "never" in it'],
  ["a \"no\" on the bullet above", "- Avoid\n  - Retail", [{ quote: "Avoid", means: "never", industries: ["Construction"] }, { quote: "Retail", means: "target", industries: ["Retail"] }], '"Retail" (target): it is under "Avoid"'],
  ["a sign", "Retail\nCanada 👎", [{ quote: "Retail", means: "target", industries: ["Retail"] }, { quote: "Canada", means: "target", countries: [CA] }], "a word or sign of doubt"],
  ["a word of doubt", "Retail, maybe Canada", [{ quote: "Retail", means: "target", industries: ["Retail"] }, { quote: "Canada", means: "target", countries: [CA] }], "a word or sign of doubt"],
  ["both wanted and ruled out", "Retail in Canada and shops in Canada", [{ quote: "Retail in Canada", means: "target", industries: ["Retail"], countries: [CA] }, { quote: "shops in Canada", means: "never", countries: [CA] }], `the reading both targets and rules out ${CA}`],
  ["a \"!\" for no", "Retail, !Canada", [{ quote: "Retail", means: "target", industries: ["Retail"] }, { quote: "Canada", means: "target", countries: [CA] }], "a word or sign of doubt"],
  ["a low mark", "| Market | Fit |\n| Retail | small |", [{ quote: "Retail", means: "target", industries: ["Retail"] }], "a word or sign of doubt"],
  ["a small fit", "Retail: small fit", [{ quote: "Retail", means: "target", industries: ["Retail"] }], "a word or sign of doubt"],
  ["a dash for a mark", "| Market | Fit | Accounts |\n| Retail | - | 12 |", [{ quote: "Retail", means: "target", industries: ["Retail"] }], "a word or sign of doubt"],
  ["two sizes", "Shops of 10-50 staff, chains of 200-500 employees", [{ quote: "10-50 staff", means: "target", size: "10-50" }, { quote: "200-500 employees", means: "target", size: "200-500" }], "the reading targets more than one size"],
];

test("a reading the words can't carry is refused as a whole: the agent is told why, and the lines become the question", () => {
  for (const [what, text, wrong, why] of REFUSED) {
    const r = read(`${text}\nFamily shops`, wrong);
    expect([what, r.problems.join("\n")]).toEqual([what, expect.stringContaining(why)]);
    expect([what, limits(r.rule), r.lines, r.doubt.flatMap((d) => d.lines)]).toEqual([what, " |  | ", [], [...text.split("\n").map((x) => x.trim()), "Family shops"]]);
  }
});

test("what is under a \"no\" is never a target, and gw's own plain reading isn't overruled in silence", () => {
  const text = "## Target\n- Construction\n- US\n\n## Never\n- Retail";
  const pushy = read(text, [{ quote: "Retail", means: "target", industries: ["Retail"] }]);
  expect([markets(pushy), pushy.rule.also, pushy.doubt, pushy.problems]).toEqual([[US, CO], ["exclude Retail"], [], ['"Retail" (target): it is under "Never"']]);
  expect(read("Construction\n\n## Unfit\n- Retail", [{ quote: "Retail", means: "target", industries: ["Retail"] }]).problems).toEqual(['"Retail" (target): it is under "Unfit"']);
  // It may know why a plain target isn't one: then a person says.
  const against = read(text, [{ quote: "Construction", means: "never", industries: [CO] }]);
  expect([markets(against), against.doubt.map((d) => d.heading)]).toEqual([[], ["Target"]]);
  // It can name what gw has no name for.
  const named = read("Construction\n\n## Never\n- family shops\n- schools", [{ quote: "family shops", means: "never", industries: ["Retail"] }]);
  expect([named.rule.also, named.settled[0], named.lines]).toEqual([["exclude family shops", "exclude schools"], { words: "exclude family shops", countries: [], industries: [RE], sizes: [], vague: false, only: {} }, [
    { heading: null, line: "Construction", says: ["target"], by: "gw", check: null },
    { heading: "Never", line: "- family shops", says: ['never: retail, from "family shops"'], by: "agent", check: null },
    { heading: "Never", line: "- schools", says: ["never"], by: "gw", check: null },
  ]]);
});

test("each thing read stands beside its whole line and heading, and whatever was left out of the line is named", () => {
  const says = (text: string, clauses: Entry[]) => read(text, clauses).lines.map(({ heading, line, says: x }) => ({ heading, line, says: x }));
  expect(says("Fashion retail in the United States. Running Shopify in EMEA. Not dropshippers.", [{ quote: "Fashion retail", means: "target", industries: ["Retail"] }, { quote: "in the United States", means: "target", countries: [US] }, { quote: "Not dropshippers.", means: "never", about: ["industries"] }])).toEqual([{
    heading: null, line: "Fashion retail in the United States. Running Shopify in EMEA. Not dropshippers.",
    says: ['target: retail, from "Fashion retail"', `target: ${US}, from "in the United States"`, 'never, in words only, because no filter checks it: "Not dropshippers"', 'left out: "EMEA", no target and not ruled out', 'in words only: "Running Shopify in EMEA"'],
  }]);
  // One sentence with something in it nobody can read is asked about, whole, beside what is settled.
  expect(says("Fashion retail in EMEA and the United States. Not dropshippers.", [{ quote: "Fashion retail", means: "target", industries: ["Retail"] }, { quote: "the United States", means: "target", countries: [US] }, { quote: "Not dropshippers.", means: "never", about: ["industries"] }])[0]!.says).toEqual(['never, in words only, because no filter checks it: "Not dropshippers"', 'asked about, because not all of it can be read: "Fashion retail in EMEA and the United States."']);
  // North America read as one of its two countries, and a market in the middle of a quote.
  expect(says("Fashion retail and construction in North America", [{ quote: "Fashion retail and construction", means: "target", industries: ["Retail"] }, { quote: "in North America", means: "target", countries: [US] }])[0]!.says).toContain('left out: "construction", "North America", no target and not ruled out');
  // The heading and the bullet above it are part of what is said, however plain the market looks to the agent.
  expect(read("## Graveyard\n- Old ones\n  - Retail", [{ quote: "Retail", means: "target", industries: ["Retail"] }]).doubt).toMatchObject([{ heading: "Graveyard", lines: ["- Old ones", "- Retail"] }]);
  // A "no" that points at other lines rules out what it names there.
  const points = read("Construction\nRetail\nCanada\n(we don't sell to these last two)", [{ quote: "Construction", means: "target", industries: [CO] }, { quote: "we don't sell to these last two", means: "never", industries: ["Retail"], countries: [CA] }]);
  expect([markets(points), points.problems]).toEqual([[CO], []]);
});

test("\"US only\" closes every other country, and an exclusion narrower than a market rules out only what it says", () => {
  const only = read("Building firms, US only", [{ quote: "Building firms", means: "target", industries: [CO] }, { quote: "US only", means: "target", countries: [US] }]);
  expect([only.settled, only.lines[0]!.says]).toEqual([[{ words: "Building firms, US only", countries: [], industries: [], sizes: [], vague: false, only: { countries: [US] } }], expect.arrayContaining(["never: any other country"])]);
  for (const [text, more] of [["No freight brokers in retail under 20 people", { industries: [RE], size: "under 20" }], ["No luxury retail", {}]] as const) {
    const r = read(`Building firms. ${text}`, [{ quote: "Building firms", means: "target", industries: [CO] }, { quote: text, means: "never", ...more } as Entry]);
    expect([text, r.problems, r.settled]).toEqual([text, [], [{ words: `Building firms. ${text}`, countries: [], industries: [], sizes: [], vague: true, only: {} }]]);
  }
});

const WORDY = "Canada was a push for us through 2024 before a reseller took it over";
const TEN_BULLETS = `## Target\n${["Construction", "United States", "50-500 employees", "Commercial shops", "Uses Procore", "Hiring estimators", "Family owned", WORDY, "Buyers: founders and owners", "Several job sites"].map((x) => `- ${x}`).join("\n")}`;
/** The same limits, each saying what it is about, so one that can't be read leaves the others standing. */
const WHERE = `Countries: ${WORDY}`;
const LABELLED = `## Target\n${["Industry: Construction", "Size: 50-500 employees", "Tools: Uses Procore", "Country: United States", WHERE, "Buyers: founders and owners"].map((x) => `- ${x}`).join("\n")}`;
const PUSHED: Entry[] = [{ quote: "Construction", means: "target", industries: ["Construction"] }, { quote: "United States", means: "target", countries: [US] }, { quote: "50-500 employees", means: "target", size: "50-500" }, { quote: WORDY, means: "target", countries: [CA] }];

test("a target whose line says more than gw can read is checked first, beside the whole line", async () => {
  const checks = (text: string, clauses: Entry[]) => [...new Set(read(text, clauses).lines.flatMap((l) => l.check ?? []))];
  const because = (what: string, lines: string) => `${what} only because the agent read ${lines}.`;
  // One line to look at. A plain line needs no check, and one with no target is no check either.
  expect(checks(LABELLED, PUSHED)).toEqual([because(`${CA} is a target`, `this line so: "${WHERE}"`)]);
  // Each line once, with all that was taken from it, and the "never" beside it.
  expect(checks("- Retail and construction shops, not Canada", [{ quote: "Retail and construction shops", means: "target", industries: ["Retail", "Construction"] }, { quote: "not Canada", means: "never", countries: [CA] }])).toEqual([because("retail and construction are targets", 'this line so: "Retail and construction shops, not Canada". It took this for a "never": "not Canada"')]);
  // What is nested under it, or runs on from it, is the same thing said.
  expect(checks("- Construction\n- Canada\n  - handed to a reseller", [{ quote: "Construction", means: "target", industries: [CO] }, { quote: "Canada", means: "target", countries: [CA] }])).toEqual([because(`${CA} is a target`, 'these lines so: "Canada" / "handed to a reseller"')]);
  expect(checks("Construction\nCanada.\nHanded to a reseller", [{ quote: "Construction", means: "target", industries: [CO] }, { quote: "Canada", means: "target", countries: [CA] }])).toEqual([because(`${CA} is a target`, 'these lines so: "Canada" / "Handed to a reseller"')]);
  // So is the heading: where only that is unread, its lines are one check.
  expect(checks("## Locations\n- Canada\n- Retail", [{ quote: "Canada", means: "target", countries: [CA] }, { quote: "Retail", means: "target", industries: [RE] }])).toEqual([because(`${CA} and retail are targets`, 'these lines under "Locations" so: "Canada" / "Retail"')]);
  // So are names gw doesn't know, each with what the agent made of it. One that adds words to a market is a line of its own.
  expect(checks("## Our territory\n- 50-200\n- Shops\n- Canada\n- France via reseller", [{ quote: "50-200", means: "target", size: "50-200" }, { quote: "Shops", means: "target", industries: [RE] }, { quote: "Canada", means: "target", countries: [CA] }, { quote: "France via reseller", means: "target", countries: ["France"] }])).toEqual([
    because(`50–200 employees, retail and ${CA} are targets`, 'these lines under "Our territory" so: "50-200" as 50–200 employees / "Shops" as retail / "Canada"'),
    because("France is a target", 'this line under "Our territory" so: "France via reseller"'),
  ]);
  // Whom to reach there is no reason to doubt a market, unless it points back at it or says no.
  const UK: Entry = { quote: "United Kingdom", means: "target", countries: ["United Kingdom"] };
  expect(checks("United Kingdom.\nChampion is normally the ops lead", [UK])).toEqual([]);
  expect(checks("## United Kingdom\n- Our main buyers: founders and owners\n- Handed to a reseller", [UK])).toEqual([because("United Kingdom is a target", 'these lines so: "United Kingdom" / "Handed to a reseller"')]);
  for (const about of ["Buyers there go to our sales partner", "Buyers are handled by a reseller"]) expect(checks(`United Kingdom.\n${about}`, [UK])).toEqual([because("United Kingdom is a target", `these lines so: "United Kingdom" / "${about}"`)]);
  // A name the client never wrote is the agent's own.
  expect(checks("## Locations\n- Retail, Canada", [{ quote: "Retail", means: "target", industries: [RE] }, { quote: "Canada", means: "target", countries: [CA] }])[0]).toContain('under "Locations" so: ');
  const mixed = "We work with these.\n- Retail, Canada";
  expect(checks(mixed, [{ quote: "Retail", means: "target", industries: [RE] }, { quote: "Canada", means: "target", countries: [CA] }])).toEqual([]);
  expect(checks(mixed, [{ quote: "Retail", means: "target", industries: [RE, SW] }, { quote: "Canada", means: "target", countries: [CA] }])[0]).toContain("retail, computer software and Canada are targets only because");
  // And a line it splits into a yes and a no is one to look at, however plain.
  expect(checks(mixed, [{ quote: "Retail", means: "target", industries: [RE] }, { quote: "Canada", means: "never", countries: [CA] }])[0]).toContain('It took this for a "never": "Canada"');

  // On the page it stands last, just above the yes; the words are saved whole, and nothing claims there is no "no".
  const c = client(LABELLED, [g(20, 20, 120, US, "Construction"), g(20, 20, 120, CA, "Construction")], PUSHED);
  const d = await c.page();
  expect([d.checks.at(-1), d.never]).toEqual([because(`${CA} is a target`, `this line so: "${WHERE}"`), "the agent found nothing ruled out"]);
  expect(d.words).toContain(`Target: ${WHERE}`);
  const clay = process.env.GW_CLAY_BIN;
  c.yes();
  expect(approvedProfile(c.f, "acme")!.sentence).toContain(WORDY);
  const hvac = client(TEN[1]!.text, [g(20, 20, 120, US, "Construction"), g(2, 20, 120, US, "Consumer Services")], TEN[1]!.clauses);
  expect([(await hvac.page()).words, icpPart.section(hvac.f, "acme")!.facts.find((x) => x.key === "also")!.evidence]).toEqual([["No residential-only shops"], expect.stringMatching(/such companies: No residential-only shops\.$/)]);
  process.env.GW_CLAY_BIN = clay;
  // A person agreed: now it is a fact.
  expect((await c.page()).never).toBe("nothing is ruled out");
});

test("a corrected size wins over the old number in the words that are kept, and the rule every stage reads says so", async () => {
  const c = client("- Industry: commercial construction firms with 50-500 employees\n- Country: Canada, but no agencies", [g(20, 20, 120, CA, "Construction")], [
    { quote: "commercial construction firms", means: "target", industries: [CO] }, { quote: "50-500 employees", means: "target", size: "50-500" }, { quote: "Canada", means: "target", countries: [CA] }, { quote: "but no agencies", means: "never" },
  ]);
  await c.page();
  const { hash } = previewCorrections(c.f, "acme", { size: "100-900" });
  icpPart.accept(c.f, "acme", { size: "100-900", expect: hash }, "dana");
  const { rule } = loadStandards(c.f, "acme").find((s) => s.key === ICP_STANDARD)!;
  expect(rule).toMatch(/^Companies with 100–900 employees, .*\(the limits above win over any other target or number here; whatever is ruled out here stays ruled out\): Industry: commercial construction firms with 50-500 employees; no agencies\.$/);
  expect(approvedProfile(c.f, "acme")).toMatchObject({ sentence: rule, rule: { size: { min: 100, max: 900 } } });
});

test("the wordiest line is the first of the checks, and a heading several lines share is printed once", async () => {
  const text = `Territory we want:\n- Industry: Building firms\n- ${WHERE}\n- Tools: Uses Procore\n- Tools: Uses Sage`;
  const c = client(text, [g(20, 20, 120, CA, "Construction")], [{ quote: "Building firms", means: "target", industries: ["Construction"] }, { quote: WORDY, means: "target", countries: [CA] }]);
  expect((await c.page()).checks.filter((x) => x.includes("only because")).map((x) => x.split(" is a")[0])).toEqual([CA, "Construction"]);
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "client", "icp", "acme"], { env: { ...process.env, HOME: c.f.root, GW_HOME: c.f.root, COLUMNS: "80", NO_COLOR: "1" } });
  const out = r.stdout.toString();
  expect(out).toContain("  Territory we want:\n    - Tools: Uses Procore\n      → left out, and kept in words only\n    - Tools: Uses Sage\n      → left out, and kept in words only\n");
  expect(out.indexOf("Check first")).toBeGreaterThan(out.indexOf("Uses Sage"));
  expect(out.slice(out.indexOf("Check first")).replace(/\s+/g, " ")).toMatch(/so: "Industry: Building firms"\. (?:To approve|Keep|Option)/);
});

test("every word of the client's is in a target, in a \"never\", or shown as left out, and none is lost to the rule", () => {
  const LEFT: Array<[string, Entry[]]> = [
    ["Commercial construction companies in the US\nPrivately owned, venture backed B2B SaaS startups.\nBuyers: founders and owners.", [{ quote: "construction companies", means: "target", industries: [CO] }, { quote: "in the US", means: "target", countries: [US] }]],
    ["- Commercial construction\n- Small and mid-market\n- Family operated", [{ quote: "Commercial construction", means: "target", industries: [CO] }]],
    ["## Never\n- Retail, since the 2024 mess\n- schools\n\n## Signals\n- Hiring", [{ quote: "Retail", means: "never", industries: [RE] }]],
    [TEN_BULLETS, PUSHED],
    ...TEN.map((p): [string, Entry[]] => [p.text, p.clauses]), ...TEN.map((p): [string, Entry[]] => [p.text, p.clauses.slice(0, 1)]),
  ];
  const words = (x: string) => x.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  let read_ = 0;
  for (const [text, clauses] of LEFT) {
    const known = TEN.find((p) => p.text === text)?.clay ?? INDUSTRIES;
    const r = readTogether(text, entries(clauses), keys(known))!;
    // Every line is there, whole: read, or in the question.
    const [shown, asked] = [r.lines.map((l) => l.line), r.doubt.flatMap((d) => d.lines)];
    const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !/^(?:#|\*\*)/.test(l));
    expect([text, lines.filter((l) => !shown.includes(l) && !asked.includes(l)), asked.filter((x) => !lines.some((l) => l.includes(x)))]).toEqual([text, [], []]);
    if (r.doubt.length) continue;
    read_++;
    // And in the rule: each word was quoted for a value, is kept with its whole line, or says nothing.
    for (const l of r.lines) {
      const saved = r.rule.also.some((x) => x.includes(l.line.replace(/^- /, "").replace(/\.$/, "")));
      const quoted = clauses.filter((c) => l.line.includes(c.quote)).flatMap((c) => words(c.quote));
      const lost = saved ? [] : words(l.line).filter((w) => !isFiller(w) && !quoted.includes(w));
      expect([l.line, lost]).toEqual([l.line, []]);
      if (!saved) expect([l.line, words(l.line).filter((w) => /^(?:commercial|small|family|privately)$/.test(w))]).toEqual([l.line, []]);
    }
  }
  expect(read_).toBeGreaterThan(7);
});

test("industries named with one country each are a question, and a list of both is said to be searched in every country", async () => {
  const says = "Every industry is searched in every country.";
  const groups = [g(20, 20, 120, US, "Construction"), g(20, 20, 120, CA, "Retail")];
  expect((await client("Construction in the US, retail in Canada", groups).page()).question!.lines.flatMap((x) => x.lines)).toEqual(["Construction in the US, retail in Canada"]);
  const c = client("Construction or retail in the US or Canada", groups);
  expect([(await c.page()).across, icpPart.section(c.f, "acme")!.facts.find((x) => x.key === "rule")!.evidence.includes(says)]).toEqual([says, true]);
  expect(previewCorrections(c.f, "acme", { size: "50-500" }).across).toBe(says);
  expect(previewCorrections(c.f, "acme", { countries: "Canada" }).across).toBeNull();
});

const TEXT = "Building firms or retail, 51-500 employees";
const READ: Entry[] = [{ quote: "Building firms", means: "target", industries: ["Construction"] }, { quote: "retail", means: "target", industries: ["Retail"] }, { quote: "51-500 employees", means: "target", size: "51-500" }];
const LOSES = [g(80, 20, 120, US, "Construction"), g(0, 30, 120, US, "Retail"), g(40, 20, 120, US, "Software")];

test("while a line rests on the agent alone nothing is marked recommended; once approved, a change is", async () => {
  const c = client(TEXT, LOSES, READ);
  const d = await c.page();
  expect([d.question, d.lines.map((x) => x.line), d.accept]).toEqual([null, [TEXT], null]);
  expect(d.options.map((o) => [o.choice, o.recommended, o.suggested])).toEqual([["stated", false, false], ["focus", false, false]]);
  expect(d.checks.join("\n")).toContain("The change isn't recommended: it rests on a line only the onboarding agent could read");
  // Nothing is added to a profile nobody has agreed to yet.
  expect(d.options.flatMap((o) => o.rule.industries ?? [])).not.toContain("software");
  expect(() => c.yes()).toThrow("Choose one of the options");
  expect(approvedProfile(c.f, "acme")).toBeNull();
  c.yes({ rule: "stated" });
  expect(approvedProfile(c.f, "acme")!.rule.industries).toEqual(["construction", "retail"]);
  const after = await c.page();
  expect([after.lines, after.options.map((o) => [o.choice, o.recommended])]).toEqual([[], [["focus", true], ["stated", false]]]);
});

test("without a reading, or with one of other words, the client's lines are the question", async () => {
  const c = client(TEXT, LOSES);
  const alone = await c.page();
  expect([alone.lines, alone.notKnown!.by, alone.options, alone.question!.lines.flatMap((x) => x.lines)]).toEqual([[], null, [], [TEXT]]);
  c.agent(READ, `${TEXT}, in the US`);
  const other = await c.page();
  expect({ ...other, hash: "", accept: "" }).toEqual({ ...alone, hash: "", accept: "" });
  // A new reading of these words: the page that is out of date can't be approved.
  c.agent(READ);
  const stale = icpDecision(c.f, "acme")!;
  expect([stale.restated, stale.accept, stale.checks[0]]).toEqual([true, null, "The onboarding agent read the client's words again since this reading. Read again before you approve: gw client icp acme --refresh."]);
  expect(() => c.yes({ rule: "stated" })).toThrow("the onboarding agent read the client's words again");
  expect((await c.page()).lines).toHaveLength(1);
});

const GAVE_UP = "Construction, 51-500 employees. We gave up on Retail";
const GAVE_UP_READ: Entry[] = [{ quote: "Construction", means: "target", industries: ["Construction"] }, { quote: "51-500 employees", means: "target", size: "51-500" }, { quote: "We gave up on Retail", means: "never", industries: ["Retail"] }];
const TURNED: Entry[] = [...GAVE_UP_READ.slice(0, 2), { quote: "We gave up on Retail", means: "target", industries: ["Retail"] }];
const RETAIL_WINS = [g(20, 20, 120, US, "Construction"), g(60, 20, 120, US, "Retail")];

test("a yes covers the reading it was shown, and a later correction can't target what it rules out", async () => {
  const c = client(GAVE_UP, RETAIL_WINS, GAVE_UP_READ);
  const d = await c.page();
  expect([d.never, d.options]).toEqual(["Retail", []]);
  expect(d.checks.join("\n")).toContain("Retail isn't added: 60 wins there, but the profile rules it out.");
  // Another reading of the same words is another page.
  c.agent(TURNED);
  expect([d.accept !== null, icpDecision(c.f, "acme")!.accept]).toEqual([true, null]);
  const turned = await c.page();
  expect(turned.hash).not.toBe(d.hash);
  expect(() => icpPart.accept(c.f, "acme", { expect: d.hash }, "dana")).toThrow("Not saved");
  c.agent(GAVE_UP_READ);
  await c.page();
  const wants = { industries: "Construction, Retail" };
  const no = 'it would target Retail, which the profile rules out ("Not a fit: We gave up on Retail")';
  expect(() => previewCorrections(c.f, "acme", wants)).toThrow(no);
  c.yes();
  await c.page();
  expect(() => previewCorrections(c.f, "acme", wants)).toThrow(no);
  expect(icpDecision(c.f, "acme")!.never).toBe("Retail");
});

test("a yes from the client page saves the reading that page showed, though the agent has read the words again since", async () => {
  const c = client(GAVE_UP, RETAIL_WINS, GAVE_UP_READ);
  await c.page();
  const page = icpPart.section(c.f, "acme")!;
  expect(page.facts.filter((x) => /^(?:line|check)_/.test(x.key)).at(-1)!.says).toBe(`Construction and 51–500 employees are targets only because the agent read this line so: "${GAVE_UP}". It took this for a "never": "We gave up on Retail".`);
  c.agent(TURNED);
  await c.page();
  icpPart.accept(c.f, "acme", { expect: page.hash }, "dana", page);
  expect(approvedProfile(c.f, "acme")!.rule.industries).toEqual(["construction"]);
  await c.page();
  expect(icpDecision(c.f, "acme")!.never).toBe("Retail");
});

test("a target Clay has no name for is asked for, and answered with --set", async () => {
  const c = client("Dental clinics, 51-500 employees", [g(20, 20, 120, US, "Construction"), g(60, 20, 120, US, "Hospital and Health Care")], [{ quote: "Dental clinics", means: "target", about: ["industries"] }, { quote: "51-500 employees", means: "target", size: "51-500" }]);
  const d = await c.page();
  // The size beside it is no limit yet either: it belongs to the same sentence.
  expect([d.options, d.lines, d.question!.lines.flatMap((x) => x.lines), d.targets]).toEqual([[], [], ["Dental clinics, 51-500 employees"], "any size; any country; any industry"]);
  expect(() => c.yes({ rule: "stated" })).toThrow('gw client icp acme --set size="<a range>" --set countries="<names>" --set industries="<names>" --set never="<what is ruled out>"');
  const set = { size: "51-500", countries: "any", industries: "Hospital and Health Care", never: "none" };
  icpPart.accept(c.f, "acme", { ...set, expect: previewCorrections(c.f, "acme", set).hash }, "dana");
  expect(approvedProfile(c.f, "acme")!.rule).toMatchObject({ industries: ["hospital and health care"], also: ["Dental clinics, 51-500 employees"] });
  expect((await c.page()).checks.filter((x) => /couldn't tell|by the name/.test(x))).toEqual([]);
});

// Research, end to end.

/** The scripted onboarding agent, with this reading (or raw text) and other changes to what it writes. */
function agentWrites(t: TempFactory, reading: Entry[] | string | null, standards?: unknown): void {
  const dir = join(t.f.root, "scenario");
  mkdirSync(dir, { recursive: true });
  cpSync(join(SCRIPTED_DIR, "onboard"), dir, { recursive: true });
  writeFileSync(join(dir, "icp-reading.json"), typeof reading === "string" ? reading : JSON.stringify({ clauses: reading ?? [] }));
  if (standards) writeFileSync(join(dir, "standards.json"), JSON.stringify(standards));
  process.env.GW_ONBOARD_SCENARIO = relative(SCRIPTED_DIR, dir);
}
const IN_CLAY_TEXT = "Commercial construction firms in the US with 51-500 employees";
const IN_CLAY_READ: Entry[] = [{ quote: "Commercial construction firms", means: "target", industries: ["Construction"] }, { quote: "in the US", means: "target", countries: [US] }, { quote: "with 51-500 employees", means: "target", size: "51-500" }];
function research(crm: Partial<Scenario> = { context: IN_CLAY_TEXT }) {
  const t = tempFactory();
  made.push(t);
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeCrm(t.f.root, { name: "made", groups: [g(20, 20, 120, US, "Construction"), g(5, 5, 120, "US", "Retail")], ...crm }).bin;
  const log: string[] = [];
  const kept = join(t.f.root, "clients", "acme", "icp-reading.proposed.json");
  return { t, log, kept, run: () => onboardClient(t.f, "acme", { domain: "acme.example", runner: "scripted", log: (x) => log.push(x) }) };
}

test("research hands its agent the client's own words and Clay's names, and keeps the reading for the page", async () => {
  const r = research();
  agentWrites(r.t, IN_CLAY_READ);
  const { workDir } = await r.run();
  expect(readFileSync(join(workDir, "facts", "stated-profile.md"), "utf8")).toBe(`${IN_CLAY_TEXT}\n`);
  expect(JSON.parse(readFileSync(join(workDir, "facts", "clay-names.json"), "utf8"))).toEqual({ industries: ["Construction", "Retail"], countries: [US] });
  expect(r.log.join("\n")).toContain("Read the customer profile in Clay's business context: compare one line with the client's words before you approve. See it: gw client icp acme");
  expect(r.log.join("\n")).not.toContain("mend");
  await icpPart.collect(r.t.f, loadClient(r.t.f, "acme"));
  const d = icpDecision(r.t.f, "acme")!;
  // The client's own words, not research's rewording of them.
  expect([d.evidence[0], d.lines.length, d.targets]).toEqual([expect.stringContaining("Stated in Clay's business context."), 1, "51–500 employees; United States; Construction"]);
  // A person's own edit since then comes first again.
  writeFileSync(join(r.t.f.root, "clients", "acme", "CLAUDE.md"), "# Acme\n\n## ICP\n- Retail in Canada\n");
  expect(icpDecision(r.t.f, "acme")!.restated).toBe(true);
});

test("with nothing stated, the agent reads the profile it proposes itself", async () => {
  const r = research({});
  const rule = "Construction firms in the US (confirm)";
  agentWrites(r.t, [{ quote: "Construction firms", means: "target", industries: ["Construction"] }, { quote: "in the US", means: "target", countries: [US] }, { quote: "(confirm)", means: "note" }], { standards: [{ key: ICP_STANDARD, rule, implementation: "" }] });
  const { workDir } = await r.run();
  expect(existsSync(join(workDir, "facts", "stated-profile.md"))).toBe(false);
  expect(JSON.parse(readFileSync(r.kept, "utf8"))).toMatchObject({ text: rule, source: `research's proposed ${ICP_STANDARD} standard` });
  await icpPart.collect(r.t.f, loadClient(r.t.f, "acme"));
  // It is a bare list: gw reads it alone.
  expect(icpDecision(r.t.f, "acme")!.lines.map((x) => [x.line, x.by])).toEqual([["Construction firms in the US", "gw"]]);
});

test("a reading that doesn't stand never costs the research: gw says so and reads the words alone", async () => {
  for (const [bad, says] of [[[...IN_CLAY_READ, { quote: "in Canada", means: "target", countries: [CA] }], '"in Canada" isn\'t in one line of the profile word for word'], ["not json", "icp-reading.json isn't JSON"], ["[]", "icp-reading.json: the file:"]] as const) {
    const r = research();
    agentWrites(r.t, bad as Entry[] | string);
    expect((await r.run()).installed).toBe("CLAUDE.md");
    const log = r.log.join("\n");
    expect(log).toContain("Asking the agent to mend its reading of the customer profile (1 problem)");
    expect(log).toContain("The agent's reading of the customer profile isn't used (");
    expect(log).toContain(says);
    expect(existsSync(r.kept)).toBe(false);
  }
});

test("a profile that holds a password is handed to no agent, and an approved one isn't read again", async () => {
  const secret = research({ context: `${IN_CLAY_TEXT}. Portal password: Tr0ub4dor&3xyz` });
  agentWrites(secret.t, IN_CLAY_READ);
  const { workDir } = await secret.run();
  expect(readdirSync(join(workDir, "facts"))).not.toContain("stated-profile.md");
  expect(secret.log.join("\n")).toContain("The customer profile wasn't read: Clay's business context looks like it holds");
  expect(existsSync(secret.kept)).toBe(false);

  const r = research();
  agentWrites(r.t, IN_CLAY_READ);
  await r.run();
  await icpPart.collect(r.t.f, loadClient(r.t.f, "acme"));
  icpPart.accept(r.t.f, "acme", { expect: icpDecision(r.t.f, "acme")!.hash }, "dana");
  const rule = loadStandards(r.t.f, "acme").find((s) => s.key === ICP_STANDARD)!.rule;
  await r.run();
  expect(r.log.at(-1) && r.log.join("\n")).toContain("The customer profile wasn't read: a person approved this client's profile already.");
  expect(loadStandards(r.t.f, "acme").find((s) => s.key === ICP_STANDARD)!.rule).toBe(rule);
});

test("the agent gets one try to mend its reading, told what is wrong, and its other files stay as they were", async () => {
  const r = research();
  const bin = join(r.t.f.root, "fake-claude");
  const [first, second] = ["first", "second"].map((x) => join(r.t.f.root, x));
  writeFileSync(first!, JSON.stringify({ clauses: [{ ...IN_CLAY_READ[0], industries: ["Dentistry"] }, ...IN_CLAY_READ.slice(1)] }));
  writeFileSync(second!, JSON.stringify({ clauses: IN_CLAY_READ }));
  writeFileSync(bin, `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "2.1.999 (Claude Code)"; exit 0; fi
if [ -e "${r.t.f.root}/ran" ]; then
  cat > "${r.t.f.root}/mend.txt"; cp "${second}" icp-reading.json; echo "gone" > brief.md
else
  cat > "${r.t.f.root}/prompt.txt"; touch "${r.t.f.root}/ran"; cp "${join(SCRIPTED_DIR, "onboard")}"/* .; cp "${first}" icp-reading.json
fi
echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":1,"session_id":"s1"}'
`);
  chmodSync(bin, 0o755);
  process.env.GW_CLAUDE_BIN = bin;
  const out = await onboardClient(r.t.f, "acme", { domain: "acme.example", runner: "headless", log: (x) => r.log.push(x) });
  const prompt = readFileSync(join(r.t.f.root, "prompt.txt"), "utf8");
  expect(prompt).toContain("## Output 5:");
  expect(prompt).toContain("stated-profile.md`: the profile as this client states it (Clay's business context)");
  expect(prompt).not.toMatch(/\{\{\w+\}\}/);
  const mend = readFileSync(join(r.t.f.root, "mend.txt"), "utf8");
  expect(mend).toContain('- "Commercial construction firms" (target): no company in Clay has the industry "Dentistry"');
  expect(mend).toContain("Write that one file again and change nothing else");
  expect(JSON.parse(readFileSync(r.kept, "utf8")).clauses[0].industries).toEqual(["Construction"]);
  expect(readFileSync(out.briefPath, "utf8")).toContain("## Recommended plays");
  expect(out.costUsd).toBe(2);
});
