/**
 * An example is not a limit (ORCHID-745). Most clients describe who they sell to in prose, and part of a list read as the
 * whole of it hides every other customer from every play. These check that a limit comes only from a sentence that is
 * understood whole, that whole sentences are what a person is asked about, and that the past wins are heard first.
 */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewSheet, sheetLines } from "../src/cli/client-sheet.ts";
import { approveSheet, buildSheet, clientFactsMarkdown, collectSheet, recordShown } from "../src/core/client-sheet.ts";
import { clientDir, type Factory, loadClient } from "../src/core/factory.ts";
import { evidenceTables, approvedProfile, ICP_STANDARD, icpDecision, icpPart, keepAgentReading, notKnown, previewCorrections, profileLine } from "../src/core/icp.ts";
import { AgentReading, readTogether } from "../src/core/icp-reading.ts";
import { parseStated, sentencesIn, type Stated } from "../src/core/icp-read.ts";
import { ruleSentence } from "../src/core/icp-rule.ts";
import { blockLines, gateBlock } from "../src/core/gate-block.ts";
import { createPlay, loadPlay } from "../src/core/play.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { acceptProposedStandards, loadStandards, setStandard } from "../src/core/standards.ts";
import { factoryAtGateA, tempFactory } from "./helpers.ts";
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
/** An agent that quotes a list of one kind as one, as its prompt says. */
const inLists = (text: string): Entry[] => eager(text).reduce<Entry[]>((all, e) => {
  const last = all.at(-1);
  const list = last && [",", " and", " or"].map((by) => `${last.quote}${by} ${e.quote}`).find((x) => text.includes(x));
  if (!list || last.size || e.size || Boolean(last.countries) !== Boolean(e.countries)) return [...all, e];
  return [...all.slice(0, -1), { ...last, quote: list, ...(e.countries ? { countries: [...last.countries!, ...e.countries] } : { industries: [...last.industries!, ...e.industries!] }) }];
}, []);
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
  ["Software companies in the United States with 50-500 employees", "50-500 | United States | software"],
  ["- Industry: Retail, Software\n- Size: 50-500 employees\n- Country: Canada", "50-500 | Canada | retail,software"],
  ["Ideal customers:\n- Retail\n- Software", " |  | retail,software"],
  ["Construction or retail in the United States or Canada", " | United States,Canada | construction,retail"],
  ["Hospital and Health Care companies with 1,000+ employees", "1000-null |  | hospital and health care"],
  ["We sell to retail and software companies in the US with 50-500 employees.", "50-500 | United States | retail,software", true],
  ["Our customers are construction firms in Canada.", " | Canada | construction", true],
];

test("prose that names a market gives no limit, whoever reads it, and a real limit is still read", () => {
  expect(PROSE.length).toBeGreaterThanOrEqual(15);
  for (const text of PROSE) for (const [who, r] of [["gw", parseStated(text, KEYS)], ["agent", withAgent(text, eager(text))], ["agent, whole sentences", withAgent(text, wholesale(text))]] as const) {
    expect([who, text, limits(r.rule), r.doubt.length > 0]).toEqual([who, text, NONE, true]);
  }
  // The word that makes it an example can stand in the agent's own quote.
  for (const quote of ["Especially music companies", "Music companies, for example", "Music companies, e.g.", "Companies such as music labels", "Customers include music companies", "Mostly music companies", "Mainly music companies", "Typically music companies"]) {
    const r = withAgent(`${quote}.`, [{ quote, means: "target", industries: ["Music"] }]);
    expect([quote, limits(r.rule), r.doubt.length > 0]).toEqual([quote, NONE, true]);
  }
  for (const [text, want, agent] of LIMITS) {
    const r = agent ? withAgent(text, inLists(text).map((e) => (/only/.test(text) && e.countries?.length ? { ...e, quote: "US companies only" } : e))) : parseStated(text, KEYS);
    expect([text, limits(r.rule), r.doubt]).toEqual([text, want, []]);
  }
});

test("\"only\" beside a plain list closes what it names, and stays a question when another line names the same", () => {
  expect(parseStated("Only US companies with 200 to 2,000 employees", KEYS).rule.also).toEqual(["Only US companies with 200 to 2,000 employees"]);
  for (const text of ["- US only\n- Canada", "- Retail\n- Software only", "Only retail, not software", "US only, mostly"]) expect([text, limits(parseStated(text, KEYS).rule)]).toEqual([text, NONE]);
});

test("a list that ends in dots isn't the whole list", () => {
  for (const text of ["Retail, Software, ...", "Industries: Retail, Software, ...", "United States, Canada, ...", "- Retail\n- Software\n- ...", "Retail, Software, …", "Retail, Software . . .", "Retail, Software ..", "## Industries\n- Retail\n- ..."]) {
    for (const r of [parseStated(text, KEYS), withAgent(text, eager(text))]) expect([text, limits(r.rule), r.doubt.length]).toEqual([text, NONE, 1]);
  }
  // One full stop ends a sentence, and an abbreviation has its own.
  expect(limits(parseStated("Retail, Software.", KEYS).rule)).toBe(" |  | retail,software");
});

test("\"or\" joins things of one kind; between two kinds it is a question, wherever it stands", () => {
  const kinds = { industry: ["Retail companies", "Software companies"], country: ["companies in the US", "companies in Canada"], size: ["50-500 employees"], money: ["$10M+ revenue"] };
  const join: Array<(a: string, b: string) => string> = [(a, b) => `${a} or ${b}`, (a, b) => `${a} and/or ${b}`, (a, b) => `${a}, or ${b}`, (a, b) => `${a} / ${b}`, (a, b) => `- ${a}\n- or ${b}`, (a, b) => `- ${a} or\n- ${b}`, (a, b) => `${a}\n\nor\n\n${b}`];
  let tried = 0;
  for (const [k, xs] of Object.entries(kinds)) for (const [l, ys] of Object.entries(kinds)) for (const put of join) if (k !== l) {
    const text = put(xs[0]!, ys[0]!);
    tried++;
    expect([text, limits(parseStated(text, KEYS).rule)]).toEqual([text, NONE]);
    if (k !== "money" && l !== "money") expect([text, limits(withAgent(text, eager(text)).rule)]).toEqual([text, NONE]);
  }
  expect(tried).toBe(84);
  // A heading of its own joins two lists the same way: what stands under it is asked about.
  expect(parseStated("## Target\nRetail\n\n## Or\nCanada", KEYS).doubt.map((d) => d.lines)).toEqual([["Retail"], ["Canada"]]);
  const more = [
    "Retail companies or any company in the US", "Retail or 50-500 employees", "US or 500+ employees", "Retail and/or US companies", "- Retail\n- or any company in the US", "- Retail\n- or Software", "50-500 employees and $10M+ revenue", "50-500 employees or $10M+ revenue",
    "Retail companies, any company in the US", "- Any company in the US\n- Retail companies", "US companies or any company", "Retail in the US or Software in Canada", "Retail, Software or US", "Retail, Software and", "Or retail",
  ];
  for (const text of more) expect([text, limits(parseStated(text, KEYS).rule), parseStated(text, KEYS).doubt.length > 0]).toEqual([text, NONE, true]);
  for (const [text, want] of [
    ["Retail or Software in the US or Canada", " | United States,Canada | retail,software"], ["50-500 employees in the US/Canada", "50-500 | United States,Canada | "],
    ["Country/region: US\nIndustry/vertical: Retail, Software", " | United States | retail,software"], ["Size: 50-500 employees\nIndustry: any\nCountry: US or Canada", "50-500 | United States,Canada | "],
    ["Any company in the US with 50-500 employees", "50-500 | United States | "], ["Industry: Retail\nSize: any\nCountry: US", " | United States | retail"], ["Size: 50-500 employees\nRevenue: $10M+", "50-500 |  | "],
  ] as const) {
    const r = parseStated(text, KEYS);
    expect([text, limits({ ...r.rule, industries: r.rule.industries && [...r.rule.industries].sort() }), r.doubt]).toEqual([text, want, []]);
  }
});

