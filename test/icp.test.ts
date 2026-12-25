import { afterAll, afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareStageContext } from "../src/core/context.ts";
import { type Factory, loadClient } from "../src/core/factory.ts";
import { approvedProfile, evidenceTables, ICP_LIMITS, ICP_STANDARD, icpPart, profileDeparture } from "../src/core/icp.ts";
import { parseSize, parseStated, ruleSentence, sizeInside, storedSize } from "../src/core/icp-rule.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { acceptProposedStandards, loadStandards, setStandard } from "../src/core/standards.ts";
import { factoryAtGateA, tempFactory, type TempFactory } from "./helpers.ts";
import { fakeCrm, type Scenario } from "./icp-clay.ts";

const made: TempFactory[] = [];
const before = process.env.GW_CLAY_BIN;
afterEach(() => {
  if (before === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = before;
});
afterAll(() => made.forEach((t) => t.cleanup()));

/** A client whose Clay is the fake CRM. */
function client(s: Scenario["name"] | Scenario, stated?: string, t: TempFactory = tempFactory()): { f: Factory; calls: () => string[] } {
  made.push(t);
  t.f.config.clay = "live";
  const { bin, log } = fakeCrm(t.f.root, typeof s === "string" ? { name: s } : s);
  process.env.GW_CLAY_BIN = bin;
  if (stated) setStandard(t.f, "acme", { key: ICP_STANDARD, rule: stated });
  return { f: t.f, calls: () => readFileSync(log, "utf8").trim().split("\n") };
}
const collect = (f: Factory) => icpPart.collect(f, loadClient(f, "acme"));
const fact = (f: Factory, key: string) => icpPart.section(f, "acme")!.facts.find((x) => x.key === key)!;
const file = (f: Factory, name: string) => readFileSync(join(f.root, "clients", "acme", name), "utf8");

test("nothing is shown until something was collected", () => {
  const { f } = client("smaller");
  expect(icpPart.section(f, "acme")).toBeNull();
  expect(() => icpPart.accept(f, "acme", {}, "dana")).toThrow("Nothing has been read for acme yet");
});

test("wins that contradict the stated size are one question, with the evidence and a widened profile", async () => {
  const { f, calls } = client("smaller", "Field services, 200-2,000 employees, United States; exclude agencies");
  expect(await collect(f)).toEqual([]);
  const s = icpPart.section(f, "acme")!;
  const asks = s.facts.filter((x) => x.ask);
  expect(asks.map((x) => x.key)).toEqual(["rule"]);
  expect(asks[0]!.ask!.question).toBe("Acme's stated profile misses most of the companies it won. A wider one would hold them. Is the gap on purpose, such as moving upmarket, or should plays follow the wins?");
  expect(asks[0]!.ask!.options).toEqual([
    "Widen the stated profile: 51–2,000 employees; United States; Field Services. Holds 90% of past wins (90 of 100) and wins 33% of the companies inside (90 of 270).",
    "Keep the stated profile: 200–2,000 employees; United States; Field Services. Holds 46% of past wins (46 of 100) and wins 34% of the companies inside (46 of 136).",
  ]);
  expect(asks[0]!.ask!.recommended).toBe(asks[0]!.ask!.options[0]!);
  // Share inside, win rate inside and outside, and the samples behind both.
  expect(fact(f, "size").evidence).toContain("46 of 100 won companies (46%) are inside. Win rate: 34% (46 of 136) inside, 33% (54 of 164) outside.");
  expect(asks[0]!.says).toBe("Companies with 51–2,000 employees; country: United States; industry: Field Services. Also, as stated and not checked against deals: exclude agencies.");
  expect(asks[0]!.evidence).toContain("270 companies in Clay match it (counted 20");
  expect(evidenceTables(f, "acme")[0]!.rows[0]).toEqual({ label: "51–200", won: 44, lost: 90, rate: "33%" });
  // The filter was counted by Clay before it was proposed, and every call was a read.
  expect(calls().some((c) => c.startsWith("audiences records search-count --entity-type companies --filter"))).toBe(true);
  expect(calls().filter((c) => !/^(whoami|audiences fields list|audiences records (get|search-count|search-ids)|knowledge-hub business-context get)/.test(c))).toEqual([]);
});

test("a yes saves the filter, its count and the standard every play follows, and asks nothing again", async () => {
  const { f } = client("smaller", "200-2,000 employees");
  await collect(f);
  const hash = icpPart.section(f, "acme")!.hash;
  icpPart.accept(f, "acme", {}, "dana");
  const a = approvedProfile(f, "acme")!;
  expect(a.rule.size).toEqual({ min: 51, max: 2000 });
  expect(a.cut).toMatchObject({ count: 270, query: "count from companies where employees >= 51 and employees <= 2000" });
  expect(a.cut.filter.items).toContainEqual({ type: "BinOp", key: "employees", dataPath: ["account_entity_field_values", "field", "employees"], operator: "GreaterThanOrEqual", value: 51, entityType: "ACCOUNT" });
  const standard = loadStandards(f, "acme").find((x) => x.key === ICP_STANDARD)!;
  expect(standard).toMatchObject({ version: 2, by: "dana", rule: "Companies with 51–2,000 employees." });
  expect(standard.implementation).toContain(JSON.stringify(a.cut.filter));
  const s = icpPart.section(f, "acme")!;
  expect(s.facts.filter((x) => x.ask || x.state === "proposed")).toEqual([]);
  expect(s.hash).toBe(hash);
  // The same yes again changes no play's standard; nor does a new reading of the same wins.
  icpPart.accept(f, "acme", {}, "dana");
  await collect(f);
  expect(loadStandards(f, "acme")[0]!.version).toBe(2);
  expect(icpPart.section(f, "acme")!).toMatchObject({ hash });
  expect(fact(f, "rule")).toMatchObject({ state: "confirmed" });
  expect(fact(f, "rule").evidence).toContain("90 of 100 won companies (90%) are inside");
});

test("keeping the stated profile is remembered: the same proposal isn't made again", async () => {
  const { f } = client("smaller", "200-2,000 employees");
  await collect(f);
  const hash = icpPart.section(f, "acme")!.hash;
  icpPart.accept(f, "acme", { rule: fact(f, "rule").ask!.options[1]! }, "dana");
  expect(approvedProfile(f, "acme")!.rule.size).toEqual({ min: 200, max: 2000 });
  expect(icpPart.section(f, "acme")!.hash).not.toBe(hash);
  await collect(f);
  expect(fact(f, "rule")).toMatchObject({ state: "confirmed" });
  expect(fact(f, "rule").ask).toBeUndefined();
});

test("a standard changed by hand after the approval restates the profile", async () => {
  const { f } = client("smaller", "200-2,000 employees");
  await collect(f);
  icpPart.accept(f, "acme", {}, "dana");
  setStandard(f, "acme", { key: ICP_STANDARD, rule: "1,000+ employees" });
  expect(approvedProfile(f, "acme")).toBeNull();
  await collect(f);
  expect(fact(f, "rule").ask!.options.at(-1)).toStartWith("Keep the stated profile: 1,000 or more employees.");
});

test("companies outside that win far less often are a reason to keep the stated profile", async () => {
  const { f } = client("poorOutside", "200-2,000 employees");
  await collect(f);
  const ask = fact(f, "rule").ask!;
  expect(ask.recommended).toStartWith("Keep the stated profile: 200–2,000 employees.");
  expect(ask.question).toContain("it wins companies outside it less than half as often");
  icpPart.accept(f, "acme", {}, "dana");
  expect(approvedProfile(f, "acme")!.rule.size).toEqual({ min: 200, max: 2000 });
});

test("wins that agree with the stated profile raise no question", async () => {
  const { f } = client("agrees", "200-2,000 employees");
  await collect(f);
  expect(fact(f, "rule")).toMatchObject({ says: "Companies with 200–2,000 employees.", state: "proposed" });
  expect(fact(f, "rule").ask).toBeUndefined();
});

test("a small sample is labelled and never drives a proposal", async () => {
  const { f } = client("few", "200-2,000 employees");
  await collect(f);
  expect(fact(f, "rule")).toMatchObject({ says: "Companies with 200–2,000 employees." });
  expect(fact(f, "rule").ask).toBeUndefined();
  expect(fact(f, "size").evidence).toContain("0 of 9 won companies (0%) are inside; a small sample (under 30)");
  const none = client("few");
  await collect(none.f);
  expect(fact(none.f, "rule")).toMatchObject({ state: "gap", says: "There is no profile to approve yet." });
  expect(fact(none.f, "rule").evidence).toContain("are too few to propose one from");
  expect(() => icpPart.accept(none.f, "acme", {}, "dana")).toThrow("it sets no size, country or industry limit");
});

test("with nothing stated, enough wins propose a profile of their own", async () => {
  const { f } = client("smaller");
  await collect(f);
  expect(fact(f, "rule").says).toBe("Companies with 51–1,000 employees; country: United States; industry: Field Services.");
  expect(fact(f, "rule").evidence).toStartWith("No profile is stated.");
});

test("companies are counted once; blanks, duplicates, unlinked deals, renewals and old or open deals are left out and said", async () => {
  const { f } = client("messy", "200-2,000 employees in the US");
  await collect(f);
  // 40 plain wins, company 60 won through its duplicate, 10 with a blank. 50 renewals of small companies are no evidence.
  expect(fact(f, "rule").evidence).toContain("Counted: 51 won and 20 lost companies in the last 12 months.");
  expect(fact(f, "size").evidence).toContain("44 of 44 won companies (100%) are inside, and 7 more can't be placed.");
  expect(fact(f, "countries").evidence).toContain("Most won: United States (48).");
  expect(fact(f, "rule").ask).toBeUndefined();
  const out = fact(f, "left_out");
  expect(out.state).toBe("gap");
  for (const part of ["8 companies with no usable employee count", "3 companies with no usable country", "2 duplicate records", "50 companies won only through renewals, expansions", "7 closed deals linked to no company (of 131)"]) expect(out.says).toContain(part);
  expect(fact(f, "deal_type").evidence).toContain("renewals and expansions 50 won, 0 lost");
});

test("deals whose company Clay doesn't tell are a stated gap, not zero", async () => {
  const { f } = client({ name: "messy", noRelated: true }, "200-2,000 employees");
  expect(await collect(f)).toEqual([expect.stringContaining("Clay didn't say which closed deals have no company")]);
  expect(fact(f, "left_out").says).not.toContain("linked to no company");
});

test("deal types that can't be told apart are said, and a person's naming of them counts from the next reading", async () => {
  const { f } = client("opaqueTypes", "200-2,000 employees");
  await collect(f);
  expect(fact(f, "deal_type")).toMatchObject({ state: "gap", says: "New business can't be told apart from renewals and expansions, so both are in these counts." });
  expect(fact(f, "rule").ask!.question).toContain("Renewals and expansions may be in these counts.");
  expect(() => icpPart.accept(f, "acme", { deal_type: "Renewal" }, "dana")).toThrow('Clay\'s deals have no type "Renewal"');
  expect(() => icpPart.accept(f, "acme", { deal_type: "0125g000000AbCd", size: "any" }, "dana")).toThrow("correct deal_type alone");
  icpPart.accept(f, "acme", { deal_type: "0125g000000AbCd" }, "dana");
  expect(approvedProfile(f, "acme")).toBeNull();
  expect(() => icpPart.accept(f, "acme", { size: "50-1,000" }, "dana")).toThrow("have to be read again");
  await collect(f);
  expect(fact(f, "deal_type").says).toContain('New business ("0125g000000AbCd") is counted apart');
  expect(fact(f, "rule").evidence).toContain("Counted: 60 won and 110 lost");
});

test("text size bands are filtered by their own values, and a band across the edge is placed on neither side", async () => {
  const { f } = client("bands", "200-3,000 employees");
  await collect(f);
  expect(fact(f, "size").evidence).toContain("30 of 80 won companies (38%) are inside, and 20 more can't be placed.");
  icpPart.accept(f, "acme", {}, "dana");
  expect(approvedProfile(f, "acme")!.cut).toMatchObject({ count: 160, query: 'count from companies where employees in ("51-200 employees", "201-500")' });
});

test("a country counts under every spelling, a one-off win never widens the profile, and an excluded country is never added", async () => {
  const { f } = client("countries", "200-2,000 employees in the United States; never France");
  await collect(f);
  expect(fact(f, "countries").evidence).toContain("The stated US: 40 of 100 won companies (40%) are inside.");
  icpPart.accept(f, "acme", {}, "dana");
  const a = approvedProfile(f, "acme")!;
  expect(a.rule.countries).toEqual(["United States", "Germany"]);
  expect(a.cut.query).toContain('country in ("Germany", "US", "United States", "DE")');
  expect(a.rule.also).toEqual(["never France"]);
});

test("a filter Clay counts another way is never proposed or saved", async () => {
  const { f } = client({ name: "smaller", filterReadsWrong: true }, "200-2,000 employees");
  await collect(f);
  expect(fact(f, "rule")).toMatchObject({ state: "gap" });
  expect(fact(f, "rule").ask).toBeUndefined();
  expect(fact(f, "rule").evidence).toContain("Clay counts 275 companies for its filter and 270 for the same rule as a query");
  expect(() => icpPart.accept(f, "acme", {}, "dana")).toThrow("Not saved: a play couldn't run this profile");
  expect(existsSync(join(f.root, "clients", "acme", "icp.json"))).toBe(false);
});

test("a person's corrections are counted by Clay as they are saved, and one that makes no sense is refused", async () => {
  const { f } = client("smaller", "200-2,000 employees");
  await collect(f);
  expect(() => icpPart.accept(f, "acme", { headcount: "50" }, "dana")).toThrow('"headcount" can\'t be corrected here');
  expect(() => icpPart.accept(f, "acme", { size: "big" }, "dana")).toThrow("isn't one size range");
  expect(() => icpPart.accept(f, "acme", { countries: "Atlantis" }, "dana")).toThrow('no company in Clay has the country "Atlantis"');
  expect(() => icpPart.accept(f, "acme", { rule: "yes please" }, "dana")).toThrow("doesn't read as a profile");
  expect(approvedProfile(f, "acme")).toBeNull();
  icpPart.accept(f, "acme", { size: "200-5,000", countries: "USA", also: "none" }, "dana");
  expect(approvedProfile(f, "acme")).toMatchObject({ rule: { size: { min: 200, max: 5000 }, countries: ["United States"] }, cut: { count: 166 }, held: null });
  icpPart.accept(f, "acme", { rule: "up to 500 employees in the United States" }, "dana");
  expect(loadStandards(f, "acme")[0]!.rule).toBe("Companies with up to 500 employees; country: United States.");
});

test("adopting research's standards after the approval keeps the approved profile, and adopts the rest", () => {
  const { f } = client("smaller", "200-2,000 employees");
  const propose = () => writeFileSync(join(f.root, "clients", "acme", "standards.proposed.json"), JSON.stringify({ standards: [{ key: ICP_STANDARD, rule: "10-50 employees" }, { key: "persona.default", rule: "VP Operations" }] }));
  return collect(f).then(() => {
    icpPart.accept(f, "acme", {}, "dana");
    propose();
    const gw = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), "client", "standards", "acme", "--accept"], { cwd: f.root, env: { ...process.env, HOME: f.root, GW_HOME: f.root, GW_NO_UPDATE_CHECK: "1", COLUMNS: "100", NO_COLOR: "1" } });
    expect(gw.stdout.toString()).toContain("Adopted 1 standard for acme.\n  icp.company.default stays the customer profile you approved. To change it: gw client icp acme");
    expect(approvedProfile(f, "acme")!.rule.size).toEqual({ min: 51, max: 2000 });
    expect(loadStandards(f, "acme").map((x) => x.key).sort()).toEqual([ICP_STANDARD, "persona.default"]);
    // With no approval in force, the proposal is adopted as any other.
    setStandard(f, "acme", { key: ICP_STANDARD, rule: "by hand" });
    propose();
    acceptProposedStandards(f, "acme");
    expect(loadStandards(f, "acme").find((x) => x.key === ICP_STANDARD)!.rule).toBe("10-50 employees");
  });
});

