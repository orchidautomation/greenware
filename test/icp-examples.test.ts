/**
 * An example is not a limit (ORCHID-745). Most clients describe who they sell to in prose, and part of a list read as the
 * whole of it hides every other customer from every play. These check that a limit comes only from a sentence that is
 * understood whole, that whole sentences are what a person is asked about, and that the past wins are heard first.
 */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approveSheet, buildSheet, collectSheet } from "../src/core/client-sheet.ts";
import { clientDir, type Factory, loadClient } from "../src/core/factory.ts";
import { approvedProfile, ICP_STANDARD, icpDecision, icpPart, keepAgentReading, notKnown, previewCorrections, profileLine } from "../src/core/icp.ts";
import { AgentReading, readTogether } from "../src/core/icp-reading.ts";
import { parseStated, sentencesIn, type Stated } from "../src/core/icp-read.ts";
import { createPlay, loadPlay } from "../src/core/play.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { acceptProposedStandards, loadStandards, setStandard } from "../src/core/standards.ts";
import { tempFactory } from "./helpers.ts";
import { cleanUp, client, entries, type Entry, g, limits, made } from "./icp-agent.ts";
import { fakeCrm, type Group, type Scenario } from "./icp-clay.ts";

setDefaultTimeout(60_000);
cleanUp();

const CLAY = ["Music", "Entertainment", "Retail", "Software", "Construction", "Hospital and Health Care"];
const KEYS = CLAY.map((x) => x.toLowerCase());
const NONE = " |  | ";

/** Every market gw knows by name, taken for a target wherever it stands: the most an agent can get wrong. */
function eager(text: string): Entry[] {
  const names: Array<[RegExp, (m: string) => Partial<Entry>]> = [
    [/(?:\d[\d,]* ?(?:-|–|to) ?\d[\d,]*|\d[\d,]*\+) (?:employees|people|staff)/g, (m) => ({ size: m })],
    [/\bUS\b|United States/g, () => ({ countries: ["United States"] })], [/Canada/g, () => ({ countries: ["Canada"] })],
    ...CLAY.map((x): [RegExp, () => Partial<Entry>] => [new RegExp(`\\b${x}\\b`, "gi"), () => ({ industries: [x] })]),
  ];
  return names.flatMap(([re, make]) => [...text.matchAll(re)].map((m) => ({ at: m.index, e: { quote: m[0], means: "target" as const, ...make(m[0]) } }))).sort((a, b) => a.at - b.at).map((x) => x.e);
}
/** An agent that quotes every sentence whole for the markets named in it. */
const wholesale = (text: string): Entry[] => text.split("\n").flatMap((line) => sentencesIn(line).flatMap(([from, to]) => {
  const quote = line.slice(from, to).trim();
  const named = eager(quote);
  const [size, countries, industries] = [named.find((e) => e.size)?.size, named.flatMap((e) => e.countries ?? []), named.flatMap((e) => e.industries ?? [])];
  return named.length ? [{ quote, means: "target" as const, ...(size ? { size } : {}), ...(countries.length ? { countries } : {}), ...(industries.length ? { industries } : {}) }] : [];
}));
const withAgent = (text: string, clauses: Entry[]): Stated => readTogether(text, entries(clauses), KEYS)!;

const ACME = "Acme primarily targets organizations running repeatable marketing, revenue, and relationship programs where Acme helps. Strong fits include qualified mid-market revenue teams, music and entertainment organizations, and B2B companies operating strategic account, event, or global programs.";
/** What the onboarding agent made of it. */
const MUSIC: Entry[] = [{ quote: "music and entertainment organizations", means: "target", industries: ["Music", "Entertainment"] }];

