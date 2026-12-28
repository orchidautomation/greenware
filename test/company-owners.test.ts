/** A client whose deals in Clay don't say who owns them, and whose companies do (ORCHID-793): the rep list, the client page and a whole play. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx, clayxReads } from "../src/clay/clayx.ts";
import { runHandlers } from "../src/clay/twin-code.ts";
import { renderReps } from "../src/cli/client-reps.ts";
import { sheetLines } from "../src/cli/client-sheet.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { buildSheet, collectSheet } from "../src/core/client-sheet.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadClient, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { unreadSays } from "../src/core/client-facts.ts";
import { askForReps, companiesGivenLine, leftSinceBuild, noteHandoffs, repsGraphErrors, repsPlanErrors, repsPrompt, twoCompaniesCheck } from "../src/core/play-reps.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { currentRepsHash, loadReps, MAX_COUNTED, MAX_OWNERS, openChoice, readRep, repsInForce, repsPart, saveReps } from "../src/core/reps.ts";
import { gateDecisions } from "../src/core/gate-decisions.ts";
import { decideGate, gateReview } from "../src/core/gates.ts";
import { snapshotOf, snapshotRecord } from "../src/core/snapshot.ts";
import { gateBlock, gateReviewLines } from "../src/core/gate-block.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { testRunsOf, verifyRunEvidence } from "../src/core/verify-evidence.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { handoffPlay } from "./handoff-play.ts";
import { approveShown, fakeClayBin, tempFactory, type TempFactory } from "./helpers.ts";

setDefaultTimeout(110_000);
const REF = { client: "acme", id: "p-01" };
/** Two owners of the simulated workspace: three companies of Riley's, one of Sam's. Forty-eight others have one each, and DEFAULT nearly all of them. */
const RILEY = "005SIM000000001AAA";
const SAM = "005SIM000000002AAA";
const DEFAULT = "005SIM000000099AAA";
const LARGE = "owns 96% of the companies that have an owner: often a default owner, not a person";
const NOT_PROVEN = "Not proven: Clay may give the workflow only one of a person's companies. Then that company's owner gets them";
const ALL_COUNT = "The owners of all of a person's companies count, not only of the one this audience matched";
const TODAY = new Date().toISOString().slice(0, 10);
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
  expect(shown).toContain(`acme's deals in Clay have no owner field, so the owners come from the company field sfdc_owner_id ("Salesforce Owner ID"), read `);
  expect(shown).toContain("The counts are companies, not deals. 3 companies have no owner: a play holds those, with that reason.");
  expect(shown).toContain("Clay gave no name for 50 account owners: Greenware reads only the owner's ID from a company, and none of its users is linked to those IDs");
  expect(shown).not.toMatch(/\d won and \d+ open deal/);
  // Said before Clay is read, and only then.
  expect(shown.indexOf("Reading in Clay who owns acme's records (free)")).toBeGreaterThan(-1);
  expect(type("gw client reps acme")).not.toContain("Reading in Clay");
  expect(type("gw client reps acme --refresh --json 2>/dev/null")).toStartWith("{");
  expect(type(confirmBoth)).toContain(`${SAM} left → Riley Novak ${SAMS}`);
});

test("the client page has one line for the owners nobody has named, says where owners come from, and asks only whether the default owner is a person", () => {
  // The page as it is built with the reps on it.
  const page = () => sheetLines(t.f, buildSheet(t.f, "acme", [repsPart]), 200).join(" ").replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
  expect(page()).toContain("50 owners have no name yet. What these owners have stays held until somebody names them. Nothing waits for that until a play sends work to one of them: its Gate A asks then. To name them now: gw client reps acme");
  expect(page()).toContain(`acme's deals in Clay have no owner field, so the owners come from the company field sfdc_owner_id ("Salesforce Owner ID")`);
  expect(page()).toContain(`1 question first`);
  expect(page()).toContain(`Is owner ${DEFAULT} a person? It ${LARGE} (1,640 companies, 0 with a won deal and 0 with an open one). Write "not a person" to hold these`);
  expect(page()).not.toMatch(/\d won and \d+ open deal|Who is owner|couldn't be read/);
  // Answered once: neither the page nor the list asks again.
  saveReps(t.f, "acme", [readRep(DEFAULT, "not a person")], "dana");
  expect(page()).toContain(`${DEFAULT} is not a person, so what it owns is held`);
  expect(page()).not.toContain("question");
  saveReps(t.f, "acme", [readRep(RILEY, "Riley Novak, riley.novak@acme.example, active")], "dana");
  expect(page()).toContain(`${RILEY} is Riley Novak, riley.novak@acme.example, active`);
  expect(page()).toContain("49 owners have no name yet. What these owners have stays held");
});

test("what the page's own read couldn't give goes once the owners were read elsewhere", async () => {
  const parts = [{ ...repsPart, collect: async () => ["Who owns acme's deals: the deal fields couldn't be read"] }];
  const page = () => sheetLines(t.f, buildSheet(t.f, "acme", parts), 200).join(" ").replace(/\s+/g, " ");
  await collectSheet(t.f, "acme", { parts });
  expect(page()).toContain("the deal fields couldn't be read");
  await Bun.sleep(5);
  await repsPart.collect(t.f, loadClient(t.f, "acme"));
  expect(page()).not.toContain("couldn't be read");
  expect(page()).toContain("so the owners come from the company field sfdc_owner_id");
});

test("a play reads each company's owner, and hands its rows to them", async () => {
  expect(gate("A")).toContain("no account owner of this play's records has a confirmed rep");
  expect(gate("A")).toContain(`acme's deals in Clay have no owner field, so the owners come from the company field sfdc_owner_id ("Salesforce Owner ID")`);
  expect(gate("A")).not.toMatch(/(?<!Opt-outs: Greenware )can't tell|come from another field/);
  expect(gate("A")).toContain(`Who are these account owners? Write a name, a work email and "active", or "left" and who takes over, in this order with " | " between them. ${SAM} (1 record in this play; ${SAMS}), ${RILEY} (1 record in this play; ${RILEYS}). The other 49 account owners aren't needed for this play`);
  expect(gate("A")).toContain(`2 records in "Closed-won last 45d" (audseg_closedwon45d) have 2 account owners (counted ${TODAY}). An owner who isn't among those isn't asked about: what they own is held if a later record is theirs`);
  expect(gate("A")).not.toContain(DEFAULT);
  expect(type(confirmBoth)).toContain("acme/p-01 waits at Gate A and will be built with the new one. It asks nothing more about the reps");
  expect(gate("A")).toContain(`left, so every account they own goes to Riley Novak, riley.novak@acme.example (${SAMS}), before any split`);
  expect(gate("A")).not.toMatch(/\d won and \d+ open deal/);
  approveShown(t.f, REF, { by: "dana" });
  const play = await advance(t.f, REF, { runner: runner() });
  expect([play.stage, play.statusMessage]).toEqual(["gate_b", expect.any(String)]);
  // Northwind is Riley's and Globex was Sam's, both by the company's own field.
  expect(gate("B")).toMatch(/Who gets the \d real rows tested: \d to Riley Novak/);
});

/** The play asks again as Plan does, with its records coming from these audiences. */
async function from({ audiences = [] }: { audiences?: object[] }, repRecords?: string[]): Promise<string[]> {
  const path = join(dir(), "prereqs.json");
  const { repRecords: _, ...raw } = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...raw, audiences: [...raw.audiences.filter((a: { name: string }) => !audiences.some((x) => (x as { name: string }).name === a.name)), ...audiences], ...(repRecords ? { repRecords } : {}) }));
  await askForReps(t.f, loadPlay(t.f, REF));
  return (JSON.parse(readFileSync(path, "utf8")).decisions ?? []).find((d: { id: string }) => d.id === "client-reps")?.owners ?? [];
}
const audience = (name: string, field: string, value: string) => ({ entityType: "companies", name, description: "x", role: "source", expectedCount: "1", key: "audience.source.x", query: `count from companies where ${field} = "${value}"`, filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: field, dataPath: ["account_entity_field_values", "field", field], operator: "Equal", value, entityType: "ACCOUNT" }] } });
const CANADA = audience("[GREENWARE] Canada", "country", "Canada");
const comment = (words: string, asIs?: true) => () => approveShown(t.f, REF, { by: "dana", comment: words, ...(asIs ? { asIs } : {}) });
const question = () => gateDecisions(dir(), "workflow").find((d) => d.id === "client-reps")!;
const listed = (id: string) => loadReps(t.f, "acme").reps.find((r) => r.ownerId === id);

test("a play that can't say whose records it has asks about the twenty busiest and says so, and a wrong name is refused", async () => {
  expect(await from({}, undefined)).toHaveLength(20);
  expect(gate("A")).toContain("Greenware can't tell which account owners this play's records have (the plan doesn't say which audiences hold them), so it asks about all of them");
  expect(gate("A")).toContain("Another 31 account owners with less stay held until they're on the list: gw client reps acme");
  expect(gate("A")).not.toContain("aren't needed for this play");
  await from({}, ["[GREENWARE] nowhere"]);
  expect(repsPlanErrors(t.f, REF)).toEqual([expect.stringContaining('repRecords names "[GREENWARE] nowhere", which is no audience of this plan')]);
  // Records with no owner, and an audience that is empty today, name nobody: said, and never taken for "nobody is needed".
  expect(await from({ audiences: [audience("[GREENWARE] none", "org_name", "Pinecrest")] }, ["[GREENWARE] none"])).toHaveLength(20);
  expect(gate("A")).toContain("(none of them has an owner)");
  await from({ audiences: [audience("[GREENWARE] none", "org_name", "Nobody")] }, ["[GREENWARE] none"]);
  expect(gate("A")).toContain("(those audiences were empty)");
});