test("no play stage can approve a profile", async () => {
  const { f } = client("smaller", "200-2,000 employees");
  await collect(f);
  process.env.GW_STAGE = "plan";
  try {
    expect(() => icpPart.accept(f, "acme", {}, "dana")).toThrow("needs a person");
  } finally {
    delete process.env.GW_STAGE;
  }
});

test("50,000 deals: pages of ids, a capped random sample that says so, and few calls", async () => {
  const { f, calls } = client("huge", "500-2,000 employees");
  await collect(f);
  expect(fact(f, "rule").evidence).toContain("From a random sample of 5,000 of 30,000 companies.");
  // 40% of the winners are large; the first 5,000 ids alone would say all of them are.
  const share = Number(/\((\d+)%\) are inside/.exec(fact(f, "size").evidence)![1]);
  expect(share).toBeGreaterThan(35);
  expect(share).toBeLessThan(45);
  const gets = calls().filter((c) => c.startsWith("audiences records get"));
  expect(gets.length).toBe((ICP_LIMITS.maxCompanies + ICP_LIMITS.maxDeals) / 100);
  expect(calls().filter((c) => c.includes("--cursor")).length).toBeGreaterThan(10);
  expect(calls().length).toBeLessThan(130);
}, 30_000);

test("a rate limit is waited out once, and a workspace without audiences is a plain gap", async () => {
  const { f } = client({ name: "smaller", rateLimited: true }, "200-2,000 employees");
  expect(await collect(f)).toEqual([]);
  expect(fact(f, "rule").evidence).toContain("Counted: 100 won and 200 lost");
  const last = file(f, "icp.proposed.json");
  // A reading that fails keeps the last good one.
  process.env.GW_CLAY_BIN = fakeCrm(f.root, { name: "smaller", noAudiences: true }).bin;
  expect(await collect(f)).toEqual(["Clay's companies couldn't be read (Audiences is not enabled for this workspace), so Acme's wins weren't counted"]);
  expect(file(f, "icp.proposed.json")).toBe(last);
});

