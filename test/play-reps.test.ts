/** A client's rep list inside one play (ORCHID-772): Plan, the question at Gate A, Build, Verify, and a list that changes later. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { addClient, clientDir, type Factory, loadClient, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { draftDrift } from "../src/core/freeze.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { decisionErrors } from "../src/core/gate-decisions.ts";
import { approvalWords, approveWith, decideGate, holdRulings, holdWords, loadApproval, ruledAtGateA, WordsRefused } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, readEvents } from "../src/core/play.ts";
import { askForReps, noteHandoffs, nothingHandedOff, nothingReachedARep, readRepAnswer, repsUnread, someHeld, repsChangedLine, repsDecision, repsGraphErrors, repsMissing, repsPlanErrors, repsPrompt, REPS_DECISION, sentAnyway } from "../src/core/play-reps.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { scrubTerms } from "../src/core/promote.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadReps, readRep, REPS_NODE, repsPart, type RepsRecord, repsCode, repOf, saveReps } from "../src/core/reps.ts";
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
  edit("plan/plan.md", ["| Code: review card | code | Audiences: pending_ae_review |", `| Code: review card | code | Account owner |\n| Account owner | code | ${REPS_NODE} |\n| ${REPS_NODE} | code | Has a rep? |\n| Has a rep? | conditional | Look the rep up, Held: no rep |\n| Look the rep up | tool | Still active? |\n| Still active? | code | Active? |\n| Active? | conditional | Live handoff?, Held: inactive |\n| Live handoff? | conditional | Handoff, Audiences: pending_ae_review |\n| Held: inactive | code | — |\n| Held: no rep | code | — |\n| Handoff | tool | Audiences: pending_ae_review |`]);
  edit("build/script.ts",
    ["const terminals:", `const pin = (path: string) => ({ type: "string", sourceNodeId: reps, sourcePath: "$." + path });
const owner = node("owner", { nodeType: "code", name: "Account owner", outputSchema: { owner_id: "string" }, inputSchema: { type: "object", properties: { domain: { type: "string", sourceNodeId: trig.workflowNodeId, sourcePath: "$.domain" } } }, code: \`def handler(context):\\n    only = \${JSON.stringify(process.env.TEST_ONLY ?? "")}\\n    return {"owner_id": \${JSON.stringify(process.env.TEST_OWNER ?? "")} if only in ("", context.get_input("domain")) else \${JSON.stringify(process.env.TEST_ELSE ?? "")}}\\n\`, incomingEdges: [{ sourceNode: ppl }] });
const reps: string = node("reps", { nodeType: "code", name: "${REPS_NODE}", code: readFileSync(".greenware/context/client/reps/reps.py", "utf8"), inputSchema: { type: "object", properties: { owner_id: { type: "string", sourceNodeId: owner, sourcePath: "$.owner_id" } } }, outputSchema: { rep_id: "string", rep_name: "string", rep_email: "string", took_over_from: "string", rep_missing: "string" }, incomingEdges: [{ sourceNode: owner }] });
const has = node("has-rep", { nodeType: "conditional", name: "Has a rep?", conditionalMode: "rules", inputSchema: { type: "object", properties: { rep_missing: pin("rep_missing") } }, rulesConditionalConfig: { rules: [{ id: "rep", name: "Rep", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["rep_missing"], operator: "Equal", value: "" }] } }] }, incomingEdges: [{ sourceNode: reps }] });
const pinOf = (node: string, path: string) => ({ type: "string", sourceNodeId: node, sourcePath: path });
const look = node("look", { nodeType: "tool", name: "Look the rep up", inputSchema: { type: "object", properties: { rep_id: pin("rep_id") } }, tools: [{ toolType: "clay_action", actionKey: "salesforce-lookup-via-soql", actionPackageId: "d0c0a70d-7c1e-40de-b214-9d8d82672770", inputMappingConfig: { soql_query: ref("SELECT Id, IsActive FROM User WHERE Id = '{{rep_id}}' LIMIT 1") } }], incomingEdges: [{ sourceNode: has, ruleId: "rep" }] });
const works = node("works", { nodeType: "code", name: "Still active?", inputSchema: { type: "object", properties: { found: pinOf(look, "$"), rep_id: pin("rep_id") } }, outputSchema: { rep_inactive: "string" }, code: 'def handler(context):\\n    rows = ((context.get_input("found") or {}).get("result") or {}).get("records") or []\\n    ok = len(rows) == 1 and rows[0].get("IsActive") is True\\n    return {"rep_inactive": "" if ok or ' + (process.env.TEST_BLIND ? "True" : "False") + ' else "held: owner " + context.get_input("rep_id") + " is not active in the CRM"}\\n', incomingEdges: [{ sourceNode: look }] });
const active = node("active", { nodeType: "conditional", name: "Active?", conditionalMode: "rules", inputSchema: { type: "object", properties: { rep_inactive: pinOf(works, "$.rep_inactive") } }, rulesConditionalConfig: { rules: [{ id: "yes", name: "Active", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["rep_inactive"], operator: "Equal", value: "" }] } }] }, incomingEdges: [{ sourceNode: works }] });
const gone = node("gone", { nodeType: "code", name: "Held: inactive", inputSchema: { type: "object", properties: { why: pinOf(works, "$.rep_inactive") } }, outputSchema: { status: "string" }, code: 'def handler(context):\\n    return {"status": context.get_input("why")}\\n', incomingEdges: [{ sourceNode: active, isDefaultRoute: true }] });
const live = node("live-handoff", { nodeType: "conditional", name: "Live handoff?", conditionalMode: "rules", inputSchema: { type: "object", properties: { run_mode: { type: "string", sourceNodeId: settings, sourcePath: "$.run_mode" } } }, rulesConditionalConfig: { rules: [{ id: "live", name: "Live run", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" }] } }] }, incomingEdges: [{ sourceNode: active, ruleId: "yes" }] });
const handoff = node("handoff", { nodeType: "tool", name: "Handoff", inputSchema: { type: "object", properties: { rep_email: pin("rep_email") } }, tools: [{ toolType: "clay_action", actionKey: "slack-send-message-to-dm", actionPackageId: "ad402586-6ea0-418c-8f42-3eae964728e9", inputMappingConfig: { recipientType: lit("email"), recipient: ref("{{rep_email}}"), summary: lit("An account to review") } }], incomingEdges: [{ sourceNode: live, ruleId: "live" }] });
const held = node("held", { nodeType: "code", name: "Held: no rep", inputSchema: { type: "object", properties: { rep: { type: "object", sourceNodeId: reps, sourcePath: "$" } } }, outputSchema: { status: "string" }, code: 'def handler(context):\\n    return {"status": context.get_input("rep")["rep_missing"]}\\n', incomingEdges: [{ sourceNode: has, isDefaultRoute: true }] });
const terminals:`],
    ['"held:pending_ae_review", { sourceNode: ppl }]', '"held:pending_ae_review", { sourceNode: live, isDefaultRoute: true }]'],
    ["...terminals,", `{ id: owner, name: "Account owner", nodeType: "code" }, { id: reps, name: "${REPS_NODE}", nodeType: "code" }, { id: has, name: "Has a rep?", nodeType: "conditional" }, { id: live, name: "Live handoff?", nodeType: "conditional" }, { id: handoff, name: "Handoff", nodeType: "tool" }, { id: held, name: "Held: no rep", nodeType: "code" }, { id: look, name: "Look the rep up", nodeType: "tool" }, { id: works, name: "Still active?", nodeType: "code" }, { id: active, name: "Active?", nodeType: "conditional" }, { id: gone, name: "Held: inactive", nodeType: "code" }, ...terminals,`],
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
afterEach(() => { t.cleanup(); delete process.env.TEST_OWNER; delete process.env.TEST_ONLY; delete process.env.TEST_ELSE; delete process.env.TEST_BLIND; });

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
  expect(prereqs().decisions[0].question).toBe(`Who is this deal owner? Write a name, a work email and "active", or "left" and who takes over. ${RILEY} (2 won)`);
  expect(decisionErrors(dir(), "workflow")).toEqual([]);
  expect(() => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana" })).toThrow("Who is this deal owner?");
});

test("answering there is enough: saved to the client, and the next play doesn't ask", async () => {
  const said: string[] = [];
  approve(`1: Riley Novak, ${EMAIL}, active`, (l) => said.push(l));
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
  approve(`1: Riley Novak, ${EMAIL}, active`);
  expect(loadApproval(t.f, REF, "A")!.comment).toBe("1: use-the-list");
  expect(ruledAtGateA(t.f, loadPlay(t.f, REF)).get("1")).toContain("use-the-list");
  const all = everything();
  expect(all).not.toContain(EMAIL);
  expect(all).not.toContain("Riley Novak");
  expect(JSON.stringify(readEvents(t.f, REF))).not.toContain("Riley");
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

/** What the popup and the board do with typed words: show them back, then approve them as they stand. */
function shown(typed: string) {
  const words = approvalWords(t.f, loadPlay(t.f, REF), "A", typed);
  if (!words || !("refused" in words)) throw new Error(`not shown back: ${JSON.stringify(words)}`);
  return words.refused;
}

