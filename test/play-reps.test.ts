/** A client's rep list inside one play (ORCHID-772): Plan, the question at Gate A, Build, Verify, and a list that changes later. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addClient, clientDir, type Factory, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { draftDrift } from "../src/core/freeze.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { decisionErrors } from "../src/core/gate-decisions.ts";
import { decideGate, loadApproval, ruledAtGateA } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, readEvents } from "../src/core/play.ts";
import { nothingHandedOff, nothingReachedARep, readRepAnswer, repsChangedLine, repsDecision, repsGraphErrors, repsMissing, repsPlanErrors, repsPrompt, REPS_DECISION } from "../src/core/play-reps.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { scrubTerms } from "../src/core/promote.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadReps, readRep, REPS_NODE, type RepsRecord, repsCode, repOf, saveReps } from "../src/core/reps.ts";
import { gateReviewLines, gateSummary } from "../src/core/review.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";

setDefaultTimeout(110_000);
const REF = { client: "acme", id: "p-01" };
const RILEY = "005SIM000000001AAA";
const SAM = "005SIM000000002AAA";
const PAT = "005SIM000000003AAA";
const EMAIL = "riley.novak@acme.example";

/** The sample play with its review handed to the account's rep: the scenario's own Plan and Build, with the reps step in. */
function overlay(): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-reps-"));
  const from = join(PACKAGE_ROOT, "fixtures", "scripted", "lookalikes");
  const edit = (path: string, ...swaps: [string, string][]) => {
    let text = readFileSync(join(dir, path), "utf8").replaceAll('"../../../../src/', `"${PACKAGE_ROOT}/src/`).replaceAll('"../../', `"${PACKAGE_ROOT}/fixtures/scripted/`);
    for (const [a, b] of swaps) {
      if (!text.includes(a)) throw new Error(`${path} has no ${a}`);
      text = text.replace(a, () => b);
    }
    writeFileSync(join(dir, path), text);
  };
  for (const stage of ["plan", "build"]) cpSync(join(from, stage), join(dir, stage), { recursive: true });
  edit("plan/script.ts");
  edit("plan/plan.md", ["| Code: review card | code | Audiences: pending_ae_review |", `| Code: review card | code | Account owner |\n| Account owner | code | ${REPS_NODE} |\n| ${REPS_NODE} | code | Has a rep? |\n| Has a rep? | conditional | Look the rep up, Held: no rep |\n| Look the rep up | tool | Still active? |\n| Still active? | code | Active? |\n| Active? | conditional | Handoff, Held: inactive |\n| Held: inactive | code | — |\n| Held: no rep | code | — |\n| Handoff | code | Audiences: pending_ae_review |`]);
  edit("build/script.ts",
    ["const terminals:", `const pin = (path: string) => ({ type: "string", sourceNodeId: reps, sourcePath: "$." + path });
const owner = node("owner", { nodeType: "code", name: "Account owner", outputSchema: { owner_id: "string" }, code: \`def handler(context):\\n    return {"owner_id": \${JSON.stringify(process.env.TEST_OWNER ?? "")}}\\n\`, incomingEdges: [{ sourceNode: ppl }] });
const reps: string = node("reps", { nodeType: "code", name: "${REPS_NODE}", code: readFileSync(".greenware/context/client/reps/reps.py", "utf8"), inputSchema: { type: "object", properties: { owner_id: { type: "string", sourceNodeId: owner, sourcePath: "$.owner_id" } } }, outputSchema: { rep_id: "string", rep_name: "string", rep_email: "string", took_over_from: "string", rep_missing: "string" }, incomingEdges: [{ sourceNode: owner }] });
const has = node("has-rep", { nodeType: "conditional", name: "Has a rep?", conditionalMode: "rules", inputSchema: { type: "object", properties: { rep_missing: pin("rep_missing") } }, rulesConditionalConfig: { rules: [{ id: "rep", name: "Rep", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["rep_missing"], operator: "Equal", value: "" }] } }] }, incomingEdges: [{ sourceNode: reps }] });
const pinOf = (node: string, path: string) => ({ type: "string", sourceNodeId: node, sourcePath: path });
const look = node("look", { nodeType: "tool", name: "Look the rep up", inputSchema: { type: "object", properties: { rep_id: pin("rep_id") } }, tools: [{ toolType: "clay_action", actionKey: "salesforce-lookup-via-soql", actionPackageId: "d0c0a70d-7c1e-40de-b214-9d8d82672770", inputMappingConfig: { soql_query: ref("SELECT Id, IsActive FROM User WHERE Id = '{{rep_id}}' LIMIT 1") } }], incomingEdges: [{ sourceNode: has, ruleId: "rep" }] });
const works = node("works", { nodeType: "code", name: "Still active?", inputSchema: { type: "object", properties: { found: pinOf(look, "$"), rep_id: pin("rep_id") } }, outputSchema: { rep_inactive: "string" }, code: 'def handler(context):\\n    rows = ((context.get_input("found") or {}).get("result") or {}).get("records") or []\\n    ok = len(rows) == 1 and rows[0].get("IsActive") is True\\n    return {"rep_inactive": "" if ok else "held: owner " + context.get_input("rep_id") + " is not active in the CRM"}\\n', incomingEdges: [{ sourceNode: look }] });
const active = node("active", { nodeType: "conditional", name: "Active?", conditionalMode: "rules", inputSchema: { type: "object", properties: { rep_inactive: pinOf(works, "$.rep_inactive") } }, rulesConditionalConfig: { rules: [{ id: "yes", name: "Active", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["rep_inactive"], operator: "Equal", value: "" }] } }] }, incomingEdges: [{ sourceNode: works }] });
const gone = node("gone", { nodeType: "code", name: "Held: inactive", inputSchema: { type: "object", properties: { why: pinOf(works, "$.rep_inactive") } }, outputSchema: { status: "string" }, code: 'def handler(context):\\n    return {"status": context.get_input("why")}\\n', incomingEdges: [{ sourceNode: active, isDefaultRoute: true }] });
const handoff = node("handoff", { nodeType: "code", name: "Handoff", inputSchema: { type: "object", properties: { rep_email: pin("rep_email") } }, outputSchema: { to: "string" }, code: 'def handler(context):\\n    return {"to": context.get_input("rep_email")}\\n', incomingEdges: [{ sourceNode: active, ruleId: "yes" }] });
const held = node("held", { nodeType: "code", name: "Held: no rep", inputSchema: { type: "object", properties: { why: pin("rep_missing") } }, outputSchema: { status: "string" }, code: 'def handler(context):\\n    return {"status": context.get_input("why")}\\n', incomingEdges: [{ sourceNode: has, isDefaultRoute: true }] });
const terminals:`],
    ['"held:pending_ae_review", { sourceNode: ppl }]', '"held:pending_ae_review", { sourceNode: handoff }]'],
    ["...terminals,", `{ id: owner, name: "Account owner", nodeType: "code" }, { id: reps, name: "${REPS_NODE}", nodeType: "code" }, { id: has, name: "Has a rep?", nodeType: "conditional" }, { id: handoff, name: "Handoff", nodeType: "code" }, { id: held, name: "Held: no rep", nodeType: "code" }, { id: look, name: "Look the rep up", nodeType: "tool" }, { id: works, name: "Still active?", nodeType: "code" }, { id: active, name: "Active?", nodeType: "conditional" }, { id: gone, name: "Held: inactive", nodeType: "code" }, ...terminals,`],
    ["planDeltas: [", `planDeltas: [\n{ kind: "edge-added", from: "Find buyers by persona (max 3)", to: "Account owner", reason: "the review card is left out, so the buyers go straight to the rep lookup" },`]);
  return dir;
}

