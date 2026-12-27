/** A client whose deals in Clay don't say who owns them, and whose companies do (ORCHID-793): the rep list, the client page and a whole play. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderReps } from "../src/cli/client-reps.ts";
import { sheetLines } from "../src/cli/client-sheet.ts";
import { buildSheet } from "../src/core/client-sheet.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadClient, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { repsGraphErrors, repsPlanErrors, repsPrompt } from "../src/core/play-reps.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadReps, MAX_COUNTED, MAX_OWNERS, repsPart } from "../src/core/reps.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { handoffPlay } from "./handoff-play.ts";
import { approveShown, fakeClayBin, tempFactory, type TempFactory } from "./helpers.ts";

setDefaultTimeout(110_000);
const REF = { client: "acme", id: "p-01" };
/** The two owners of the simulated workspace: three companies of Riley's, one of Sam's. */
const RILEY = "005SIM000000001AAA";
const SAM = "005SIM000000002AAA";
const RILEYS = "3 companies, 1 with a won deal and 0 with an open one";
const SAMS = "1 company, 1 with a won deal and 1 with an open one";

let fixture: string;
let atGate: Factory;
const roots: string[] = [];
let t: TempFactory;
const env = { ...process.env };
const runner = () => new ScriptedRunner("lookalikes", { overlay: fixture });
beforeAll(async () => {
  process.env.GW_TWIN_WORKSPACE = "company-owners";
  fixture = handoffPlay({ companyOwner: true });
  const made = tempFactory({ gold: true });
  roots.push(made.f.root, fixture);
  const ref = createPlay(made.f, "acme", "hand lookalikes of our last wins to the AEs", { id: "p-01" });
  await advance(made.f, ref, { runner: runner() });
  acceptAllDefaults(made.f, ref);
  expect(await advance(made.f, ref, { runner: runner() })).toMatchObject({ stage: "gate_a", status: "gate" });
  atGate = made.f;
});
afterAll(() => {
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
  if (env.GW_TWIN_WORKSPACE === undefined) delete process.env.GW_TWIN_WORKSPACE; else process.env.GW_TWIN_WORKSPACE = env.GW_TWIN_WORKSPACE;
});
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  cpSync(atGate.root, root, { recursive: true });
  t = { f: loadFactory(root), cleanup: () => rmSync(root, { recursive: true, force: true }) };
});
afterEach(() => { t.cleanup(); if (env.GW_CLAY_BIN === undefined) delete process.env.GW_CLAY_BIN; else process.env.GW_CLAY_BIN = env.GW_CLAY_BIN; });

const dir = () => playDir(t.f, REF);
/** gw as a person types it, its words on one line. */
function type(line: string): string {
  const r = spawnSync("/bin/bash", ["--norc", "-c", `gw() { "${process.execPath}" "${join(PACKAGE_ROOT, "src", "cli", "main.ts")}" "$@"; }; ${line}`], { cwd: t.f.root, encoding: "utf8", env: { ...process.env, GW_CLAY: "twin", GW_RUNNER: "scripted" } });
  return `${r.stdout}${r.stderr}`.replace(/\s+/g, " ");
}
const confirmBoth = `gw client reps acme --rep '${RILEY} = Riley Novak, riley.novak@acme.example, active' --rep '${SAM} = left, Riley Novak takes over'`;
const gate = (which: "A" | "B") => gateReviewLines(t.f, loadPlay(t.f, REF), which).map((l) => l.text).join("\n");

test("gw client reps lists who owns the companies, with counts of companies and never of deals", () => {
  const shown = type("gw client reps acme --refresh");
  expect(shown).toContain(`${RILEY} ? ? held ${RILEYS} no`);
  expect(shown).toContain(`${SAM} ? ? held ${SAMS} no`);
  expect(shown).toContain("acme's deals in Clay have no owner, so the owners come from the company field Salesforce Owner ID (sfdc_owner_id)");
  expect(shown).toContain("The counts are companies, not deals. 3 companies have no owner: a play holds those, with that reason.");
  expect(shown).toContain("Clay gave no name for 2 account owners: Greenware reads only the owner's ID from a company, and none of its users is linked to those IDs");
  expect(shown).not.toMatch(/\d won and \d+ open deal/);
  expect(type(confirmBoth)).toContain(`${SAM} left → Riley Novak ${SAMS}`);
});

test("the client page has a line for each owner, and takes who it is there", () => {
  // The page as it is built with the reps on it.
  const page = (all = false) => sheetLines(buildSheet(t.f, "acme", [repsPart]), 200, all).join(" ").replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
  for (const [owner, owns] of [[RILEY, RILEYS], [SAM, SAMS]] as const) {
    expect(page()).toContain(`Who is owner ${owner} (${owns})? Write "Riley Novak, riley@acme.example, active"`);
    expect(page(true)).toContain(`Clay doesn't say who it is; ${owns}`);
  }
  expect(page()).not.toMatch(/\d won and \d+ open deal/);
  const facts = repsPart.section(t.f, "acme")!.facts;
  expect(facts.map((x) => [x.state, x.ask?.form !== undefined])).toEqual([["gap", true], ["gap", true]]);
  repsPart.accept(t.f, "acme", { [facts.find((x) => x.says.startsWith(RILEY))!.key]: "Riley Novak, riley.novak@acme.example, active" }, "dana");
  expect(loadReps(t.f, "acme").reps.map((r) => [r.ownerId, r.name])).toEqual([[RILEY, "Riley Novak"]]);
  expect(page()).toContain(`${RILEY} is Riley Novak, riley.novak@acme.example, active`);
  expect(page()).toContain(`Who is owner ${SAM} (`);
});