test("what a rep's words are read as is shown before anything is saved, on every way in", () => {
  const typed = `1: Sam Idris moved on, ${EMAIL}`;
  const reads = `Sam Idris moved on still works there and gets the work, at ${EMAIL} (owner ${RILEY})`;
  const plain = () => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", comment: typed });
  expect(plain).toThrow(reads);
  // The printed command says all of it, so --as-is can't confirm what was never shown.
  expect(plain).toThrow(`--comment "1: Sam Idris moved on, ${EMAIL}, active"`);
  expect(() => approve(typed)).toThrow(`${reads}. Nothing was approved yet. If that is right, answer with it in full: "1: Sam Idris moved on, ${EMAIL}, active"`);
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  // The popup and the board show the same, and "as is" there is a yes to what was shown.
  const refused = shown(typed);
  expect(refused.message).toStartWith(reads);
  decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", ...approveWith(holdWords(refused), "as is") });
  expect(loadReps(t.f, "acme").reps).toMatchObject([{ name: "Sam Idris moved on", status: "active" }]);
});

test("someone described as gone is never saved as active at the gate, however it is confirmed", () => {
  for (const words of ["Sam Idris (left)", "Sam Idris has left", "inactive", "quit"]) {
    for (const asIs of [undefined, true, [`1: ${words}, ${EMAIL}`]] as const) {
      expect(() => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", comment: `1: ${words}, ${EMAIL}`, asIs: asIs as true })).toThrow(`Owner ${RILEY}: `);
    }
  }
  expect(() => approve(`1: unsure, ${EMAIL}`)).toThrow("doesn't say what you decide");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  expect(loadPlay(t.f, REF).stage).toBe("gate_a");
  // A surname that is such a word, in quotes.
  approve(`1: "Jordan Left", ${EMAIL}, active`);
  expect(loadReps(t.f, "acme").reps).toMatchObject([{ name: "Jordan Left", status: "active" }]);
});

test("an answer about an owner the question doesn't name is refused, not saved", () => {
  expect(() => approve(`1: ${SAM} = Sam Idris, sam@acme.example, active`)).toThrow(`the question isn't about owner ${SAM}. It asks about ${RILEY}`);
  expect(loadReps(t.f, "acme").reps).toEqual([]);
});

test("picking an option keeps names and addresses out of the approval too, and so does an answer that was set aside", () => {
  for (const rest of [`ask ${EMAIL} first`, "write to someone@home.example"]) expect(() => approve(`1: hold-their-accounts; ${rest}`)).toThrow("nowhere else in an approval");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  // Typed in the popup, then replaced by an option before approving.
  const first = holdWords(shown(`1: Riley Novak, ${EMAIL}`));
  const second = approvalWords(t.f, loadPlay(t.f, REF), "A", "1: use-the-list", first);
  if (!second || !("comment" in second)) throw new Error(JSON.stringify(second));
  const go = approveWith(holdRulings(second, second.before), "approve");
  expect(go.comment).toContain(EMAIL);
  decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", ...go });
  expect(loadApproval(t.f, REF, "A")!.comment).toBe("1: use-the-list\nTyped at the gate and set aside before approving: an answer about the client's reps, left out here");
  expect(everything()).not.toContain(EMAIL);
  expect(everything()).not.toContain("Riley Novak");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
});

test("a slash in an answer that was set aside leaves no second name on record", () => {
  approve(`1: use-the-list\nTyped at the gate and set aside before approving: 1: Riley Novak, ${EMAIL} / Sam Idris covers / 2: keep it small`);
  expect(loadApproval(t.f, REF, "A")!.comment).toBe("1: use-the-list\nTyped at the gate and set aside before approving: 2: keep it small / an answer about the client's reps, left out here");
  expect(everything()).not.toContain("Sam Idris");
});

test("the names Clay has are confirmed at the gate by one answer, and only the ones that were shown", () => {
  const riley = { ownerId: RILEY, won: 2, open: 0, name: "Riley Novak", email: EMAIL, from: "Clay users" };
  const sam = { ownerId: SAM, won: 1, open: 1 };
  const decision = found([riley, sam]);
  expect(decision.recommended).toBe("accept-the-matches");
  expect(JSON.stringify(decision)).not.toContain("Riley Novak");
  expect(lines()).toContain(`Clay says owner ${RILEY} is Riley Novak, ${EMAIL} (2 won and 0 open deals); nobody has confirmed it. A yes saves them as active`);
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
  const names = ["Ana", "Ben", "Cleo", "Dev", "Eli"];
  const inOrder = names.map((n) => `${n} Novak, ${n}@acme.example, active`).join(" | ");
  // Who is who by the order alone is shown back first, each with its owner ID.
  expect(() => approve(`1: ${inOrder}`)).toThrow(`${owners[1]!.ownerId} = Ben Novak, ben@acme.example, active | `);
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  approve(`1: ${names.map((n, i) => `${owners[i]!.ownerId} = ${n} Novak, ${n}@acme.example, active`).join(" | ")}`);
  expect(loadReps(t.f, "acme").reps.map((r) => r.name)).toEqual(names.map((n) => `${n} Novak`));
});

test("a list somebody edited by hand leads the gate, and never reads as nobody to ask about", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  const path = join(clientDir(t.f, "acme"), "reps", "reps.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("Riley Novak", "Mallory Reed"));
  expect(lines()[0]).toContain("reps.json was edited by hand");
});

test("a list that can't be read stops a play that hands work to reps, and no other", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  const path = join(clientDir(t.f, "acme"), "reps", "reps.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("Riley Novak", "Mallory Reed"));
  expect(repsUnread(t.f, loadPlay(t.f, REF))).toContain("Deleting it instead loses every confirmed rep");
  expect(repsMissing(t.f, loadPlay(t.f, REF))).toContain("edited by hand");
  edit("plan.md", (s) => s.replaceAll(REPS_NODE, "Pick a queue"));
  expect(repsUnread(t.f, loadPlay(t.f, REF))).toBeNull();
  expect(repsPrompt(t.f, { ...loadPlay(t.f, REF), stage: "plan" })).toContain("the list can't be read");
  expect(repsPlanErrors(t.f, REF)).toEqual([]);
});

test("Gate A says when Plan couldn't read who owns the deals, even with reps on the list, until a read works", async () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  expect(lines().join("\n")).not.toContain("couldn't read who owns");
  const collect = repsPart.collect;
  repsPart.collect = async () => ["Who owns acme's deals: Clay couldn't list the won deals"];
  try { await askForReps(t.f, loadPlay(t.f, REF)); } finally { repsPart.collect = collect; }
  expect(lines()).toContain("Greenware couldn't read who owns acme's deals while planning (Who owns acme's deals: Clay couldn't list the won deals), so an owner who isn't on the rep list wasn't asked about, and what they own would be held. Read them again: gw client reps acme --refresh");
  await askForReps(t.f, loadPlay(t.f, REF));
  expect(lines().join("\n")).not.toContain("couldn't read who owns");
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
  for (const what of ["Connect Slack in Clay", "The Salesforce User Id that gets leads with no owner", "Confirm the reply-to email with legal", "Connect the sales reps' email accounts in Clay", "Connect each AE's mailbox so emails send from them"]) expect(todo(what)).toBe("");
  // Someone else's address that only ends like a rep's.
  todo("Connect Slack in Clay");
  edit("plan.md", (s) => `${s}\nReply-to: x${EMAIL}, ${EMAIL}.uk\n`);
  expect(repsPlanErrors(t.f, REF)).toEqual([]);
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
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const built = await advance(t.f, REF, { runner: runner() });
  expect([built.stage, built.status, built.statusMessage ?? ""]).toEqual(["gate_b", "gate", expect.any(String)]);
  // The sample's rows carry no owner, so all three were held while every assertion passed. Gate B leads with that.
  expect(JSON.parse(readFileSync(join(dir(), "verification.json"), "utf8")).verdicts.map((v: { status: string }) => v.status)).toEqual(Array(4).fill("passed"));
  expect(gateReviewLines(t.f, built, "B")[0]!.text).toStartWith("Nothing was handed off in testing: none of the 3 real rows reached a step that hands a rep something");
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
  expect(repsChangedLine(t.f, { ...built, status: "done" })).toContain(`It keeps running on the earlier list. It still hands work to a rep who left after it was built (owner ${RILEY}). To use the new one: gw idea acme "change acme/p-01`);
});