test("the default owner's companies reach nobody until a person says who they are, and the gate says how many there are", async () => {
  const both = ["audseg_closedwon45d", CANADA.name];
  type(confirmBoth);
  expect(await from({ audiences: [CANADA] }, [CANADA.name])).toHaveLength(20);
  expect((await from({ audiences: [CANADA] }, [CANADA.name]))[0]).toBe(DEFAULT);
  expect(gate("A")).toContain(`1,689 records in "[GREENWARE] Canada" have 50 account owners (counted ${TODAY})`);
  // One audience more, so somebody on the list gets work.
  await from({ audiences: [CANADA] }, both);
  expect(question().question).toContain(`${DEFAULT} (1,640 records in this play; 1,640 companies, 0 with a won deal and 0 with an open one, 96% of the companies that have an owner, often a default owner, not a person)`);
  // Named in a hurry, nothing is saved.
  expect(type(`gw client reps acme --rep '${DEFAULT} = Ana Novak, ana@acme.example, active'`)).toContain(`Owner ${DEFAULT} ${LARGE}. Nothing was saved. If it isn't one, say: ${DEFAULT} = not a person. If Ana Novak really gets all of that: ${DEFAULT} = Ana Novak, ana@acme.example, active, a person`);
  expect(listed(DEFAULT)).toBeUndefined();
  comment("all as recommended")();
  expect(listed(DEFAULT)).toBeUndefined();
  expect(readFileSync(join(t.f.root, "clients", "acme", "reps", "who.py"), "utf8")).not.toContain(DEFAULT.slice(0, 15));
});

/** An audience of people whose field holds this value. */
const people = (name: string, field: string, operator: string, value?: string) => ({ ...CANADA, entityType: "people", name, query: "count from people", filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: field, dataPath: ["contact_entity_field_values", "field", field], operator, ...(value ? { value } : {}), entityType: "CONTACT" }] } });

test("people with companies of different owners are counted once and said, and the owners asked about are those who get somebody", async () => {
  const all = people("[GREENWARE] everybody", "first_name", "NotEmpty");
  // Eight people: Riley and Sam have two each alone, two have companies of different owners, one has a company without an owner, and one has no company.
  expect((await from({ audiences: [all] }, [all.name])).sort()).toEqual([RILEY, SAM]);
  expect(gate("A")).toContain(`8 records in "[GREENWARE] everybody" have 2 account owners (counted ${TODAY}). 1 has no owner: it is held. 1 person has no company in Clay, so nobody owns them: held. 2 are people whose companies have different owners: they are held when Clay gives the workflow all their companies, because nobody says which owner counts. An owner who isn't among those isn't asked about`);
  expect(gate("A")).toContain(NOT_PROVEN);
  expect(question().question).toContain(`${RILEY} (2 records in this play; `);
  expect(question().question).not.toContain(DEFAULT);
  expect(gate("A")).not.toMatch(/add up|this audience matched/);
  // Nobody with two owners: not a word about it. One person is at two companies of Riley's.
  const one = people("[GREENWARE] Tomas", "first_name", "Equal", "Tomas");
  expect(await from({ audiences: [one] }, [one.name])).toEqual([RILEY]);
  expect(gate("A")).toContain(`1 record in "[GREENWARE] Tomas" has 1 account owner (counted ${TODAY}). An owner`);
  // A company without an owner names nobody, so the other one's owner gets the person.
  const ines = people("[GREENWARE] Ines", "first_name", "Equal", "Ines");
  expect(await from({ audiences: [ines] }, [ines.name])).toEqual([SAM]);
  // Only people nobody gets.
  const noor = people("[GREENWARE] Noor", "first_name", "Equal", "Noor");
  await from({ audiences: [noor] }, [noor.name]);
  expect(gate("A")).toContain("(those with an owner are people whose companies have different owners)");
  // Somebody with no company is said to have none, and never that gw can't tell why.
  const lena = people("[GREENWARE] Lena", "first_name", "Equal", "Lena");
  await from({ audiences: [lena] }, [lena.name]);
  expect(gate("A")).toContain("(they are people with no company in Clay)");
  // An audience that picks them by their company: Clay would count that company's owner alone, and the step goes by all, so nobody is told a number.
  const country = { type: "BinOp", key: "country", dataPath: ["account_entity_field_values", "field", "country"], operator: "NotEmpty", entityType: "ACCOUNT" };
  for (const items of [[...all.filter.items, country], [...all.filter.items, { type: "GroupOp", combinationMode: "Or", items: [country] }]]) {
    const ofCompany = { ...all, name: "[GREENWARE] at a US company", filter: { ...all.filter, items } };
    expect(await from({ audiences: [ofCompany] }, [ofCompany.name])).toHaveLength(20);
    expect(gate("A")).toContain(`Greenware can't tell which account owners this play's records have ("[GREENWARE] at a US company" picks people by something of their company, and Clay would count only the owner of that company), so it asks about all of them. ${ALL_COUNT}`);
  }
  // Beside companies, whose owners are counted as before.
  expect((await from({ audiences: [all] }, [all.name, "audseg_closedwon45d"])).sort()).toEqual([RILEY, SAM]);
  expect(gate("A")).toContain(`10 records in "[GREENWARE] everybody" and "Closed-won last 45d" (audseg_closedwon45d) have 2 account owners (counted ${TODAY})`);
});

test("with every owner on the list, the gate still says how many people each rep gets, how many are held, and why nobody can tell", async () => {
  type(confirmBoth);
  // The audience of all people, and nobody left to ask about: only Riley's and Sam's owners have records here.
  const all = people("[GREENWARE] everybody", "first_name", "NotEmpty");
  expect(await from({ audiences: [all] }, [all.name])).toEqual([]);
  expect(gate("A")).toContain("By the rep list as it is, Riley Novak gets 4, and 4 are held. An owner who isn't among those isn't asked about");
  const others = loadReps(t.f, "acme").found!.owners.map((o) => o.ownerId).filter((id) => ![RILEY, SAM].includes(id));
  saveReps(t.f, "acme", others.map((id) => readRep(id, "not a person")), "dana");
  const ofCompany = { ...all, name: "[GREENWARE] at a US company", filter: { ...all.filter, items: [...all.filter.items, { type: "BinOp", key: "country", dataPath: ["account_entity_field_values", "field", "country"], operator: "NotEmpty", entityType: "ACCOUNT" }] } };
  expect(await from({ audiences: [ofCompany] }, [ofCompany.name])).toEqual([]);
  expect(gate("A")).toContain(`Greenware can't tell how many records each rep gets ("[GREENWARE] at a US company" picks people by something of their company, and Clay would count only the owner of that company). ${ALL_COUNT}`);
});

test("one step decides for a person with several companies: one owner gets them, several hold them, in any order", () => {
  type(confirmBoth);
  const code = readFileSync(join(t.f.root, "clients", "acme", "reps", "who-no-crm.py"), "utf8");
  const gets = (...owners: unknown[]) => runHandlers({ root: t.f.root, budget: { spent: 0 }, code, calls: owners.map((owner_id) => ({ inputs: { owner_id } })) }).map((r) => { if (!r.ok) throw new Error(r.error); const x = r.output as Record<string, string>; return x.send_to || x.reason; });
  const two = `held: this person's companies have different owners: ${RILEY.slice(0, 15)}, ${SAM.slice(0, 15)}`;
  expect(gets([RILEY], [RILEY, RILEY.slice(0, 15)], ["", "", RILEY], [[RILEY], [""]])).toEqual([RILEY, RILEY, RILEY, RILEY]);
  // A company whose owner couldn't be read may be anybody's: it never passes for one without an owner.
  const unread = "held: the owner of one of this person's companies couldn't be read";
  expect(gets([RILEY, null], [null, "", RILEY], [[RILEY], []], [[RILEY, null]], [null], [null, ""])).toEqual(Array(6).fill(unread));
  // Sam left and Riley takes over, and still two owners: nobody guesses.
  expect(gets([RILEY, SAM], [SAM, RILEY], [SAM, null, RILEY, SAM])).toEqual([two, two, two]);
  // Nothing it can hand over by: each is held, with what it got.
  const none = "held: no owner was read for this person: no company in Clay, or one that couldn't be read";
  expect(gets([], ["", ""], null, "")).toEqual([none, "held: this person's companies have no owner", "held: this record has no owner", "held: this record has no owner"]);
  // A company as the trigger gives it, and Clay's own number for it, are no owner: not alone, and not beside one.
  const id = "held: this step got 123456789, which isn't an owner ID";
  expect(gets(123456789, "123456789", [123456789], [RILEY, 123456789])).toEqual([id, id, id, id]);
  const value = "held: this step got a value, which isn't an owner ID";
  expect(gets([{ id: 123456789 }], { id: 123456789, name: "Northwind" }, [{ id: 123456789 }, { id: 987654321 }])).toEqual([value, value, value]);
});