/** Groups of companies, as clients write them: the whole, its kinds, and the same in two pieces when it has two. */
const GROUPS: Array<[text: string, kinds: string, parts?: [string, string]]> = [
  ["Retail companies", "I"], ["companies in the US", "C"], ["US companies", "C"], ["companies with 50-500 employees", "S"], ["Retail in the US", "IC", ["Retail", "US"]], ["Software companies in Canada", "IC", ["Software companies", "Canada"]],
  ["Software with 50-500 employees", "IS", ["Software", "50-500 employees"]], ["US companies with 50-500 employees", "CS", ["US", "50-500 employees"]], ["Construction (Canada)", "IC", ["Construction", "Canada"]], ["Retail, 1,000+ employees", "IS", ["Retail", "1,000+ employees"]],
];
const each = (xs: string[], put: (x: string, i: number) => string, by = "\n") => xs.map(put).join(by);
/** Every way to say that there is more than one: these make a question of bare names too. */
const SAYS_TWO: Array<(xs: string[]) => string> = [
  ...[" and ", ", and ", " or ", " and/or ", " plus ", " & ", " / ", " + ", " as well as ", ", also ", "\n\nand\n\n"].map((by) => (xs: string[]) => xs.join(by)),
  (xs) => `Both ${xs.join(" and ")}`, (xs) => `Either ${xs.join(" or ")}`, (xs) => `Both:\n${each(xs, (x) => `- ${x}`)}`, (xs) => each(xs, (x, i) => `- ${i ? "and " : ""}${x}`), (xs) => each(xs, (x, i) => `- ${x}${i < xs.length - 1 ? " and" : ""}`),
  (xs) => each(xs, (x, i) => `## Segment ${i + 1}\n${x}`, "\n\n"), (xs) => each(xs, (x) => `## Target\n- ${x}`, "\n\n"),
];
/** And every layout that sets groups apart without a word. */
const SETS_APART: Array<(xs: string[]) => string> = [
  ...[", ", "; ", "\n", "\n\n", ". ", " | ", " - ", " "].map((by) => (xs: string[]) => xs.join(by)), (xs) => each(xs, (x) => `- ${x}`), (xs) => each(xs, (x, i) => `${i + 1}. ${x}`), (xs) => `## Ideal customers\n${each(xs, (x) => `- ${x}`)}`,
  (xs) => `${xs[0]} (${xs.slice(1).join(", ")})`, (xs) => each(xs, (x) => `(${x})`, " "), (xs) => each(xs, (x) => `| ${x} |`), (xs) => each(xs, (x) => `Target: ${x}`), (xs) => `- ${xs[0]}\n${each(xs.slice(1), (x) => `  - ${x}`)}`,
];
/** A group under its own heading, label or bullet. */
const HEADED: Array<(xs: Array<[string, string]>) => string> = [
  (xs) => xs.map(([a, b]) => `### ${a}\n${b}`).join("\n\n"), (xs) => xs.map(([a, b]) => `${a}:\n- ${b}`).join("\n"), (xs) => xs.map(([a, b]) => `**${a}**\n- ${b}`).join("\n"), (xs) => xs.map(([a, b]) => `${a}: ${b}`).join("\n"), (xs) => xs.map(([a, b]) => `- ${a}\n  - ${b}`).join("\n"),
];
const picks = <T>(xs: readonly T[], k: number): T[][] => (k ? xs.flatMap((x) => picks(xs, k - 1).filter((rest) => !rest.includes(x)).map((rest) => [x, ...rest])) : [[]]);

test("two or three groups of companies, each with its own industry, country or size, are never one filter, however they are joined", () => {
  const texts = new Set<string>();
  const mixed = (xs: ReadonlyArray<readonly [string, string, ...unknown[]]>) => new Set(xs.flatMap((x) => [...x[1]])).size > 1;
  // Every pair in every way, and each way with some of the threes.
  for (const [i, xs] of [...picks(GROUPS, 2), ...picks(GROUPS, 3).filter((_, k) => k % 97 === 0)].filter(mixed).entries()) {
    for (const [k, put] of [...SAYS_TWO, ...SETS_APART].entries()) if (xs.length === 2 || (i + k) % 3 === 0) texts.add(put(xs.map((x) => x[0])));
    if (xs.every((x) => x[2])) for (const put of HEADED) texts.add(put(xs.map((x) => x[2]!)));
  }
  const bare: Array<[string, string]> = [["Retail", "I"], ["US", "C"], ["50-500 employees", "S"], ["Software", "I"]];
  for (const xs of picks(bare, 2).filter(mixed)) for (const put of SAYS_TWO.slice(0, -1)) texts.add(put(xs.map((x) => x[0])));
  expect(texts.size).toBeGreaterThan(3000);
  // gw reads each alone. The agent, cut both ways, reads every third: it takes the same rule.
  const wrong = [...texts].flatMap((text, i) => {
    const readings: Array<[string, Stated]> = [["gw", parseStated(text, KEYS)], ...(i % 3 ? [] : [["agent", withAgent(text, eager(text))], ["agent, whole sentences", withAgent(text, wholesale(text))]] as Array<[string, Stated]>)];
    return readings.filter(([, r]) => limits(r.rule) !== NONE || !r.doubt.length).map(([who, r]) => `${who}: ${JSON.stringify(text)} as ${limits(r.rule)}`);
  });
  expect(wrong).toEqual([]);
});

test("one group is still read: each kind under its label, or all of them in one phrase", () => {
  for (const [text, want] of [
    ["Retail or Software in the US with 50-500 employees", "50-500 | United States | retail,software"], ["Industries: Retail, Software\nCountries: US, Canada\nSize: 50-500 employees", "50-500 | United States,Canada | retail,software"],
    ["Industry: Retail, Country: US", " | United States | retail"], ["Retail companies based in the US with 50-500 employees", "50-500 | United States | retail"],
    ["## Industries\n- Retail\n- Software\n\n## Countries\n- US", " | United States | retail,software"], ["US retail and software companies", " | United States | retail,software"], ["**Firmographics**\n- Industry: Retail\n- Geo: US\n- Headcount: 50-500 employees", "50-500 | United States | retail"],
  ] as const) for (const r of [parseStated(text, KEYS), withAgent(text, eager(text))]) expect([text, limits(r.rule), r.doubt]).toEqual([text, want, []]);
});

/** Names Clay doesn't hold, which only an agent can place. */
const PLACED: Array<[string, string]> = [["DTC brands", "Retail"], ["SaaS startups", "Software"], ["dental clinics", "Hospital and Health Care"]];
const PARTS_OF: Record<string, Array<{ says: string; label: string; e: Partial<Entry> }>> = {
  I: [...PLACED.map(([says, x]) => ({ says, label: "Industry", e: { industries: [x] } })), { says: "Retail", label: "Industry", e: { industries: ["Retail"] } }],
  C: [{ says: "Canada", label: "Country", e: { countries: ["Canada"] } }], S: [{ says: "50-500 employees", label: "Size", e: { size: "50-500" } }],
};
const say = (quote: string, ...es: Array<Partial<Entry>>): Entry => ({ quote, means: "target", ...Object.assign({}, ...es) });