test("a corrected owner, or a list that was deleted and confirmed again, sends the draft back to Build", async () => {
  process.env.TEST_OWNER = RILEY;
  confirm([SAM, "Sam Idris, sam@acme.example"]);
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const built = await advance(t.f, REF, { runner: runner() });
  expect(built.stage).toBe("gate_b");
  expect(draftDrift(t.f, REF, "human")).toEqual([]);
  const publish = () => decideGate(t.f, REF, { gate: "B", decision: "approved", by: "dana", ackNoStandards: true });

  // The owner ID was always Pat's: the draft would write to Riley.
  confirm([RILEY, "Pat Osei, pat@acme.example"]);
  expect(draftDrift(t.f, REF, "human").join()).toContain(`the draft still sends work to the earlier address of a rep corrected after it was built (owner ${RILEY}); reject to Build`);
  expect(publish).toThrow(`corrected after it was built (owner ${RILEY})`);

  // Riley left while the list was gone, so nothing on it says that the draft's reps ever were on it.
  rmSync(join(clientDir(t.f, "acme"), "reps"), { recursive: true });
  confirm([SAM, "Sam Idris, sam@acme.example"]);
  expect(draftDrift(t.f, REF, "human").join()).toContain("the draft was built with a rep list that acme has no record of");
  expect(publish).toThrow("can't tell whether it still hands work to someone who left; reject to Build");
  expect(repsChangedLine(t.f, built)).toContain("has no record of");
});