test("a play reads each company's owner, and hands its rows to them", async () => {
  expect(gate("A")).toContain("no account owner of acme has a confirmed rep");
  expect(gate("A")).toContain(`acme's deals in Clay have no owner, so who gets a record comes from its company: the company field sfdc_owner_id ("Salesforce Owner ID")`);
  expect(gate("A")).toContain(`Who are these account owners? Write a name, a work email and "active", or "left" and who takes over, in this order with " | " between them. ${SAM} (${SAMS}), ${RILEY} (${RILEYS})`);
  expect(type(confirmBoth)).toContain("acme/p-01 waits at Gate A and will be built with the new one. It asks nothing more about the reps");
  expect(gate("A")).toContain(`left, so every account they own goes to Riley Novak (${SAMS}), before any split`);
  expect(gate("A")).not.toMatch(/\d won and \d+ open deal/);
  approveShown(t.f, REF, { by: "dana" });
  const play = await advance(t.f, REF, { runner: runner() });
  expect([play.stage, play.statusMessage]).toEqual(["gate_b", expect.any(String)]);
  // Northwind is Riley's and Globex was Sam's, both by the company's own field.
  expect(gate("B")).toMatch(/Who gets the \d real rows tested: \d to Riley Novak/);
});

test("Plan and Build are told where the owner is, and a deal field that isn't there is refused by both and said at Gate A", () => {
  const play = loadPlay(t.f, REF);
  for (const stage of ["plan", "build"] as const) expect(repsPrompt(t.f, { ...play, stage })).toContain('A record\'s owner is its company\'s: the company field `sfdc_owner_id` ("Salesforce Owner ID")');
  expect(repsPlanErrors(t.f, REF)).toEqual([]);
  const plan = readFileSync(join(dir(), "plan.md"), "utf8");
  const reads = (more: string) => { writeFileSync(join(dir(), "plan.md"), `${plan}\n${more}\n`); return repsPlanErrors(t.f, REF); };
  const says = "plan.md reads the deal field `owner_id`, and acme's deals in Clay have no such field. A record's owner is its company's: the company field `sfdc_owner_id`";
  for (const cut of [
    "`select from companies where opportunities.exists(is_won = true and (stage = \"x\" or owner_id is_not_null))`",
    `\`count from opportunities where is_won = true and owner_id = "${RILEY}"\``,
    '{"type":"BinOp","dataPath":["opportunity", "field", "owner_id"],"operator":"NotEmpty"}',
  ]) expect([cut, reads(cut)]).toEqual([cut, [expect.stringContaining(says)]]);
  expect(gate("A")).toContain('Built like this it finds no owner: gw reject acme/p-01 --gate A --comment "Read the owner from the company field sfdc_owner_id"');
  // The company's field, a deal field that is there, a value and plain words are all fine.
  for (const cut of ["`select from companies where sfdc_owner_id is_not_null and opportunities.exists(is_won = true)`", '`count from opportunities where stage = "owner_id = none"`', "The deal's owner_id is not used."]) expect([cut, reads(cut)]).toEqual([cut, []]);
  writeFileSync(join(dir(), "plan.md"), plan);

  const step = { id: "n", name: "Find the owner", nodeType: "code", code: 'QUERY = "count from opportunities where owner_id = 1"' };
  expect(repsGraphErrors(t.f, REF, { nodes: [step] }, "").errors.join()).toContain("has no code step named");
  type(confirmBoth);
  const code = readFileSync(join(t.f.root, "clients", "acme", "reps", "who.py"), "utf8");
  const nodes = [step, { id: "who", name: "[GREENWARE] who gets this", nodeType: "code", code }];
  expect(repsGraphErrors(t.f, REF, { nodes }, new Date().toISOString()).errors.join()).toContain('"Find the owner" reads the deal field `owner_id`, and acme\'s deals in Clay have no such field');
});

// ------------------------------------------------------------------------------------------- What Clay may answer