test("groups an agent quotes piece by piece are never one filter: a kind quoted twice, or two kinds beside another quote", () => {
  const wrong: string[] = [];
  let tried = 0;
  const check = (text: string, clauses: Entry[]) => {
    tried++;
    const r = readTogether(text, entries(clauses), KEYS)!;
    if (limits(r.rule) !== NONE || !r.doubt.length) wrong.push(`${JSON.stringify(text)} quoted ${JSON.stringify(clauses.map((c) => c.quote))} as ${limits(r.rule)}`);
  };
  const JOINS = [", ", "; ", " and ", ", and ", " or ", " / ", ". ", "\n", "\n\n", " (", " - ", " as well as ", ", plus ", ". Our core segment is "];
  for (const [a, x] of PLACED) for (const [b, y] of PLACED) if (a !== b) for (const by of JOINS) {
    const [I, J] = [{ industries: [x] }, { industries: [y] }];
    const places: Array<[string, Partial<Entry>, string]> = [["in Canada", { countries: ["Canada"] }, "Canada"], ["with 50-500 employees", { size: "50-500" }, "50-500 employees"]];
    for (const [place, e, inIt] of places) {
      // "DTC brands in Canada, SaaS startups", and the other way round: each group whole, each part by itself, or all as one.
      for (const [text, whole] of [[`${a} ${place}${by}${b}`, [say(`${a} ${place}`, I, e), say(b, J)]], [`${b}${by}${a} ${place}`, [say(b, J), say(`${a} ${place}`, I, e)]]] as const) {
        check(text, [...whole]);
        check(text, whole.flatMap((c) => (c.quote === b ? [c] : [say(a, I), say(inIt, e)])));
        if (!/\n|\. /.test(by)) check(text, [say(text, { industries: [x, y] }, e)]);
        // Both names as one list, and the place that may be about the last alone.
        if (!/\n|\. /.test(by) && text.startsWith(b)) check(text, [say(`${b}${by}${a}`, { industries: [x, y] }), say(inIt, e)]);
      }
    }
    check(`${a} in Canada${by}companies with 50-500 employees`, [say(`${a} in Canada`, I, { countries: ["Canada"] }), say("companies with 50-500 employees", { size: "50-500" })]);
    check(`${a}${by}companies in Canada`, [say(a, I), say("companies in Canada", { countries: ["Canada"] })]);
  }
  expect(tried).toBeGreaterThan(900);
  expect(wrong).toEqual([]);
});

/** Two groups, each under a heading of its own, with a part under each. */
const UNDER_TWO: Array<(a: string, b: string, x: { label: string; says: string }, y: { label: string; says: string }) => string> = [
  (a, b, x, y) => `# ${a}\n## ${x.label}\n${x.says}\n\n# ${b}\n## ${y.label}\n${y.says}`, (a, b, x, y) => `## ICP\n### ${a}\n#### ${x.label}\n- ${x.says}\n### ${b}\n#### ${y.label}\n- ${y.says}`,
  (a, b, x, y) => `# ${a}\n**${x.label}**\n${x.says}\n\n# ${b}\n**${y.label}**\n${y.says}`, (a, b, x, y) => `**${a}**\n${x.label}:\n- ${x.says}\n\n**${b}**\n${y.label}:\n- ${y.says}`,
  // At one level, so the first is over nothing by its rank.
  (a, b, x, y) => `## ${a}\n## ${x.label}\n${x.says}\n## ${b}\n## ${y.label}\n${y.says}`, (a, b, x, y) => `${a}:\n${x.label}: ${x.says}\n${b}:\n${y.label}: ${y.says}`, (a, b, x, y) => `${a}\n${x.label}: ${x.says}\n\n${b}\n${y.label}: ${y.says}`,
  (a, b, x, y) => `- ${a}\n  - ${x.label}: ${x.says}\n- ${b}\n  - ${y.label}: ${y.says}`, (a, b, x, y) => `- ${a}\n  - ${x.says}\n- ${b}\n  - ${y.says}`, (a, b, x, y) => `## ${a} ${x.label.toLowerCase()}\n${x.says}\n\n## ${b} ${y.label.toLowerCase()}\n${y.says}`,
  (a, b, x, y) => `# ${a}\n${x.says}\n\n# ${b}\n${y.says}`, (a, b, x, y) => `# ${a}\n${x.says}\n## ${b}\n### ${y.label}\n${y.says}`, (a, b, x, y) => `${a}: ${x.says}\n${b}: ${y.says}`, (a, b, x, y) => `Our ${a.toLowerCase()} is ${x.says}. Our ${b.toLowerCase()} is ${y.says}.`,
];
const TWO_NAMES = [["Primary segment", "Core segment"], ["Inbound", "Outbound"], ["Segment 1", "Segment 2"], ["Target", "Target"], ["Ideal customers", "Target market"], ["Enterprise", "SMB"], ["Core profile", "Other profile"]] as const;

