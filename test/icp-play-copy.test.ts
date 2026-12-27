/**
 * What a play is told of who the client sells to, and what it hands on (ORCHID-745). While a person's "not known yet" is in
 * force, no older profile may reach a play by another file; and an answer to a question is taken as the name it is.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approveSheet, buildSheet, collectSheet, recordShown } from "../src/core/client-sheet.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { clientDir, type Factory } from "../src/core/factory.ts";
import { APPROVED_FILE, approvedProfile, ICP_STANDARD, icpDecision, icpPart, notKnown, previewCorrections } from "../src/core/icp.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { currentAnswers, recordPrecedent } from "../src/core/requirements.ts";
import { setStandard } from "../src/core/standards.ts";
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
const accept = (f: Factory, set: Record<string, string>) => icpPart.accept(f, "acme", { ...set, expect: previewCorrections(f, "acme", set).hash }, "dana");

test("while who the client sells to isn't known, no file a play can read holds an older profile, and one play's answer stays with it", async () => {
  // Made-up markets nothing else in a play's folder names.
  const OLD = /quarrying|liechtenstein|7,?013/i;
  const c = client("Quarrying in Liechtenstein, 50-7,013 employees", [g(40, 20, 120, "Liechtenstein", "Quarrying"), g(30, 20, 120, "Canada", "Retail")]);
  const at = (name: string) => join(clientDir(c.f, "acme"), name);
  await c.page();
  accept(c.f, { industries: "Quarrying" });
  expect(approvedProfile(c.f, "acme")!.rule.industries).toEqual(["quarrying"]);
  writeFileSync(at("CLAUDE.md"), "# Acme\n\n## ICP\n- Quarrying companies in Liechtenstein\n\n## CRM\n- Salesforce\n");
  const first = createPlay(c.f, "acme", "find accounts", { id: "p-02" });
  answer(c.f, first, "Quarrying in Liechtenstein");
  // With a profile in force, a play's answer is one for the next play too.
  recordPrecedent(c.f, first);
  expect(currentAnswers(c.f, "acme").map((a) => a.key).sort()).toEqual(["crm.customer.flag", ICP_STANDARD]);
  const copy = () => prepareStageContext(c.f, createPlay(c.f, "acme", "find accounts")).root;
  expect(holding(copy(), OLD)).toEqual(expect.arrayContaining(["client/CLAUDE.md", "client/answers.jsonl", "client/answers.md", `client/${APPROVED_FILE}`, "client/standards-history.jsonl", "client/standards.json"]));

  // Somebody writes the rule again as a description, and nobody can say what it limits.
  setStandard(c.f, "acme", { key: ICP_STANDARD, rule: "Ambitious teams that love a good quarrying story, for example in Liechtenstein.", implementation: "", by: "dana" });
  await c.page();
  icpPart.accept(c.f, "acme", { expect: icpDecision(c.f, "acme")!.hash }, "dana");
  expect(notKnown(c.f, "acme")).not.toBeNull();
  const root = copy();
  expect(holding(root, OLD)).toEqual([]);
  // The rest of each file is still there, and the client's own files are as they were.
  expect(readFileSync(join(root, "client", "CLAUDE.md"), "utf8")).toMatch(/## ICP\n\nNot known yet: [\s\S]*## CRM\n- Salesforce/);
  expect(readFileSync(join(root, "client", "answers.md"), "utf8")).toContain("Stage is Closed Won");
  expect(readFileSync(join(root, "client", "answers.jsonl"), "utf8")).toContain("Stage is Closed Won");
  expect(holding(clientDir(c.f, "acme"), OLD)).toEqual(expect.arrayContaining(["CLAUDE.md", "answers.jsonl", APPROVED_FILE]));

  // What this play was told to target is an answer to this play.
  const own = createPlay(c.f, "acme", "find accounts", { id: "p-09" });
  answer(c.f, own, "For this play: Retail in Canada");
  recordPrecedent(c.f, own);
  expect(currentAnswers(c.f, "acme").map((a) => a.answer)).not.toContain("For this play: Retail in Canada");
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