let fixture: string;
let atGate: Factory;
const roots: string[] = [];
let t: TempFactory;
const runner = () => new ScriptedRunner("lookalikes", { overlay: fixture });
async function toGateA(f: Factory, id: string) {
  const ref = createPlay(f, "acme", "hand lookalikes of our last wins to the AEs", { id });
  await advance(f, ref, { runner: runner() });
  acceptAllDefaults(f, ref);
  return advance(f, ref, { runner: runner() });
}
beforeAll(async () => {
  fixture = overlay();
  const made = tempFactory({ gold: true });
  roots.push(made.f.root, fixture);
  const play = await toGateA(made.f, "p-01");
  if (play.stage !== "gate_a") throw new Error(`stopped at ${play.stage}: ${play.statusMessage}`);
  atGate = made.f;
});
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  cpSync(atGate.root, root, { recursive: true });
  t = { f: loadFactory(root), cleanup: () => rmSync(root, { recursive: true, force: true }) };
});
afterEach(() => { t.cleanup(); delete process.env.TEST_OWNER; });

const dir = () => playDir(t.f, REF);
const prereqs = () => JSON.parse(readFileSync(join(dir(), "prereqs.json"), "utf8"));
const edit = (file: string, fn: (text: string) => string) => writeFileSync(join(dir(), file), fn(readFileSync(join(dir(), file), "utf8")));
const approve = (comment: string, report?: (l: string) => void) => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", comment, asIs: true, report });
const lines = () => gateReviewLines(t.f, loadPlay(t.f, REF), "A").map((l) => l.text);
const confirm = (...entries: [string, string][]) => saveReps(t.f, "acme", entries.map(([id, words]) => readRep(id, words)), "dana");
/** Everything the play folder and the event log hold, but the stage's own private copy of the client folder. */
const everything = (at = dir()): string => readdirSync(at, { withFileTypes: true }).filter((x) => x.name !== ".greenware").map((x) => (x.isDirectory() ? everything(join(at, x.name)) : readFileSync(join(at, x.name), "utf8"))).join("\n");