/** A live client whose Clay holds these fields and these owners of its companies. Returns what was found, and every call. */
async function live(o: { companies?: Record<string, string>; deals?: Record<string, string>; values?: [string | null, number][]; truncated?: boolean; counts?: string }) {
  const f = t.f;
  f.config.clay = "live";
  const q = (x: unknown) => JSON.stringify(x).replaceAll("'", "");
  const fields = (x: Record<string, string>) => q({ data: Object.entries(x).map(([id, name]) => ({ id, name })) });
  writeFileSync(join(f.root, "values.json"), q({ data: (o.values ?? []).map(([value, count]) => ({ value, count })), truncated: o.truncated ?? false }));
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences fields") case "$*" in
    *list-values*) cat '${join(f.root, "values.json")}';;
    *deals*) echo '${fields({ is_won: "Is Won", is_closed: "Is Closed", stage: "Stage", ...o.deals })}';;
    *) echo '${fields(o.companies ?? { sfdc_owner_id: "Salesforce Owner ID" })}';;
  esac;;
  "audiences records") ${o.counts ?? `echo '{"count":2}'`};;
  "users list") echo '{"data":[]}';;`);
  const problems = await repsPart.collect(f, loadClient(f, "acme"));
  const record = loadReps(f, "acme");
  return { problems, found: record.found!, shown: renderReps("acme", { record, problems, saved: [], plays: [], settled: [] }) };
}
const calls = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n");

test("the owners come from one read of the field and two counts for each, and no company is read", async () => {
  const { found, problems } = await live({ values: [[null, 101_000], [RILEY, 60], [RILEY.slice(0, 15), 4], [SAM, 7], ["Riley Novak!", 2]] });
  expect(problems).toEqual([]);
  // One owner however long their ID is written; a name in the field is no ID.
  expect(found).toMatchObject({ partial: false, noOwner: 101_002, source: { field: "sfdc_owner_id", label: "Salesforce Owner ID", dealFields: ["is_won", "is_closed", "stage"] }, owners: [{ ownerId: RILEY, won: 0, open: 0, companies: { all: 64, won: 2, open: 2 } }, { ownerId: SAM, companies: { all: 7, won: 2, open: 2 } }] });
  const asked = calls().filter((x) => x.startsWith("audiences records"));
  expect(asked).toHaveLength(4);
  expect(asked).toContain(`audiences records search-count --query count from companies where sfdc_owner_id in ("${RILEY}", "${RILEY.slice(0, 15)}") and opportunities.exists(is_won = true)`);
  expect(calls().some((x) => /search-ids|records get/.test(x))).toBe(false);
});

test("a list Clay cut short is never called complete, and counts stop at the owners with the most companies", async () => {
  const { found, problems, shown } = await live({ truncated: true, values: Array.from({ length: MAX_COUNTED + 5 }, (_, i) => [`005SIM${String(i).padStart(9, "0")}AAA`, 500 - i]) });
  expect(calls().filter((x) => x.includes("list-values"))[0]).toContain(`--limit ${MAX_OWNERS}`);
  expect(found.partial).toBe(true);
  expect(problems).toEqual([
    `Clay gave only the first ${MAX_OWNERS} owners of acme's companies, those with the most: the list isn't complete, and what the others own is held`,
    `Which companies have a won or an open deal was counted for the ${MAX_COUNTED} owners with the most companies`,
  ]);
  expect(shown).toContain("The counts are companies, not deals; there are more owners than these");
  expect(calls().filter((x) => x.includes("search-count"))).toHaveLength(2 * MAX_COUNTED);
  expect(shown).toMatch(/005SIM000000104AAA +\? +\? +held +396 companies +no/);
});

test("a count Clay doesn't give is left out and said, never shown as none", async () => {
  const { found, problems, shown } = await live({ values: [[RILEY, 60]], counts: `case "$*" in *is_closed*) echo '{"error":{"code":"x","message":"down"}}' >&2; exit 5;; *) echo '{"count":2}';; esac` });
  expect(found.owners[0]!.companies).toEqual({ all: 60 });
  expect(problems).toEqual(["Clay couldn't count which companies of these owners have a won or an open deal"]);
  expect(shown).toMatch(/held +60 companies +no/);
});

test("deals come first where they say who owns them, and a choice between two company fields is a person's", async () => {
  const why = async (o: Parameters<typeof live>[0]) => { rmSync(join(t.f.root, "clients", "acme", "reps"), { recursive: true, force: true }); return (await live(o)).problems; };
  expect((await why({ deals: { owner_id: "Owner ID" } }))[0]).toContain("Who owns acme's deals:");
  expect(await why({ companies: { sfdc_owner_id: "Salesforce Owner ID", audf_1: "Account Owner ID" } })).toEqual(["Who owns acme's accounts: deals have no field for the owner's ID, and more than one company field could hold the owner's ID (sfdc_owner_id, audf_1)"]);
  expect(await why({ companies: { domain: "Domain", previous_owner_id: "Previous Owner ID" } })).toEqual(["Who owns acme's accounts: neither deals nor companies have a field for the owner's ID"]);
  // On a deal, an account's owner may be somebody else: that is not the deal's own.
  for (const label of ["Account Owner ID", "Company Owner ID"]) {
    await live({ deals: { a: label }, companies: { b: label }, values: [[RILEY, 1]] });
    expect([label, loadReps(t.f, "acme").found!.source!.field]).toEqual([label, "b"]);
  }
});