test("parts under headings of their own are one group only when every one of them stands under one and the same", () => {
  const wrong: string[] = [];
  let tried = 0;
  for (const [a, b] of TWO_NAMES) for (const put of UNDER_TWO) for (const [k, l] of ["IC", "CI", "IS", "SI", "CS"]) for (const x of PARTS_OF[k!]!) for (const y of PARTS_OF[l!]!) {
    const text = put(a, b, x, y);
    // "Target industry" and "Target country" are two parts of one.
    if (/## Target (?:industry|country|size)\n/.test(text)) continue;
    tried++;
    for (const [who, r] of [["gw", parseStated(text, KEYS)], ["agent", withAgent(text, [say(x.says, x.e), say(y.says, y.e)])]] as const) if (limits(r.rule) !== NONE || !r.doubt.length) wrong.push(`${who}: ${JSON.stringify(text)} as ${limits(r.rule)}`);
  }
  expect(tried).toBeGreaterThan(1_000);
  expect(wrong).toEqual([]);
  // Under labels side by side, or in one phrase, the same parts are read.
  for (const [who, says] of [["gw", "Retail"], ["agent", "DTC brands"]] as const) for (const text of [
    `# Primary segment\n## Industry\n${says}\n## Country\nCanada`, `## Industry\n${says}\n\n## Country\nCanada`, `**Industry**\n- ${says}\n\n**Country**\n- Canada`, `- Industry\n  - ${says}\n- Country\n  - Canada`,
    `Industry: ${says}\nCountry: Canada`, `## Target industry\n${says}\n\n## Target country\nCanada`, `## Ideal customers\n- ${says} in Canada`, `${says} in Canada`,
  ]) {
    const r = who === "gw" ? parseStated(text, KEYS) : withAgent(text, [say(says, { industries: ["Retail"] }), say("Canada", { countries: ["Canada"] })]);
    expect([who, text, limits(r.rule), r.doubt]).toEqual([who, text, " | Canada | retail", []]);
  }
});

test("the review's own examples are questions, whoever reads them", () => {
  for (const text of [
    "Retail companies and companies in the US", "Both Retail companies and companies in the US", "- Retail (US)\n- Software", "Retail 50-500 employees, US software", "### Retail\n50-500 employees\n\n### Software\nUS",
    // One kind under two labels may be two groups that each have one.
    "Industry: Retail\nIndustry: Software\nCountry: US", "## Industries\n- Retail\n\n## Verticals\n- Software",
    "Country: any, US", "Retail, any country, US", "Retail, Software and.",
    // A heading or a bullet over others, and two names with nothing between them, which are one market and neither of the two.
    "## Target\n- Retail\n\n## Ideal customers\n- US", "### Retail\n- 50-500 employees\n\n### Countries\n- US", "- Retail\n  - US\n- 50-500 employees", "Retail software companies in the US", "Retail (Software and)", "Industries (Retail, Software and): US",
  ]) for (const r of [parseStated(text, KEYS), withAgent(text, eager(text))]) expect([text, limits(r.rule), r.doubt.length > 0]).toEqual([text, NONE, true]);
  // Amounts of money are no headcount, also when the agent says they are.
  for (const text of ["Revenue: 50-500 employees", "## Revenue\n- 50-500 employees"]) expect([text, limits(parseStated(text, KEYS).rule)]).toEqual([text, NONE]);
  for (const text of ["Revenue size: 50-500, US", "Deal size 50-500, US", "## Revenue\n- 50-500\n- US"]) for (const r of [parseStated(text, KEYS), ...["50-500", text.split(/,|\n- US/)[0]!.replace(/^## Revenue\n- /, "")].map((quote) => withAgent(text, [{ quote, means: "target", size: "50-500" }, { quote: "US", means: "target", countries: ["United States"] }]))]) expect([text, r.rule.size, r.doubt.length > 0]).toEqual([text, null, true]);
});

test("limits of different kinds are joined only where the text is written as proof of one group", async () => {
  const e: Entry[] = [{ quote: "Retail", means: "target", industries: ["Retail"] }, { quote: "Canada", means: "target", countries: ["Canada"] }];
  const brands: Entry[] = [{ quote: "DTC brands", means: "target", industries: ["Retail"] }, { quote: "Canada", means: "target", countries: ["Canada"] }];
  const asked: Array<[string, Entry[]]> = [
    ["Any of these is a fit:\n- Retail\n- Canada", e], ["Any of these is a fit:\nRetail\nCanada", e], ["Any of these is a fit.\nRetail\nCanada", e], ["Any of these is a fit: Retail, Canada", e], ["Retail, Canada. Any of these is a fit.", e], ["A fit is any of Retail, Canada", e],
    ["- DTC brands\n- Canada\nEither one is a fit.", brands], ["- DTC brands\n- Canada\n\nEither one is a fit.", brands],
    ...["Tier 1 | Tier 2", "Inbound | Outbound"].map((h): [string, Entry[]] => [`| ${h} |\n|---|---|\n| Retail | Canada |`, e]),
    ["- DTC brands\n- Startups in Canada", brands], ["- DTC brands\n- Startups in Canada", [brands[0]!, { quote: "Startups in Canada", means: "target", countries: ["Canada"] }]],
    ["Startups in Canada", [{ quote: "Startups in Canada", means: "target", countries: ["Canada"] }]],
    ...["Segments", "ICPs", "Target markets"].map((h): [string, Entry[]] => [`## ${h}\n1. Retail\n2. Canada`, e]), ["- Retail\n- Canada", e], ["Any of these is a fit:\n- Industry: Retail\n- Country: Canada", e],
  ];
  for (const [text, quotes] of asked) for (const [by, r] of [["gw", parseStated(text, KEYS)], ["agent", withAgent(text, quotes)]] as const) expect([by, text, limits(r.rule), r.doubt.length > 0]).toEqual([by, text, NONE, true]);
  for (const text of ["- Industry: Retail\n- Country: Canada", "## Industry\n- Retail\n\n## Country\n- Canada", "Retail companies in Canada", "| Industry | Retail |\n|---|---|\n| Country | Canada |"]) for (const r of [parseStated(text, KEYS), withAgent(text, e)]) expect([text, limits(r.rule), r.doubt]).toEqual([text, " | Canada | retail", []]);

  // On the page: the words whole, their heading too, both ways to read them, and a yes that ends it.
  const c = client(asked[0]![0], WINS, e);
  const d = await c.page();
  expect(d.question).toMatchObject({ lines: [{ heading: "Any of these is a fit", lines: ["- Retail", "- Canada"] }], both: expect.stringContaining("only companies that match all of these, or companies that match any one of these. ") });
  icpPart.accept(c.f, "acme", { expect: d.hash }, "dana");
  expect(notKnown(c.f, "acme")).not.toBeNull();
  expect(await c.page()).toMatchObject({ state: "confirmed", accept: null });
});

/** Two parts of a profile, each as its label, its value and what an agent makes of it. */
const PAIRS: Array<[a: { label: string; says: string; e: Partial<Entry> }, b: { label: string; says: string; e: Partial<Entry> }]> = (() => {
  const [retail, brands] = [{ label: "Industry", says: "Retail", e: { industries: ["Retail"] } }, { label: "Industry", says: "DTC brands", e: { industries: ["Retail"] } }];
  const [canada, size] = [{ label: "Country", says: "Canada", e: { countries: ["Canada"] } }, { label: "Size", says: "50-500 employees", e: { size: "50-500" } }];
  return [[retail, canada], [canada, retail], [retail, size], [canada, size], [brands, canada], [brands, size]];
})();
const AGENT_READS = 4;
const OR = ["or", "Or", "OR", "and/or", "or else", "alternatively", "otherwise", "either", "any of", "one of", "plus", "/", "|"];
const SAID_OF_BOTH = ["Any one is enough.", "Any one of these is enough", "Either one is a fit.", "One out of two will do.", "Meeting half of it is fine.", "These are alternatives", "We take whichever applies", "No need to match both.", "Not all of them are needed."];

test("an \"or\" between two kinds is never lost, wherever it stands and whoever reads it", () => {
  const texts = new Map<string, { pair: (typeof PAIRS)[number]; said?: string }>();
  for (const pair of PAIRS) {
    const [a, b] = pair;
    const [one, two] = [`${a.label}: ${a.says}`, `${b.label}: ${b.says}`];
    const add = (said: string | undefined, ...xs: string[]) => xs.forEach((x) => texts.set(x, { pair, ...(said ? { said } : {}) }));
    for (const or of OR) add(undefined,
      // In a label, before, after or between.
      `- ${one}\n- ${or} ${two}`, `- ${one}\n- ${or} ${b.label.toLowerCase()}: ${b.says}`, `${one}, ${or} ${two}`, `${one}; ${or} ${two}`, `${one}. ${or} ${two}`, `- ${one}\n- ${b.label} (${or}): ${b.says}`, `- ${one}\n- ${b.label} ${or}: ${b.says}`,
      `${a.label} ${or} ${b.label}: ${a.says}, ${b.says}`, `- ${a.label} ${or} ${b.label}: ${a.says} ${or} ${b.says}`, `## ${a.label}\n- ${a.says}\n\n## ${or} ${b.label}\n- ${b.says}`, `**${a.label}**\n- ${a.says}\n\n**${or} ${b.label}**\n- ${b.says}`, `- ${a.label}\n  - ${a.says}\n- ${or} ${b.label}\n  - ${b.says}`,
      `| ${a.label} | ${a.says} |\n|---|---|\n| ${or.replace("|", "/")} ${b.label} | ${b.says} |`, `| ${a.label} | ${or.replace("|", "/")} ${b.label} |\n|---|---|\n| ${a.says} | ${b.says} |`, `## Target (${or} one)\n- ${one}\n- ${two}`,
      // In a value.
      `- ${one} ${or}\n- ${two}`, `- ${one}, ${or}\n- ${two}`, `- ${one}\n- ${b.label}: ${or} ${b.says}`, `- ${one}\n- ${b.label}: ${b.says} (${or})`,
      // Between lines, and in a phrase.
      `${one}\n${or}\n${two}`, `- ${one}\n- ${or}\n- ${two}`, `${one}\n\n${or}\n\n${two}`, `${a.says} ${or} ${b.says}`, `${a.says}, ${or} ${b.says}`, `${a.says} (${or} ${b.says})`, `- ${a.says}\n- ${or} ${b.says}`, `${or} ${a.says}, ${b.says}`, `Companies: ${a.says} ${or} ${b.says}`,
    );
    // Listed, and said of both before or after.
    for (const said of SAID_OF_BOTH) for (const list of [`- ${one}\n- ${two}`, `${one}\n${two}`, `${a.says}, ${b.says}`, `${a.says}\n${b.says}`, `- ${a.says}\n- ${b.says}`, ...(b.label === "Country" && a.label === "Industry" ? [`${a.says} in ${b.says}`] : []), ...(b.label === "Size" && a.label === "Industry" ? [`${a.says} with ${b.says}`] : [])]) {
      add(said, `${said}\n${list}`, `${said}\n\n${list}`, `${list}\n${said}`, `${list}\n\n${said}`, `${list}\n- ${said}`, `${list}\n\n## Note\n${said}`, `## ${said}\n${list}`, `${said.replace(/\.$/, "")}:\n${list}`, ...(list.includes("\n") ? [] : [`${list}. ${said}`, `${said.replace(/\.$/, "")}. ${list}`, `${list} (${said.replace(/\.$/, "")})`]));
    }
    // A comma, or nothing at all, is no "and".
    add(undefined, `${a.says}, ${b.says}`, `${a.says}; ${b.says}`, `${a.says}\n${b.says}`, `- ${a.says}\n- ${b.says}`, `## Segments\n1. ${a.says}\n2. ${b.says}`, `| Tier 1 | Tier 2 |\n|---|---|\n| ${a.says} | ${b.says} |`);
  }
  expect(texts.size).toBeGreaterThan(3_000);
  const wrong: string[] = [];
  let tried = 0;
  // gw reads each alone, and the agent, in each of its ways, every fourth.
  for (const [i, [text, { pair: [a, b], said }]] of [...texts].entries()) {
    const own = [say(a.says, a.e), say(b.says, b.e)];
    // An agent may quote each value, all of a line at once, its label too, and call the sentence a note or a "no".
    const joint = text.split("\n").map((l) => l.slice(Math.max(0, Math.min(...[a, b].map((x) => l.indexOf(x.says)))), Math.max(...[a, b].map((x) => l.indexOf(x.says) + x.says.length)))).find((x) => x.includes(a.says) && x.includes(b.says));
    const line = (x: string) => text.split("\n").find((l) => l.includes(x))!.replace(/^- |^\| | \|$/g, "");
    const ways: Array<[string, Entry[]]> = [["values", own], ...(joint ? [["one piece", [say(joint, a.e, b.e)]] as [string, Entry[]]] : line(a.says) !== line(b.says) ? [["lines", [say(line(a.says), a.e), say(line(b.says), b.e)]] as [string, Entry[]]] : []),
      ...(said && text.includes(said) ? [["note", [...own, { quote: said, means: "note" }]], ["never", [...own, { quote: said, means: "never" }]], ["never about", [...own, { quote: said, means: "never", about: ["industries"] }]]] as Array<[string, Entry[]]> : [])];
    for (const [who, r] of [["gw", parseStated(text, KEYS)], ...(i % AGENT_READS ? [] : ways).map(([w, e]) => [w, withAgent(text, e) as Stated | null])] as Array<[string, Stated | null]>) {
      if (!r) continue;
      tried++;
      if (Object.values({ size: r.rule.size, countries: r.rule.countries, industries: r.rule.industries }).filter(Boolean).length > 1 || !r.doubt.length) wrong.push(`${who}: ${JSON.stringify(text)} as ${limits(r.rule)}`);
    }
  }
  expect(tried).toBeGreaterThan(8_000);
  expect(wrong).toEqual([]);
});

test("a plain profile is still read without a question, by gw or with an agent's quotes", () => {
  const J: Entry[] = [{ quote: "Dental clinics", means: "target", industries: ["Hospital and Health Care"] }, { quote: "in Canada", means: "target", countries: ["Canada"] }, { quote: "with 20-200 employees", means: "target", size: "20-200" }];
  for (const text of ["Retail companies in Canada with 200+ employees", "Canada retail companies with 200+ employees", "Industry: Retail\nCountry: Canada\nSize: 200+ employees", "Industry: Retail; Country: Canada; Size: 200+ employees", "## ICP\n- Industry: Retail\n- Country: Canada\n- Company size: 200+ employees", "| Industry | Retail |\n|---|---|\n| Country | Canada |\n| Employees | 200+ |", "**Industry**\nRetail\n\n**Country**\nCanada\n\n**Company size**\n200+ employees"]) {
    const r = parseStated(text, KEYS);
    expect([text, limits(r.rule), r.doubt]).toEqual([text, "200-null | Canada | retail", []]);
  }
  // Whom to reach, and who is ruled out, may stand beside it.
  for (const [text, more] of [["", []], [" Buyers: owners.", []], [" We don't sell to hospitals.", [{ quote: "We don't sell to hospitals.", means: "never", about: ["industries"] }]]] as Array<[string, Entry[]]>) {
    const whole = `Dental clinics in Canada with 20-200 employees.${text}`;
    const r = withAgent(whole, [...J, ...more]);
    expect([whole, limits(r.rule), r.doubt]).toEqual([whole, "20-200 | Canada | hospital and health care", []]);
  }
  const labelled = "- Industry: Dental clinics\n- Country: Canada\n- Size: 20-200 employees\n- Titles: owners";
  expect(limits(withAgent(labelled, [J[0]!, say("Canada", { countries: ["Canada"] }), say("20-200 employees", { size: "20-200" })]).rule)).toBe("20-200 | Canada | hospital and health care");
});

test("a US state is no country: \"Georgia\" is asked about, and a filter for the US isn't what a state means", () => {
  const georgia: Entry[] = [{ quote: "Georgia", means: "target", countries: ["Georgia"] }];
  for (const text of ["Georgia", "Retail in Georgia, US", "Retail\nGeorgia", "Countries: US, Georgia", "Retail in Texas, US", "Retail in New Jersey", "New Mexico", "Retail in Lebanon, US", "Retail in Lebanon", "Jersey", "Retail\nJersey", "Retail in Peru, US", "Turkey, United States"]) {
    for (const r of [parseStated(text, KEYS), withAgent(text, eager(text)), ...(text.includes("Georgia") ? [withAgent(text, georgia)] : []), withAgent(text, [{ quote: text.split("\n").at(-1)!, means: "target", countries: ["United States"] }])]) expect([text, limits(r.rule), r.doubt.flatMap((d) => d.lines)]).toEqual([text, NONE, text.split("\n")]);
  }
  // Said to be the country, it is one, and gw's own sentence reads back.
  for (const text of ["Retail in the country Georgia", "Industry: Retail\nCountry: Georgia (the country)", "Industry: Retail\nCountry: the country Georgia", ruleSentence({ size: null, countries: ["Georgia"], industries: ["retail"], also: [] })]) expect([text, limits(parseStated(text, KEYS).rule)]).toEqual([text, " | Georgia | retail"]);
  for (const x of ["Jersey", "Lebanon"]) expect([x, limits(parseStated(ruleSentence({ size: null, countries: [x], industries: ["retail"], also: [] }), KEYS).rule)]).toEqual([x, ` | ${x} | retail`]);
  // With nothing of the US beside it, the name of any other is the country.
  expect(limits(parseStated("Retail in Peru or Canada", KEYS).rule)).toBe(" | Peru,Canada | retail");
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

test("two sentences that each want their own countries are one question, and what is ruled out beside them stays out", () => {
  const two = "We sell to retail companies in the US. Strong fits include Canada, France and anywhere with a large partner network. Never software.";
  const r = readTogether(two, entries([
    { quote: "retail companies", means: "target", industries: ["Retail"] }, { quote: "in the US", means: "target", countries: ["United States"] },
    { quote: "Canada", means: "target", countries: ["Canada"] }, { quote: "France", means: "target", countries: ["France"] }, { quote: "Never software", means: "never", industries: ["Software"] },
  ]), KEYS)!;
  // The US alone would leave out what the second sentence wants, and so would retail.
  expect([limits(r.rule), Object.keys(r.unread), r.doubt.flatMap((d) => d.lines)]).toEqual([NONE, ["size", "countries", "industries"], ["We sell to retail companies in the US.", "Strong fits include Canada, France and anywhere with a large partner network."]]);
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
const printed = (f: Factory, ...args: string[]): string => printedAt(f, "4000", ...args);
const printedAt = (f: Factory, columns: string, ...args: string[]): string => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "client", ...args], { env: { ...process.env, HOME: f.root, GW_HOME: f.root, COLUMNS: columns, NO_COLOR: "1", USER: "dana", GW_CLAY: "live" } });
  return `${r.stdout}${r.stderr}`;
};

test("Clay's prose about who a client sells to is one question, whole, and a plain yes approves \"not known yet\"", async () => {
  for (const clauses of [undefined, MUSIC]) {
    const c = stated(ACME, clauses);
    const d = await c.page();
    // One question, with the client's words in one piece, and nothing of them anywhere else.
    expect([d.which!.asks, d.background, d.question, d.lines, d.words, d.checks, d.options.map((o) => o.choice)]).toEqual(["Which industries does the client sell to?", [ACME], null, [], [], [], ["unknown"]]);
    expect(d.which!.choices).toEqual(["Software (60 of 91 past wins)", "Retail (30 of 91 past wins)", "Music (1 of 91 past wins)"]);
    expect(d.evidence.join(" ")).toContain("The wins, most first: industries Software (60), Retail (30), Music (1); countries United States (61), Canada (30); employees 51–200 (61), 201–500 (30).");
    expect(printed(c.f, "icp", "acme")).toContain('To approve "not known yet", so no play targets by a customer profile until you answer:\n  gw client icp acme --accept --expect ');
    c.yes();
    expect([approvedProfile(c.f, "acme"), c.rule()]).toEqual([null, expect.stringMatching(/^Not known yet: who this client sells to\. Target no company by a customer profile/)]);
    expect(c.rule()).not.toMatch(/music|entertainment|event|revenue/i);
    // It is said, it is kept, and the question stays open.
    const after = await c.page();
    expect([after.state, after.accept, after.notKnown!.by, after.which!.asks, after.background]).toEqual(["confirmed", null, expect.stringMatching(/^dana on /), d.which!.asks, [ACME]]);
    expect(printed(c.f, "icp", "acme")).toContain("✓ Acme: who it sells to is not known yet, so no play targets by a customer profile.");
    // An answer ends it.
    const set = { industries: "Software, Retail" };
    icpPart.accept(c.f, "acme", { ...set, expect: previewCorrections(c.f, "acme", set).hash }, "dana");
    expect([approvedProfile(c.f, "acme")!.rule.industries, notKnown(c.f, "acme")]).toEqual([["software", "retail"], null]);
  }
});

test("a stated profile that few of the past wins fit is a question, and only a person's own choice puts it in force", async () => {
  // It won in Construction too, which it rules out: that is never offered as an answer.
  const c = client("Music or Entertainment\n\n## Never\n- Construction", [...WINS, g(20, 5, 120, "United States", "Construction")]);
  const d = await c.page();
  expect([d.title, d.options.map((o) => [o.label, o.recommended]), d.evidence]).toEqual([
    "Acme: only 1 of its 111 past wins fits what was stated (Entertainment or Music), so no play targets by it until a person says who the client sells to.", [["Not known yet", true], ["Target what was stated", false]],
    ["Stated in the icp.company.default standard (v1).", expect.stringContaining("The wins, most first: industries Software (60), Retail (30), Construction (20); countries United States (81), Canada (30)")],
  ]);
  expect(printed(c.f, "icp", "acme")).toContain('Which industries does the client sell to?\n  Software (60 of 111 past wins)\n  Retail (30 of 111 past wins)\n  Music (1 of 111 past wins)\n');
  expect(printed(c.f, "icp", "acme")).toContain('and see what that saves:\n  gw client icp acme --set "industries=Software, Retail"');
  expect(d.which!.choices.join()).not.toContain("Construction");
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

test("the gate itself says that nobody has said who the client sells to, among the lines every screen shows first", async () => {
  const t = await factoryAtGateA();
  made.push(t);
  const play = loadPlay(t.f, { client: "acme", id: "p-01" });
  const drawn = () => blockLines(gateBlock(t.f, play, "A"), "decide").map((l) => l.text.trim()).filter((l) => /customer profile/.test(l));
  expect(drawn()).toEqual([]);
  setStandard(t.f, "acme", { key: ICP_STANDARD, rule: "Not known yet: no play targets by a customer profile.", by: "dana" });
  expect(drawn()).toEqual([profileLine(t.f, play)!.text]);
});

test("once a person says who the client sells to, research's guess at it waits no more, and its other proposals still do", async () => {
  const c = stated(ACME, MUSIC);
  await c.page();
  const [guess, other] = [{ key: ICP_STANDARD, rule: "Companies whose industry is Music or Entertainment.", implementation: "" }, { key: "persona.default", rule: "VP Sales", implementation: "" }];
  writeFileSync(c.file("standards.proposed.json"), JSON.stringify({ standards: [guess, other] }));
  await c.page();
  c.yes({ industries: "Software" });
  expect(c.rule()).toContain("Software");
  expect(JSON.parse(readFileSync(c.file("standards.proposed.json"), "utf8")).standards).toEqual([other]);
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
  expect(line(c.f, "icp.rule")).toMatchObject({ state: "proposed", says: "What was stated describes the client and limits nothing, so no play targets by it until a person says who the client sells to." });
  // The whole text once, as background, and no piece of it in any line.
  expect(line(c.f, "icp.background")!.says).toBe(`Background, in the client's own words: "${ACME}"`);
  expect(page(c.f).sections.find((x) => x.id === "icp")!.facts.filter((x) => /global programs|revenue teams/.test(`${x.says} ${x.evidence}`)).map((x) => x.key)).toEqual(["background"]);
  // The guess is on the page nowhere, so nobody says yes to it unseen.
  expect([line(c.f, `rules.${ICP_STANDARD}`), JSON.stringify(page(c.f)).includes(GUESS.rule)]).toEqual([undefined, false]);
  expect(approve(c.f).kind).toBe("approved");
  expect(c.rule()).toStartWith("Not known yet:");
  expect(loadStandards(c.f, "acme").find((x) => x.key === "persona.default")?.rule).toBe("VP Sales");
  expect(JSON.parse(readFileSync(c.file("standards.proposed.json"), "utf8")).standards).toEqual([GUESS]);
  // That is an answer, so the guess that waits holds no play back.
  expect(clientReadiness(c.f, "acme").items.find((x) => x.key === "standards")!.state).not.toBe("pending");
  expect(line(c.f, "icp.rule")).toMatchObject({ state: "confirmed", says: "Who it sells to: not known yet. No play targets by a customer profile." });
  // Nobody is asked again, and whoever knows can still say it.
  expect(line(c.f, "icp.industries")).toMatchObject({ state: "confirmed", says: "Industry: not known yet.", evidence: expect.stringContaining('To answer, correct this line, for example to "Software, Retail".') });
  expect(line(c.f, "icp.industries")!.ask).toBeUndefined();
  expect(approve(c.f)).toMatchObject({ kind: "approved", saves: false });
});

/** A client whose stated rule no win fits, with five strong industries outside it and one sentence of marketing. */
const MARKETING = "Acme helps ambitious teams run repeatable marketing, revenue, event, or global programs.";
const FIVE: Group[] = [g(80, 60, 120, "United States", "Software"), g(60, 50, 400, "United States", "Retail"), g(50, 40, 120, "Canada", "Construction"), g(40, 40, 120, "United States", "Hospital and Health Care"), g(30, 30, 1500, "United States", "Field Services"), g(0, 2, 120, "United States", "Music"), g(0, 1, 120, "United States", "Entertainment")];
const strayed = async (clauses?: Entry[]) => {
  const c = stated(`Music or Entertainment\n\n${MARKETING}`, clauses, FIVE);
  await collectSheet(c.f, "acme");
  return c;
};
const READS: Entry[] = [{ quote: "Music or Entertainment", means: "target", industries: ["Music", "Entertainment"] }];

test("a client none of whose wins fit its rule gets one question, in about 20 lines, and a yes without an answer targets nothing", async () => {
  const c = await strayed(READS);
  const icp = page(c.f).sections.find((x) => x.id === "icp")!;
  expect(icp.facts[0]!.says).toBe("None of its 260 past wins fits what was stated (Music or Entertainment), so no play targets by it until a person says who the client sells to.");
  const asks = icp.facts.flatMap((x) => (x.ask ? [[x.key, x.ask.question, x.ask.recommended === x.ask.options[0], x.ask.options.map((o) => o.split(". ")[0])]] : []));
  expect(asks).toEqual([["industries", "Which industries does the client sell to?", true, [
    "Not known yet", "Software (80 of 260 past wins)", "Retail (60 of 260 past wins)", "Construction (50 of 260 past wins)", "Hospital and Health Care (40 of 260 past wins)", "Field Services (30 of 260 past wins)", "Target what was stated",
  ]]]);
  expect(icp.facts.filter((x) => x.state === "gap")).toEqual([]);
  expect(icp.facts.filter((x) => `${x.says} ${x.evidence}`.includes("global programs") && !x.detail).map((x) => x.key)).toEqual(["background"]);
  const shown = printedAt(c.f, "100", "sheet", "acme").split("\n");
  const from = shown.indexOf("Ideal customer profile");
  // Each guess is on the page, because a yes covers it (ORCHID-798): the size, the country and the deal types take six of these.
  expect(shown.indexOf("", from) - from).toBeLessThanOrEqual(21);
  approve(c.f);
  expect([c.rule()!.startsWith("Not known yet:"), approvedProfile(c.f, "acme")]).toEqual([true, null]);
});

test("the question is answered by number, with several industries, or by keeping what was stated, and each is read back first", async () => {
  // Nothing in the page's own reading decides which: the same question comes with or without the onboarding agent's.
  for (const clauses of [undefined, READS]) {
    const c = await strayed(clauses);
    const read = approve(c.f, "icp.industries=2");
    if (read.kind !== "read") throw new Error(read.kind);
    expect(read.reads.flatMap((x) => x.lines).join("\n")).toContain("Plays target: any size; any country; Software.");
    expect(c.rule()).toBeUndefined();
    recordShown(c.f, read.sheet, read.hash); // as the command does when it prints the reading
    expect(approveSheet(c.f, "acme", { expect: read.hash, corrections: read.corrections, by: "dana" }).kind).toBe("approved");
    expect(approvedProfile(c.f, "acme")!.rule).toMatchObject({ size: null, countries: null, industries: ["software"] });
  }
  const c = await strayed(READS);
  expect(previewCorrections(c.f, "acme", { industries: "Software, Retail, Construction" }).targets).toBe("any size; any country; Software, Retail or Construction");
  // A client that means it keeps what it stated.
  expect(approve(c.f, "icp.industries=7").kind).toBe("approved");
  expect(approvedProfile(c.f, "acme")!.rule.industries).toEqual(["music", "entertainment"]);
});

test("every market it also wins in is one line, with one command that adds them all", async () => {
  // "Agencies" is no name in Clay, so nothing tells whether one of these is ruled out.
  const all: Group[] = [g(60, 60, 120, "United States", "Construction"), g(50, 20, 120, "United States", "Software"), g(45, 20, 120, "United States", "Retail"), g(40, 20, 120, "United States", "Hospital and Health Care"), g(35, 20, 120, "United States", "Field Services")];
  const c = client("Construction in the United States with 51-500 employees\n\n## Never\n- agencies", all);
  const found = (await c.page()).checks.filter((x) => x.startsWith("It also wins"));
  expect(found).toHaveLength(1);
  const [, set] = /: gw client icp acme --set "industries=(Construction, [^"]*)"$/.exec(found[0]!)!;
  expect(set!.split(", ").sort()).toEqual(["Construction", "Field Services", "Hospital and Health Care", "Retail", "Software"]);
  expect(previewCorrections(c.f, "acme", { industries: set! }).targets).toMatch(/^51–500 employees; United States; Construction, .* or /);
});

const MIXED = "Renewals and expansions are in these wins too, because nothing says yet which deals are new business.";

test("while nothing says which deals are new business, the wins are said to hold renewals; once it is said, only new business counts", async () => {
  const types = [g(40, 20, 120, "United States", "Software"), g(35, 5, 120, "Canada", "Retail")].map((x, i) => ({ ...x, type: ["Alpha", "Beta"][i]! }));
  // A description, a profile no win fits, one that fits, and none: whatever is asked, the wins are the same mix.
  for (const says of [ACME, "Music", "Software", undefined]) {
    const c = stated(says ?? "", undefined, types);
    await collectSheet(c.f, "acme");
    expect(icpDecision(c.f, "acme")!.evidence).toContain(MIXED);
    expect(printed(c.f, "icp", "acme")).toContain(MIXED);
    expect(line(c.f, "icp.rule")!.evidence).toContain(MIXED);
    expect(approve(c.f, "fields.new_business=Alpha").kind).toBe("reread");
    await collectSheet(c.f, "acme");
    expect(icpDecision(c.f, "acme")!.evidence).not.toContain(MIXED);
    expect(evidenceTables(c.f, "acme").find((t) => t.title === "Industry")!.rows).toMatchObject([{ label: "Software", won: 40, lost: 20 }]);
  }
});

test("a field that is blank on many wins says how many it is known for, beside its groups and in the choices", async () => {
  const half = [g(20, 10, 120, "United States", "Software"), g(10, 10, 400, "Canada", "Software"), { ...g(45, 10, 0, "United States", "Software"), size: null }];
  const c = stated(ACME, undefined, half);
  const d = await c.page();
  expect(d.evidence.join(" ")).toContain("employees 51–200 (20), 201–500 (10), known for 30 of 75 wins.");
  // Every win has these two.
  expect(d.evidence.join(" ")).toContain("industries Software (75); countries United States (65), Canada (10); employees");
  // Asked about the size, the choices are of the wins that have one.
  const sizes = (await stated("1,001-5,000 employees", undefined, half).page()).which!;
  expect([sizes.part, sizes.choices]).toEqual(["size", ["51–200 (20 of 30 past wins with a size)", "201–500 (10 of 30 past wins with a size)"]]);
  // A few blanks change nothing, and aren't said.
  const few = await stated(ACME, undefined, [g(60, 10, 120, "United States", "Software"), { ...g(10, 0, 0, "United States", "Software"), size: null }]).page();
  expect(few.evidence.join(" ")).not.toContain("known for");
});

test("the part that leaves the wins out is the one asked about", async () => {
  const c = stated("Software companies in Canada", undefined, [g(60, 40, 120, "United States", "Software"), g(2, 2, 120, "Canada", "Software"), g(5, 5, 120, "United States", "Retail")]);
  await collectSheet(c.f, "acme");
  expect(page(c.f).sections.find((x) => x.id === "icp")!.facts.flatMap((x) => (x.ask ? [[x.key, x.ask.question, x.ask.options[1]]] : []))).toEqual([["countries", "Which countries does the client sell to?", "United States (65 of 67 past wins)"]]);
  // The rest of what was stated holds, and the answer changes that part alone.
  expect(previewCorrections(c.f, "acme", { countries: "United States" }).targets).toBe("any size; United States; Software");
});

test("deal types that are Salesforce record type ids are said to be that, with where their names are, and an id answers", async () => {
  const [mine, renewals] = ["0123x000000QaBcAAK", "0123x000000ReNwAAK"];
  const types = [g(30, 20, 120, "United States", "Software"), g(20, 5, 120, "United States", "Software")];
  const c = stated("Software", undefined, types.map((x, i) => ({ ...x, type: [mine, renewals][i]! })));
  await collectSheet(c.f, "acme");
  const where = "Those are Salesforce record type ids. Their names are in Salesforce Setup, under Object Manager, Opportunity, Record Types: open one, and its id is in the page's address.";
  // Wherever the types are named: the page's own line for them, the profile's, and the command.
  expect(line(c.f, "fields.new_business")).toMatchObject({ state: "gap", evidence: expect.stringContaining(`"${mine}"`) });
  expect(line(c.f, "fields.new_business")!.evidence).toContain(`${where} To say so, correct fields.new_business to the id that means new business`);
  expect(line(c.f, "icp.deal_type")!.evidence).toContain("correct the line fields.new_business, which says what these ids are");
  expect(icpDecision(c.f, "acme")!.nameTypes).toEqual([mine, renewals]);
  // The ids first, and then what they are.
  expect(printed(c.f, "icp", "acme")).toContain(`To say which deal types are new business ("${mine}", "${renewals}"), correct fields.new_business on the client sheet to the id that means it:  gw client sheet acme\n${where}`);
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

test("a list that ends in dots, or joins two kinds with \"or\", is shown whole and saved as nothing by a plain yes", async () => {
  for (const says of ["Retail, Software, ...", "Retail companies or any company in the US"]) {
    const c = stated(says, undefined, FIVE);
    await collectSheet(c.f, "acme");
    expect(page(c.f).sections.find((x) => x.id === "icp")!.facts.map((x) => x.says).join("\n")).toContain(says);
    expect(approve(c.f).kind).toBe("approved");
    expect([c.rule()?.slice(0, 14), approvedProfile(c.f, "acme")]).toEqual(["Not known yet:", null]);
  }
});

test("while who the client sells to isn't known, no play is told a limit, and the page has none either", async () => {
  // Nothing stated is a limit; and limits that no win fits.
  for (const says of [ACME, "Music companies with 50-500 employees"]) {
    const c = stated(says, undefined, FIVE.map((x) => ({ ...x, size: 900 })));
    await collectSheet(c.f, "acme");
    const shown = () => ["size", "countries", "industries"].map((p) => line(c.f, `icp.${p}`)!.says);
    for (const x of shown()) expect(x).toMatch(/^\w+: not known yet/);
    expect(approve(c.f).kind).toBe("approved");
    for (const x of shown()) expect(x).toMatch(/^\w+: not known yet/);
    const told = clientFactsMarkdown(c.f, "acme", "9999")!;
    expect(told.match(/^- `icp\..*$/gm)).toEqual([expect.stringMatching(/^- `icp\.rule`: Not known yet: who this client sells to\. Target no company by a customer profile/)]);
    expect(told).not.toMatch(/no limit|50–500/);
  }
});

test("more than one market can be picked by its number, in the command and at the page's prompt", async () => {
  const c = await strayed(READS);
  const read = approve(c.f, "icp.industries=2, 3");
  if (read.kind !== "read") throw new Error(read.kind);
  expect(read.reads.flatMap((x) => x.lines).join("\n")).toContain("Plays target: any size; any country; Software or Retail.");
  expect(() => approve(c.f, "icp.industries=1, 3")).toThrow('"Not known yet" is an answer by itself');
  expect(sheetLines(c.f, page(c.f)).join(" ").replace(/\s+/g, " ")).toContain('--correct "icp.industries=<number>" (more than one: "<number>, <number>")');
  for (const [typed, want] of [["2", ["software"]], ["2, 3", ["retail", "software"]], ["3 and 2", ["retail", "software"]]] as const) {
    const own = await strayed(READS);
    const answers = [typed, "", "", ""];
    const log: string[] = [];
    expect([typed, await reviewSheet(own.f, "acme", async () => answers.shift() ?? null, (l) => log.push(l))]).toEqual([typed, true]);
    expect(log.join("\n")).not.toContain("names a line of the sheet");
    expect([...approvedProfile(own.f, "acme")!.rule.industries!].sort()).toEqual([...want]);
  }
});

test("an answer about the industry leaves the size and the country as they were read", async () => {
  const c = stated(ACME, undefined, FIVE);
  await collectSheet(c.f, "acme");
  const read = approve(c.f, "icp.industries=2");
  if (read.kind !== "read") throw new Error(read.kind);
  recordShown(c.f, read.sheet, read.hash);
  approveSheet(c.f, "acme", { expect: read.hash, corrections: read.corrections, by: "dana" });
  expect(["size", "countries", "industries"].map((p) => line(c.f, `icp.${p}`)!.says)).toEqual(["Size: no limit", "Country: no limit", "Industry: Software"]);
});

test("before the wins are read, accepting research's standards leaves the client's own profile alone", () => {
  const c = stated("", undefined, FIVE);
  setStandard(c.f, "acme", { key: ICP_STANDARD, rule: "Retail companies in Canada", by: "dana" });
  writeFileSync(c.file("standards.proposed.json"), JSON.stringify({ standards: [GUESS, { key: "persona.default", rule: "VP Sales", implementation: "" }] }));
  expect(printed(c.f, "standards", "acme", "--accept")).toContain("Adopted 1 standard for acme.\n  icp.company.default stays as it was, and research's version of it is dropped: nobody has read it beside the wins yet. To check or change it: gw client icp acme");
  expect(c.rule()).toBe("Retail companies in Canada");
});