// ------------------------------------------------------------------------------------------------------- Gate A

test("Gate A leads with it, and asks once about the owner nobody has identified", () => {
  expect(lines()[0]).toBe("Without this, nothing will be handed off: no deal owner of acme has a confirmed rep. Answer question 1, or fill in the list: gw client reps acme");
  expect(gateSummary(t.f, loadPlay(t.f, REF), "A")).toStartWith("nothing is handed off without: client reps");
  expect(readFileSync(join(dir(), "plan.md"), "utf8").split("## ")[0]).toContain("**Without this, nothing will be handed off:");
  expect(prereqs().decisions.map((d: { id: string }) => d.id)).toEqual([REPS_DECISION]);
  expect(prereqs().decisions[0].question).toBe(`Who is this deal owner? Write a name and work email, or "left" and who takes over. ${RILEY} (2 won)`);
  expect(decisionErrors(dir(), "workflow")).toEqual([]);
  expect(() => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana" })).toThrow("Who is this deal owner?");
});

test("answering there is enough: saved to the client, and the next play doesn't ask", async () => {
  const said: string[] = [];
  approve(`1: Riley Novak, ${EMAIL}`, (l) => said.push(l));
  expect(repOf(loadReps(t.f, "acme").reps, RILEY)).toMatchObject({ name: "Riley Novak", email: EMAIL, by: "dana" });
  expect(said.join("\n")).toContain(`${RILEY}: Riley Novak, ${EMAIL}, active`);
  const next = await toGateA(t.f, "p-02");
  expect(next.stage).toBe("gate_a");
  const at = playDir(t.f, next);
  expect(JSON.parse(readFileSync(join(at, "prereqs.json"), "utf8")).decisions ?? []).toEqual([]);
  expect(readFileSync(join(at, "plan.md"), "utf8")).not.toContain("nothing will be handed off");
  expect(gateReviewLines(t.f, next, "A").map((l) => l.text).join("\n")).not.toContain("handed off");
});

test("the person's words never reach the approval, the event log, the feedback or any play file", () => {
  approve(`1: Riley Novak, ${EMAIL}`);
  expect(loadApproval(t.f, REF, "A")!.comment).toBe("1: use-the-list");
  expect(ruledAtGateA(t.f, loadPlay(t.f, REF)).get("1")).toContain("use-the-list");
  const all = everything();
  expect(all).not.toContain(EMAIL);
  expect(all).not.toContain("Riley Novak");
  expect(JSON.stringify(readEvents(t.f, REF))).not.toContain("Riley");
});

test("an approval refused for a consent it lacks prints a command that keeps what was said about the rep", () => {
  edit("prereqs.json", (s) => JSON.stringify({ ...JSON.parse(s), external: [{ key: "crm.attio", what: "Connect Attio in Clay", neededBy: "build", reason: "connection_missing", connection: "Attio" }] }));
  let said = "";
  try {
    approve(`1: Riley Novak, ${EMAIL}`);
  } catch (e) {
    said = (e as Error).message;
  }
  // Nothing was saved, so "use-the-list" alone would approve a list without them.
  expect(said).toContain(`--comment "1: Riley Novak, ${EMAIL}" --ack-todo crm.attio`);
  expect(said).not.toContain("use-the-list");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  expect(loadApproval(t.f, REF, "A")).toBeNull();
});

test("an answer that can't be used approves nothing and saves nothing", () => {
  for (const [comment, why] of [
    ["1: Riley Novak", "the work email is missing"], ["1: left, Pat Osei takes over", "isn't on the rep list"], [`1: Riley Novak, ${EMAIL} | Pat Osei, pat@acme.example`, "names 2 people"],
    [`1: Riley Novak, ${EMAIL}; ask riley@home.example too`, "nowhere else in an approval"], [`1: Riley Novak, ${EMAIL}; Riley Novak is great`, "nowhere else in an approval"],
  ] as const) expect(() => approve(comment)).toThrow(why);
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  expect(loadPlay(t.f, REF).stage).toBe("gate_a");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
});

test("as recommended holds what the owner has, and asks again next time", async () => {
  approve("1: as recommended");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  expect((JSON.parse(readFileSync(join(playDir(t.f, await toGateA(t.f, "p-02")), "prereqs.json"), "utf8")).decisions as unknown[]).length).toBe(1);
});

test("several owners: in the order asked, or by ID", () => {
  expect(readRepAnswer([RILEY, SAM], `Riley Novak, ${EMAIL} | left, Riley Novak takes over`)).toMatchObject([{ ownerId: RILEY, status: "active" }, { ownerId: SAM, status: "left", next: "Riley Novak" }]);
  expect(readRepAnswer([RILEY, SAM], `${SAM} = Sam Idris, sam@acme.example`)).toMatchObject([{ ownerId: SAM, name: "Sam Idris" }]);
  expect(() => readRepAnswer([RILEY, SAM], `Riley Novak, ${EMAIL}`)).toThrow("doesn't say who is who");
  expect(() => readRepAnswer([], `Riley Novak, ${EMAIL}`)).toThrow("Start each with its owner ID");
});

/** The list as a read that found these owners left it, with the question Plan asks about them. */
function found(owners: { ownerId: string; won: number; open: number; name?: string; email?: string; from?: string }[]): Record<string, unknown> {
  const { mac: _, ...was } = loadReps(t.f, "acme");
  const record: RepsRecord = { ...was, found: { at: "2026-12-25T00:00:00.000Z", owners, noOwner: 0, partial: false } };
  writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", record as unknown as Record<string, unknown>);
  const decision = repsDecision("acme", record)!;
  edit("prereqs.json", (s) => JSON.stringify({ ...JSON.parse(s), decisions: [decision] }));
  expect(decisionErrors(dir(), "workflow")).toEqual([]);
  return decision;
}

test("an answer in the person's own words is shown back once before it counts", () => {
  const plain = (comment: string) => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", comment });
  expect(() => plain(`1: Riley Novak, ${EMAIL}`)).toThrow("--as-is");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  expect(JSON.stringify(readEvents(t.f, REF))).not.toContain(EMAIL);
});

test("the names Clay has are confirmed at the gate by one answer, and only the ones that were shown", () => {
  const riley = { ownerId: RILEY, won: 2, open: 0, name: "Riley Novak", email: EMAIL, from: "Clay users" };
  const sam = { ownerId: SAM, won: 1, open: 1 };
  const decision = found([riley, sam]);
  expect(decision.recommended).toBe("accept-the-matches");
  expect(JSON.stringify(decision)).not.toContain("Riley Novak");
  expect(lines()).toContain(`Clay says owner ${RILEY} is Riley Novak, ${EMAIL} (2 won and 0 open deals); nobody has confirmed it`);
  // Clay says something else by the time they answer: nothing they haven't seen is confirmed.
  found([riley, sam]);
  const asked = prereqs().decisions;
  found([{ ...riley, email: "someone.else@acme.example" }, sam]);
  edit("prereqs.json", (s) => JSON.stringify({ ...JSON.parse(s), decisions: asked }));
  expect(() => approve("1: accept-the-matches")).toThrow("changed since the plan asked");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  found([riley, sam]);
  approve("1: accept-the-matches");
  expect(loadReps(t.f, "acme").reps.map((r) => [r.ownerId, r.email, r.by])).toEqual([[RILEY, EMAIL, "dana"]]);
  expect(everything()).not.toContain(EMAIL);
});

test("a client with many owners is asked about the busiest five, and the rest stay held", () => {
  const owners = Array.from({ length: 8 }, (_, i) => ({ ownerId: `005SIM00000010${i}AAA`, won: 20 - i, open: 0 }));
  const decision = found(owners);
  expect(decision.owners).toEqual(owners.slice(0, 5).map((o) => o.ownerId));
  expect(decision.question).toContain("and 3 more, who stay held until the rep list has them");
  approve(`1: ${owners.slice(0, 5).map((_, i) => `Rep${i} Novak, rep${i}@acme.example`).join(" | ")}`);
  expect(loadReps(t.f, "acme").reps.map((r) => r.name)).toEqual(owners.slice(0, 5).map((_, i) => `Rep${i} Novak`));
});

test("a list somebody edited by hand leads the gate, and never reads as nobody to ask about", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  const path = join(clientDir(t.f, "acme"), "reps", "reps.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("Riley Novak", "Mallory Reed"));
  expect(lines()[0]).toContain("reps.json was edited by hand");
});

test("a to-do that would hold every row leads Gate A until it is done", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  expect(nothingHandedOff(t.f, loadPlay(t.f, REF))).toEqual([]);
  edit("prereqs.json", (s) => JSON.stringify({ ...JSON.parse(s), external: [
    { key: "slack.channel", what: "Pick the review channel", neededBy: "launch", without: { rows: "all", what: "Every handoff holds" } },
    { key: "docs.link", what: "Link the runbook", neededBy: "launch", without: { rows: "some", what: "The card has no link" } },
  ] }));
  expect(lines()[0]).toBe("Without this, nothing will be handed off: Pick the review channel (slack.channel)");
  expect(lines().filter((l) => l.startsWith("Without this"))).toHaveLength(1);
});

