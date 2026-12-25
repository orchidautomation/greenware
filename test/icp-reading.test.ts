/**
 * The onboarding agent's reading of a client's own words, and what gw makes of it (ORCHID-745). The agent is played by
 * hand here: these check what the code accepts, refuses, shows and saves, never what a model would write.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { loadClient } from "../src/core/factory.ts";
import { approvedProfile, ICP_STANDARD, icpDecision, icpPart, previewCorrections } from "../src/core/icp.ts";
import { parseStated } from "../src/core/icp-read.ts";
import { clauseWords, quoteProblems, readTogether } from "../src/core/icp-reading.ts";
import { onboardClient } from "../src/core/onboard.ts";
import { loadStandards } from "../src/core/standards.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";
import { cleanUp, client, entries, type Entry, g, keys, limits, made } from "./icp-agent.ts";
import { fakeCrm, type Scenario } from "./icp-clay.ts";
import { CA, CO, INDUSTRIES, RE, RULED_OUT, SW, TEN, US } from "./icp-profiles.ts";

// Each reading of the deals runs a fake `clay` process per page.
setDefaultTimeout(60_000);

cleanUp();
const read = (text: string, clauses: readonly Entry[], industries: readonly string[] = INDUSTRIES) => readTogether(text, entries(clauses), industries)!;

test("the ten ordinary profiles are each read in full, and none targets what it rules out", () => {
  for (const p of TEN) {
    const known = keys(p.clay);
    expect([p.text, quoteProblems(p.text, entries(p.clauses), known)]).toEqual([p.text, []]);
    const r = read(p.text, p.clauses, known);
    expect([p.text, limits(r.rule), r.unread, r.unclear, r.headings]).toEqual([p.text, p.limits, {}, [], []]);
    // Every clause has its line, and none was refused.
    expect(r.clauses.map((c) => c.is).filter((x) => x !== "sure" && x !== "asked")).toEqual([]);
    expect(r.clauses).toHaveLength(p.clauses.length);
    expect([...(r.rule.countries ?? []), ...(r.rule.industries ?? [])].filter((x) => p.never.includes(x))).toEqual([]);
    // Nothing gw reads by itself is lost: its targets, and every word it kept.
    const alone = parseStated(p.text, known).rule;
    expect([...(r.rule.countries ?? []), ...(r.rule.industries ?? []), ...r.rule.also]).toEqual(expect.arrayContaining([...(alone.countries ?? []), ...(alone.industries ?? []), ...alone.also]));
    // Another CRM: no industry is made up where Clay has no name for it.
    expect(read(p.text, p.clauses.map((c) => ({ ...c, industries: [], ...(c.industries?.length ? { about: ["industries" as const] } : {}) })), ["field services"]).rule.industries).toBeNull();
  }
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
/** No word gw knows as a "no" is in these: only a person can tell what they say, so they may be read, and are always asked. */
const NO_KNOWN_NO = /stretch|We lose|Formerly|Graveyard|Tier 3|Someday/;

test("an agent that calls every market a target never gets one past a \"no\", however it cuts the text up", () => {
  let tried = 0;
  for (const [text, out] of RULED_OUT) {
    for (const [cut, quotes] of Object.entries(CUTS)) {
      const r = read(text, greedy(quotes(text)));
      expect([text, cut, r === null]).toEqual([text, cut, false]);
      tried++;
      const wrong = [...(r.rule.countries ?? []), ...(r.rule.industries ?? [])].filter((x) => out.includes(x));
      if (!NO_KNOWN_NO.test(text)) expect([text, cut, wrong]).toEqual([text, cut, []]);
      for (const x of wrong) for (const c of r.clauses.filter((y) => y.means === "target" && [...y.countries, ...y.industries].includes(x) && y.is !== "refused")) expect([text, cut, c.quote, c.is]).toEqual([text, cut, c.quote, "asked"]);
    }
  }
  expect(tried).toBe(RULED_OUT.length * 4);
});

