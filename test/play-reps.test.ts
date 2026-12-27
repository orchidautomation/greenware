/** A client's rep list inside one play (ORCHID-772): Plan, the question at Gate A, Build, Verify, and a list that changes later. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { clientReps, renderReps } from "../src/cli/client-reps.ts";
import { addClient, clientDir, type Factory, loadClient, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { draftDrift } from "../src/core/freeze.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { askLines, gateAList } from "../src/core/gate-asks.ts";
import { decisionErrors } from "../src/core/gate-decisions.ts";
import { approvalWords, approveWith, decideGate, holdRulings, holdWords, loadApproval, ruledAtGateA, WordsRefused } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { askForReps, nothingHandedOff, readRepAnswer, repsUnread, repsChangedLine, repsDecision, repsGraphErrors, repsMissing, repsPlanErrors, repsPrompt, REPS_DECISION, noteHandoffs, whoGotRows } from "../src/core/play-reps.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { scrubTerms } from "../src/core/promote.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { FIND_NODE, loadReps, readRep, repsPart, type RepsRecord, repOf, saveReps, WHO_NODE, whoCode } from "../src/core/reps.ts";
import { gateReviewLines, gateSummary } from "../src/core/review.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { handoffPlay } from "./handoff-play.ts";
import { approveShown, cutShort, decideShown, tempFactory, type TempFactory } from "./helpers.ts";

setDefaultTimeout(110_000);
const REF = { client: "acme", id: "p-01" };
const RILEY = "005SIM000000001AAA";
const SAM = "005SIM000000002AAA";
const PAT = "005SIM000000003AAA";
const EMAIL = "riley.novak@acme.example";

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
  fixture = handoffPlay();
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
afterEach(() => { t.cleanup(); delete process.env.TEST_OWNER; delete process.env.TEST_OWNERS; });

const dir = () => playDir(t.f, REF);
const prereqs = () => JSON.parse(readFileSync(join(dir(), "prereqs.json"), "utf8"));
const edit = (file: string, fn: (text: string) => string) => writeFileSync(join(dir(), file), fn(readFileSync(join(dir(), file), "utf8")));
const approve = (comment: string, report?: (l: string) => void) => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", comment, asIs: true, report });
/** As someone who read the gate's list, that nobody has a rep included. */
const approveRead = (comment: string) => approveShown(t.f, REF, { by: "dana", comment, asIs: true });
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