test("a draft that takes the first of a person's companies is refused, wherever on the way to the rep it does", () => {
  type(confirmBoth);
  const code = readFileSync(join(t.f.root, "clients", "acme", "reps", "who-no-crm.py"), "utf8");
  const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
  const node = (id: string, properties: object, more: object = {}) => ({ id, name: id, nodeType: "code", inputSchema: { type: "object", properties }, code: "x", ...more });
  const errors = (owner: object, ...nodes: object[]) => repsGraphErrors(t.f, REF, { nodes: [...nodes, node("who", { owner_id: owner }, { name: "[GREENWARE] who gets this", code })] }, new Date().toISOString()).errors;
  const refused = (step: string, path: string) => [expect.stringContaining(`"${step}" takes one of a person's companies (${path}), and the row would go to whoever owns the one Clay happens to list there`)];
  expect(errors(pin("trigger", "$.accounts[0].sfdc_owner_id"))).toEqual(refused("[GREENWARE] who gets this", "$.accounts[0].sfdc_owner_id"));
  expect(errors(pin("Owner", "$.owner_id"), node("Look up", { id: pin("trigger", "$.fields.accounts[0].id") }), node("Owner", { record: pin("Look up", "$.result") }))).toEqual(refused("Look up", "$.fields.accounts[0].id"));
  // All of them is right, and so is an account agent that looks at one company for something else.
  expect(errors(pin("Owner", "$.owner_ids", "array"), node("Read", { accounts: pin("trigger", "$.accounts", "array") }, { nodeType: "tool" }), node("Owner", { read: pin("Read", "$.result", "array") }), node("Judge", { accountId: pin("trigger", "$.accounts[0].id", "number") }))).toEqual([]);
});

test("a draft for people whose code or lookup takes one company is refused, and one that reads them all isn't", async () => {
  type(confirmBoth);
  const all = people("[GREENWARE] everybody", "first_name", "NotEmpty");
  const who = readFileSync(join(t.f.root, "clients", "acme", "reps", "who-no-crm.py"), "utf8");
  const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
  const lookup = (more: object) => ({ id: "read", name: "Look up", nodeType: "tool", tools: [{ toolType: "clay_action", actionKey: "lookup-in-audiences", inputMappingConfig: { entityType: { type: "static", value: "ACCOUNT" }, "fields|fieldsToFilterBy": { type: "static", value: ["domain"] }, "fields|domain": { type: "reference", expression: "{{domain}}" } } }], inputSchema: { type: "object", properties: { domain: pin("trigger", "$.fields.company_domain") } }, ...more });
  const each = lookup({ listMode: true, listEntriesRef: { sourceNodeId: "trigger", path: "$.accounts" } });
  const errors = (read: object, code: string) => repsGraphErrors(t.f, REF, { nodes: [read,
    { id: "owner", name: "Owner", nodeType: "code", code: `def handler(context):\n${code}\n`, outputSchema: { type: "object", properties: { owner_ids: { type: "array" } }, required: ["owner_ids"] }, inputSchema: { type: "object", properties: { accounts: pin("trigger", "$.accounts", "array"), read: pin("read", "$.results", "array") } } },
    { id: "who", name: "[GREENWARE] who gets this", nodeType: "code", code: who, inputSchema: { type: "object", properties: { owner_id: pin("owner", "$.owner_ids", "array") } } }] }, new Date().toISOString()).errors;
  const good = '    read = context.get_input("read") or []\n    return {"owner_ids": [x["owner"] for x in read]}';
  const first = '    return {"owner_ids": [context.get_input("read")[0]["owner"]]}';
  // Companies have one owner each, so a play over them may do either.
  expect([errors(lookup({}), good), errors(each, first)]).toEqual([[], []]);
  await from({ audiences: [all] }, [all.name]);
  expect(errors(each, good)).toEqual([]);
  expect(errors(lookup({}), good)).toEqual([expect.stringContaining(`"Look up" takes one of a person's companies (one lookup, which finds one company)`)]);
  expect(errors({ id: "read", name: "Look up", nodeType: "agent", agentType: "account", inputSchema: {} }, good)).toEqual([expect.stringContaining(`"Look up" takes one of a person's companies (an agent that reads one account)`)]);
  for (const taken of [first, '    accounts = context.get_input("accounts") or []\n    return {"owner_ids": [accounts[0]["owner"]]}', '    x = (context.get_input("accounts") or [{}])[0]\n    return {"owner_ids": [x]}', '    all = context.get_input("read")\n    return {"owner_ids": all[:1]}', '    all = context.get_input("read")\n    return {"owner_ids": [next(iter(all), None)]}', '    x = context.get_input("read")\n    return {"owner_ids": [x.pop()]}', '    x = context.get_input("trigger")["accounts"][0]\n    return {"owner_ids": [x]}']) expect([taken, errors(each, taken)]).toEqual([taken, [expect.stringMatching(/^"Owner" takes one of a person's companies/)]]);
  // Said in a comment, checked to be the only one, or a place in something else.
  for (const fine of ['    # not accounts[0]\n' + good, '    x = context.get_input("read")\n    if len(x) == 1:\n        return {"owner_ids": [x[0]["owner"]]}\n    return {"owner_ids": [y["owner"] for y in x]}', '    read = context.get_input("read")\n    parts = [x["owner"].split("-")[0] for x in read]\n    return {"owner_ids": parts}']) expect([fine, errors(each, fine)]).toEqual([fine, []]);
});

test("a draft for people has one rep step, and it gets the owners of all of a person's companies as a list", async () => {
  type(confirmBoth);
  const all = people("[GREENWARE] everybody", "first_name", "NotEmpty");
  const code = readFileSync(join(t.f.root, "clients", "acme", "reps", "who-no-crm.py"), "utf8");
  const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
  const who = (id: string, name: string, owner: object, more: object = {}) => ({ id, name, nodeType: "code", code, inputSchema: { type: "object", properties: { owner_id: owner } }, incomingEdges: [{ sourceNode: "owners" }], ...more });
  const read = { id: "read", name: "Read each company", nodeType: "tool", listMode: true, listEntriesRef: { sourceNodeId: "trigger", path: "$.accounts" } };
  const owners = (outputSchema: object) => ({ id: "owners", name: "Owners", nodeType: "code", code: "x", outputSchema, inputSchema: { type: "object", properties: { read: pin("read", "$.results", "array") } } });
  const errors = (...nodes: object[]) => repsGraphErrors(t.f, REF, { nodes, summary: { edges: nodes.flatMap((n) => ((n as { incomingEdges?: { sourceNode: string }[] }).incomingEdges ?? []).map((e) => ({ sourceNode: e.sourceNode, targetNode: (n as { id: string }).id }))) } }, new Date().toISOString()).errors;
  const WHO = "[GREENWARE] who gets this";
  const right = [owners({ type: "object", properties: { owner_ids: { type: "array" } }, required: ["owner_ids"] }), read, who("who", WHO, pin("owners", "$.owner_ids", "array"))];
  const random = [owners({ owner_id: { type: "string", description: "owner id" } }), read, who("who", WHO, pin("owners", "$.owner_id"))];
  // A play over companies: each has one owner.
  expect([errors(...right), errors(...random)]).toEqual([[], []]);
  await from({ audiences: [all] }, [all.name]);
  expect(errors(...right)).toEqual([]);
  const one = [expect.stringContaining(`"${WHO}" is given one owner, and this play hands over people, who can have several companies`)];
  expect(errors(...random)).toEqual(one);
  // Called a list where it is pinned, and still one owner where it is made.
  expect(errors(random[0]!, read, who("who", WHO, pin("owners", "$.owner_id", "array")))).toEqual(one);
  const list = pin("owners", "$.owner_ids", "array");
  expect(errors(right[0]!, read, who("a", `${WHO}: first company`, list), who("b", `${WHO}: second company`, list))).toEqual([expect.stringContaining(`"${WHO}: first company" and "${WHO}: second company" both decide who gets the same person, so one person could go to two reps`)]);
  expect(errors(right[0]!, read, who("who", WHO, list, { listMode: true }))).toEqual([expect.stringContaining(`"${WHO}" repeats, so it decides once for each company`)]);
  // The trigger's companies are only Clay's own record IDs: refused straight into the step, and through code that can't look one up.
  const ids = (path: string) => [expect.stringContaining(`"${WHO}" gets its owner_id from ${path} of the trigger, and no step on the way looks a company up. \`accounts\` holds Clay's own record IDs of the person's companies, and no owner. Look each company up in Audiences by that ID`)];
  for (const path of ["$.accounts", "$.accounts[*].id"]) expect(errors(who("who", WHO, pin("trigger", path, "array")))).toEqual(ids(path));
  const unread = { ...owners({ type: "object", properties: { owner_ids: { type: "array" } }, required: ["owner_ids"] }), inputSchema: { type: "object", properties: { accounts: pin("trigger", "$.accounts", "array") } } };
  expect(errors(unread, who("who", WHO, list))).toEqual(ids("$.accounts"));
});

test("Gate B says how many companies Clay gave with each tested person, and that nobody has seen it give several", async () => {
  type(confirmBoth);
  approveShown(t.f, REF, { by: "dana" });
  expect((await advance(t.f, REF, { runner: runner() })).stage).toBe("gate_b");
  // A play over companies has nothing to say of it.
  expect(gate("B")).not.toContain("Clay gave");
  expect(twoCompaniesCheck(t.f, loadPlay(t.f, REF))).toBe("");
  const all = people("[GREENWARE] everybody", "first_name", "NotEmpty");
  const path = join(dir(), "prereqs.json");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...raw, audiences: [...raw.audiences, all], repRecords: [all.name] }));
  // Before anything was seen, it says no less.
  expect(gate("B")).toContain(NOT_PROVEN);
  const pin = { type: "array", sourceNodeId: "trigger", sourcePath: "$.accounts" };
  const graph = { nodes: [{ id: "read", name: "Read each company", nodeType: "tool", inputSchema: { type: "object", properties: { accounts: pin } } }, { id: "who", name: "[GREENWARE] who gets this", nodeType: "code", inputSchema: { type: "object", properties: {} } }] };
  const { snapshotId } = JSON.parse(readFileSync(join(dir(), "snapshot.json"), "utf8")) as { snapshotId: string };
  t.f.config.clay = "live";
  /** What Clay lists of a person beside their run: how many companies, who owns them, and what it leaves out. */
  interface InClay { companies?: number; owners?: (string | null)[]; used?: (string | null)[]; related?: object | null }
  let wrong: string | null = null;
  /** Verify's note, with this many companies in each person's run; null where Clay doesn't show the step. Clay lists the same ones, all Riley's, unless said otherwise. */
  const tested = async (...each: (number | null | [number, InClay])[]) => {
    const people = each.map((x, i) => { const [n, c] = Array.isArray(x) ? x : [x, {}]; return { n, id: 200 + i, listed: Array.from({ length: c.companies ?? n ?? 0 }, (_, k) => 1000 * (i + 1) + k), ...c }; });
    const runs = people.map(({ n, id, used }, i) => `*wfr_${i}*) echo '${JSON.stringify({ nodes: n === null ? [] : [{ nodeId: "read", inputs: { accounts: Array.from({ length: n }, (_, k) => ({ id: 1000 * (i + 1) + k })) } }, { nodeId: "trigger", outputs: { fields: { id }, accounts: [] } }, { nodeId: "who", inputs: { owner_id: used ?? Array.from({ length: n }, () => RILEY) }, outputs: {} }] })}';;`).join(" ");
    const items = (ids: number[]) => ids.map((recordId) => ({ relationship: "company_role", entityType: "COMPANIES", recordId }));
    const persons = { data: people.map(({ id, listed, related }) => ({ recordId: id, fields: {}, ...(related === null ? {} : { relatedRecords: related ?? { items: [...items(listed), { relationship: "custom_object", entityType: "DEALS", recordId: 9 }], hasMore: false } }) })) };
    const companies = { data: people.flatMap(({ listed, owners }) => listed.map((recordId, k) => ({ recordId, fields: { sfdc_owner_id: owners ? owners[k] : RILEY } }))) };
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"workflows runs") case "$*" in ${runs} esac;;\n"audiences records") case "$*" in *people*) echo '${JSON.stringify(persons)}';; *) echo '${JSON.stringify(companies)}';; esac;;`);
    const rows = each.map((_, i) => `row_${i}`);
    wrong = await noteHandoffs(t.f, loadPlay(t.f, REF), snapshotId, graph, new Map(rows.map((x, i) => [x, `wfr_${i}`])), new Map([["read", new Set(rows)], ["who", new Set(rows)]]));
    return companiesGivenLine(t.f, loadPlay(t.f, REF));
  };
  const one = (await tested(1, 1, 0, null))!;
  expect(one.tone).toBe("warn");
  expect(one.text).toContain(`Clay gave 1 tested person no company and 2 tested people 1 company each. Greenware couldn't see how many companies Clay gave 1 tested person. Greenware can't tell whether the run had the right owner for 1 tested person: Clay didn't list all their companies and owners, or those have different owners. ${NOT_PROVEN}. To find out, test a person who you know has two companies in Clay: `);
  expect(one.text).toContain("gw reject acme/p-01 --gate B --to verify --comment \"test a person who has two companies in Clay\"");
  const ops = twoCompaniesCheck(t.f, loadPlay(t.f, REF));
  expect(ops).toContain("## Check a person with two companies");
  expect(ops).toContain("`accounts` in the trigger's output must list both");
  // Somebody with two settles it, once Clay lists the same two and both have the owner that was used.
  expect(await tested(1, 2)).toEqual({ text: "Clay gave 1 tested person 1 company and 1 tested person 2 companies. 1 tested person with several companies got all of them, with the owner Clay has on them" });
  expect([wrong, twoCompaniesCheck(t.f, loadPlay(t.f, REF))]).toEqual([null, ""]);
  // Never when Clay says less than that: more companies than it lists, nothing of them, or companies with different owners.
  const items = [2000, 2001].map((recordId) => ({ relationship: "company_role", entityType: "COMPANIES", recordId }));
  for (const unsure of [{ related: { items, hasMore: true } }, { related: { items } }, { related: null }, { owners: [RILEY, SAM], used: [RILEY, SAM] }, { used: [RILEY, null] }] satisfies InClay[]) {
    const line = (await tested(1, [2, unsure]))!;
    expect([unsure, line.tone, line.text.includes("can't tell whether the run had the right owner for 1 tested person"), line.text.includes(NOT_PROVEN), line.text.includes("with the owner Clay has"), wrong]).toEqual([unsure, "warn", true, true, false, null]);
  }
  // One person who can't be judged keeps the warning, and the check by hand, also beside somebody who shows it.
  const both = (await tested([2, { owners: [RILEY, SAM], used: [RILEY, SAM] }], 2))!;
  expect([both.tone, both.text.includes("1 tested person with several companies got all of them"), both.text.includes(NOT_PROVEN), wrong]).toEqual(["warn", true, true, null]);
  expect(twoCompaniesCheck(t.f, loadPlay(t.f, REF))).toContain("## Check a person with two companies");
  // The step got only one of two owners, or somebody neither company has: that person goes to the wrong rep.
  for (const used of [[RILEY], [RILEY, DEFAULT], [DEFAULT], [RILEY, SAM, DEFAULT], []]) {
    const line = (await tested([2, { owners: [RILEY, SAM], used }], 2))!;
    expect([used, line.tone, line.text.includes("The run of 1 tested person used another owner than Clay has on their companies"), line.text.includes(NOT_PROVEN), String(wrong).includes("may give a person to the wrong rep")]).toEqual([used, "bad", true, true, true]);
  }
  // Clay lists a company the run didn't get, or has another owner on it: Verify fails, naming the step.
  for (const [person, says] of [[[1, { companies: 3 }], "Clay lists 2 companies of 1 tested person that the run didn't get"], [[1, { owners: [SAM] }], "The run of 1 tested person used another owner than Clay has on their companies, not all of them, or none"]] as [[number, InClay], string][]) {
    const line = (await tested(2, person))!;
    expect([line.tone, line.text]).toEqual(["bad", expect.stringContaining(says)]);
    expect(line.text).toContain(NOT_PROVEN);
    expect(wrong as string | null).toBe(`${says} (wfr_1). "[GREENWARE] who gets this" may give a person to the wrong rep. Mark the check on who gets a row as failed, and copy these sentences into its evidence`);
  }
});

