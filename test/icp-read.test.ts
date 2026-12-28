/**
 * How a client's own words about its customers are read (ORCHID-745). gw takes a target only from a block that is plain:
 * it knows every word and sign there. These check both sides of that rule: what may never become a target, or be
 * suggested as one, and the ordinary profiles that must still be read.
 */
import { expect, test } from "bun:test";
import { type Company, extend } from "../src/core/icp-evidence.ts";
import { barsIn, blocksOf, denies, doubtfulSign, exclusionsIn, isKnownWord, parseStated } from "../src/core/icp-read.ts";
import { ruleSentence } from "../src/core/icp-rule.ts";
import { CA, CO, INDUSTRIES, RE, RULED_OUT, SW, US } from "./icp-profiles.ts";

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
  const { rule, doubt } = read(text);
  // A page with a line in doubt offers no change at all.
  const got = doubt.length ? { rule, added: [] } : extend(EVERYWHERE, rule, BANDS, barsIn(rule.also, INDUSTRIES));
  return { read: rule, final: got.rule, added: got.added.length, markets: [...(got.rule.countries ?? []), ...(got.rule.industries ?? [])] };
}

test("the CRM used here does get markets added, when the words leave them open", () => {
  expect(offered("Construction in the United States with 50-500 employees").markets.sort()).toEqual([US, CA, "France", CO, RE, SW].sort());
});

test("a market the words rule out, or may, is never a target and never suggested", () => {
  const wrong = RULED_OUT.flatMap(([text, never]) => offered(text).markets.filter((m) => never.includes(m)).map((m) => `${m} from: ${text}`));
  expect(wrong).toEqual([]);
});

/** Bare lists of markets and sizes: every one has to be read in full, with nothing left in doubt. */
const LISTS: Array<[text: string, limits: string]> = [
  ["Construction companies in the United States with 50 to 500 employees", `50-500 | ${US} | ${CO}`],
  ["Construction or retail with 50+ employees in the US and Canada", `50-null | ${US},${CA} | ${CO},${RE}`],
  ["Industries: construction, retail\nGeography: US, Canada\nEmployees: 50-500", `50-500 | ${US},${CA} | ${CO},${RE}`],
  ["**Industry:** Construction\n**Country:** United States\n**Company size:** 50-500 employees", `50-500 | ${US} | ${CO}`],
  ["50-500 employees in the US", `50-500 | ${US} | `],
  ["## Target\n- Construction in the United States with 50-500 employees", `50-500 | ${US} | ${CO}`],
  ["**Industries**\n- Construction\n- Retail\n\n**Countries**\n- Canada", ` | ${CA} | ${CO},${RE}`],
  ["| Attribute | Value |\n|---|---|\n| Industry | Construction |\n| Employees | 50-500 |\n| Country | US |", `50-500 | ${US} | ${CO}`],
  ["construction with no more than 500 employees", `null-500 | | ${CO}`],
  ["Less than 500 employees, no fewer than 50 employees", "50-499 | | "],
  ["Construction\nRetail", ` | | ${CO},${RE}`],
];
/** Each relates its markets to somebody: who sells, who buys, where who is. Only a person or an agent can tell which. */
const RELATED = [
  // A comma between two kinds may start another group.
  "Construction, 50-500 employees", "Construction or retail, 50+ employees, US and Canada", "no more than 500 employees, construction", "Retail, Construction in Canada",
  // Lines of different kinds without a label each: any one of them may be a fit by itself.
  "## Target\n- Industry: Construction\n- Country: United States\n- 50-500 employees",
  "Construction\nUnited States\n50-500 employees",
  "We are based in Canada and sell to construction companies in the United States, 50-500 employees.",
  "We are based in Canada and sell to construction companies",
  "We sell software to retail companies",
  "Software for construction companies",
  "Retail software companies",
  "Construction companies with retail customers",
  "Construction companies whose customers are in retail",
  "Construction in retail",
  "Retail construction companies",
  "Construction with Canada",
  "Based in Canada. Construction, 50-500 employees",
  "HQ: Canada\nIndustry: Construction",
  "Our office: Canada\nRetail, 50-500 employees",
  "We sell to construction and retail companies in the US and Canada",
  "US-based construction firms, 51-500 employees",
  "Mid-market construction companies in the US, 200-2,000 employees",
  "Commercial construction companies in the US",
  "VP Operations at US construction companies with 50-500 employees",
  "Construction, serving Canada",
  "## Company profile\n- Canada\n- Retail",
  "## Customers\n- Retail",
  "## About\n- Canada",
];
const limitsOf = ({ size, countries, industries }: ReturnType<typeof read>["rule"]) => `${size ? `${size.min}-${size.max}` : ""} | ${countries ?? ""} | ${industries ?? ""}`.replace(/ \|  \|/, " | |");