/** Descriptions that limit nothing, however plainly they name a market. */
const PROSE = [
  ACME,
  "We work with all kinds of teams, for example retail, music and event organizers.",
  "Customers include retail chains, software vendors and a growing number of public bodies.",
  "Our best customers are ambitious companies such as Software, Retail and professional services firms.",
  "Great fits: anyone with a field team, especially in construction.",
  "Companies like software startups, agencies and consultancies get the most from Acme.",
  "Acme helps revenue leaders at fast-moving companies in the US and beyond win back lost accounts.",
  "Mostly mid-size retail and hospitality groups, though we have happy customers of every size.",
  "Any business that runs events, e.g. music, sport or trade shows.",
  "Typically 200 to 2,000 employees, but smaller teams with a big partner program do well too.",
  "Teams that sell through partners. Strong fits are software, hardware and distribution.",
  "We started in construction, and today operations leaders in many trades rely on us.",
  "Music, Entertainment, etc.",
  "## Ideal customers include\n- Music\n- Entertainment",
  "Strong fits:\n- Music\n- Entertainment\n- Firms that run global event programs",
  "Our sweet spot is the marketing team of a B2B brand, whether in retail, software or something new.",
  "Organizations with 50-500 employees or more than one office, in the US or wherever their people work.",
  "Ideal for revenue teams\nin software and for anyone\nwho runs account programs.",
  "We sell to retail companies,\nrevenue teams and anyone\nwho runs events.",
];
/** Descriptions with limits, as "size | countries | industries". `agent`: gw needs the onboarding agent's reading for it. */
const LIMITS: Array<[text: string, limits: string, agent?: true]> = [
  ["Only US companies with 200 to 2,000 employees", "200-2000 | United States | "],
  ["only US companies with 200 to 2,000 employees.", "200-2000 | United States | "],
  ["US companies only, 200-2,000 employees", "200-2000 | United States | ", true],
  ["Software companies, 50-500 employees, United States", "50-500 | United States | software"],
  ["- Industry: Retail, Software\n- Size: 50-500 employees\n- Country: Canada", "50-500 | Canada | retail,software"],
  ["Ideal customers:\n- Retail\n- Software", " |  | retail,software"],
  ["Construction or retail in the United States or Canada", " | United States,Canada | construction,retail"],
  ["Hospital and Health Care, 1,000+ employees", "1000-null |  | hospital and health care"],
  ["We sell to retail and software companies in the US with 50-500 employees.", "50-500 | United States | retail,software", true],
  ["Our customers are construction firms in Canada. They still plan their crews on paper.", " | Canada | construction", true],
];

test("prose that names a market gives no limit, whoever reads it, and a real limit is still read", () => {
  expect(PROSE.length).toBeGreaterThanOrEqual(15);
  for (const text of PROSE) for (const [who, r] of [["gw", parseStated(text, KEYS)], ["agent", withAgent(text, eager(text))], ["agent, whole sentences", withAgent(text, wholesale(text))]] as const) {
    expect([who, text, limits(r.rule), r.doubt.length > 0]).toEqual([who, text, NONE, true]);
  }
  // The word that makes it an example can stand in the agent's own quote.
  for (const quote of ["Especially music companies", "Music companies, for example", "Music companies, e.g.", "Companies such as music labels", "Customers include music companies"]) {
    const r = withAgent(`${quote}.`, [{ quote, means: "target", industries: ["Music"] }]);
    expect([quote, limits(r.rule), r.doubt.length > 0]).toEqual([quote, NONE, true]);
  }
  for (const [text, want, agent] of LIMITS) {
    const r = agent ? withAgent(text, eager(text).map((e) => (/only/.test(text) && e.countries?.length ? { ...e, quote: "US companies only" } : e))) : parseStated(text, KEYS);
    expect([text, limits(r.rule), r.doubt]).toEqual([text, want, []]);
  }
});

test("\"only\" beside a plain list closes what it names, and stays a question when another line names the same", () => {
  expect(parseStated("Only US companies with 200 to 2,000 employees", KEYS).rule.also).toEqual(["Only US companies with 200 to 2,000 employees"]);
  for (const text of ["- US only\n- Canada", "- Retail\n- Software only", "Only retail, not software", "US only, mostly"]) expect([text, limits(parseStated(text, KEYS).rule)]).toEqual([text, NONE]);
});

/** One thing gw can read, with what an agent would say of it. */
const READ: Entry[] = [
  { quote: "Retail", means: "target", industries: ["Retail"] }, { quote: "music companies", means: "target", industries: ["Music"] },
  { quote: "companies in the US", means: "target", countries: ["United States"] }, { quote: "firms with 50-500 employees", means: "target", size: "50-500" },
];
/** And one nobody can: no value in Clay says it. */
const UNREAD = ["B2B companies running event programs", "mid-market revenue teams", "dental clinics"];
const orders = <T>(xs: T[]): T[][] => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => orders(xs.filter((_, k) => k !== i)).map((rest) => [x, ...rest])));
const JOINED: Array<(xs: string[]) => string> = [
  (xs) => xs.join(", "), (xs) => xs.join(" and "), (xs) => xs.join(" or "),
  ...["and", "or"].flatMap((w) => [(xs: string[]) => `${xs.slice(0, -1).join(", ")} ${w} ${xs.at(-1)}`, (xs: string[]) => `${xs.slice(0, -1).join(", ")}, ${w} ${xs.at(-1)}`]),
];
const FRAMED: Array<(list: string, xs: string[]) => string> = [(x) => x, (x) => `Strong fits include ${x}.`, (x) => `We sell to ${x}.`, (_, xs) => xs.map((x) => `- ${x}`).join("\n")];