/** What a run shows of its person: who they are in Clay, the companies the trigger gave, and the owner the rep step was given. */
interface Shown { person: number; companies: number[]; owner: string | string[] | null; related?: (x: Record<string, unknown>) => unknown }
/** The checks Greenware runs on Verify's report, with these people in the runs of its rows. Clay's own records answer for the people and the companies. `later`: runs the report doesn't cite, numbered on from its own. */
async function judged(shown: (row: number) => Shown, report: (v: Report) => Report = (v) => v, later: readonly string[] = []): Promise<string[]> {
  const path = join(dir(), "verification.json");
  const was = readFileSync(path, "utf8");
  const all = JSON.parse(was) as Report;
  const place = new Map([...all.runs.map((r) => r.runId), ...later].map((id, i) => [id, i]));
  writeFileSync(path, JSON.stringify(report(all)));
  const exec = ClayTwin.prototype.exec;
  ClayTwin.prototype.exec = function (this: ClayTwin, ...call: Parameters<ClayTwin["exec"]>) {
    const r = exec.call(this, ...call);
    const args = call[0];
    const words = args.slice(0, 3).join(" ");
    if (!r || r.exitCode !== 0 || !["workflows graph get", "workflows runs get", "audiences records get"].includes(words)) return r;
    const json = JSON.parse(r.stdout);
    const x = place.has(args[3]!) ? shown(place.get(args[3]!)!) : null;
    const step = args[args.indexOf("--node-id") + 1];
    if (words === "workflows graph get" && json.nodes) json.nodes.push({ id: "read", name: "Read each company", nodeType: "tool", inputSchema: { type: "object", properties: { accounts: { type: "array", sourceNodeId: "person", sourcePath: "$.accounts" } } } });
    if (x && !args.includes("--node-id")) json.nodes?.push({ nodeId: "read", nodeName: "Read each company", status: "completed" });
    if (x && step === "read") json.nodes = [{ nodeId: "read", inputs: { accounts: x.companies.map((id) => ({ id })) } }];
    if (x && step === "person") json.nodes = [{ nodeId: "person", outputs: { fields: { id: x.person } } }];
    for (const n of x ? json.nodes ?? [] : []) if (n.inputs && "owner_id" in n.inputs) n.inputs.owner_id = x!.owner;
    if (words === "audiences records get" && args.includes("people")) for (const y of json.data) y.relatedRecords = shown(0).related ? shown(0).related!(y.relatedRecords) : y.relatedRecords;
    return { ...r, stdout: JSON.stringify(json) };
  } as typeof exec;
  try {
    return await verifyRunEvidence(t.f, loadPlay(t.f, REF));
  } finally {
    ClayTwin.prototype.exec = exec;
    writeFileSync(path, was);
  }
}
interface Report { runs: { runId: string; rowId: string }[]; verdicts: { id: string; status: string; rowIds?: string[]; evidence: string; fix?: string; needsHuman?: boolean }[] }