test("a block with any word or sign that could deny, limit or doubt gives no target, and shows its own lines", () => {
  const plain = "Construction, 50-500 employees, United States";
  const words = "no not none never nor avoid avoids except excluding but only unless without instead outside maybe perhaps later someday stretch if until former non ex anti stop stopped lost skip reject zero".split(" ");
  for (const w of words) expect([w, isKnownWord(w), denies(`${w} x`)]).toEqual([w, false, true]);
  const signs = ["✗", "✘", "❌", "🚫", "👎", "✓", "small", "small fit", "?", "~~", "=", "[x]", "→", "\u200b", "🇨🇦"];
  for (const x of ["❌", "✗", "👎", "🚫", "?", "~~"]) expect([x, doubtfulSign(`Canada ${x}`)]).toEqual([x, true]);
  for (const x of ["-", "–", "—"]) for (const text of [`${plain}\nCanada: ${x}`, `| Country | Fit | Accounts |\n|---|---|---|\n| Canada | ${x} | 12 |`]) expect([text, limitsOf(read(text).rule)]).toEqual([text, " | | "]);
  for (const x of [...words, ...signs]) {
    for (const text of [`${plain}\n${x} Canada`, `${plain}\nCanada ${x}`, `${plain}\nCanada: ${x}`, `${plain}\n- Canada\n  - ${x}`, `| Country | Accounts |\n|---|---|\n| Canada | ${x} |`, `${x}\n${plain}`, `${plain}\n\n(${x})`]) {
      const { rule, doubt } = read(text);
      expect([text, limitsOf(rule), doubt.flatMap((d) => d.lines)]).toEqual([text, " | | ", text.split("\n").filter((l) => l.trim() && !l.includes("---")).map((l) => l.trim())]);
    }
  }
});