test("when only some rows were held, Gate B says how many and why", async () => {
  process.env.TEST_OWNER = RILEY;
  process.env.TEST_ONLY = "northwind.example";
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const built = await advance(t.f, REF, { runner: runner() });
  expect(built.stage).toBe("gate_b");
  expect(nothingReachedARep(t.f, REF)).toBeNull();
  const says = "Handed off in testing: 1 of 3 real rows. The others: 2: the record has no owner. The rep list is in gw client reps acme";
  expect(someHeld(t.f, REF)).toBe(says);
  expect(gateReviewLines(t.f, built, "B").map((l) => l.text)).toContain(says);
});

test("real rows whose owner is on the list reach the handoff, and Gate B has nothing to say about it", async () => {
  // The trigger's rows have no owner, so the step reads one from them only here: Riley, as the client's won deals have.
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const built = await advance(t.f, REF, { runner: runner() });
  expect(built.stage).toBe("gate_b");
  expect(nothingReachedARep(t.f, REF)).toBeNull();
  expect(readEvents(t.f, REF).flatMap((e) => ((e.data as { repRows?: { tested: number; reached: number } }).repRows ? [(e.data as { repRows: { tested: number; reached: number } }).repRows] : []))).toMatchObject([{ tested: 3, reached: 3 }]);

  // The same runs, had a step of the play's own stopped every row before the gate in front of the send.
  const snap = snapshotOf(t.f, REF)!;
  const read = (args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play: built, mode: "twin", stage: "verify" }).json;
  const runs = JSON.parse(readFileSync(join(dir(), "verification.json"), "utf8")).runs as { rowId: string; runId: string }[];
  const draft = read(["workflows", "graph", "get", snap.workflowId, "--mode", "full"]) as { nodes: { id?: string; nodeId?: string; name: string }[] };
  const rows = new Set(runs.map((r) => r.rowId));
  const completed = (but: string[]) => new Map(draft.nodes.filter((n) => !but.includes(n.name) && !/^(?:Handoff$|Held: no rep$|Write to Audiences)/.test(n.name)).map((n) => [(n.id ?? n.nodeId)!, rows]));
  const note = (but: string[]) => noteHandoffs(t.f, built, snap.snapshotId, draft, new Map(runs.map((r) => [r.rowId, r.runId])), completed(but), read);
  await note([]);
  expect(nothingReachedARep(t.f, REF)).toBeNull();
  await note(["Live handoff?"]);
  expect(nothingReachedARep(t.f, REF)?.text).toContain("(3: a later step stopped it after a rep was found)");
});