test("Verify's report is refused when a run had other companies or another owner than Clay, and what nobody can tell confirms nothing", async () => {
  type(confirmBoth);
  approveShown(t.f, REF, { by: "dana" });
  expect((await advance(t.f, REF, { runner: runner() })).stage).toBe("gate_b");
  const path = join(dir(), "prereqs.json");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const all = people("[GREENWARE] everybody", "first_name", "NotEmpty");
  writeFileSync(path, JSON.stringify({ ...raw, audiences: [...raw.audiences, all], repRecords: [all.name] }));
  const says = () => companiesGivenLine(t.f, loadPlay(t.f, REF))!;
  // Tomas has two companies, 101 and 104, and both are Riley's: the run got both, and Riley.
  const right: Shown = { person: 105, companies: [101, 104], owner: [RILEY, RILEY] };
  expect(await judged(() => right)).toEqual([]);
  expect(says().text).not.toContain(NOT_PROVEN);

  const missing = "that the run didn't get";
  const other = "used another owner than Clay has on their companies, not all of them, or none";
  // One of the rows is enough, whatever the others show, and whoever the wrong one is.
  for (const [wrong, why] of [[{ ...right, companies: [101], owner: [RILEY] }, missing], [{ ...right, companies: [] , owner: [] }, missing], [{ ...right, owner: [SAM] }, other], [{ ...right, owner: [""] }, other], [{ person: 104, companies: [101], owner: [RILEY] }, missing]] as [Shown, string][]) {
    const errors = await judged((row) => (row === 1 ? wrong : right));
    expect([wrong, errors]).toEqual([wrong, [expect.stringContaining(why)]]);
    expect(says()).toMatchObject({ tone: "bad", text: expect.stringContaining(NOT_PROVEN) });
  }
  const wrong: Shown = { ...right, companies: [101], owner: [RILEY] };
  const failing = (evidence: string) => (v: Report): Report => ({ ...v, verdicts: v.verdicts.map((x, i) => (i ? x : { ...x, status: "failed", evidence, fix: "x" })) });
  // Another failed check doesn't stand for it: the report has to say this one too.
  expect(await judged(() => wrong, failing("The message is too long"))).toEqual([expect.stringContaining(missing)]);
  const [told] = await judged(() => wrong);
  expect(await judged(() => wrong, failing(told!.replace("verification.json: ", "")))).toEqual([]);
  // Nor does a report that leaves that person's run out.
  expect(await judged((row) => (row === 1 ? wrong : right), (v) => { const { rowId } = v.runs[1]!; return { ...v, runs: v.runs.filter((x) => x.rowId !== rowId), verdicts: v.verdicts.map((x) => ({ ...x, status: "unverified", rowIds: [] })) }; })).toEqual([expect.stringContaining(missing)]);

  // The first row again, on the same draft: its newest run counts, cited or not, and the older one no more.
  const { runs } = JSON.parse(readFileSync(join(dir(), "verification.json"), "utf8")) as Report;
  const again = clayx(["workflows", "test-data", "run", snapshotOf(t.f, REF)!.workflowId, "--rows", runs[0]!.rowId], { factory: t.f, client: loadClient(t.f, "acme"), play: REF, mode: "twin", stage: "verify" });
  expect(again.exitCode).toBe(0);
  const { runId } = testRunsOf(t.f, loadPlay(t.f, REF), 0).runs.at(-1)!;
  expect(runs.some((x) => x.runId === runId)).toBe(false);
  const newest = (row: number) => row === runs.length;
  expect(await judged((row) => (newest(row) ? wrong : right), undefined, [runId])).toEqual([expect.stringContaining(`${missing} (${runId})`)]);
  expect(await judged((row) => (row === 0 ? wrong : right), undefined, [runId])).toEqual([]);

  // What Clay doesn't say, or what nobody can judge, refuses nothing and confirms nothing.
  for (const unsure of [
    { ...right, related: (x) => ({ ...x, hasMore: true }) }, { ...right, related: () => undefined }, { ...right, related: () => ({ items: "none", hasMore: false }) },
    { person: 104, companies: [101, 102], owner: [RILEY, SAM] }, { ...right, owner: null }, { ...right, companies: [101, 104, 102], owner: [RILEY] }, { ...right, person: 999 },
  ] satisfies Shown[]) {
    expect([unsure, await judged(() => unsure)]).toEqual([unsure, []]);
    const { tone, text } = says();
    expect([unsure, tone, text.includes("can't tell whether the run had the right owner"), text.includes(NOT_PROVEN), text.includes("with the owner Clay has")]).toEqual([unsure, "warn", true, true, false]);
  }
});

test("Gate A says what is held for an owner who isn't a person, however few companies they have", () => {
  type(confirmBoth);
  type(`gw client reps acme --rep '${SAM} = not a person'`);
  expect(gate("A")).toContain(`Held: owner ${SAM} isn't a person (1 record in this play; ${SAMS})`);
  // The list has somebody for one of the two alone.
  type(`gw client reps acme --rep '${RILEY} = left, nobody takes over'`);
  expect(gate("A")).toContain("no account owner of this play's records has a confirmed rep");
});

test("an owner who came after the count isn't said to be needed or not", async () => {
  const r = loadReps(t.f, "acme");
  const later = { ownerId: "005SIM000000777AAA", won: 0, open: 0, companies: { all: 2 }, says: [] };
  writeSignedRecord(t.f, join(t.f.root, "clients", "acme", "reps", "reps.json"), "reps.json", { ...r, found: { ...r.found!, owners: [...r.found!.owners, later] } });
  type("gw show acme/p-01");
  expect(question().question).toContain(`The other 49 account owners aren't needed for this play. 1 account owner wasn't counted: Clay lists them only since the count of ${TODAY}, so Greenware can't say whether this play has records of theirs`);
});

test("one answer for all the owners asked about: nobody is a person, or nothing is settled now", () => {
  const all = `1: ${SAM} = not a person | ${RILEY} = not a person`;
  expect(comment("1: not a person")).toThrow(all);
  expect(comment("1: hold for now")).toThrow('to go on and leave what these owners have held, answer "1: hold-their-accounts"');
  comment(all, true)();
  expect([listed(SAM)?.status, listed(RILEY)?.status]).toEqual(["not a person", "not a person"]);
});

test("taking over from the owner of most companies is said with that number before anything is saved, and counts with one word more", () => {
  type(confirmBoth);
  const said = type(`gw client reps acme --rep '${DEFAULT} = left, Riley Novak takes over'`);
  expect(said).toContain(`Owner ${DEFAULT} ${LARGE}, and Riley Novak would get all of it (1,640 companies, 0 with a won deal and 0 with an open one). Nothing was saved. If the owner isn't a person, say: ${DEFAULT} = not a person.`);
  expect(listed(DEFAULT)).toBeUndefined();
  expect(type(`gw client reps acme --rep '${DEFAULT} = left, Riley Novak takes over, a person'`)).toContain("Saved 1 rep");
  expect(listed(DEFAULT)).toMatchObject({ status: "left", person: true, replacedBy: RILEY });
});

test("a read that changes who gets work names the plays it touches", () => {
  const r = loadReps(t.f, "acme");
  writeSignedRecord(t.f, join(t.f.root, "clients", "acme", "reps", "reps.json"), "reps.json", { ...r, found: { ...r.found!, owners: r.found!.owners.map(({ share: _, ...o }) => o) } });
  saveReps(t.f, "acme", [readRep(DEFAULT, "Ben Novak, ben@acme.example, active")], "dana");
  const shown = type("gw client reps acme --refresh");
  expect(shown).toContain("Plays that hand work to these reps: - acme/p-01 waits at Gate A and will be built with the new one");
  expect(type("gw client reps acme --refresh")).not.toContain("Plays that hand work");
});

/** A play whose records are the default owner's and two others', with the two on the list. */
const DEFAULTS = { ...CANADA, name: "[GREENWARE] theirs", query: 'count from companies where org_name contains "Account 17"', filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "org_name", dataPath: ["account_entity_field_values", "field", "org_name"], operator: "Contain", value: "Account 17", entityType: "ACCOUNT" }] } };
async function onlyDefault(): Promise<void> {
  type(confirmBoth);
  saveReps(t.f, "acme", [readRep("005SIM000000117AAA", "Ana Novak, ana@acme.example, active")], "dana");
  expect(await from({ audiences: [DEFAULTS] }, [DEFAULTS.name])).toEqual([DEFAULT]);
}

test("one answer settles the default owner: not a person holds its companies, for this play and the next", async () => {
  await onlyDefault();
  expect(gate("A")).toContain(`Is account owner ${DEFAULT} a person? It ${LARGE} (`);
  expect(question().options.map((x) => x.what).join()).toContain(`isn't a person: hold its 1,640 companies, and never ask about it again`);
  comment("1: not-a-person")();
  expect(listed(DEFAULT)).toMatchObject({ status: "not a person", name: null, email: null });
  expect(readFileSync(join(t.f.root, "clients", "acme", "reps", "who.py"), "utf8")).toContain(`"${DEFAULT.slice(0, 15)}": ("", "", "", "", "held: owner ${DEFAULT} isn't a person")`);
  expect(gate("A")).toMatch(new RegExp(`Held: owner ${DEFAULT} isn't a person \\(\\d+ records in this play; 1,640 companies`));
  expect(await from({}, [DEFAULTS.name])).toEqual([]);
});

test("a person who really has them all is taken at a word that says so, and the gate shows what they get", async () => {
  await onlyDefault();
  const words = "Ben Novak, ben@acme.example, active";
  expect(comment(`1: ${words}`)).toThrow("Nothing was saved. If it isn't one, say");
  // Said back first, with the number of companies, and the command that sends the plan back names nobody.
  expect(comment(`1: ${words}, a person`)).toThrow(/Ben Novak still works there and gets the work, at ben@acme\.example.*1,640 companies.*--gate A --to plan --comment "<what is wrong>"/s);
  comment(`1: ${words}, a person`, true)();
  expect(listed(DEFAULT)).toMatchObject({ name: "Ben Novak", status: "active", person: true });
  expect(gate("A")).toMatch(/Ben Novak gets everything owner 005SIM000000099AAA has, because dana said so: \d+ records in this play; 1,640 companies/);
  // A draft built on that is told once somebody says it is nobody.
  const built = currentRepsHash(loadReps(t.f, "acme"))!;
  saveReps(t.f, "acme", [readRep(DEFAULT, "not a person")], "dana");
  expect(leftSinceBuild(t.f, REF, built)).toContain(`the draft still sends owner ${DEFAULT}'s work to owner ${DEFAULT}, which was corrected after it was built`);
});