test("it runs on simulated Clay, which has no fill rates", async () => {
  const t = tempFactory();
  made.push(t);
  const f = t.f;
  expect((await collect(f)).join()).not.toContain("couldn't be read");
  expect(fact(f, "rule").evidence).toContain("Counted: ");
});

test("a stage gets the approved profile through the standards it already reads, never the proposal, and no record's details", async () => {
  const { f } = client("smaller", "200-2,000 employees");
  await collect(f);
  const play = loadPlay(f, createPlay(f, "acme", "lookalikes", { id: "p-01" }));
  icpPart.accept(f, "acme", {}, "dana");
  const dirs = prepareStageContext(f, play);
  expect(existsSync(join(dirs.client, "icp.proposed.json"))).toBe(false);
  const standards = readFileSync(join(dirs.client, "standards.md"), "utf8");
  expect(standards).toContain("- Rule: Companies with 51–2,000 employees.");
  expect(standards).toContain("270 companies on 20");
  for (const name of ["icp.json", "icp.proposed.json", "standards.json"]) expect(file(f, name)).not.toMatch(/Company \d|\.example|555/);
});

test("Gate A says in one line that a play leaves the approved profile, with its reason, and nothing when it stays inside", async () => {
  const t = await factoryAtGateA();
  const { f } = client("smaller", "200-2,000 employees in the United States", t);
  const ref = { client: "acme", id: "p-01" };
  const dir = playDir(f, ref);
  const lines = () => gateReviewLines(f, loadPlay(f, ref), "A").filter((l) => l.text.includes("approved customer profile")).map((l) => l.text);
  expect(lines()).toEqual([]);
  await collect(f);
  icpPart.accept(f, "acme", {}, "dana");
  for (const name of ["icp.json", "standards.json"]) cpSync(join(f.root, "clients", "acme", name), join(dir, ".greenware", "context", "client", name));
  const path = join(dir, "requirements.json");
  const answer = (text: string) => {
    const file = JSON.parse(readFileSync(path, "utf8")) as { requirements: Array<{ key: string; answer: string }> };
    file.requirements.find((r) => r.key === ICP_STANDARD)!.answer = text;
    writeFileSync(path, JSON.stringify(file));
  };
  answer("100-1,000 employees, US");
  expect(lines()).toEqual([]);
  answer("10-1,000 employees, US and Germany");
  expect(lines()).toEqual(["This play departs from acme's approved customer profile (51–2,000 employees; United States): it aims at 10–1,000 employees, and at Germany"]);
  // With no size in its answer, what counts is the filter it would run on.
  answer("see Q1");
  const prereqs = JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8")) as { audiences: unknown[] };
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ ...prereqs, audiences: [{ role: "source", filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "employees", operator: "GreaterThanOrEqual", value: 5000 }] } }] }));
  expect(profileDeparture(f, loadPlay(f, ref))).toContain("it aims at 5,000 or more employees");
  const plan = readFileSync(join(dir, "plan.md"), "utf8");
  writeFileSync(join(dir, "plan.md"), `${plan.replace(/^## Standards[\s\S]*?(?=^## |(?![\s\S]))/m, "")}\n## Standards\n\n| Standard | Implementation | Notes |\n|---|---|---|\n| \`${ICP_STANDARD}\` | n/a: enterprise-only event list | |\n`);
  expect(profileDeparture(f, loadPlay(f, ref))).toBe("This play departs from acme's approved customer profile (51–2,000 employees; United States): enterprise-only event list");
  rmSync(join(dir, ".greenware", "context", "client", "icp.json"));
  expect(profileDeparture(f, loadPlay(f, ref))).toBeNull();
});