test("a reading whose quotes don't add up to the client's words isn't used at all", () => {
  const text = "Construction companies in the US. We never sell to retail.";
  const whole: Entry[] = [{ quote: "Construction companies", means: "target", industries: ["Construction"] }, { quote: "in the US", means: "target", countries: [US] }, { quote: "We never sell to retail.", means: "never", industries: ["Retail"] }];
  expect(quoteProblems(text, entries(whole), INDUSTRIES)).toEqual([]);
  for (const [clauses, problem] of [
    [whole.slice(0, 2), 'no quote covers "We never sell to retail"'],
    [[whole[0]!, whole[2]!], 'no quote covers "in the US"'],
    [[...whole, { quote: "and in Canada", means: "target", countries: [CA] }], "\"and in Canada\" isn't in the profile word for word"],
    [[{ ...whole[0]!, quote: "construction companies" }, ...whole.slice(1)], "\"construction companies\" isn't in the profile word for word"],
    [[whole[1]!, whole[0]!, whole[2]!], '"Construction companies" is out of order, or quoted twice'],
    [[whole[0]!, whole[1]!, { quote: "sell to retail", means: "target", industries: ["Retail"] }], 'no quote covers "We never"'],
  ] as Array<[Entry[], string]>) {
    expect(quoteProblems(text, entries(clauses), INDUSTRIES)).toContain(problem);
    expect(readTogether(text, entries(clauses), INDUSTRIES)).toBeNull();
  }
  // A heading gw knows needs no quote; one it doesn't know does, and so does a heading's own market.
  const list = (heading: string) => quoteProblems(`- Construction\n\n**${heading}**\n- Retail`, entries([{ quote: "Construction", means: "target", industries: [CO] }, { quote: "Retail", means: "never", industries: [RE] }]), INDUSTRIES);
  expect([list("Not a fit"), list("Disqualifiers"), list("Graveyard"), list("No retail")]).toEqual([[], [], ['no quote covers "Graveyard"'], ['no quote covers "No retail"']]);
});

/** One clause the agent gets wrong, in an otherwise plain profile. */
const REFUSED: Array<[what: string, text: string, wrong: Entry, why: string, never?: string]> = [
  ["an industry Clay doesn't hold", "Dental clinics", { quote: "Dental clinics", means: "target", industries: ["Dentistry"] }, 'no company in Clay has the industry "Dentistry"'],
  ["a country that is none", "Nordic builders", { quote: "Nordic builders", means: "target", countries: ["Scandinavia"] }, '"Scandinavia" is no country gw knows'],
  ["a size the words don't give", "Mid-market builders", { quote: "Mid-market builders", means: "target", size: "200-2,000" }, 'it doesn\'t give the size "200-2,000"'],
  ["another size than the words give", "with 50-500 employees", { quote: "with 50-500 employees", means: "target", size: "50-5,000" }, 'it doesn\'t give the size "50-5,000"'],
  ["a size made of revenue", "doing $5M-$50M in revenue", { quote: "doing $5M-$50M in revenue", means: "target", size: "5-50" }, 'it doesn\'t give the size "5-50"'],
  ["a size that is no range", "with 50-500 employees", { quote: "with 50-500 employees", means: "target", size: "medium" }, '"medium" isn\'t one size range'],
  ["a target in a clause with a no", "no retail chains", { quote: "no retail chains", means: "target", industries: ["Retail"] }, "it says no, so it can't be a target", RE],
  ["a target with a word that turns it round", "non-Canada firms", { quote: "non-Canada firms", means: "target", countries: [CA] }, "it says no, so it can't be a target", CA],
  ["a no called a note", "Exclude agencies", { quote: "Exclude agencies", means: "note" }, "it says no to something, so it is more than a note"],
  ["a market called a note", "Canada is a stretch", { quote: "Canada is a stretch", means: "note" }, "it names Canada, so it is more than a note", CA],
  ["a region called a note", "EMEA is next", { quote: "EMEA is next", means: "note" }, "it names a region, so it is more than a note"],
  ["a market it leaves out", "retail firms in Canada", { quote: "retail firms in Canada", means: "target", industries: ["Retail"] }, "it names Canada, which the reading leaves out"],
  ["a country the words don't name", "retail firms in Canada", { quote: "retail firms in Canada", means: "target", industries: ["Retail"], countries: [CA, "France"] }, "it doesn't name France", "France"],
  ["a target with nothing in it", "Family-run shops", { quote: "Family-run shops", means: "target" }, "it names no size, country or industry to target"],
];