test("a list with one item nobody can read limits nothing, in any order and however it is joined", () => {
  const tried = new Set<string>();
  const software: Entry = { quote: "software", means: "target", industries: ["Software"] };
  // Each pair, and one list of three for each thing gw can read.
  for (const [i, known] of READ.entries()) for (const [k, other] of UNREAD.entries()) for (const more of i % UNREAD.length === k ? [[], [software]] : [[]]) {
    for (const order of orders([known.quote, other, ...more.map((x) => x.quote)])) for (const join of JOINED) for (const frame of FRAMED) {
      // Two are joined the same way by more than one of these.
      if (tried.has(frame(join(order), order))) continue;
      tried.add(frame(join(order), order));
      const text = frame(join(order), order);
      const inOrder = (es: Entry[]) => [...es].sort((a, b) => text.indexOf(a.quote) - text.indexOf(b.quote));
      const readings: Array<[string, Stated]> = [
        ["gw alone", parseStated(text, KEYS)],
        ["an agent that leaves it out", withAgent(text, inOrder([known, ...more]))],
        ["an agent that calls it a note", withAgent(text, inOrder([known, ...more, { quote: other, means: "note" }]))],
        ["an agent with no name for it", withAgent(text, inOrder([known, ...more, { quote: other, means: "target", about: ["industries"] }]))],
      ];
      // The whole list quoted as one, for the part of it that has a name.
      if (!text.includes("\n")) readings.push(["an agent that quotes it whole", withAgent(text, [{ ...known, quote: join(order) }])]);
      for (const [who, r] of readings) {
        expect([who, text, limits(r.rule)]).toEqual([who, text, NONE]);
        // Asked about once, and never in pieces.
        expect([who, text, r.doubt.flatMap((d) => d.lines)]).toEqual([who, text, text.split("\n")]);
      }
    }
  }
  expect(tried.size).toBeGreaterThan(500);
});

test("a market such a sentence wants is no limit through another sentence, and what is ruled out beside it stays out", () => {
  const two = "We sell to retail companies in the US. Strong fits include Canada, France and anywhere with a large partner network. Never software.";
  const r = readTogether(two, entries([
    { quote: "retail companies", means: "target", industries: ["Retail"] }, { quote: "in the US", means: "target", countries: ["United States"] },
    { quote: "Canada", means: "target", countries: ["Canada"] }, { quote: "France", means: "target", countries: ["France"] }, { quote: "Never software", means: "never", industries: ["Software"] },
  ]), KEYS)!;
  // The US alone would leave out what the second sentence wants.
  expect([limits(r.rule), Object.keys(r.unread), r.doubt.flatMap((d) => d.lines)]).toEqual([" |  | retail", expect.arrayContaining(["countries"]), ["Strong fits include Canada, France and anywhere with a large partner network."]]);
  expect([r.settled.flatMap((s) => s.industries), r.rule.also.some((x) => x.includes("Never software"))]).toEqual([["software"], true]);
});

// End to end.

const WINS: Group[] = [g(60, 20, 120, "United States", "Software"), g(30, 20, 400, "Canada", "Retail"), g(1, 3, 120, "United States", "Music"), g(0, 2, 120, "United States", "Entertainment")];
/** A client whose profile is stated in Clay's business context alone. */
function stated(context: string, clauses?: Entry[], groups = WINS, more: Partial<Scenario> = {}) {
  const t = tempFactory();
  made.push(t);
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeCrm(t.f.root, { name: "made", groups, context, ...more }).bin;
  if (clauses) keepAgentReading(t.f, "acme", { source: "Clay's business context", text: context }, AgentReading.parse({ clauses }));
  const page = async () => (await icpPart.collect(t.f, loadClient(t.f, "acme")), icpDecision(t.f, "acme")!);
  const yes = (set: Record<string, string> = {}) => icpPart.accept(t.f, "acme", { ...set, expect: icpDecision(t.f, "acme")!.hash }, "dana");
  return { f: t.f, page, yes, file: (name: string) => join(clientDir(t.f, "acme"), name), rule: () => loadStandards(t.f, "acme").find((x) => x.key === ICP_STANDARD)?.rule };
}
/** What `gw client icp acme …` prints. */
const printed = (f: Factory, ...args: string[]): string => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "client", ...args], { env: { ...process.env, HOME: f.root, GW_HOME: f.root, COLUMNS: "4000", NO_COLOR: "1", USER: "dana" } });
  return `${r.stdout}${r.stderr}`;
};