// ------------------------------------------------------------------------------------------------------- Plan

test("Plan is told the list by owner ID, and refused when it asks for reps itself or proves no handoff", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`], [SAM, "left, Riley Novak takes over"], [PAT, "left"]);
  const prompt = repsPrompt(t.f, { ...loadPlay(t.f, REF), stage: "plan" });
  expect(prompt).toContain(`\`${SAM}\` (no won or open deals): left, so their rows go to \`${RILEY}\``);
  expect(prompt).toContain(`\`${PAT}\` (no won or open deals): left, and nobody takes over, so their rows are held`);
  expect(prompt).not.toContain("Riley Novak");
  expect(prompt).not.toContain(EMAIL);

  expect(repsPlanErrors(t.f, REF)).toEqual([]);
  const plan = readFileSync(join(dir(), "plan.md"), "utf8");
  const contract = readFileSync(join(dir(), "contract.json"), "utf8");
  edit("contract.json", (s) => s.replaceAll("Run output: held:pending_ae_review", "Suppression check"));
  expect(repsPlanErrors(t.f, REF).join()).toContain(`no assertion has a pathNode after "${REPS_NODE}"`);
  writeFileSync(join(dir(), "contract.json"), contract);
  edit("plan.md", (s) => s.replace(`| ${REPS_NODE} | code |`, `| ${REPS_NODE} | tool |`));
  expect(repsPlanErrors(t.f, REF).join()).toContain("exactly one code node");
  writeFileSync(join(dir(), "plan.md"), `${plan}\nSend to ${EMAIL}.\n`);
  expect(repsPlanErrors(t.f, REF).join()).toContain(`plan.md holds the work email of the rep with owner ID ${RILEY}`);
  writeFileSync(join(dir(), "plan.md"), plan);

  const todo = (what: string) => { edit("prereqs.json", (s) => JSON.stringify({ ...JSON.parse(s), external: [{ key: "x.y", what, neededBy: "launch" }] })); return repsPlanErrors(t.f, REF).join(); };
  for (const what of ["Give the AEs' work emails", "The email address of each rep", "Reps' Slack user IDs, by CRM owner"]) expect(todo(what)).toContain("asks the person for reps' details");
  for (const what of ["Connect Slack in Clay", "The Salesforce User Id that gets leads with no owner", "Confirm the reply-to email with legal"]) expect(todo(what)).toBe("");
});