test("someone the CRM says has left gets nothing, even when a person confirmed them as active", async () => {
  // Simulated Salesforce has this owner as inactive. The list is told otherwise.
  process.env.TEST_OWNER = SAM;
  confirm([SAM, "Sam Idris, sam@acme.example"]);
  approve("1: as recommended");
  const built = await advance(t.f, REF, { runner: runner() });
  expect(built.stage).toBe("gate_b");
  expect(nothingReachedARep(t.f, REF)?.text).toContain("none of the 3 real rows reached a step that hands a rep something");
});

test("a row that should be held and still gets to a send isn't held: Verify sends the play back, and Gate B leads with it", async () => {
  // The step that reads the CRM's answer says "active" whatever it is, which only a run can show.
  Object.assign(process.env, { TEST_OWNER: RILEY, TEST_ONLY: "northwind.example", TEST_ELSE: SAM, TEST_BLIND: "1" });
  confirm([RILEY, `Riley Novak, ${EMAIL}`], [SAM, "Sam Idris, sam@acme.example"]);
  approve("1: as recommended");
  const built = await advance(t.f, REF, { runner: runner() });
  const says = '2 rows the CRM says are inactive still reach "Handoff"';
  expect([built.stage, built.status]).toEqual(["verify", "manual"]);
  expect(built.statusMessage).toContain(`without passing verify: ${says}`);
  expect(gateReviewLines(t.f, built, "B")[0]).toEqual({ text: `${says}. Published, the workflow would send for them. To fix it: gw reject acme/p-01 --gate B --to build --comment "hold rows with no active rep before the send"`, tone: "bad" });
  expect(gateSummary(t.f, built, "B")).toStartWith(says);
  expect(someHeld(t.f, REF)).toBeNull();
}, 60_000);