test("each thing the words can't mean is refused, asked about, and stops every recommendation", () => {
  for (const [what, text, wrong, why, never] of REFUSED) {
    const r = read(`${text}. Construction companies.`, [wrong, { quote: "Construction companies", means: "target", industries: ["Construction"] }]);
    const c = r.clauses[0]!;
    expect([what, c.is, c.why]).toEqual([what, "refused", why]);
    expect([what, r.unclear]).toEqual([what, [text]]);
    if (never) expect([what, [...(r.rule.countries ?? []), ...(r.rule.industries ?? [])].includes(never)]).toEqual([what, false]);
    expect(clauseWords(c, {})).toContain(`but ${why}`);
  }
});

test("what gw reads for certain holds, whatever the agent says", () => {
  // Ruled out in one clause, wanted in another.
  const out = read("Construction in the US. Exclude retail. Family shops", [{ quote: "Construction in the US", means: "target", industries: [CO], countries: [US] }, { quote: "Exclude retail", means: "never", industries: [RE] }, { quote: "Family shops", means: "target", industries: [RE] }]);
  expect([out.clauses[2]!.why, out.rule.industries]).toEqual(["other words of the profile rule out retail", [CO]]);
  // "US only" closes every other country.
  const only = read("Construction, US only. Maple shops", [{ quote: "Construction", means: "target", industries: [CO] }, { quote: "US only", means: "target", countries: [US] }, { quote: "Maple shops", means: "target", countries: [CA] }]);
  expect([only.clauses[2]!.why, only.rule.countries]).toEqual([`other words of the profile rule out ${CA}`, [US]]);
  // The agent rules out what the words plainly want: nobody's guess is taken, and a person has to say.
  const against = read("Construction companies in the US", [{ quote: "Construction companies", means: "never", industries: [CO] }, { quote: "in the US", means: "target", countries: [US] }]);
  expect([against.clauses[0]!.why, against.rule.industries, against.unread.industries]).toEqual(["other words of the profile say the opposite", null, 'gw can\'t tell what "Construction companies" means']);
  // Two sizes are one question.
  const sizes = read("Shops of 10-50 staff members; 200-500 employees", [{ quote: "Shops of 10-50 staff members", means: "target", size: "10-50" }, { quote: "200-500 employees", means: "target", size: "200-500" }]);
  expect([sizes.rule.size, sizes.unread.size]).toEqual([null, "it states 2 different sizes (10–50 employees; 200–500 employees)"]);
});

test("an exclusion narrower than a market rules out only what it says", () => {
  // Two things at once, or part of one: kept in words, and never held against the rest.
  for (const [text, more] of [["Freight brokers in retail under 20 people", { industries: [RE], size: "under 20" }], ["No luxury retail", {}]] as const) {
    const r = read(`Construction. ${text}`, [{ quote: "Construction", means: "target", industries: [CO] }, { quote: text, means: "never", ...more } as Entry]);
    expect([text, r.unclear, r.settled.at(-1)]).toEqual([text, [], { words: r.rule.also.at(-1)!, countries: [], industries: [], sizes: [], vague: true }]);
    expect(clauseWords(r.clauses[1]!, {})).toBe("never, in words only: no filter checks it");
  }
});

const PLAIN = "Construction or Retail, 51-500 employees. Family-run shops";
const PLAIN_READ: Entry[] = [{ quote: "Construction or Retail", means: "target", industries: ["Construction", "Retail"] }, { quote: "51-500 employees", means: "target", size: "51-500" }, { quote: "Family-run shops", means: "note" }];
const LOSES = [g(80, 20, 120, US, "Construction"), g(0, 30, 120, US, "Retail"), g(40, 20, 120, US, "Software")];