test("a stated profile is read as limits, and what it can't be read as is kept in words", () => {
  const read = (text: string) => parseStated(text, ["field services", "software development"]);
  expect(read("B2B software or fintech, 50-1,000 employees, billing country US or Canada; exclude agencies, education and government").rule).toEqual({
    size: { min: 50, max: 1000 }, countries: ["United States", "Canada"], industries: null, also: ["B2B software or fintech", "exclude agencies, education and government"],
  });
  const fixture = read("- Firmographics: field services, 200–2,000 employees, US and Canada.\n- Disqualifiers: existing customers, under 50 field technicians.");
  expect(fixture.rule).toMatchObject({ size: { min: 200, max: 2000 }, industries: ["field services"], also: ["exclude existing customers, under 50 field technicians"] });
  // The blank template states nothing; "us" is a word.
  expect(read("- Firmographics (industry, headcount, geography, revenue):\n- Disqualifiers:").rule).toEqual({ size: null, countries: null, industries: null, also: [] });
  expect(read("Companies that buy from us").rule.countries).toBeNull();
  // Ambiguous text is no limit, says why, and is not lost.
  const two = read("SMB 10-50 employees; enterprise 1,000+ employees in EMEA");
  expect(two.unread).toEqual({ size: "it states 2 different sizes (10–50 employees; 1,000 or more employees)", countries: 'it names a region, "EMEA", without its countries' });
  expect(two.rule).toMatchObject({ size: null, countries: null });
  expect(two.rule.also).toContain("10–50 employees or 1,000 or more employees");
  expect(read("200+ employees; exclude companies under 500 employees").unread.size).toContain("excludes companies by size");
  // An approved sentence reads back as the rule it came from.
  for (const r of [fixture.rule, read("up to 500 employees in Germany").rule]) expect(read(ruleSentence(r)).rule).toEqual(r);
});