// ------------------------------------------------------------------------------------------------------- Build

const pin = (sourcePath: string) => ({ type: "string", sourceNodeId: "nd_reps", sourcePath: `$.${sourcePath}` });
function graph(over: { code?: string; hold?: boolean; extra?: object } = {}) {
  return { nodes: [
    { id: "nd_reps", name: REPS_NODE, nodeType: "code", code: over.code ?? repsCode(loadReps(t.f, "acme").reps) },
    { id: "nd_has", name: "Has a rep?", nodeType: "conditional", incomingEdges: [{ sourceNode: "nd_reps" }], inputSchema: { properties: { why: pin("rep_missing") } } },
    { id: "nd_send", name: "Tell the rep", nodeType: "tool", incomingEdges: [{ sourceNode: over.hold === false ? "nd_reps" : "nd_has" }], inputSchema: { properties: { to: pin("rep_email") } }, ...over.extra },
  ] };
}
const wrong = (g: object, startedAt = new Date().toISOString()) => repsGraphErrors(t.f, REF, g, startedAt).errors.join("\n");

test("the draft has to route by the list: the generated step, a hold behind it, and no address typed", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  expect(wrong(graph())).toBe("");
  expect(wrong({ nodes: [] })).toContain("needs exactly one code step");
  expect(wrong(graph({ code: repsCode([]).replace("REPS = {", `REPS = {\n    "x": ("x", "Mallory", "m@x.example", "", ""),`) }))).toContain("doesn't hold reps.py as Greenware wrote it");
  expect(wrong(graph({ hold: false }))).toContain('"Tell the rep" uses the rep with nothing to hold a row');
  expect(wrong(graph({ extra: { inputSchema: {} } }))).toContain("no step reads the rep");
  expect(wrong(graph({ extra: { tools: [{ to: EMAIL.toUpperCase() }] } }))).toContain("types the address of the rep with owner ID");
});