test("Clay's prose about who a client sells to is one question, whole, and a plain yes approves \"not known yet\"", async () => {
  for (const clauses of [undefined, MUSIC]) {
    const c = stated(ACME, clauses);
    const d = await c.page();
    // One question, with the client's words in one piece, and nothing of them anywhere else.
    expect([d.question!.lines.flatMap((x) => x.lines), d.lines, d.words, d.options, d.targets]).toEqual([[ACME], [], [], [], "any size; any country; any industry"]);
    expect(d.checks.filter((x) => x.includes("?"))).toEqual([]);
    expect(d.evidence.join(" ")).toContain("The wins, most first: industries Software (60), Retail (30), Music (1); countries United States (61), Canada (30); employees 51–200 (61), 201–500 (30).");
    expect(printed(c.f, "icp", "acme")).toContain('To approve "not known yet", so no play targets by a customer profile until you answer:\n  gw client icp acme --accept --expect ');
    c.yes();
    expect([approvedProfile(c.f, "acme"), c.rule()]).toEqual([null, expect.stringMatching(/^Not known yet: who this client sells to\. Target no company by a customer profile/)]);
    expect(c.rule()).not.toMatch(/music|entertainment|event|revenue/i);
    // It is said, it is kept, and the question stays open.
    const after = await c.page();
    expect([after.state, after.accept, after.notKnown!.by, after.question!.lines.flatMap((x) => x.lines)]).toEqual(["confirmed", null, expect.stringMatching(/^dana on /), [ACME]]);
    expect(printed(c.f, "icp", "acme")).toContain("✓ Acme: who it sells to is not known yet, so no play targets by a customer profile.");
    // An answer ends it.
    const set = { size: "any", countries: "any", industries: "Software, Retail", never: "none" };
    icpPart.accept(c.f, "acme", { ...set, expect: previewCorrections(c.f, "acme", set).hash }, "dana");
    expect([approvedProfile(c.f, "acme")!.rule.industries, notKnown(c.f, "acme")]).toEqual([["software", "retail"], null]);
  }
});

test("a stated profile that few of the past wins fit is a question, and only a person's own choice puts it in force", async () => {
  const c = client("Music or Entertainment\n\n## Never\n- Construction", WINS);
  const d = await c.page();
  expect([d.title, d.options.map((o) => [o.label, o.recommended]), d.evidence]).toEqual([
    "Acme: is what it stated who it sells to? Few of its past wins fit.", [["Not known yet", true], ["Target what was stated", false]],
    ["Stated in the icp.company.default standard (v1): Entertainment or Music. 1 of its 91 past wins (1%) fit.", expect.stringContaining("The wins, most first: industries Software (60), Retail (30), Music (1); countries United States (61), Canada (30)")],
  ]);
  const rule = icpPart.section(c.f, "acme")!.facts.find((x) => x.key === "rule")!;
  expect([rule.says, rule.ask!.recommended, rule.ask!.options.length]).toEqual([d.title, expect.stringMatching(/^Not known yet\. /), 2]);
  expect(printed(c.f, "icp", "acme")).toContain('gw client icp acme --set size="<a range>" --set countries="<names>" --set industries="<names>"');
  // The yes is on the page's own command, and what is ruled out is kept.
  const [, yes] = /Option 1: {2}gw client (icp acme --accept --expect \w+)/.exec(printed(c.f, "icp", "acme"))!;
  expect(printed(c.f, ...yes!.split(" "))).toContain("Approved: who acme sells to is not known yet. No play targets by a customer profile until somebody answers.");
  const saved = loadStandards(c.f, "acme")[0]!;
  expect([saved.version, saved.rule]).toEqual([2, expect.stringMatching(/^Not known yet: .* What the client rules out stays ruled out: exclude Construction\.$/)]);
  // What was stated isn't lost, and isn't "changed": a second page asks the same.
  const again = await c.page();
  expect([again.restated, again.options.map((o) => o.choice), again.evidence[0]]).toEqual([false, ["unknown", "stated"], d.evidence[0]]);
  c.yes();
  expect(loadStandards(c.f, "acme")[0]!.version).toBe(2);
  c.yes({ rule: "stated" });
  expect(approvedProfile(c.f, "acme")!.rule).toMatchObject({ industries: ["entertainment", "music"], also: ["exclude Construction"] });
  // A person chose it: the same wins don't ask again.
  expect((await c.page()).title).toBe("Acme's customer profile is approved. Every play follows it.");
});