test("stored sizes: numbers, bands and blanks", () => {
  expect(["51-200 employees", "10,001+", "1,000", 12].map(storedSize)).toEqual([{ lo: 51, hi: 200 }, { lo: 10_001, hi: Infinity }, { lo: 1000, hi: 1000 }, { lo: 12, hi: 12 }]);
  expect([0, "", null, "unknown"].map(storedSize)).toEqual([null, null, null, null]);
  expect(parseSize("200+")).toEqual({ min: 200, max: null });
  // 201–500 is inside a stated 200–500; 1–200 isn't; 151–300 crosses its edge.
  expect([[201, 500], [1, 200], [151, 300]].map(([lo, hi]) => sizeInside({ lo: lo!, hi: hi! }, { min: 200, max: 500 }))).toEqual([true, false, null]);
});

test("gw client icp shows the decision first within 80 columns, refuses a loose --set, and confirms a yes", () => {
  const { f } = client("smaller", "200-2,000 employees");
  const gw = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), "client", "icp", "acme", ...args], {
      cwd: f.root,
      env: { ...process.env, HOME: f.root, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "live", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80", NO_COLOR: "1" },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  expect(gw("--accept").err).toContain("Nothing has been read for acme yet");
  const shown = gw();
  expect(shown.code).toBe(0);
  const lines = shown.out.trimEnd().split("\n");
  expect(lines[1]).toBe("acme's customer profile and its wins disagree: one decision for you.");
  expect(lines.filter((l) => l.length > 80)).toEqual([]);
  expect(shown.out).toContain("next: gw client icp acme --accept\n  or  gw client icp acme --accept --set rule=stated\n");
  const json = JSON.parse(gw("--json").out) as { section: { facts: unknown[] }; evidence: unknown[]; problems: unknown[] };
  expect([json.section.facts.length > 3, json.evidence.length, json.problems]).toEqual([true, 3, []]);
  expect(gw("--set", "size=50-1,000")).toMatchObject({ code: 2, err: expect.stringContaining("needs --accept") });
  expect(existsSync(join(f.root, "clients", "acme", "icp.json"))).toBe(false);
  expect(gw("--accept", "--set", "rule=stated").out).toStartWith("✓ Approved acme's customer profile.");
  expect(approvedProfile(f, "acme")!.rule.size).toEqual({ min: 200, max: 2000 });
}, 30_000);