test("somebody confirmed before the companies were counted is held until a person says that they have them all", async () => {
  const r = loadReps(t.f, "acme");
  const found = { ...r.found!, owners: r.found!.owners.map(({ share: _, ...o }) => o) };
  writeSignedRecord(t.f, join(t.f.root, "clients", "acme", "reps", "reps.json"), "reps.json", { ...r, found });
  saveReps(t.f, "acme", [readRep(DEFAULT, "Ben Novak, ben@acme.example, active")], "dana");
  const code = () => readFileSync(join(t.f.root, "clients", "acme", "reps", "who.py"), "utf8");
  expect(code()).toContain("ben@acme.example");
  await repsPart.collect(t.f, loadClient(t.f, "acme"));
  expect(code()).not.toContain("ben@acme.example");
  expect(listed(DEFAULT)).toMatchObject({ name: "Ben Novak", unsure: true });
  expect(repsInForce(t.f, "acme").map((x) => x.says)).toEqual([`${DEFAULT} is Ben Novak, ben@acme.example, active. Held until somebody says that this is a person`]);
  expect(type("gw client reps acme")).toContain(`! Owner ${DEFAULT} ${LARGE}. What it owns is held until you say which.`);
  // Said again with that word, they have it back.
  expect(type(`gw client reps acme --rep '${DEFAULT} = Ben Novak, ben@acme.example, active, a person'`)).toContain("Saved 1 rep");
  expect(code()).toContain("ben@acme.example");
});

const REFUSES = "asks Clay for the deal field `owner_id`, and acme's deals had no such field";
/** The graph errors about fields alone, for these steps beside a right one of Greenware's. */
function fieldErrors(...nodes: object[]): string[] {
  const code = readFileSync(join(t.f.root, "clients", "acme", "reps", "who.py"), "utf8");
  return repsGraphErrors(t.f, REF, { nodes: [...nodes, { id: "who", name: "[GREENWARE] who gets this", nodeType: "code", code }] }, new Date().toISOString()).errors.filter((x) => x.includes("deal field"));
}

test("Plan and Build are told where the owner is", () => {
  const play = loadPlay(t.f, REF);
  expect(repsPrompt(t.f, { ...play, stage: "plan" })).toContain(`so the owners come from the company field sfdc_owner_id ("Salesforce Owner ID"). Read a record's owner there: find the record's company and read it from that, never from a deal`);
  expect(repsPrompt(t.f, { ...play, stage: "plan" })).toContain("A person can have several companies. Read the owner of each one, and give steps 1 and 3 all of them as one list in `owner_id`");
  expect(repsPrompt(t.f, { ...play, stage: "build" })).toContain("A record's owner is in the company field sfdc_owner_id: read it there.");
  expect(repsPrompt(t.f, { ...play, stage: "build" })).toContain("or for a person to the list (type `array`) of the owner IDs of all their companies, from one step that brings them together: never the first company's");
});