test("half of the wins, or too few of them to tell, are no reason to doubt a stated profile", async () => {
  for (const groups of [[g(30, 30, 120, "United States", "Software"), g(30, 30, 120, "United States", "Retail")], [g(1, 3, 120, "United States", "Software"), g(12, 3, 120, "United States", "Retail")]]) {
    const d = await client("Software", groups).page();
    expect([d.notKnown, d.title]).toEqual([null, expect.not.stringContaining("is what it stated")]);
  }
});

test("while the profile is a question, research's guess at it isn't adopted, and Gate A says that nothing was checked", async () => {
  const c = stated(ACME, MUSIC);
  await c.page();
  const guess = { key: ICP_STANDARD, rule: "Companies whose industry is Music or Entertainment." };
  const other = { key: "customer.definition", rule: "A company with a closed won deal." };
  writeFileSync(c.file("standards.proposed.json"), JSON.stringify({ standards: [guess, other] }));
  expect(acceptProposedStandards(c.f, "acme", "dana").map((x) => x.key)).toEqual(["customer.definition"]);
  // It waits for the answer, and says where to give it.
  expect(JSON.parse(readFileSync(c.file("standards.proposed.json"), "utf8")).standards).toEqual([{ ...guess, implementation: "" }]);
  expect(clientReadiness(c.f, "acme").items.find((x) => x.key === "standards")).toMatchObject({ state: "pending", next: "gw client icp acme" });
  expect(printed(c.f, "standards", "acme", "--accept")).toContain("icp.company.default isn't adopted: who acme sells to is a question for you. Answer it: gw client icp acme");

  const play = loadPlay(c.f, createPlay(c.f, "acme", "find accounts", { id: "p-01" }));
  expect(profileLine(c.f, play)).toBeNull();
  await c.page();
  c.yes();
  expect(profileLine(c.f, play)).toEqual({ text: expect.stringMatching(/^The customer profile is not known yet \(dana, 20\d\d-\d\d-\d\d\), so nothing here checks which companies this play targets\./), warn: false });
  // "Not known yet" is an answer too, and no guess replaces it.
  expect(acceptProposedStandards(c.f, "acme", "dana")).toEqual([]);
  expect(c.rule()).toStartWith("Not known yet:");
});

/** The client page as a person sees it, and a yes to it. */
const page = (f: Factory) => buildSheet(f, "acme");
const approve = (f: Factory, ...corrections: string[]) => approveSheet(f, "acme", { expect: page(f).hash, corrections, by: "dana" });
const line = (f: Factory, key: string) => page(f).sections.flatMap((x) => x.facts.map((y) => ({ ...y, key: `${x.id}.${y.key}` }))).find((x) => x.key === key);
const GUESS = { key: ICP_STANDARD, rule: "Companies whose industry is Music or Entertainment.", implementation: "" };