test("a block is what stands between two headings, and doubt in one leaves no target in any and every \"no\" as it was", () => {
  const is = (text: string) => blocksOf(text, INDUSTRIES).map((b) => `${b.heading}: ${b.is}`);
  expect(is("## Target\n- Industry: Construction\n- Country: United States\n\n## Never\n- Retail, Canada\n- freight brokers\n\n## Signals\n- Hiring SDRs\n\n## Region\n- Canada, maybe")).toEqual(["Target: plain", "Never: never", "Signals: reach", "Region: doubt"]);
  const r = read("## Target\n- Construction\n\n## Region\n- Canada, maybe\n\n## Never\n- Retail\n- freight brokers");
  expect([r.rule, r.doubt.map((d) => [d.heading, d.lines])]).toEqual([{ size: null, countries: null, industries: null, also: ["exclude Retail", "exclude freight brokers"] }, [["Target", ["- Construction"]], ["Region", ["- Canada, maybe"]]]]);
  // What isn't settled is asked for: each part a doubtful line names, or that no plain line limits.
  expect(Object.keys(r.unread)).toEqual(["size", "countries", "industries"]);
  // Only a `#` heading surely ends a "no"; and one gw can't read, or that has nothing under it, casts doubt.
  expect(is("**Never**\n- Retail\n\n**Countries**\n- Canada")).toEqual(["Never: never", "Countries (after \"Never\"): doubt"]);
  expect(is("## Never\n- Retail\n\n## Countries\n- Canada")).toEqual(["Never: never", "Countries: plain"]);
  expect(is("## Graveyard\n- Retail")).toEqual(["Graveyard: doubt"]);
  expect(is("## Target\n- Retail\n\n## Never")).toEqual(["Target: doubt", "null: doubt"]);
  // A heading that may be about the client itself asks, and one that says who is wanted, or which part it lists, doesn't.
  for (const h of ["Company", "Companies", "Business", "Our business", "Staff", "Employees", "Customer", "Core customer", "Organisation"]) expect([h, is(`## ${h}\n- Canada`)]).toEqual([h, [`${h}: doubt`]]);
  for (const [line, want] of [["50-500 employees", "plain"], ["Canada", "doubt"]] as const) expect(is(`## Company size\n- ${line}`)).toEqual([`Company size: ${want}`]);
  expect(is("## Industry\n- Retail")).toEqual(["Industry: plain"]);
  for (const h of ["Target companies", "Ideal customer", "Countries", "Target", "Primary markets"]) expect([h, is(`## ${h}\n- Canada`)]).toEqual([h, [`${h}: plain`]]);
  // A lone dash, however it is marked, may be the answer to what it stands beside.
  for (const dash of ["**-**", "__-__", "*-*", "-", "**–**", "## -"]) for (const text of [`Canada\n${dash}`, `${dash}\nCanada`, `## Never\nretail\n\n${dash}\n- Canada`]) expect([text, read(text).rule.countries]).toEqual([text, null]);
  expect(is("Construction\n\n---\n\nRetail\n***")).toEqual(["null: plain"]);
  // Under a "no", one more "no" or a wish may turn a line round.
  for (const line of ["Not in the US", "We also sell to Canada", "Everything but retail"]) expect([line, is(`## Never\n- ${line}`)]).toEqual([line, ["Never: doubt"]]);
});

test("a \"no\" that points at nothing in its own block puts the whole text in doubt", () => {
  for (const no of ["We no longer sell to these.", "None of the above", "👎"]) expect([no, read(`## Target\n- Construction\n- Canada\n\n## Notes\n${no}`).rule.countries]).toEqual([no, null]);
});

test("a bare list of markets and sizes is read in full, and one word that relates them to anybody makes it a question", () => {
  for (const [text, limits] of LISTS) {
    const { rule, unread, doubt } = read(text);
    expect([text, limitsOf(rule), unread, doubt, rule.also]).toEqual([text, limits, {}, [], []]);
  }
  for (const text of RELATED) {
    const { rule, doubt } = read(text);
    expect([text, limitsOf(rule), doubt.flatMap((d) => d.lines)]).toEqual([text, " | | ", text.split("\n").filter((l) => !l.startsWith("#"))]);
  }
  // Beside any market of a list that is plain.
  for (const word of "we our us sell sells selling serve serving buy from to for by whose who that their based headquartered located client customers".split(" ").filter((w) => w !== "us")) {
    for (const text of [`Construction, Canada, 50-500 employees, ${word}`, `${word} Canada, construction, 50-500 employees`, `Construction ${word} Canada`]) expect([text, limitsOf(read(text).rule)]).toEqual([text, " | | "]);
  }
  // The template's blank labels say nothing, and "us" is a word.
  expect(read("- Firmographics (industry, headcount, geography, revenue):\n- Disqualifiers:")).toEqual({ rule: { size: null, countries: null, industries: null, also: [] }, unread: {}, doubt: [] });
  expect(read("- Construction in the United States\n- Disqualifiers:").rule).toMatchObject({ countries: [US], industries: [CO] });
  expect(read("Companies that buy from us").rule.countries).toBeNull();
  // A region without a settled list, and two sizes, are for a person to say.
  for (const text of ["Construction in EMEA", "Construction, 10-50 employees or 200-500 employees", "Construction, 500-50 employees"]) expect([text, read(text).doubt.length]).toEqual([text, 1]);
});

/** The same words every run: a failure has to come back. */
function randomWords(count: number): string[] {
  let x = 745;
  const next = (n: number) => (x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0) % n;
  return Array.from({ length: count }, () => Array.from({ length: 3 + next(7) }, () => String.fromCharCode(97 + next(26))).join(""));
}