test("no send may be reached by someone who left, by either route of the check or by the owner on the record", async () => {
  Object.assign(process.env, { TEST_OWNER: SAM });
  confirm([RILEY, `Riley Novak, ${EMAIL}`], [SAM, "Sam Idris, sam@acme.example"]);
  approve("1: as recommended");
  const built = await advance(t.f, REF, { runner: runner() });
  expect(built.stage).toBe("gate_b");
  const snap = snapshotOf(t.f, REF)!;
  const read = (args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play: built, mode: "twin", stage: "verify" }).json;
  type Node = { id: string; name: string; incomingEdges?: object[] };
  const draft = read(["workflows", "graph", "get", snap.workflowId, "--mode", "full"]) as { nodes: Node[] };
  const id = (name: string) => { const n = draft.nodes.find((x) => x.name === name)!; return n.id ?? (n as unknown as { nodeId: string }).nodeId; };
  // The list of connections is dropped: each step names its own.
  const withNodes = (nodes: object[]) => ({ ...draft, summary: { edges: [] }, nodes });
  const problems = (g: object) => repsGraphErrors(t.f, REF, g, new Date(0).toISOString()).errors.join("\n");
  expect(problems(withNodes(draft.nodes))).toBe("");

  // Both routes of "Active?" lead to the send.
  const both = withNodes(draft.nodes.map((n) => (n.name === "Live handoff?" ? { ...n, incomingEdges: [...n.incomingEdges!, { sourceNode: id("Active?"), isDefaultRoute: true }] } : n)));
  expect(problems(both)).toContain('"Handoff" hands off without asking the CRM');

  // A message to the record's own owner: after the held step, beside the check, and behind it.
  const dm = (...incomingEdges: object[]) => ({ id: "nd_dm", name: "Tell the account owner", nodeType: "tool", incomingEdges, inputSchema: { type: "object", properties: { owner_id: { type: "string", sourceNodeId: id("Account owner"), sourcePath: "$.owner_id" } } }, tools: [{ toolType: "clay_action", actionKey: "slack-send-message-to-dm", inputMappingConfig: { recipient: { type: "reference", expression: "{{owner_id}}" } } }] });
  const refused = '"Tell the account owner" sends to the owner on the record, who may have left';
  const onHeld = withNodes([...draft.nodes, dm({ sourceNode: id("Held: no rep") }, { sourceNode: id("Held: inactive") })]);
  expect(problems(onHeld)).toContain(refused);
  expect(problems(withNodes([...draft.nodes, dm({ sourceNode: id("Has a rep?"), ruleId: "rep" })]))).toContain(refused);
  expect(problems(withNodes([...draft.nodes, dm({ sourceNode: id("Active?"), ruleId: "yes" })]))).toBe("");

  // Had such a draft run, every row that got there is named, and none counts as held.
  const runs = JSON.parse(readFileSync(join(dir(), "verification.json"), "utf8")).runs as { rowId: string; runId: string }[];
  const rows = new Set(runs.map((r) => r.rowId));
  const ran = new Map([REPS_NODE, "Look the rep up", "Held: inactive"].map((n) => [id(n), rows]));
  const count = (g: object, run: (r: string) => string, by: ReadonlyMap<string, ReadonlySet<string>>) => noteHandoffs(t.f, built, snap.snapshotId, g, new Map(runs.map((r) => [r.rowId, run(r.runId)])), by, read);
  await count(onHeld, (r) => r, new Map([...ran, ["nd_dm", rows]]));
  expect(sentAnyway(t.f, REF)).toEqual(['3 rows the CRM says are inactive still reach "Tell the account owner"']);
  expect(nothingReachedARep(t.f, REF)).toBeNull();
  await count(onHeld, (r) => r, ran);
  expect(sentAnyway(t.f, REF)).toEqual([]);

  // Clay doesn't answer: nobody can say that nothing was handed off.
  await count(draft, () => "wfr_none", ran);
  expect(nothingReachedARep(t.f, REF)?.text).toStartWith("Greenware can't tell whether anything was handed off in testing: of 3 real rows, 3: Clay didn't show");
  expect(gateSummary(t.f, built, "B")).toStartWith("not known whether anything was handed off in testing");
});