test("on the client page a plain yes saves \"not known yet\" too, and leaves research's guess waiting", async () => {
  const c = stated(ACME, MUSIC);
  await collectSheet(c.f, "acme");
  writeFileSync(c.file("standards.proposed.json"), JSON.stringify({ standards: [GUESS, { key: "persona.default", rule: "VP Sales", implementation: "" }] }));
  expect(line(c.f, "icp.rule")).toMatchObject({ state: "proposed", says: "Who it sells to: not known yet. No play targets by a customer profile." });
  expect(line(c.f, "icp.question")!.says).toContain(ACME);
  // The guess is on the page nowhere, so nobody says yes to it unseen.
  expect([line(c.f, `rules.${ICP_STANDARD}`), JSON.stringify(page(c.f)).includes(GUESS.rule)]).toEqual([undefined, false]);
  expect(approve(c.f).kind).toBe("approved");
  expect(c.rule()).toStartWith("Not known yet:");
  expect(loadStandards(c.f, "acme").find((x) => x.key === "persona.default")?.rule).toBe("VP Sales");
  expect(JSON.parse(readFileSync(c.file("standards.proposed.json"), "utf8")).standards).toEqual([GUESS]);
  expect(line(c.f, "icp.rule")).toMatchObject({ state: "confirmed", says: "Who it sells to: not known yet. No play targets by a customer profile." });
  // Another yes to the same page changes nothing.
  expect(approve(c.f)).toMatchObject({ kind: "approved", saves: false });
});

test("on the client page a profile few wins fit is a question with the facts, and only its own answer targets by it", async () => {
  const c = stated("Music or Entertainment");
  await collectSheet(c.f, "acme");
  const rule = line(c.f, "icp.rule")!;
  expect([rule.ask!.question, rule.ask!.recommended, rule.ask!.options.length]).toEqual(["Acme: is what it stated who it sells to? Few of its past wins fit.", rule.ask!.options[0], 2]);
  expect(rule.ask!.options.map((x) => x.split(".")[0])).toEqual(["Not known yet", "Target what was stated"]);
  expect(rule.evidence).toContain("1 of its 91 past wins (1%) fit. Counted: 91 won and 45 lost companies in the last 12 months. The wins, most first: industries Software (60), Retail (30), Music (1); countries United States (61), Canada (30); employees 51–200 (61), 201–500 (30).");
  approve(c.f);
  expect(c.rule()).toStartWith("Not known yet:");
  expect(approvedProfile(c.f, "acme")).toBeNull();
  // Whoever knows answers it there later.
  const other = stated("Music or Entertainment");
  await collectSheet(other.f, "acme");
  expect(approve(other.f, "icp.rule=2").kind).toBe("approved");
  expect(approvedProfile(other.f, "acme")!.rule.industries).toEqual(["entertainment", "music"]);
});

test("deal types that are Salesforce record type ids are said to be that, with where their names are, and an id answers", async () => {
  const [mine, renewals] = ["0123x000000QaBcAAK", "0123x000000ReNwAAK"];
  const types = [g(30, 20, 120, "United States", "Software"), g(20, 5, 120, "United States", "Software")];
  const c = stated("Software", undefined, types.map((x, i) => ({ ...x, type: [mine, renewals][i]! })));
  await collectSheet(c.f, "acme");
  const where = "Those are Salesforce record type ids. Their names are in Salesforce Setup, under Object Manager, Opportunity, Record Types: open one, and its id is in the page's address.";
  // Wherever the types are named: the page's own line for them, the profile's, and the command.
  expect(line(c.f, "fields.new_business")).toMatchObject({ state: "gap", evidence: expect.stringContaining(`"${mine}"`) });
  for (const key of ["fields.new_business", "icp.deal_type"]) expect(line(c.f, key)!.evidence).toContain(`${where} To say so, correct `);
  expect(icpDecision(c.f, "acme")!.nameTypes).toEqual([mine, renewals]);
  expect(printed(c.f, "icp", "acme")).toContain(`${where}\nTo say which deal types are new business ("${mine}", "${renewals}"), correct fields.new_business on the client sheet to the id that means it:  gw client sheet acme`);
  // As the page's address shows it, three characters short.
  expect(approve(c.f, `fields.new_business=${mine.slice(0, 15)}`).kind).toBe("reread");
  await collectSheet(c.f, "acme");
  expect(line(c.f, "fields.new_business")!.says).toContain(`"${mine}"`);
  expect([icpDecision(c.f, "acme")!.nameTypes, line(c.f, "icp.deal_type")!.says]).toEqual([null, "New business is counted apart from renewals and expansions."]);
  // An id nobody has is refused, and a name of one's own is no id; neither is one a letter short.
  expect(() => approve(c.f, "fields.new_business=0123x000000ZzZz")).toThrow("holds no value");
  for (const type of ["Partner", mine.slice(0, 14)]) {
    const own = stated("Software", undefined, types.map((x, i) => ({ ...x, type: [type, "Other"][i]! })));
    expect((await own.page()).typesAre).toBeNull();
  }
});
