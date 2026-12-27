/**
 * What a play is told of who the client sells to, and what it hands on (ORCHID-745). While a person's "not known yet" is in
 * force, no older profile may reach a play by another file; and an answer to a question is taken as the name it is.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approveSheet, buildSheet, collectSheet, recordShown } from "../src/core/client-sheet.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { clientDir, type Factory } from "../src/core/factory.ts";
import { APPROVED_FILE, approvedProfile, ICP_STANDARD, icpDecision, icpPart, notKnown, previewCorrections } from "../src/core/icp.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { currentAnswers, recordPrecedent } from "../src/core/requirements.ts";
import { saveRecipes } from "../src/core/audience-recipes.ts";
import type { AudienceRecipe } from "../src/core/schemas.ts";
import { loadStandards, setStandard } from "../src/core/standards.ts";
import { cleanUp, client, g } from "./icp-agent.ts";

setDefaultTimeout(60_000);
cleanUp();

const filesIn = (dir: string): string[] => readdirSync(dir).flatMap((x) => ((p) => (statSync(p).isDirectory() ? filesIn(p) : [p]))(join(dir, x)));
/** Every file of the play that holds one of the old profile's own words. */
const holding = (dir: string, words: RegExp) => filesIn(dir).filter((p) => words.test(readFileSync(p, "utf8"))).map((p) => p.slice(dir.length + 1)).sort();
/** What an earlier play verified, and what this one did. */
const answer = (f: Factory, play: { client: string; id: string }, says: string) => writeFileSync(join(playDir(f, play), "requirements.json"), JSON.stringify({
  schema: "greenware.requirements/v1", decisions: [{ id: "D1", title: "Whom to target" }],
  requirements: [ICP_STANDARD, "crm.customer.flag"].map((key) => ({ key, decisions: ["D1"], need: "Who", status: "verified", answer: key === ICP_STANDARD ? says : "Stage is Closed Won", source: "client", evidence: "said so", recommendation: "" })),
}));
/** Client files with no place for a customer profile: settings, what exists in Clay today, who is kept out, and what a person decided by name. */
const HOLDS_NONE = [/^client\.yaml$/, /^fields\.(?:proposed\.)?yaml$/, /^functions\.(?:json|md|proposed\.md)$/, /^read-only-functions\.json$/, /^resources\.json$/, /^workspace\.json$/, /^inbox-acks\.json$/, /^decisions\.(?:jsonl|md)$/, /^reps\//, /^suppression\//, /^research\/(?:functions-)?last-run\.json$/];
/** And the ones no play gets at all. */
const NOT_COPIED = /^(?:gold\/|\.clay\/|ledger\.jsonl$|sheet-approvals\.jsonl$|field-meanings\.json$)|\.proposed\./;
const accept = (f: Factory, set: Record<string, string>) => icpPart.accept(f, "acme", { ...set, expect: previewCorrections(f, "acme", set).hash }, "dana");

test("while who the client sells to isn't known, no file a play can read holds an older profile, and one play's answer stays with it", async () => {
  // Made-up markets nothing else in a play's folder names.
  const OLD = /quarrying|liechtenstein|7,?013/i;
  const c = client("Quarrying in Liechtenstein, 50-7,013 employees", [g(40, 20, 120, "Liechtenstein", "Quarrying"), g(30, 20, 120, "Canada", "Retail")]);
  const at = (name: string) => join(clientDir(c.f, "acme"), name);
  await c.page();
  accept(c.f, { industries: "Quarrying" });
  expect(approvedProfile(c.f, "acme")!.rule.industries).toEqual(["quarrying"]);
  // Every way the section is headed, with what it rules out, and a section that isn't it.
  const HEADINGS = ["## ICP", "## ICP (confirm)", "## icp", "## ICP:", "## Ideal customer profile", "### **Ideal customers**"];
  writeFileSync(at("CLAUDE.md"), `# Acme\n\n${HEADINGS.map((h, i) => `${h}\n- Quarrying companies in Liechtenstein\n#### Industry\n- Quarrying\n#### Not a fit\n- Never list-${i} agencies\n`).join("\n")}\n## ICP exclusions\n- Resellers\n\n## CRM\n- Salesforce\n`);
  mkdirSync(at("research"), { recursive: true });
  writeFileSync(join(at("research"), "brief.md"), "# Acme\n\n## Summary\nAcme sells software.\n\n## ICP critique\nQuarrying in Liechtenstein wins.\n### Why\nQuarrying.\n\n## Signals\n- Hiring\n\n## Recommended plays\n1. Quarrying in Liechtenstein\n\n## Kickoff questions\n- Who signs?\n");
  const recipe = (slug: string, role: "source" | "suppression", more: Partial<AudienceRecipe>): AudienceRecipe => ({ key: `audience.${role}.${slug}`, audienceId: `audseg_${slug.replaceAll("-", "_")}`, name: slug, entityType: "companies", filter: { type: "GroupOp", combinationMode: "And", items: [] }, dsl: null, countAt: 5, countOn: "2026-12-01", role, standards: [], functions: [], why: "", play: "p-01", at: "2026-12-01T00:00:00.000Z", status: "active", ...more });
  const old = { type: "BinOp", key: "industry", operator: "Equal", value: "Quarrying" };
  saveRecipes(c.f, "acme", [
    recipe("old-profile", "source", { name: "Quarrying accounts", filter: old, dsl: 'count from companies where industry = "Quarrying"', standards: [ICP_STANDARD] }), recipe("old-by-why", "source", { filter: old, why: `Quarrying, std:${ICP_STANDARD}` }),
    recipe("gone", "source", { filter: old, standards: [ICP_STANDARD], status: "superseded", supersededWhy: "changed" }), recipe("closed-won", "source", {}), recipe("customers", "suppression", { standards: [ICP_STANDARD, "crm.customer.flag"] }),
  ]);
  // The map of the client's audiences: its own entry for the profile, one a play saved for it, a company shown as a fit, and one that has nothing to do with it.
  const entry = (key: string, more = {}) => ({ key, title: key, entityType: "companies", state: "confirmed", cut: { source: { kind: "filter" }, entityType: "companies", filter: old, says: "Industry is Quarrying", count: 5, countedAt: null, why: "" }, notes: [], ...more });
  const wins = { ...entry("recent_wins"), cut: { ...entry("").cut, filter: { type: "BinOp", key: "won", operator: "Equal", value: "True" }, says: "Is Won is true" } };
  writeFileSync(at("audience-map.json"), JSON.stringify({ collectedAt: "2026-12-01T00:00:00.000Z", entries: [entry("fits_profile", { notes: ["Quarrying in Liechtenstein"] }), entry("audience.source.old-profile", { recipe: "audience.source.old-profile" }), wins], setAside: [], examples: [{ recordId: 1, name: "Acme Quarrying", side: "target", entry: "fits_profile", why: "fits" }] }));
  const first = createPlay(c.f, "acme", "find accounts", { id: "p-02" });
  answer(c.f, first, "Quarrying in Liechtenstein");
  // With a profile in force, a play's answer is one for the next play too.
  recordPrecedent(c.f, first);
  expect(currentAnswers(c.f, "acme").map((a) => a.key).sort()).toEqual(["crm.customer.flag", ICP_STANDARD]);
  const copy = () => prepareStageContext(c.f, createPlay(c.f, "acme", "find accounts")).root;
  expect(holding(copy(), OLD)).toEqual(expect.arrayContaining(["client/CLAUDE.md", "client/answers.jsonl", "client/answers.md", "client/audience-map.json", "client/audience-map.md", "client/audience-recipes.json", "client/audiences.md", `client/${APPROVED_FILE}`, "client/research/brief.md", "client/standards-history.jsonl", "client/standards.json", "client/standards.md"]));

  // Somebody writes the rule again as a description, and nobody can say what it limits.
  setStandard(c.f, "acme", { key: ICP_STANDARD, rule: "Ambitious teams that love a good quarrying story, for example in Liechtenstein.", implementation: "Match Quarrying by industry. Only Liechtenstein. Never sell to list-9 agencies.", by: "dana" });
  // What a yes saves is what the page shows.
  expect((await c.page()).how).toBe("Never sell to list-9 agencies");
  const had = holding(clientDir(c.f, "acme"), OLD);
  icpPart.accept(c.f, "acme", { expect: icpDecision(c.f, "acme")!.hash }, "dana");
  expect(notKnown(c.f, "acme")).not.toBeNull();
  const root = copy();
  expect(holding(root, OLD)).toEqual([]);
  // Every file the client's folder holds by now had the old profile in it, or can't: a new one has to be put in either list.
  expect(filesIn(clientDir(c.f, "acme")).map((p) => p.slice(clientDir(c.f, "acme").length + 1)).filter((x) => !had.includes(x) && !HOLDS_NONE.some((re) => re.test(x)) && !NOT_COPIED.test(x))).toEqual([]);
  expect(loadStandards(c.f, "acme").find((x) => x.key === ICP_STANDARD)!.implementation).toBe("Never sell to list-9 agencies");
  // The rest of each file is still there, and the client's own files are as they were.
  expect(readFileSync(join(root, "client", "CLAUDE.md"), "utf8")).toMatch(/## ICP\n\nNot known yet: [\s\S]*## ICP exclusions\n- Resellers\n\n## CRM\n- Salesforce/);
  // Nothing a removed section rules out is lost.
  for (const i of HEADINGS.keys()) expect(readFileSync(join(root, "client", "CLAUDE.md"), "utf8")).toContain(`- Still ruled out: Never list-${i} agencies`);
  expect(readFileSync(join(root, "client", "research", "brief.md"), "utf8")).toMatch(/## Summary\nAcme sells software\.[\s\S]*## Signals\n- Hiring[\s\S]*## Kickoff questions\n- Who signs\?/);
  // The cuts that had nothing to do with it stay, and so does everybody a play keeps out.
  expect(JSON.parse(readFileSync(join(root, "client", "audience-recipes.json"), "utf8")).recipes.map((r: { key: string }) => r.key).sort()).toEqual(["audience.source.closed-won", "audience.suppression.customers"]);
  expect([...readFileSync(join(root, "client", "audiences.md"), "utf8").matchAll(/cite `recipe ([\w-]+)`/g)].map((m) => m[1]).sort()).toEqual(["closed-won", "customers"]);
  const map = JSON.parse(readFileSync(join(root, "client", "audience-map.json"), "utf8"));
  expect(map.entries.map((e: { key: string; state: string; gap?: string }) => [e.key, e.state, e.gap])).toEqual([["fits_profile", "gap", "who this client sells to is not known yet"], ["recent_wins", "confirmed", undefined]]);
  expect(readFileSync(join(root, "client", "answers.md"), "utf8")).toContain("Stage is Closed Won");
  expect(readFileSync(join(root, "client", "answers.jsonl"), "utf8")).toContain("Stage is Closed Won");
  expect(holding(clientDir(c.f, "acme"), OLD)).toEqual(expect.arrayContaining(["CLAUDE.md", "answers.jsonl", APPROVED_FILE]));

  // What this play was told to target is an answer to this play.
  const own = createPlay(c.f, "acme", "find accounts", { id: "p-09" });
  answer(c.f, own, "For this play: Retail in Canada");
  recordPrecedent(c.f, own);
  expect(currentAnswers(c.f, "acme").map((a) => a.answer)).not.toContain("For this play: Retail in Canada");
});

test("what an ICP section rules out reaches every play in the person's words, whatever says no to it, and what gw can't tell is kept as that", async () => {
  const c = client("founders we like", [g(40, 20, 120, "Canada", "Retail")]);
  await c.page();
  icpPart.accept(c.f, "acme", { expect: icpDecision(c.f, "acme")!.hash }, "dana");
  const copied = (section: string) => {
    writeFileSync(join(clientDir(c.f, "acme"), "CLAUDE.md"), `# Acme\n\n## ICP\n${section}\n\n## CRM\n- Salesforce\n`);
    return readFileSync(join(prepareStageContext(c.f, createPlay(c.f, "acme", "find accounts")).root, "client", "CLAUDE.md"), "utf8");
  };
  const UNSURE = "The client's words, and gw can't tell whether they rule this out: ";
  for (const no of ["Disqualifiers", "Out of scope", "Not a fit", "Anti-ICP", "Bad fit"]) {
    for (const part of [`${no}:\n- Resellers\n- Brokers under 20 people`, `### ${no}\nResellers\nBrokers under 20 people`, `**${no}**\n- Resellers\n- Brokers under 20 people`, `- ${no}:\n  - Resellers\n  - Brokers under 20 people`]) {
      const text = copied(`- Firmographics (industry, headcount, geography, revenue): Quarrying\n\n${part}`);
      expect([part, ...["Resellers", "Brokers under 20 people"].map((x) => text.includes(`- Still ruled out: ${no}: ${x}\n`)), text.includes("Quarrying")]).toEqual([part, true, true, false]);
    }
    expect(copied(`- Quarrying\n- ${no}: Resellers`)).toContain(`- Still ruled out: ${no}: Resellers`);
  }
  // Nobody can tell what these say of the lines by them, so the words stay, and say that.
  for (const [part, kept] of [["❌:\n- Resellers", ["❌: Resellers"]], ["❌ Resellers", ["❌ Resellers"]], ["Tier 3:\n- Resellers", ["Tier 3: Resellers"]], ["- Avoid:\n- Resellers", ["Avoid", "Resellers"]], ["Resellers\n(we don't sell to these)", ["Resellers", "(we don't sell to these)"]], ["| Target | Avoid |\n|---|---|\n| Mining | Resellers |", ["| Mining | Resellers |"]]] as const) {
    const text = copied(part);
    for (const x of kept) expect([part, text]).toEqual([part, expect.stringContaining(`- ${UNSURE}${x}\n`)]);
  }
});

test("every file gw writes for a client is one the check above knows", () => {
  const core = join(import.meta.dir, "../src/core");
  const named = readdirSync(core).filter((x) => x.endsWith(".ts")).flatMap((x) => [...readFileSync(join(core, x), "utf8").matchAll(/(?:clientDir\([^()]*\)|\bcdir), ((?:"[\w.-]+", )*"[\w.-]+\.(?:jsonl?|md|ya?ml)")/g)].map((m) => m[1]!.replaceAll('"', "").replaceAll(", ", "/")));
  expect(named.length).toBeGreaterThan(20);
  const checked = ["CLAUDE.md", "answers.jsonl", "answers.md", "standards.json", "standards.md", "standards-history.jsonl", "research/brief.md", "audience-map.json", "audience-map.md"];
  expect([...new Set(named)].filter((x) => !checked.includes(x) && !NOT_COPIED.test(x) && !HOLDS_NONE.some((re) => re.test(x)))).toEqual([]);
});

test("\"Georgia\" is asked about by name, and only the country is taken for an answer", async () => {
  const c = client("Retail in Georgia, US", [g(30, 20, 120, "Georgia", "Retail"), g(30, 20, 120, "United States", "Retail")]);
  const d = await c.page();
  expect([d.targets, d.question!.asks]).toEqual(["any size; any country; any industry", 'Which of these are targets, and which never? "Georgia": the US state or the country? For the country, answer "the country Georgia". A US state is no country, so gw keeps it in the client\'s words and doesn\'t filter on it: answer with the country plays may search, or "any".']);
  const rest = { size: "any", industries: "Retail", never: "none" };
  expect(() => previewCorrections(c.f, "acme", { ...rest, countries: "Georgia" })).toThrow('"Georgia": the US state or the country?');
  expect(previewCorrections(c.f, "acme", { ...rest, countries: "the country Georgia" }).sentence).toStartWith('Companies based in the country Georgia, whose industry is "Retail".');
  // The state: the US is searched because a person said so, and the client's words stay in the rule.
  expect(previewCorrections(c.f, "acme", { ...rest, countries: "United States" }).words).toContain("Retail in Georgia, US");
  // A state is no answer either, and is told why as "Georgia" is.
  const keeps = "gw doesn't filter on a US state: for that, name the country plays may search, and the state stays in the client's words.";
  expect(() => previewCorrections(c.f, "acme", { ...rest, countries: "Georgia" })).toThrow(keeps);
  for (const state of ["Texas", "United States, Texas", "New York"]) expect(() => previewCorrections(c.f, "acme", { ...rest, countries: state })).toThrow(`Not saved: "${state.split(", ").at(-1)}" is a US state, and no country. ${keeps}`);
  // So is any other name a country shares with a place in the US.
  for (const [text, x] of [["Retail in Lebanon, US", "Lebanon"], ["Retail in Jersey", "Jersey"]] as const) {
    const shared = client(text, [g(30, 20, 120, x, "Retail"), g(30, 20, 120, "United States", "Retail")]);
    expect((await shared.page()).question!.asks).toContain(`"${x}": the country, or the place in the US? For the country, answer "the country ${x}".`);
    expect(() => previewCorrections(shared.f, "acme", { ...rest, countries: x })).toThrow(`"${x}": the country, or the place in the US?`);
    expect(previewCorrections(shared.f, "acme", { ...rest, countries: `the country ${x}` }).sentence).toStartWith(`Companies based in the country ${x}, whose industry is "Retail".`);
  }
  const texas = await client("Retail in Texas", [g(30, 20, 120, "United States", "Retail")]).page();
  expect(texas.question!.asks).toEndWith('"Texas" is no country, so gw keeps it in the client\'s words and doesn\'t filter on it: answer with the country plays may search, or "any".');
});

test("a market whose name holds a semicolon, and the country Georgia, can be picked by number, alone and with another", async () => {
  const industries = [g(60, 40, 120, "United States", "Media; Entertainment"), g(40, 40, 120, "Georgia", "Software"), g(20, 30, 120, "United States", "Retail"), g(10, 5, 120, "Georgia", "Retail")];
  for (const [text, line, typed, want] of [
    ["Acme helps ambitious teams.", "industries", "2", { industries: ["media; entertainment"] }], ["Acme helps ambitious teams.", "industries", "2, 3", { industries: ["media; entertainment", "software"] }],
    ["Retail in Canada", "countries", "3", { countries: ["Georgia"] }],
  ] as const) {
    const c = client(text, industries);
    await collectSheet(c.f, "acme");
    const page = buildSheet(c.f, "acme");
    const read = approveSheet(c.f, "acme", { expect: page.hash, corrections: [`icp.${line}=${typed}`], by: "dana" });
    if (read.kind !== "read") throw new Error(`${line}=${typed}: ${read.kind}`);
    recordShown(c.f, read.sheet, read.hash); // as the command does when it prints the reading
    // The code printed with the reading takes the same words again.
    expect(approveSheet(c.f, "acme", { expect: read.hash, corrections: read.corrections, by: "dana" }).kind).toBe("approved");
    expect(approvedProfile(c.f, "acme")!.rule).toMatchObject(want);
  }
});