test("a takeover corrected after Build blocks publishing, whoever has the work now", async () => {
  process.env.TEST_OWNER = SAM;
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  confirm([SAM, "left, Riley Novak takes over"]);
  approve("1: as recommended");
  expect((await advance(t.f, REF, { runner: runner() })).stage).toBe("gate_b");
  expect(draftDrift(t.f, REF, "human")).toEqual([]);
  const publish = () => decideGate(t.f, REF, { gate: "B", decision: "approved", by: "dana", ackNoStandards: true });
  const says = `still gives owner ${SAM}'s work to owner ${RILEY}, which was corrected after it was built`;
  confirm(["005SIM000000009AAA", "Pat Osei, pat@acme.example"]);
  expect(draftDrift(t.f, REF, "human")).toEqual([]);
  for (const now of ["left, Pat Osei takes over", "Sam Idris, sam@acme.example", "left, nobody takes over"]) {
    confirm([SAM, now]);
    expect(draftDrift(t.f, REF, "human").join()).toContain(says);
    expect(publish).toThrow(says);
  }
});

test("a draft that uses the CRM has to ask it whether the rep is active; one that uses none says it trusts the list", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  const task = { tools: [{ actionKey: "create-object" }] };
  expect(wrong(graph({ extra: task }))).toContain('"Tell the rep" hands off without asking the CRM');
  const [reps, has, send] = graph({ extra: task }).nodes as Record<string, unknown>[];
  const look = { id: "nd_look", name: "Look the rep up", nodeType: "tool", tools: [{ actionKey: "salesforce-lookup-via-soql" }], incomingEdges: [{ sourceNode: "nd_has" }], inputSchema: { properties: { rep_id: pin("rep_id") } } };
  const judge = (code: string) => ({ id: "nd_ok", name: "Still active?", nodeType: "code", code, incomingEdges: [{ sourceNode: "nd_look" }], inputSchema: { properties: { found: { sourceNodeId: "nd_look", sourcePath: "$" } } } });
  // A code step that only works it out holds nothing back: a conditional has to read what it says.
  const active = { id: "nd_active", name: "Active?", nodeType: "conditional", conditionalMode: "rules", incomingEdges: [{ sourceNode: "nd_ok" }], inputSchema: { properties: { ok: { sourceNodeId: "nd_ok", sourcePath: "$.is_active" } } }, rulesConditionalConfig: { rules: [{ id: "yes", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["ok"], operator: "True" }] } }] } };
  const after = { ...send, incomingEdges: [{ sourceNode: "nd_active", ruleId: "yes" }] };
  expect(wrong({ nodes: [reps, has, look, judge('rows[0]["IsActive"] is True'), active, after] })).toBe("");
  expect(wrong({ nodes: [reps, has, look, judge('rows[0]["IsActive"] is True'), { ...send, incomingEdges: [{ sourceNode: "nd_ok" }] }] })).toContain("A code step alone holds nothing back");
  // On the route of those who left.
  expect(wrong({ nodes: [reps, has, look, judge('rows[0]["IsActive"] is True'), active, { ...send, incomingEdges: [{ sourceNode: "nd_active", isDefaultRoute: true }] }] })).toContain("without asking the CRM");
  // Looked up and ignored, or gone around.
  expect(wrong({ nodes: [reps, has, look, judge("return {}"), active, after] })).toContain("without asking the CRM");
  expect(wrong({ nodes: [reps, has, look, judge('rows[0]["IsActive"] is True'), active, { ...send, incomingEdges: [{ sourceNode: "nd_active", ruleId: "yes" }, { sourceNode: "nd_has" }] }] })).toContain("without asking the CRM");
  // A conditional in code routes by itself: one of its routes, not every one, may lead to the send.
  const coded = { id: "nd_active", name: "Rep active?", nodeType: "conditional", conditionalMode: "code", code: 'if found["IsActive"] is True:\n    context.transition_to("Tell the rep", "active")', incomingEdges: [{ sourceNode: "nd_look" }], inputSchema: { properties: { found: { sourceNodeId: "nd_look", sourcePath: "$" } } } };
  const held = { id: "nd_held", name: "Held", nodeType: "code", code: "", incomingEdges: [{ sourceNode: "nd_active", isDefaultRoute: true }] };
  expect(wrong({ nodes: [reps, has, look, coded, held, { ...send, incomingEdges: [{ sourceNode: "nd_active", ruleId: "active" }] }] })).toBe("");
  expect(wrong({ nodes: [reps, has, look, coded, held, { ...send, incomingEdges: [{ sourceNode: "nd_active", ruleId: "active" }, { sourceNode: "nd_held" }] }] })).toContain("without asking the CRM");
  const slack = repsGraphErrors(t.f, REF, graph({ extra: { tools: [{ actionKey: "slack-send-message-to-dm" }] } }), new Date().toISOString());
  expect([slack.errors, slack.trustsList]).toEqual([[], true]);
});