test("while a clause rests on the agent alone, a change is shown and never recommended; once approved, it is", async () => {
  const c = client(PLAIN, LOSES, PLAIN_READ);
  const d = await c.page();
  expect(d.clauses).toEqual([
    { quote: "Construction or Retail", is: "sure", says: "targets Construction or Retail" }, { quote: "51-500 employees", is: "sure", says: "targets 51–500 employees" }, { quote: "Family-run shops", is: "asked", says: "a note, no limit" },
  ]);
  expect(d.options.map((o) => [o.choice, o.recommended])).toEqual([["stated", true], ["focus", false]]);
  expect(d.checks.join("\n")).toContain("The change isn't recommended: it rests on 1 clause only the onboarding agent could read");
  // Nothing is added to a profile nobody has agreed to yet.
  expect(d.options.flatMap((o) => o.rule.industries ?? [])).not.toContain("software");
  c.yes();
  expect(approvedProfile(c.f, "acme")!.rule.industries).toEqual(["construction", "retail"]);
  const after = await c.page();
  expect(after.clauses).toEqual([]);
  expect(after.options.map((o) => [o.choice, o.recommended, o.rule.industries])).toEqual([["focus", true, ["construction", "software"]], ["stated", false, ["construction", "retail"]]]);
});

test("without a reading, or with one of other words, the page is what gw reads alone", async () => {
  const c = client(PLAIN, LOSES);
  const alone = await c.page();
  expect([alone.clauses, alone.accept, alone.checks.join("\n").includes('gw couldn\'t tell what "Family-run shops"')]).toEqual([[], null, true]);
  c.agent(PLAIN_READ, `${PLAIN}, in the US`);
  const other = await c.page();
  expect({ ...other, hash: "" }).toEqual({ ...alone, hash: "" });
  // A new reading of these words: the page that is out of date can't be approved.
  c.agent(PLAIN_READ);
  const stale = icpDecision(c.f, "acme")!;
  expect([stale.restated, stale.accept, stale.checks[0]]).toEqual([true, null, "The onboarding agent read the client's words again since this reading. Read again before you approve: gw client icp acme --refresh."]);
  expect(() => c.yes({ rule: "stated" })).toThrow("the onboarding agent read the client's words again");
  expect((await c.page()).clauses).toHaveLength(3);
});

test("a yes covers the reading it was shown, and a later correction can't target what it rules out", async () => {
  const text = "Construction, 51-500 employees. We gave up on Retail";
  const clauses: Entry[] = [{ quote: "Construction", means: "target", industries: ["Construction"] }, { quote: "51-500 employees", means: "target", size: "51-500" }, { quote: "We gave up on Retail", means: "never", industries: ["Retail"] }];
  const c = client(text, [g(20, 20, 120, US, "Construction"), g(60, 20, 120, US, "Retail")], clauses);
  const d = await c.page();
  expect([d.never, d.options]).toEqual(["Retail", []]);
  expect(d.checks.join("\n")).toContain("Retail isn't added: 60 wins there, but the profile rules it out.");
  // Another reading of the same words is another page.
  c.agent([...clauses.slice(0, 2), { quote: "We gave up on Retail", means: "target", industries: ["Retail"] }]);
  expect([d.accept !== null, icpDecision(c.f, "acme")!.accept]).toEqual([true, null]);
  const turned = await c.page();
  expect(turned.hash).not.toBe(d.hash);
  expect(() => icpPart.accept(c.f, "acme", { expect: d.hash }, "dana")).toThrow("Not saved");
  c.agent(clauses);
  await c.page();
  const wants = { industries: "Construction, Retail" };
  expect(() => previewCorrections(c.f, "acme", wants)).toThrow('it would target Retail, which the profile rules out ("We gave up on Retail")');
  c.yes();
  await c.page();
  expect(() => previewCorrections(c.f, "acme", wants)).toThrow("which the profile rules out");
  expect(icpDecision(c.f, "acme")!.never).toBe("Retail");
});