test("any word gw doesn't know, beside a market, puts the block in doubt", () => {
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

test("what is under a \"no\" is ruled out, by name where Clay has one", () => {
  const never = (...lines: string[]) => read(`${CO} in the ${US}\n\n## Not a fit\n${lines.map((x) => `- ${x}`).join("\n")}`);
  const r = never("Retail, Canada", "10,000+ employees", "blockchain startups", "no website", "existing customers");
  expect(r.rule.also).toEqual(["exclude Retail", "exclude Canada", "exclude 10,000+ employees", "exclude blockchain startups", "no website", "exclude existing customers"]);
  expect([r.doubt, bars(...r.rule.also)]).toEqual([[], { countries: [CA], industries: [RE], sizes: [{ min: 10_000, max: null }], only: {}, unsettled: ["exclude blockchain startups", "no website"] }]);
  // Two things at once is neither of them: a retailer in Canada says nothing against retail.
  expect(bars(...never("Retail in Canada").rule.also)).toMatchObject({ countries: [], industries: [], unsettled: ["exclude Retail in Canada"] });
  expect(bars(...never("companies under 50 employees").rule.also).sizes).toEqual([{ min: null, max: 49 }]);
  // "North America", without the one it rules out.
  expect(read("Construction in North America\n\n## Never\n- Canada").rule.countries).toEqual([US]);
});

test("a saved sentence reads back as its rule, and one somebody changed by hand is read like any other text", () => {
  const long = `exclude union contractors, ${"or anyone who has asked us to stop writing to them, ".repeat(12)}or their parent companies`;
  const { rule } = read(`51-500 employees, ${US}\n\n## Never\n${["agencies", "schools", "Canada", long].map((x) => `- ${x}`).join("\n")}\n\n## Tech\n- has a fleet`);
  expect(rule.also).toEqual(["exclude agencies", "exclude schools", "exclude Canada", long, "Tech: has a fleet"]);
  const { also: _, ...limits } = rule;
  expect(read(ruleSentence({ ...rule, also: rule.also.filter((x) => x !== long) })).rule).toEqual({ ...limits, also: rule.also.filter((x) => x !== long) });
  for (const [text] of [...LISTS, ...RULED_OUT]) {
    const { rule: before, doubt } = read(text);
    if (!doubt.length) expect([text, read(ruleSentence(before)).rule]).toEqual([text, before]);
  }
  expect(read(`${ruleSentence({ ...rule, also: ["exclude agencies"] })} Canada 👎`).doubt).toHaveLength(1);
});

test("one shape of \"no\" is read by itself, and any other stays unsettled", () => {
  expect(bars("not in the US")).toMatchObject({ countries: [US], unsettled: [] });
  expect(bars("exclude construction and retail")).toMatchObject({ industries: [CO, RE], unsettled: [] });
  expect(bars("exclude our customers and competitors", "must run Salesforce", "VP Operations", "$10M+ revenue").unsettled).toEqual([]);
  expect(bars("US only")).toEqual({ countries: [], industries: [], sizes: [], only: { countries: [US] }, unsettled: [] });
  for (const x of ["exclude healthcare", "exclude construction and schools", "no agencies", "never union contractors", "Canada is a stretch", "with retail partners", "never outside the US", "Canada: none"]) expect([x, bars(x)]).toEqual([x, { countries: [], industries: [], sizes: [], only: {}, unsettled: [x] }]);
  // The same answer however often it is asked.
  for (let i = 0; i < 3; i++) expect(bars("exclude our customers").unsettled).toEqual([]);
});

test("how a rule is applied is searched for what it rules out", () => {
  expect(exclusionsIn("Audience aud_1 minus the Do Not Target list; never include franchises.\nUse the size field. US only")).toEqual(["Audience aud_1 minus the Do Not Target list", "never include franchises", "US only"]);
  expect(exclusionsIn("Filter on employee count and country")).toEqual([]);
});