test("the approval that names the reps isn't told first that nobody has one; one that leaves them as they are is shown it once", () => {
  const lead = "nothing will be handed off: no deal owner of acme has a confirmed rep";
  expect(() => approve("1: as recommended")).toThrow(lead);
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  approve(`1: Riley Novak, ${EMAIL}, active`);
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved" });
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

test("an approval refused for a consent it lacks prints a command that keeps what was said about the rep", () => {
  edit("prereqs.json", (s) => JSON.stringify({ ...JSON.parse(s), external: [{ key: "crm.attio", what: "Connect Attio in Clay", neededBy: "build", reason: "connection_missing", connection: "Attio" }] }));
  let said = "";
  try {
    approve(`1: Riley Novak, ${EMAIL}, active`);
  } catch (e) {
    said = (e as Error).message;
  }
  // Nothing was saved, so "use-the-list" alone would approve a list without them.
  expect(said).toContain(`--comment "1: Riley Novak, ${EMAIL}, active" --ack-todo crm.attio`);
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
  approveRead("1: as recommended");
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
function found(owners: { ownerId: string; won: number; open: number; name?: string; email?: string; from?: string; active?: true; says?: { name?: string; email?: string; won: number; open: number }[] }[]): Record<string, unknown> {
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
  approveShown(t.f, REF, { by: "dana", ...go });
  expect(loadApproval(t.f, REF, "A")!.comment).toBe("1: use-the-list\nTyped at the gate and set aside before approving: an answer about the client's reps, left out here");
  expect(everything()).not.toContain(EMAIL);
  expect(everything()).not.toContain("Riley Novak");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
});

test("a slash in an answer that was set aside leaves no second name on record", () => {
  approveRead(`1: use-the-list\nTyped at the gate and set aside before approving: 1: Riley Novak, ${EMAIL} / Sam Idris covers / 2: keep it small`);
  expect(loadApproval(t.f, REF, "A")!.comment).toBe("1: use-the-list\nTyped at the gate and set aside before approving: 2: keep it small / an answer about the client's reps, left out here");
  expect(everything()).not.toContain("Sam Idris");
});

test("the names Clay has are confirmed at the gate by one answer, and only the ones that were shown", () => {
  const riley = { ownerId: RILEY, won: 2, open: 0, name: "Riley Novak", email: EMAIL, from: "Clay users" };
  const sam = { ownerId: SAM, won: 1, open: 1 };
  const decision = found([riley, sam]);
  expect(decision.recommended).toBe("accept-the-matches");
  expect(JSON.stringify(decision)).not.toContain("Riley Novak");
  expect(lines()).toContain(`Clay says owner ${RILEY} is Riley Novak, ${EMAIL}, not known whether they still work there (2 won and 0 open deals); nobody has confirmed it. A yes saves them as active`);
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
  edit("plan.md", (s) => s.replaceAll(WHO_NODE, "Pick a queue").replaceAll("| rep |", "| the prospect |"));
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
  expect(lines()[0]).toBe("Without this, nothing will be handed off: Pick the review channel (slack.channel). Until then: Every handoff holds");
  // Said once, in the review and in the list --json has.
  expect(lines().filter((l) => l.startsWith("Without this"))).toHaveLength(1);
  expect(lines().join("\n")).not.toContain("Nothing gets through this play");
  expect(gateAList(t.f, loadPlay(t.f, REF)).waits).toEqual(nothingHandedOff(t.f, loadPlay(t.f, REF)));
  expect(askLines(gateAList(t.f, loadPlay(t.f, REF)))[0]!.text).toBe(lines()[0]!);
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
  expect(repsPlanErrors(t.f, REF).join()).toContain(`no assertion has a pathNode after "${WHO_NODE}"`);
  writeFileSync(join(dir(), "contract.json"), contract);
  edit("plan.md", (s) => s.replace(`| ${WHO_NODE} | code |`, `| ${WHO_NODE} | tool |`));
  expect(repsPlanErrors(t.f, REF).join()).toContain(`is a code node named "${WHO_NODE}"`);
  // Nobody named as a rep's, a step with nobody named at all, and a send that says it sends nothing.
  writeFileSync(join(dir(), "plan.md"), plan.replace("| rep |", "| the prospect |"));
  expect(repsPlanErrors(t.f, REF).join()).toContain(`no step after "${WHO_NODE}" is marked \`rep\` under "Who gets it"`);
  writeFileSync(join(dir(), "plan.md"), plan.replace("| rep |", "| |"));
  expect(repsPlanErrors(t.f, REF).join()).toContain("| Handoff | tool | Audiences: pending_ae_review | <who gets it> |");
  writeFileSync(join(dir(), "plan.md"), plan.replace("a Clay user", "nobody"));
  expect(repsPlanErrors(t.f, REF).join()).toContain('"Rep task: seed AE" is a rep task, which always reaches somebody. Say who');
  writeFileSync(join(dir(), "plan.md"), plan.replace("a Clay user", "rep"));
  expect(repsPlanErrors(t.f, REF).join()).toContain("is a Clay rep task, which goes to a Clay user");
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

test("a list that changes while Build runs doesn't fail it; the next Build has to take the new one", async () => {
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  const given = { nodes: [
    { id: "nd_who", name: WHO_NODE, nodeType: "code", code: whoCode(loadReps(t.f, "acme").reps, false) },
    { id: "nd_send", name: "Tell the rep", nodeType: "tool", incomingEdges: [{ sourceNode: "nd_who" }], inputSchema: { properties: { to: { type: "string", sourceNodeId: "nd_who", sourcePath: "$.send_to_email" } } }, tools: [{ toolType: "clay_action", actionKey: "slack-send-message-to-dm", inputMappingConfig: { recipient: { type: "reference", expression: "{{to}}" } } }] },
  ] };
  const wrong = (startedAt = new Date().toISOString()) => repsGraphErrors(t.f, REF, given, startedAt).errors.join("\n");
  const started = new Date().toISOString();
  expect(wrong()).toBe("");
  await Bun.sleep(5);
  confirm([SAM, "Sam Idris, sam@acme.example"]);
  expect(wrong(started)).toBe("");
  await Bun.sleep(5);
  expect(wrong()).toContain("holds an earlier version");
});

test("a factory without the list, like a fresh clone, stops before Build spends anything", () => {
  expect(repsMissing(t.f, loadPlay(t.f, REF))).toBeNull();
  rmSync(join(clientDir(t.f, "acme"), "reps"), { recursive: true });
  expect(repsMissing(t.f, loadPlay(t.f, REF))).toContain("This factory has no rep list for acme");
});

// ------------------------------------------------------------------------------------------------------- a whole run, and a list that changes

const publish = () => decideGate(t.f, REF, { gate: "B", decision: "approved", by: "dana", ackNoStandards: true });
/** Build and Verify, which have to pass the first time. */
async function toGateB() {
  const built = await advance(t.f, REF, { runner: runner() });
  expect([built.stage, built.status, built.statusMessage ?? ""]).toEqual(["gate_b", "gate", expect.any(String)]);
  expect(built.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["success"]);
  return built;
}
const gateB = (play: ReturnType<typeof loadPlay>) => gateReviewLines(t.f, play, "B").map((l) => l.text);

test("Build passes the first time, every row with an active rep goes to them, and a list that changes later is told", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const built = await toGateB();
  expect(gateB(built)).toContain(`Who gets the 3 real rows tested: 3 to Riley Novak (owner ${RILEY})`);
  expect(gateSummary(t.f, built, "B")).not.toContain("handed off");
  // The event log has owner IDs only.
  expect(JSON.stringify(readEvents(t.f, REF))).not.toContain("Riley");
  const hash = snapshotOf(t.f, REF)!.repsHash;
  expect(hash).toBe(loadReps(t.f, "acme").versions.at(-1)!.hash);
  expect(repsChangedLine(t.f, built)).toBeNull();
  expect(repsPrompt(t.f, { ...built, stage: "verify" })).toContain(`\`${RILEY}\` (2 won and 0 open deals): gets their own rows`);

  expect(confirm([SAM, "Sam Idris, sam@acme.example"]).after).toEqual([`acme/p-01 is built and not published. It holds the earlier list until it's built again. On the new list, what owner ${SAM} has goes to Sam Idris instead of being held: gw reject acme/p-01 --gate B --to build --comment "use the current rep list"`]);
  expect(repsChangedLine(t.f, built)).toContain("acme's rep list changed after this play was built. It still holds the earlier list. To use the new one: gw reject acme/p-01 --gate B --to build");
  expect(gateB(built).join("\n")).toContain("rep list changed after this play was built");
  expect(draftDrift(t.f, REF, "human")).toEqual([]);
  const told = readEvents(t.f, REF).filter((e) => JSON.stringify(e.data).includes("rep list changed"));
  expect(told).toHaveLength(1);
  expect(JSON.stringify(told)).not.toContain("Sam");

  // Someone the draft still hands work to has left: that draft can't go live.
  confirm([RILEY, "left, Sam Idris takes over"]);
  expect(draftDrift(t.f, REF, "human").join()).toContain(`the draft still hands work to a rep who left after it was built (owner ${RILEY})`);
  expect(repsChangedLine(t.f, { ...built, status: "done" })).toContain(`It keeps running on the earlier list. It still hands work to a rep who left after it was built (owner ${RILEY}). To use the new one: gw idea acme "change acme/p-01`);
});

test("an owner changed after Gate A: the command names the running play, its log says what it gets, and Gate B says who replaced whom", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  // Said at this play's own gate, so it isn't told; and nothing has changed since.
  expect(readEvents(t.f, REF).filter((e) => JSON.stringify(e.data).includes("rep list changed"))).toEqual([]);
  const saved = confirm([RILEY, "Pat Osei, pat@acme.example"]);
  expect(saved.plays).toEqual([{ play: "acme/p-01", state: "waiting", sendsToEarlier: false, says: "acme/p-01 will be built with the new one", command: null }]);
  expect(saved.after).toEqual(["acme/p-01 will be built with the new one"]);
  const notes = () => readEvents(t.f, REF).map((e) => (e.data as { message?: unknown }).message).filter((x) => String(x).includes("rep list changed"));
  expect(notes()).toEqual(["The client's rep list changed. This play will be built with the new one"]);

  const built = await toGateB();
  const since = `The rep list changed since you approved the plan: what owner ${RILEY} has goes to Pat Osei instead of Riley Novak.`;
  expect(gateB(built)).toContain(`${since} This play was built with the new list`);
  expect(JSON.stringify(readEvents(t.f, REF))).not.toContain("Pat Osei");
  // The same list again as at Gate A is no change to say, though the draft holds the other one.
  const back = confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  expect(back.plays).toMatchObject([{ state: "built", sendsToEarlier: true, command: 'gw reject acme/p-01 --gate B --to build --comment "use the current rep list"' }]);
  expect(repsChangedLine(t.f, built)).toStartWith("acme's rep list changed after this play was built.");
  confirm([RILEY, "left, nobody takes over"]);
  expect(repsChangedLine(t.f, built)).toStartWith(`The rep list changed since you approved the plan: what owner ${RILEY} has is held instead of going to Riley Novak. acme's rep list changed after this play was built.`);
  rmSync(join(clientDir(t.f, "acme"), "reps"), { recursive: true });
  confirm([RILEY, "Pat Osei, pat@acme.example"]);
  expect(repsChangedLine(t.f, built)).toBe("The rep list was replaced since you approved the plan, and the one you approved isn't on record, so Greenware can't say who changed. This play was built with the new list");
});

test("a published workflow still sends to the earlier rep, and saving the change says so with the command, on the sheet too", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const built = await toGateB();
  savePlay(t.f, { ...loadPlay(t.f, REF), stage: "document", status: "done" });
  expect(built.stage).toBe("gate_b");
  const { after, plays } = repsPart.accept(t.f, "acme", { [RILEY]: "Pat Osei, pat@acme.example, active" }, "dana");
  const says = `acme/p-01 is published, and still sends to the earlier rep until it's updated. On the new list, what owner ${RILEY} has goes to Pat Osei instead of Riley Novak`;
  const command = 'gw idea acme "change acme/p-01: use the current rep list"';
  expect(plays).toEqual([{ play: "acme/p-01", state: "published", sendsToEarlier: true, says, command }]);
  expect(after).toEqual([`${says}: ${command}`]);
  expect(JSON.stringify(readEvents(t.f, REF).at(-1))).toContain("The client's rep list changed after this workflow was published. It keeps running on the earlier list until it is updated");
  const flag = async (words: string) => clientReps(t.f, "acme", { refresh: false, accept: false, rep: [`${RILEY} = ${words}`], by: "dana" });
  expect(renderReps("acme", await flag("left, nobody takes over"))).toContain(`Plays that hand work to these reps:\n- acme/p-01 is published, and still sends to the earlier rep until it's updated. On the new list, what owner ${RILEY} has is held instead of going to Riley Novak`);
  // Nobody new gets anything, and nobody loses anything: the workflow only lacks the new one.
  await flag(`Riley Novak, ${EMAIL}, active`);
  expect(confirm([SAM, "Sam Idris, sam@acme.example"]).plays).toMatchObject([{ state: "published", sendsToEarlier: false, says: expect.stringContaining("holds the earlier list until it's updated") }]);
  savePlay(t.f, { ...loadPlay(t.f, REF), stage: "build", status: "running" });
  expect(confirm([SAM, "left"]).plays).toMatchObject([{ state: "building", command: null }]);
});

test("Gate A shows each person Clay names for one owner, and approving as recommended picks none", () => {
  const says = [{ name: "Riley Novak", email: EMAIL, won: 9, open: 0 }, { name: "Pat Osei", email: "pat@acme.example", won: 0, open: 1 }];
  const decision = found([{ ownerId: RILEY, won: 9, open: 1, says }]);
  expect(decision.recommended).toBe("hold-their-accounts");
  expect(JSON.stringify(decision)).not.toContain("Riley Novak");
  expect(lines()).toContain(`Clay names 2 people for owner ${RILEY}: Riley Novak, ${EMAIL} (9 won deals); Pat Osei, pat@acme.example (1 open deal). What they own is held until you say who it is`);
  approveRead("1: as recommended");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
});

test("Gate B says how many rows go to whom, and why the others are held", async () => {
  // One row goes to who took over, one to nobody because the CRM has them as inactive, and one has no owner.
  process.env.TEST_OWNERS = JSON.stringify({ "northwind.example": PAT, "globex.example": SAM });
  confirm([RILEY, `Riley Novak, ${EMAIL}`], [SAM, "Sam Idris, sam@acme.example"]);
  confirm([PAT, "left, Riley Novak takes over"]);
  approve("1: as recommended");
  const built = await toGateB();
  expect(gateB(built)).toContain(`Who gets the 3 real rows tested: 1 to Riley Novak (owner ${RILEY}). The others: 1: the record has no owner; 1: the CRM says the rep isn't active. The rep list is in gw client reps acme`);
});

test("when nobody gets anything, Gate B leads with it; and it never claims what Clay didn't show", async () => {
  // Simulated Salesforce has this owner as inactive. The list was told otherwise.
  process.env.TEST_OWNER = SAM;
  confirm([SAM, "Sam Idris, sam@acme.example"]);
  approveRead("1: as recommended");
  const built = await toGateB();
  const none = `Nobody gets any of the 3 real rows tested (3: the CRM says the rep isn't active), so no check shows that a rep gets anything. To test rows whose owner is on the rep list: gw reject acme/p-01 --gate B --to verify --comment "run rows whose owner is on the rep list"`;
  expect(gateReviewLines(t.f, built, "B")[0]).toEqual({ text: none, tone: "bad" });
  expect(gateSummary(t.f, built, "B")).toStartWith("nothing would be handed off");

  const snap = snapshotOf(t.f, REF)!;
  const draft = clayx(["workflows", "graph", "get", snap.workflowId, "--mode", "full"], { factory: t.f, client: loadClient(t.f, "acme"), play: built, mode: "twin", stage: "verify" }).json as { nodes: { id: string; name: string }[] };
  const rows = new Map([["r1", "wfr_none"], ["r2", "wfr_none"]]);
  const at = draft.nodes.find((n) => n.name === WHO_NODE)!.id;
  await noteHandoffs(t.f, built, snap.snapshotId, draft, rows, new Map([[at, new Set(["r1"])]]));
  expect(whoGotRows(t.f, REF)).toMatchObject({ tone: "bad", short: "not known who gets the tested rows", text: expect.stringContaining("Greenware can't tell who gets the 2 real rows tested (1: it stopped before that was decided; 1: Clay didn't show what the step decided)") });
});

test("a rep, a takeover or only a name corrected after Build blocks publishing, and so does a list nobody can vouch for", async () => {
  process.env.TEST_OWNER = SAM;
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  confirm([SAM, "left, Riley Novak takes over"]);
  approve("1: as recommended");
  const built = await toGateB();
  expect(draftDrift(t.f, REF, "human")).toEqual([]);
  const blocks = (says: string) => {
    expect(draftDrift(t.f, REF, "human").join()).toContain(says);
    expect(publish).toThrow(says);
  };
  // Someone the draft doesn't hold changes nothing.
  confirm(["005SIM000000009AAA", "Pat Osei, pat@acme.example"]);
  expect(draftDrift(t.f, REF, "human")).toEqual([]);
  // The name is in the message, and the address is where it goes.
  for (const now of [`Riley Novak-Reyes, ${EMAIL}`, "Riley Novak, riley.other@acme.example"]) {
    confirm([RILEY, now]);
    blocks(`owner ${RILEY}'s work under an earlier name or address`);
  }
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  expect(draftDrift(t.f, REF, "human")).toEqual([]);
  for (const now of ["left, Pat Osei takes over", "Sam Idris, sam@acme.example", "left, nobody takes over"]) {
    confirm([SAM, now]);
    blocks(`still sends owner ${SAM}'s work to owner ${RILEY}, which was corrected after it was built`);
  }

  // Riley left while the list was gone, so nothing on it says that the draft's reps ever were on it.
  rmSync(join(clientDir(t.f, "acme"), "reps"), { recursive: true });
  confirm([SAM, "Sam Idris, sam@acme.example"]);
  blocks("the draft was built with a rep list that acme has no record of");
  expect(publish).toThrow("can't tell whether it still hands work to someone who left; reject to Build");
  expect(repsChangedLine(t.f, built)).toContain("has no record of");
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
  expect(existsSync(join(mine, "reps", "who.py"))).toBe(true);
  expect(everything(theirs)).not.toContain(EMAIL);
});

test("an approval that named the reps and that gw was killed in is finished: they are on the list, and it says only that", async () => {
  const { play, given, resumed } = await cutShort(t.f, REF, () => approve(`1: Riley Novak, ${EMAIL}, active`));
  expect(given.comment).toBe("1: use-the-list");
  expect(resumed).toEqual(given);
  expect(play).toMatchObject({ stage: "build", status: "ready" });
  expect(repOf(loadReps(t.f, "acme").reps, RILEY)).toMatchObject({ name: "Riley Novak", email: EMAIL });
  expect(everything()).not.toContain(EMAIL);
});

test("a rep list that changed since the approval sends it back to the gate", async () => {
  const before = loadPlay(t.f, REF);
  approve(`1: Riley Novak, ${EMAIL}, active`);
  savePlay(t.f, before);
  saveReps(t.f, "acme", [readRep(RILEY, "Pat Osei, pat@acme.example, active")], "dana");
  const play = await advance(t.f, REF, { maxSteps: 0 });
  expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(play.statusMessage).toContain("the client's rep list");
});