test("the CRM is asked however many steps carry the rep to the send, and a step on the held side needs no asking", () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  const [reps, , send] = graph({ extra: { tools: [{ actionKey: "create-object" }] } }).nodes as Record<string, unknown>[];
  const has = { id: "nd_has", name: "Has a rep?", nodeType: "conditional", conditionalMode: "rules", incomingEdges: [{ sourceNode: "nd_reps" }], inputSchema: { properties: { why: pin("rep_missing") } }, rulesConditionalConfig: { rules: [{ id: "rep", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["why"], operator: "Equal", value: "" }] } }] } };
  const step = (id: string, nodeType: string, from: string, over: object = {}) => ({ id, name: id, nodeType, incomingEdges: [{ sourceNode: from }], ...over });
  const from = (id: string, path: string) => ({ inputSchema: { properties: { to: { sourceNodeId: id, sourcePath: path } } } });
  const crm = { tools: [{ actionKey: "create-object" }] };
  const compose = { ...step("nd_msg", "code", "nd_has", { code: 'def handler(c):\\n    return {"to": c.get_input("to")}', inputSchema: { properties: { to: pin("rep_id") } } }), incomingEdges: [{ sourceNode: "nd_has", ruleId: "rep" }] };
  const asks = (...nodes: object[]) => wrong({ nodes: [reps, has, compose, ...nodes] });
  // Read from the step between, through a second one, with no pin to tell by, by an agent, and by a called workflow.
  expect(asks(step("nd_task", "tool", "nd_msg", { ...crm, ...from("nd_msg", "$.to") }))).toContain('"nd_task" hands off without asking the CRM');
  expect(asks(step("nd_merge", "merge", "nd_msg"), step("nd_task", "tool", "nd_merge", { ...crm, ...from("nd_merge", "$.to") }))).toContain('"nd_task" hands off without asking the CRM');
  expect(asks(step("nd_task", "tool", "nd_msg", { tools: [{ actionKey: "create-object", inputMappingConfig: { OwnerId: { type: "reference", expression: "{{to}}" } } }] }))).toContain('"nd_task" hands off');
  expect(asks(step("nd_agent", "agent", "nd_msg", crm))).toContain('"nd_agent" hands off');
  expect(asks(step("nd_sub", "subworkflow", "nd_msg"), step("nd_look", "tool", "nd_sub", crm))).toContain('"nd_sub" hands off');

  // Asked first: the code between changes nothing, and what a held row's own route sends needs no rep.
  const look = { ...step("nd_look", "tool", "nd_has", { tools: [{ actionKey: "salesforce-lookup-via-soql" }], inputSchema: { properties: { rep_id: pin("rep_id") } } }), incomingEdges: [{ sourceNode: "nd_has", ruleId: "rep" }] };
  const judge = step("nd_ok", "conditional", "nd_look", { inputSchema: { properties: { found: { sourceNodeId: "nd_look", sourcePath: "$.IsActive" } } }, conditionalMode: "rules", rulesConditionalConfig: { rules: [{ id: "yes", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["found"], operator: "True" }] } }] } });
  const heldNote = { ...step("nd_held", "code", "nd_has", { code: "", inputSchema: { properties: { rep: { sourceNodeId: "nd_reps", sourcePath: "$" } } } }), incomingEdges: [{ sourceNode: "nd_has", isDefaultRoute: true }] };
  const tellTeam = step("nd_team", "tool", "nd_held", { tools: [{ actionKey: "send-message-to-channel" }], ...from("nd_held", "$.why") });
  const good = [reps, has, look, judge, { ...compose, incomingEdges: [{ sourceNode: "nd_ok", ruleId: "yes" }] }, { ...send, incomingEdges: [{ sourceNode: "nd_msg" }] }, heldNote, tellTeam];
  expect(wrong({ nodes: good })).toBe("");
  // Nor does a note to the team that the lookup didn't find them. The same note on every route is the handoff.
  const note = (...incomingEdges: object[]) => ({ ...step("nd_note", "tool", "nd_ok", { tools: [{ actionKey: "send-message-to-channel", inputMappingConfig: { channel: { type: "literal", value: "C0OPS" }, text: { type: "reference", expression: "No active user {{rep_id}}" } } }], inputSchema: { properties: { rep_id: pin("rep_id") } } }), incomingEdges });
  expect(wrong({ nodes: [...good, note({ sourceNode: "nd_ok", isDefaultRoute: true })] })).toBe("");
  expect(wrong({ nodes: [...good, note({ sourceNode: "nd_ok", isDefaultRoute: true }, { sourceNode: "nd_ok", ruleId: "yes" })] })).toContain('"nd_note" hands off without asking the CRM');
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