test("a list that changes while Build runs doesn't fail it; the next Build has to take the new one", async () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  const given = graph();
  const started = new Date().toISOString();
  await Bun.sleep(5);
  confirm([SAM, "Sam Idris, sam@acme.example"]);
  expect(wrong(given, started)).toBe("");
  await Bun.sleep(5);
  expect(wrong(given)).toContain("holds an earlier version");
});

test("a factory without the list, like a fresh clone, stops before Build spends anything", () => {
  expect(repsMissing(t.f, loadPlay(t.f, REF))).toBeNull();
  rmSync(join(clientDir(t.f, "acme"), "reps"), { recursive: true });
  expect(repsMissing(t.f, loadPlay(t.f, REF))).toContain("This factory has no rep list for acme");
});

// ------------------------------------------------------------------------------------------------------- a whole run, and a list that changes

test("Build puts the list in, Verify runs on it, and a play built on an earlier list keeps working and is told", async () => {
  approve(`1: Riley Novak, ${EMAIL}`);
  const built = await advance(t.f, REF, { runner: runner() });
  expect([built.stage, built.status, built.statusMessage ?? ""]).toEqual(["gate_b", "gate", expect.any(String)]);
  // The sample's rows carry no owner, so all three were held while every assertion passed. Gate B leads with that.
  expect(JSON.parse(readFileSync(join(dir(), "verification.json"), "utf8")).verdicts.map((v: { status: string }) => v.status)).toEqual(Array(4).fill("passed"));
  expect(gateReviewLines(t.f, built, "B")[0]!.text).toStartWith("Nothing was handed off in testing: none of the 3 real rows reached a step that uses the rep");
  expect(gateSummary(t.f, built, "B")).toStartWith("nothing was handed off in testing");
  const hash = snapshotOf(t.f, REF)!.repsHash;
  expect(hash).toBe(loadReps(t.f, "acme").versions.at(-1)!.hash);
  expect(repsChangedLine(t.f, built)).toBeNull();
  expect(repsPrompt(t.f, { ...built, stage: "verify" })).toContain(`\`${RILEY}\` (2 won and 0 open deals): gets their own rows`);

  expect(confirm([SAM, "Sam Idris, sam@acme.example"]).told).toEqual(["acme/p-01"]);
  expect(repsChangedLine(t.f, built)).toContain("acme's rep list changed after this play was built. It keeps working on the earlier list. To use the new one: gw reject acme/p-01 --gate B --to build");
  expect(gateReviewLines(t.f, built, "B").map((l) => l.text).join("\n")).toContain("rep list changed after this play was built");
  expect(draftDrift(t.f, REF, "human")).toEqual([]);
  const told = readEvents(t.f, REF).filter((e) => JSON.stringify(e.data).includes("rep list changed"));
  expect(told).toHaveLength(1);
  expect(JSON.stringify(told)).not.toContain("Sam");

  // Someone the draft still hands work to has left: that draft can't go live.
  confirm([RILEY, "left, Sam Idris takes over"]);
  expect(draftDrift(t.f, REF, "human").join()).toContain(`the draft still hands work to a rep who left after it was built (owner ${RILEY})`);
  expect(repsChangedLine(t.f, { ...built, status: "done" })).toContain(`It keeps running on the earlier list. It still hands work to 1 rep who left (owner ${RILEY}). To use the new one: gw idea acme "change acme/p-01`);
});