test("a yes from the client page saves the reading that page showed, though the agent has read the words again since", async () => {
  const text = "Construction, 51-500 employees. We gave up on Retail";
  const clauses: Entry[] = [{ quote: "Construction", means: "target", industries: ["Construction"] }, { quote: "51-500 employees", means: "target", size: "51-500" }, { quote: "We gave up on Retail", means: "never", industries: ["Retail"] }];
  const c = client(text, [g(20, 20, 120, US, "Construction"), g(60, 20, 120, US, "Retail")], clauses);
  await c.page();
  const page = icpPart.section(c.f, "acme")!;
  expect(page.facts.map((x) => x.says).join("\n")).toContain('"We gave up on Retail": never');
  c.agent([...clauses.slice(0, 2), { quote: "We gave up on Retail", means: "target", industries: ["Retail"] }]);
  await c.page();
  icpPart.accept(c.f, "acme", { expect: page.hash }, "dana", page);
  expect(approvedProfile(c.f, "acme")!.rule.industries).toEqual(["construction"]);
  await c.page();
  expect(icpDecision(c.f, "acme")!.never).toBe("Retail");
});

test("a target Clay has no name for is asked for, and answered with --set", async () => {
  const c = client("Dental clinics, 51-500 employees", [g(20, 20, 120, US, "Construction"), g(60, 20, 120, US, "Hospital and Health Care")], [{ quote: "Dental clinics", means: "target", about: ["industries"] }, { quote: "51-500 employees", means: "target", size: "51-500" }]);
  const d = await c.page();
  expect([d.accept, d.options, d.clauses[0]]).toEqual([null, [], { quote: "Dental clinics", is: "nameless", says: "a target, but no company in Clay has an industry by that name" }]);
  expect(d.checks.join("\n")).toContain('No company in Clay has an industry by the name in "Dental clinics", so gw recommends nothing. What does Clay call it?');
  expect(() => c.yes()).toThrow("Say so too, or \"any\": gw client icp acme --set industries=any");
  const set = { industries: "Hospital and Health Care" };
  icpPart.accept(c.f, "acme", { ...set, expect: previewCorrections(c.f, "acme", set).hash }, "dana");
  expect(approvedProfile(c.f, "acme")!.rule).toMatchObject({ industries: ["hospital and health care"], also: ["Dental clinics"] });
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
const IN_CLAY_TEXT = "Dental clinics and construction firms in the US with 51-500 employees";
const IN_CLAY_READ: Entry[] = [{ quote: "Dental clinics and construction firms", means: "target", industries: ["Construction"] }, { quote: "in the US", means: "target", countries: [US] }, { quote: "with 51-500 employees", means: "target", size: "51-500" }];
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
  expect(r.log.join("\n")).toContain("Read the customer profile in Clay's business context: 3 clauses. See it: gw client icp acme");
  expect(r.log.join("\n")).not.toContain("mend");
  await icpPart.collect(r.t.f, loadClient(r.t.f, "acme"));
  const d = icpDecision(r.t.f, "acme")!;
  // The client's own words, not research's rewording of them.
  expect([d.evidence[0], d.clauses.length, d.targets]).toEqual([expect.stringContaining("Stated in Clay's business context."), 3, "51–500 employees; United States; Construction"]);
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
  expect(icpDecision(r.t.f, "acme")!.clauses).toHaveLength(3);
});

test("a reading that doesn't stand never costs the research: gw says so and reads the words alone", async () => {
  for (const [bad, says] of [[IN_CLAY_READ.slice(1), 'no quote covers "Dental clinics and construction firms"'], ["not json", "icp-reading.json isn't JSON"], ["[]", "icp-reading.json: the file:"]] as const) {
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
  expect(mend).toContain('- "Dental clinics and construction firms" (target): no company in Clay has the industry "Dentistry"');
  expect(mend).toContain("Write that one file again and change nothing else");
  expect(JSON.parse(readFileSync(r.kept, "utf8")).clauses[0].industries).toEqual(["Construction"]);
  expect(readFileSync(out.briefPath, "utf8")).toContain("## Recommended plays");
  expect(out.costUsd).toBe(2);
});