test("words are never taken for a query: a plan's sentence, a comment in a step and an agent's prompt pass without a word", () => {
  const path = join(dir(), "plan.md");
  writeFileSync(path, `${readFileSync(path, "utf8")}\nEach won deal gives one company from opportunities where is_won = true. If the company's sfdc_owner_id is empty, or the deal's owner_id would be, the row is held.\n`);
  const shown = gate("A");
  expect(repsPlanErrors(t.f, REF)).toEqual([]);
  expect(shown).not.toMatch(/no such field|(?<!Opt-outs: Greenware )can't tell|come from another field/);
  // The CRM's own owner is another good plan: said, with no command against it.
  const prereqs = join(dir(), "prereqs.json");
  writeFileSync(prereqs, JSON.stringify({ ...JSON.parse(readFileSync(prereqs, "utf8")), ownerFrom: [{ on: "crm", field: "Account.OwnerId" }] }));
  expect(gate("A")).toContain(`The plan asks the CRM for a record's owner (Account.OwnerId). Greenware can't tell whether that is always who the company field sfdc_owner_id ("Salesforce Owner ID") has: a row whose owner isn't on acme's rep list is held`);
  expect(gate("A")).not.toContain("Read a record's owner from the company field");
  type(confirmBoth);
  expect(fieldErrors(
    { id: "a", name: "Find the owner", nodeType: "code", code: '# The won deals are from opportunities where is_won = true.\ndef handler(context):\n    return {"owner_id": context.get_input("sfdc_owner_id")}\n' },
    { id: "b", name: "Judge the fit", nodeType: "agent", prompt: "Look at the company from opportunities where is_won = true. If sfdc_owner_id is empty, or owner_id is, say so.", tools: [] },
    { id: "c", name: "Look at the company", nodeType: "tool", tools: [{ actionKey: "x", inputMappingConfig: { query: { type: "static", value: "select from companies where sfdc_owner_id is_not_null and opportunities.exists(is_won = true)" }, note: { type: "static", value: "count the deals where owner_id = 1" }, soql: { type: "reference", value: "SELECT OwnerId FROM Opportunity WHERE Id = '1'" } } }] },
  )).toEqual([]);
});

test("a query that filters deals by an owner field Clay doesn't have is refused, in the plan's audiences and in a step", () => {
  const raw = JSON.parse(readFileSync(join(dir(), "prereqs.json"), "utf8"));
  const plan = (more: object) => { writeFileSync(join(dir(), "prereqs.json"), JSON.stringify({ ...raw, ...more })); return repsPlanErrors(t.f, REF); };
  const filter = { type: "BinOp", dataPath: ["opportunity", "field", "owner_id"], operator: "NotEmpty" };
  expect(plan({ audiences: [{ entityType: "companies", name: "[GREENWARE] won", description: "won", role: "source", expectedCount: "1", key: "audience.source.won", query: "count from companies where opportunities.exists(is_won = true)", filter: { type: "GroupOp", combinationMode: "And", items: [filter] } }] })).toEqual([expect.stringContaining(`prereqs.json ${REFUSES}`)]);
  expect(plan({ ownerFrom: [{ on: "deals", field: "owner_id" }] })).toEqual([expect.stringContaining(`prereqs.json ${REFUSES}`)]);
  expect(plan({ ownerFrom: [{ on: "deals", field: "stage" }] })).toEqual([]);
  expect(plan({})).toEqual([]);
  type(confirmBoth);
  const step = (value: unknown) => ({ id: "n", name: "Won deals", nodeType: "tool", tools: [{ actionKey: "x", inputMappingConfig: { query: { type: "static", value } } }] });
  for (const value of ['count from opportunities where is_won = true and owner_id = "1"', "select from companies where opportunities.exists(is_won = true and owner_id is_not_null)", filter]) {
    expect([value, fieldErrors(step(value))]).toEqual([value, [expect.stringContaining(`"Won deals" ${REFUSES}`)]]);
  }
  expect(fieldErrors(step('count from opportunities where stage = "owner_id = none"'))).toEqual([]);
});

/** The client's owners read again as if a person had chosen this field. */
function movedTo(field: string, label: string): void {
  const r = loadReps(t.f, "acme");
  const from = { on: "companies" as const, field, label };
  writeSignedRecord(t.f, join(t.f.root, "clients", "acme", "reps", "reps.json"), "reps.json", { ...r, chosen: { ...from, by: "dana", at: new Date().toISOString() }, found: { ...r.found!, from, source: { ...r.found!.source!, field, label } } });
}
/** The command after these words in a text, run as it is printed. */
const printed = (text: string, after: string) => /gw (?:reject|reopen) .*? --comment (?:"[^"]*"|'[^']*')/.exec(text.slice(text.indexOf(after)))![0];

test("a yes to Gate A covers the field owners come from, and one that changed since asks again, both ways", () => {
  type(confirmBoth);
  const seen = gateReview(t.f, REF, "A")!.hash;
  movedTo("audf_owner", "Account Owner");
  const other = gateReview(t.f, REF, "A")!.hash;
  expect(other).not.toBe(seen);
  const yes = (hash?: string) => () => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", expectedArtifactHash: hash });
  expect(yes(seen)).toThrow(`A record's owner comes from the company field audf_owner ("Account Owner") now, and came from the company field sfdc_owner_id ("Salesforce Owner ID") when you reviewed it.`);
  // Without a hash it is about the last review shown, which said the other field.
  movedTo("sfdc_owner_id", "Salesforce Owner ID");
  expect(yes()).toThrow('now, and came from the company field audf_owner ("Account Owner") when you reviewed it.');
  movedTo("audf_owner", "Account Owner");
  expect(gate("A")).toContain("The plan reads a record's owner from the company field sfdc_owner_id, and the owners on acme's rep list come from another field.");
  movedTo("sfdc_owner_id", "Salesforce Owner ID");
  expect(gateReview(t.f, REF, "A")!.hash).toBe(seen);
  expect(yes(other)).toThrow(`A record's owner comes from the company field sfdc_owner_id ("Salesforce Owner ID") now, and came from the company field audf_owner`);
});

test("Build stops when owners come from another field than the yes covered, with one command that works", async () => {
  type(confirmBoth);
  approveShown(t.f, REF, { by: "dana" });
  movedTo("audf_owner", "Account Owner");
  const play = await advance(t.f, REF, { runner: runner() });
  expect([play.stage, play.status]).not.toEqual(["gate_b", "gate"]);
  const says = play.statusMessage!;
  expect(says).toContain(`acme's owners come from the company field audf_owner ("Account Owner") now, and your yes at Gate A was to the company field sfdc_owner_id ("Salesforce Owner ID"). Nothing was built`);
  expect(says.match(/\bgw \w+/g)).toHaveLength(1);
  type(`${printed(says, "Nothing was built")} --no-run`);
  expect(loadPlay(t.f, REF).stage).toBe("plan");
});

test("Gate B says first that owners come from another field now, with one command that works", async () => {
  type(confirmBoth);
  approveShown(t.f, REF, { by: "dana" });
  expect((await advance(t.f, REF, { runner: runner() })).stage).toBe("gate_b");
  expect(gate("B")).not.toContain("your yes at Gate A was to");
  // Build couldn't tell from the draft where it reads the owner: said beside who gets the rows.
  expect(gate("B")).not.toContain("can't tell from the draft");
  const snap = snapshotOf(t.f, loadPlay(t.f, REF))!;
  const sends = [...snap.sends!, { id: "x", step: "Set coverage", says: "a system: Salesforce", uses: ['`Coverage__c` = the record\'s owner (`$.owner_id` of "Account owner")'], owner: true as const }];
  const write = (more: object) => writeSignedRecord(t.f, join(dir(), "snapshot.json"), "snapshot.json", snapshotRecord({ ...snap, sends, ...more }));
  const coverage = () => gateReviewLines(t.f, loadPlay(t.f, REF), "B").map((l) => l.text.trim()).filter((l) => l.startsWith("Set coverage"));
  write({});
  expect(coverage()).toEqual(['Set coverage → a system: Salesforce, `Coverage__c` = the record\'s owner (`$.owner_id` of "Account owner"). Not checked against your rep list.']);
  write({ ownerFieldUnseen: ["the company field sfdc_owner_id"] });
  // Then no other line there says that a value is the owner.
  expect(coverage()).toEqual(['Set coverage → a system: Salesforce, `Coverage__c` = `$.owner_id` of "Account owner". Not checked against your rep list.']);
  expect(gateReviewLines(t.f, loadPlay(t.f, REF), "B").find((l) => l.text.includes("can't tell from the draft that it reads a record's owner from the company field sfdc_owner_id"))?.tone).toBe("warn");
  movedTo("audf_owner", "Account Owner");
  const lines = gate("B").split("\n").map((l) => l.trim());
  const first = lines[lines.indexOf("READ THIS FIRST") + 1]!;
  expect(first).toContain(`acme's owners come from the company field audf_owner ("Account Owner") now, and your yes at Gate A was to the company field sfdc_owner_id ("Salesforce Owner ID"), so this draft may give records to the wrong owner`);
  // Beside a prompt too, where the review is no longer on screen.
  expect(gateBlock(t.f, loadPlay(t.f, REF), "B").beside).toContain("who owns a record is read from another field now");
  type(`${printed(first, "To plan and build")} --no-run`);
  expect(loadPlay(t.f, REF).stage).toBe("plan");
});

// ------------------------------------------------------------------------------------------- What Clay may answer

/** A live client whose Clay holds these fields and these owners of its companies. Returns what was found, and every call. */
async function live(o: { companies?: Record<string, string>; deals?: Record<string, string>; dealFields?: object[]; unread?: boolean; values?: [string | null, number][]; truncated?: boolean; counts?: string; saved?: "people" | "companies" }) {
  const f = t.f;
  f.config.clay = "live";
  const q = (x: unknown) => JSON.stringify(x).replaceAll("'", "");
  const fields = (x: Record<string, string>) => q({ data: Object.entries(x).map(([id, name]) => ({ id, name })) });
  writeFileSync(join(f.root, "values.json"), q({ data: (o.values ?? []).map(([value, count]) => ({ value, count })), truncated: o.truncated ?? false }));
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"audiences fields") case "$*" in
    *list-values*) cat '${join(f.root, "values.json")}';;
    *deals*) echo '${o.dealFields ? q({ data: o.dealFields }) : fields({ is_won: "Is Won", is_closed: "Is Closed", stage: "Stage", ...o.deals })}';;
    *) echo '${fields(o.companies ?? { sfdc_owner_id: "Salesforce Owner ID" })}';;
  esac;;
  "audiences records") ${o.counts ?? `echo '{"count":2}'`};;
  "users list") echo '{"data":[]}';;
  "audiences get") ${o.saved ? `echo '${q({ name: "Our contacts", entityType: o.saved, filter: { type: "GroupOp", combinationMode: "And", items: [] } })}'` : "exit 5"};;`);
  const problems = (await repsPart.collect(f, loadClient(f, "acme"))).map(unreadSays);
  const record = loadReps(f, "acme");
  if (!o.unread) expect(record.found).not.toBeNull();
  return { problems, found: record.found!, shown: renderReps("acme", { record, problems, saved: [], plays: [], settled: [] }) };
}
const calls = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n");

test("the owners come from one read of the field and two counts for each, and no company is read", async () => {
  const { found, problems } = await live({ values: [[null, 101_000], [RILEY, 60], [RILEY.slice(0, 15), 4], [SAM, 7], ["Riley Novak!", 2]] });
  expect(problems).toEqual(["2 companies have something in Salesforce Owner ID that isn't an owner ID, such as a name. The rep list goes by owner ID, so a play holds them"]);
  // One owner however long their ID is written; a name in the field is no ID.
  expect(found).toMatchObject({ partial: false, noOwner: 101_002, source: { field: "sfdc_owner_id", label: "Salesforce Owner ID", dealFields: ["is_won", "is_closed", "stage"] }, owners: [{ ownerId: RILEY, won: 0, open: 0, companies: { all: 64, won: 2, open: 2 } }, { ownerId: SAM, companies: { all: 7, won: 2, open: 2 } }] });
  const asked = calls().filter((x) => x.startsWith("audiences records"));
  expect(asked).toHaveLength(4);
  expect(asked).toContain(`audiences records search-count --query count from companies where sfdc_owner_id in ("${RILEY}", "${RILEY.slice(0, 15)}") and opportunities.exists(is_won = true)`);
  expect(calls().some((x) => /search-ids|records get/.test(x))).toBe(false);
});

test("an owner's share is of the companies somebody owns, however many have no owner", async () => {
  const { found } = await live({ values: [[null, 900], [RILEY, 90], [SAM, 10]] });
  expect(found.owners.map((o) => o.share)).toEqual([90, undefined]);
});

test("records of owners beyond Clay's list are never said to be held", async () => {
  await live({ truncated: true, values: [[RILEY, 60]], counts: `case "$*" in *005SIM*) echo '{"count":3}';; *Empty*) echo '{"count":1}';; *) echo '{"count":9}';; esac` });
  await from({ audiences: [CANADA] }, [CANADA.name]);
  expect(gate("A")).toContain("1 has no owner: it is held. 5 match no owner Clay listed, and its list isn't complete, so Greenware can't say who gets them. An owner who");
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
  expect(calls().filter((x) => x.includes("search-count"))).toHaveLength(2 * MAX_COUNTED + 1);
  expect(shown).toMatch(/005SIM000000104AAA +\? +\? +held +396 companies +no/);
});

test("many owners are counted together first, and counts that don't add up name nobody", async () => {
  const id = (i: number) => `005SIM${String(i).padStart(9, "0")}AAA`;
  /** Owner 77 has every record of the audience, which holds \`total\`. */
  const play = async (total: number) => {
    await live({ values: Array.from({ length: 130 }, (_, i) => [id(i), 500 - i]), counts: `case "$*" in *${id(77)}*) echo '{"count":3}';; *005SIM*|*Empty*) echo '{"count":0}';; *) echo '{"count":${total}}';; esac` });
    rmSync(join(t.f.root, "clay-calls.txt"));
    return from({ audiences: [CANADA] }, [CANADA.name]);
  };
  expect(await play(3)).toEqual([id(77)]);
  expect(calls().filter((x) => x.includes("--filter"))).toHaveLength(6 + 2 + 25);
  expect(gate("A")).toContain(`3 records in "[GREENWARE] Canada" have 1 account owner (counted ${TODAY})`);
  // Clay said its list has everybody, and one record is nobody's on it.
  expect(await play(4)).toHaveLength(20);
  expect(gate("A")).toContain("(1 record matches no owner on Clay's list, which should have all of them)");
  expect(question().question).toContain("You can answer for only some: start each answer with its owner ID, as in '005SIM000000077AAA = …'. The others stay held. 005SIM000000077AAA (423 companies), 005SIM000000000AAA (500 companies), 005SIM000000001AAA (499 companies)");
  expect(await play(2)).toHaveLength(20);
  expect(gate("A")).toContain("(Clay's counts don't add up)");
});

test("counts of people that can't be true together name nobody, and one Clay doesn't give says so", async () => {
  const all = people("[GREENWARE] everybody", "first_name", "NotEmpty");
  /** Riley's and Sam's people, those of either, those with any owner, those with any company, and all. */
  const play = async (riley: number, sam: number, listed: number, owned: number, linked: number, total: number, broken = "") => {
    await live({ values: [[RILEY, 60], [SAM, 7]], counts: `case "$*" in ${broken}*${RILEY}*${SAM}*) echo '{"count":${listed}}';; *${RILEY}*) echo '{"count":${riley}}';; *${SAM}*) echo '{"count":${sam}}';; *sfdc_owner_id*'"Empty"'*) echo '{"count":${linked}}';; *sfdc_owner_id*) echo '{"count":${owned}}';; *) echo '{"count":${total}}';; esac` });
    await from({ audiences: [all] }, [all.name]);
    return gate("A");
  };
  // Forty and thirty of fifty: twenty have both, and five a company without an owner only.
  expect(await play(40, 30, 50, 50, 55, 55)).toContain(`55 records in "[GREENWARE] everybody" have 2 account owners (counted ${TODAY}). 5 have no owner: they are held. 20 are people whose companies have different owners`);
  expect(question().question).toContain(`${RILEY} (20 records in this play; `);
  // Clay counts someone with no company as neither with an owner nor without one: they get their own words, and the rest is still counted.
  expect(await play(40, 30, 50, 50, 55, 58)).toContain("5 have no owner: they are held. 3 people have no company in Clay, so nobody owns them: held. 20 are people whose companies have different owners");
  // Four have a company whose owner isn't on the list, and they aren't taken for people with none.
  expect(await play(40, 30, 50, 54, 59, 62)).toContain("(4 records match no owner on Clay's list, which should have all of them)");
  for (const wrong of [[40, 30, 50, 50, 63, 62], [40, 30, 80, 80, 80, 90], [40, 30, 50, 45, 55, 60], [40, 30, 50, 50, 55, 54]] as [number, number, number, number, number, number][]) expect([wrong, await play(...wrong)]).toEqual([wrong, expect.stringContaining("(Clay's counts don't add up)")]);
  expect(await play(40, 30, 50, 50, 55, 55, `*${SAM}*) exit 5;; `)).toContain("(Clay couldn't count them)");
});

test("where Clay gave only some owners, a person who also has a company of another one is counted as held", async () => {
  const all = people("[GREENWARE] everybody", "first_name", "NotEmpty");
  const equal = (id: string) => `*'"Equal","value":"${id}'*`;
  // Fifty have Riley or Sam, ten only somebody Clay didn't list. Of Riley's 40, 15 have nobody else; of Sam's 30, 10.
  const counts = (either = 60) => `case "$*" in
    ${equal(RILEY)}${equal(SAM)}NotEqual*) echo '{"count":${either}}';; ${equal(RILEY)}NotEqual*) echo '{"count":50}';; ${equal(SAM)}NotEqual*) echo '{"count":45}';;
    *${RILEY}*${SAM}*) echo '{"count":50}';; *${RILEY}*) echo '{"count":40}';; *${SAM}*) echo '{"count":30}';;
    *sfdc_owner_id*'"Empty"'*) echo '{"count":65}';; *sfdc_owner_id*) echo '{"count":60}';; *) echo '{"count":65}';; esac`;
  await live({ values: [[RILEY, 40], [SAM, 7]], truncated: true, counts: counts() });
  await from({ audiences: [all] }, [all.name]);
  expect(gate("A")).toContain("5 have no owner: they are held. 25 are people whose companies have different owners");
  expect(gate("A")).toContain("10 match no owner Clay listed, and its list isn't complete");
  expect(question().question).toContain(`${RILEY} (15 records in this play; `);
  // Clay reads that condition another way: nobody is told a number.
  await live({ values: [[RILEY, 40], [SAM, 7]], truncated: true, counts: counts(65) });
  await from({ audiences: [all] }, [all.name]);
  expect(gate("A")).toContain("(Clay's counts don't add up)");
});

test("hundreds of owners never stop Plan: the gate says that they are too many to count, and a command that can't start is an answer too", async () => {
  const all = people("[GREENWARE] everybody", "first_name", "NotEmpty");
  await live({ values: Array.from({ length: 450 }, (_, i) => [`005SIM${String(i).padStart(9, "0")}AAA`, 2] as [string, number]) });
  await from({ audiences: [all] }, [all.name]);
  expect(gate("A")).toContain("(too many owners to count), so it asks about all of them");
  const filter = JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "first_name", dataPath: ["contact_entity_field_values", "field", "first_name"], operator: "Equal", value: "x".repeat(3_000_000), entityType: "CONTACT" }] });
  const [answer] = await clayxReads([["audiences", "records", "search-count", "--entity-type", "people", "--filter", filter]], { factory: t.f, client: loadClient(t.f, "acme"), play: loadPlay(t.f, REF), stage: "gate_a", mode: "live" });
  expect([answer!.exitCode, answer!.stderr]).toEqual([77, expect.stringContaining("argument_too_long")]);
  // Each short enough, and too long together: the system refuses to start it. 7 MB, because Linux takes up to 6 MB where the stack may grow.
  const [many] = await clayxReads([["audiences", "records", "search-count", "--entity-type", "people", ...Array.from({ length: 70 }, () => ["--filter", "x".repeat(100_000)]).flat()]], { factory: t.f, client: loadClient(t.f, "acme"), play: loadPlay(t.f, REF), stage: "gate_a", mode: "live" });
  expect([many!.exitCode, many!.stderr]).toEqual([5, expect.stringContaining("spawn_failed")]);
});

test("a client's own audience of people is people for Build, also where only the plan's source row names it, or Clay tells nothing of it", async () => {
  type(confirmBoth);
  const code = readFileSync(join(t.f.root, "clients", "acme", "reps", "who-no-crm.py"), "utf8");
  const owner = { type: "string", sourceNodeId: "owner", sourcePath: "$.owner_id" };
  const single = () => repsGraphErrors(t.f, REF, { nodes: [{ id: "who", name: "[GREENWARE] who gets this", nodeType: "code", code, inputSchema: { type: "object", properties: { owner_id: owner } } }] }, new Date().toISOString()).errors;
  const refused = [expect.stringContaining("is given one owner, and this play hands over people")];
  expect(readFileSync(join(dir(), "plan.md"), "utf8")).toMatch(/\|\s*source\s*\|[^\n]*audseg_closedwon45d/);
  // Simulated Clay says that it holds companies.
  await from({}, undefined);
  expect(single()).toEqual([]);
  expect(gate("A")).not.toContain("hands over people");
  for (const [saved, errors] of [["people", refused], ["companies", []], [undefined, refused]] as const) {
    await live({ values: [[RILEY, 60]], ...(saved ? { saved } : {}) });
    await from({}, undefined);
    expect([saved, single()]).toEqual([saved, [...errors]]);
  }
  expect(gate("A")).toContain(`This play hands over people. One whose companies have different owners is held when Clay lists all those companies. ${NOT_PROVEN}`);
});

test("a count Clay doesn't give is left out and said, never shown as none", async () => {
  const { found, problems, shown } = await live({ values: [[RILEY, 60]], counts: `case "$*" in *is_closed*) echo '{"error":{"code":"x","message":"down"}}' >&2; exit 5;; *) echo '{"count":2}';; esac` });
  expect(found.owners[0]!.companies).toEqual({ all: 60 });
  expect(problems).toEqual(["Clay couldn't count which companies of these owners have a won or an open deal"]);
  expect(shown).toMatch(/held +60 companies +no/);
});

/** The fields every workspace has on its deals: Clay's own, none about an owner. */
const OWN_FIELDS = ["amount", "close_date", "created_date", "currency", "deal_name", "description", "expected_revenue", "is_closed", "is_won", "last_activity", "lead_source", "next_step", "pipeline", "probability", "source", "stage"];

test("sixteen fields of Clay's own on deals and one owner on companies need no question, and only that list says deals have no owner", async () => {
  const deals = (more: object[] = []) => [...OWN_FIELDS.map((id) => ({ id, name: id.replaceAll("_", " "), isDefaultField: true, isSystemField: false })), ...more];
  const { problems, found, shown } = await live({ dealFields: deals(), values: [[RILEY, 3]] });
  expect([problems, openChoice(loadReps(t.f, "acme"))]).toEqual([[], null]);
  expect(found).toMatchObject({ from: { on: "companies", field: "sfdc_owner_id" }, source: { noDealOwner: true } });
  expect(shown).toContain("acme's deals in Clay have no owner field, so the owners come from the company field sfdc_owner_id");
  // One field of the client's own: gw can't know what it holds, so it says only what it saw.
  const own = await live({ dealFields: deals([{ id: "audf_9", name: "Region", isDefaultField: false }]), values: [[RILEY, 3]] });
  expect(own.found.source!.noDealOwner).toBeUndefined();
  expect(own.shown).toContain("None of the 17 fields of acme's deals in Clay is named like an owner, so the owners come from the company field sfdc_owner_id");
  // One that may be about whoever works the deal: a person chooses, and gw favours neither.
  for (const name of ["Assigned Rep", "Deal Owner Email", "Closer"]) {
    rmSync(join(t.f.root, "clients", "acme", "reps"), { recursive: true, force: true });
    const { problems } = await live({ dealFields: deals([{ id: "audf_9", name, isDefaultField: false }]), values: [[RILEY, 3]], unread: true });
    expect(problems).toEqual([`Clay has 2 fields that could hold who owns acme's records, and only a person can say which one does: on deals audf_9 ("${name}"); on companies sfdc_owner_id ("Salesforce Owner ID"). Choose it once for this client, and every play goes by it`]);
    expect(loadReps(t.f, "acme").found).toBeNull();
  }
});

test("deals come first where they say who owns them, and a choice between two company fields is a person's", async () => {
  const why = async (o: Parameters<typeof live>[0]) => { rmSync(join(t.f.root, "clients", "acme", "reps"), { recursive: true, force: true }); return (await live({ ...o, unread: true })).problems; };
  expect((await why({ deals: { owner_id: "Owner ID" } }))[0]).toContain("Who owns acme's deals:");
  expect(await why({ companies: { sfdc_owner_id: "Salesforce Owner ID", audf_1: "Account Owner ID" } })).toEqual([expect.stringContaining('only a person can say which one does: on companies sfdc_owner_id ("Salesforce Owner ID"), audf_1 ("Account Owner ID")')]);
  expect(await why({ companies: { domain: "Domain" } })).toEqual(["Who owns acme's accounts: no field of its deals or companies in Clay is named like an owner. If one holds the owner's ID: gw client reps acme --owner-from companies:<field ID>"]);
  // On a deal, an account's owner may be somebody else, so gw doesn't pick for the person.
  for (const label of ["Account Owner ID", "Company Owner ID"]) expect(await why({ deals: { a: label }, companies: { b: label } })).toEqual([expect.stringContaining(`on deals a ("${label}"); on companies b ("${label}")`)]);
});