test("real rows whose owner is on the list reach the handoff, and Gate B has nothing to say about it", async () => {
  // The trigger's rows have no owner, so the step reads one from them only here: Riley, as the client's won deals have.
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}`);
  const built = await advance(t.f, REF, { runner: runner() });
  expect(built.stage).toBe("gate_b");
  expect(nothingReachedARep(t.f, REF)).toBeNull();
  expect(readEvents(t.f, REF).flatMap((e) => ((e.data as { repRows?: { tested: number; reached: number } }).repRows ? [(e.data as { repRows: { tested: number; reached: number } }).repRows] : []))).toMatchObject([{ tested: 3, reached: 3 }]);
});

test("someone the CRM says has left gets nothing, even when a person confirmed them as active", async () => {
  // Simulated Salesforce has this owner as inactive. The list is told otherwise.
  process.env.TEST_OWNER = SAM;
  confirm([SAM, "Sam Idris, sam@acme.example"]);
  approve("1: as recommended");
  const built = await advance(t.f, REF, { runner: runner() });
  expect(built.stage).toBe("gate_b");
  expect(nothingReachedARep(t.f, REF)).toContain("none of the 3 real rows reached a step that uses the rep");
});

test("a draft that uses the CRM has to ask it whether the rep is active; one that uses none says it trusts the list", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  const task = { tools: [{ actionKey: "create-object" }] };
  expect(wrong(graph({ extra: task }))).toContain('"Tell the rep" hands off without asking the CRM');
  const [reps, has, send] = graph({ extra: task }).nodes as Record<string, unknown>[];
  const look = { id: "nd_look", name: "Look the rep up", nodeType: "tool", tools: [{ actionKey: "salesforce-lookup-via-soql" }], incomingEdges: [{ sourceNode: "nd_has" }], inputSchema: { properties: { rep_id: pin("rep_id") } } };
  const judge = (code: string) => ({ id: "nd_ok", name: "Still active?", nodeType: "code", code, incomingEdges: [{ sourceNode: "nd_look" }], inputSchema: { properties: { found: { sourceNodeId: "nd_look", sourcePath: "$" } } } });
  const after = { ...send, incomingEdges: [{ sourceNode: "nd_ok" }] };
  expect(wrong({ nodes: [reps, has, look, judge('rows[0]["IsActive"] is True'), after] })).toBe("");
  // Looked up and ignored, or gone around.
  expect(wrong({ nodes: [reps, has, look, judge("return {}"), after] })).toContain("without asking the CRM");
  expect(wrong({ nodes: [reps, has, look, judge('rows[0]["IsActive"] is True'), { ...send, incomingEdges: [{ sourceNode: "nd_ok" }, { sourceNode: "nd_has" }] }] })).toContain("without asking the CRM");
  const slack = repsGraphErrors(t.f, REF, graph({ extra: { tools: [{ actionKey: "slack-send-message-to-dm" }] } }), new Date().toISOString());
  expect([slack.errors, slack.trustsList]).toEqual([[], true]);
});

// ------------------------------------------------------------------------------------------------------- where the list may go

test("a blueprint takes no rep's name, and another client's stage never sees the list", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  expect(scrubTerms(t.f, REF).people).toContain("Riley Novak");
  addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_demo" });
  const other = loadPlay(t.f, createPlay(t.f, "globex", "route new leads to the AEs", { id: "p-01" }));
  const mine = prepareStageContext(t.f, loadPlay(t.f, REF), { includeGold: false }).client;
  const theirs = prepareStageContext(t.f, other, { includeGold: false }).client;
  mkdirSync(theirs, { recursive: true });
  expect(existsSync(join(mine, "reps", "reps.py"))).toBe(true);
  expect(everything(theirs)).not.toContain(EMAIL);
});
