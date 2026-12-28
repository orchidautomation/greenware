/** A client's rep list inside one play (ORCHID-772): Plan, the question at Gate A, Build, Verify, and a list that changes later. */
import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { clientReps, renderReps } from "../src/cli/client-reps.ts";
import { addClient, clientDir, type Factory, FACTORY_GITIGNORE, loadClient, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { writeBuiltGraph } from "../src/core/built-graph.ts";
import { draftDrift } from "../src/core/freeze.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { askLines, gateAList } from "../src/core/gate-asks.ts";
import { decisionErrors } from "../src/core/gate-decisions.ts";
import { approvalWords, approveWith, gateReview, holdRulings, gateArtifacts, holdWords, loadApproval, reopenGate, reviewGate, ruledAtGateA, WordsRefused } from "../src/core/gates.ts";
import { appendEvent, createPlay, loadPlay, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { askForReps, nothingHandedOff, keepGraphOut, readRepAnswer, repsUnread, repsChangedLine, repsDecision, repsGraphErrors, keepRepsOut, keptRepsLine, repsMissing, repsPlanErrors, repsPrompt, REPS_DECISION, noteHandoffs, takeOffNeeded, whoGotRows } from "../src/core/play-reps.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { scrubTerms } from "../src/core/promote.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { FIND_NODE, loadReps, readRep, repsPart, type RepsRecord, repOf, saveReps, WHO_NODE, whoCode } from "../src/core/reps.ts";
import { beforeRun, keptOutOfGit } from "../src/core/kept-out.ts";
import { neededFiles } from "../src/core/needed-files.ts";
import { namedPlays } from "../src/core/live-workflows.ts";
import { recordPersonTodoDone } from "../src/core/setup.ts";
import { draftFacts } from "../src/core/draft-reach.ts";
import { draftSends, sendReplan } from "../src/core/send-to.ts";
import { nextStep } from "../src/core/next.ts";
import { testableCommand } from "../src/core/made-events.ts";
import { readOnlyCommand } from "../src/core/read-only-functions.ts";
import { quotedName } from "../src/core/fields.ts";
import { confirmedOpening } from "../src/core/confirmed.ts";
import { gateBlock, gateReviewLines, inShort } from "../src/core/gate-block.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { handoffPlay } from "./handoff-play.ts";
import { approveShown, cutShort, decideRead as decideGate, decideShown, tempFactory, type TempFactory } from "./helpers.ts";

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
/** A factory's .gitignore from before gw left the `build/` and `evidence/` folders out: there, a file that names a rep gets its own line. */
const olderIgnores = () => writeFileSync(join(t.f.root, ".gitignore"), "clients/*/reps/\nclients/*/gold/\n.greenware/\n");
const prereqs = () => JSON.parse(readFileSync(join(dir(), "prereqs.json"), "utf8"));
const edit = (file: string, fn: (text: string) => string) => writeFileSync(join(dir(), file), fn(readFileSync(join(dir(), file), "utf8")));
const approve = (comment: string, report?: (l: string) => void) => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", comment, asIs: true, report });
/** As someone who read the gate's list, that nobody has a rep included. */
const approveRead = (comment: string) => approveShown(t.f, REF, { by: "dana", comment, asIs: true });
/** Gate A's lines, from the first a person reads: under the play, the workspace and "read this first". */
const lines = () => {
  const [, , top, ...rest] = gateReviewLines(t.f, loadPlay(t.f, REF), "A").map((l) => l.text.trim());
  return top === "READ THIS FIRST" ? rest : [top!, ...rest];
};
const confirm = (...entries: [string, string][]) => saveReps(t.f, "acme", entries.map(([id, words]) => readRep(id, words)), "dana");
/** Everything the play folder and the event log hold, but the stage's own private copy of the client folder. */
const everything = (at = dir()): string => readdirSync(at, { withFileTypes: true }).filter((x) => x.name !== ".greenware").map((x) => (x.isDirectory() ? everything(join(at, x.name)) : readFileSync(join(at, x.name), "utf8"))).join("\n");

// ------------------------------------------------------------------------------------------------------- Gate A

test("Gate A leads with it, and asks once about the owner nobody has identified", () => {
  expect(lines()[0]).toBe("Without this, nothing will be handed off: no deal owner of acme has a confirmed rep. Answer question 1, or fill in the list: gw client reps acme. To approve a play that hands nothing to anyone, answer \"1: hold-their-accounts\"");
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

test("an approval refused for a consent it lacks prints a command with the rep in it, and a blank for the address", () => {
  edit("prereqs.json", (s) => JSON.stringify({ ...JSON.parse(s), external: [{ key: "crm.attio", what: "Connect Attio in Clay", neededBy: "build", reason: "connection_missing", connection: "Attio" }] }));
  let said = "";
  try {
    approve(`1: Riley Novak, ${EMAIL}, active`);
  } catch (e) {
    said = (e as Error).message;
  }
  // Nothing was saved, so "use-the-list" alone would approve a list without them.
  expect(said).toContain(`--comment "1: Riley Novak, <the same address>, active" --ack-todo crm.attio`);
  expect(said).not.toContain(EMAIL);
  expect(said).not.toContain("use-the-list");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  expect(loadApproval(t.f, REF, "A")).toBeNull();
});

test("an answer that can't be used approves nothing and saves nothing", () => {
  for (const [comment, why] of [
    ["1: Riley Novak", "the work email is missing"], ["1: left, Pat Osei takes over", "isn't on the rep list"], [`1: Riley Novak, ${EMAIL} | Pat Osei, pat@acme.example`, "names 2 people"],
  ] as const) expect(() => approve(comment)).toThrow(why);
  expect(() => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", comment: `1: Riley Novak, ${EMAIL}, active; ask riley@home.example too` })).toThrow("have an email address");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  expect(loadPlay(t.f, REF).stage).toBe("gate_a");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
});

test("a play that hands nothing to anyone is approved only by saying so, and the next one asks again", async () => {
  for (const words of ["1: as recommended", "all as recommended", "yes", "1: yes"]) expect(() => approveRead(words)).toThrow("Without this, nothing will be handed off");
  expect(() => approveRead("1: use-the-list")).toThrow("acme's rep list hands work to nobody yet");
  expect(() => approveRead("1: fill-in-the-list")).toThrow("It waits here until that is done");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  approveRead("1: hold-their-accounts");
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
  const record: RepsRecord = { ...was, found: { at: "2026-12-25T00:00:00.000Z", workspace: "ws_demo", owners, noOwner: 0, partial: false } };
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
  expect(plain).toThrow(`--comment "1: Sam Idris moved on, <the same address>, active"`);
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
  for (const rest of [`ask ${EMAIL} first`, "write to someone@home.example"]) expect(() => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", comment: `1: hold-their-accounts; ${rest}` })).toThrow("has an email address");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  // Typed in the popup, then replaced by an option before approving.
  const first = holdWords(shown(`1: Riley Novak, ${EMAIL}`));
  const second = approvalWords(t.f, loadPlay(t.f, REF), "A", "1: hold-their-accounts", first);
  if (!second || !("comment" in second)) throw new Error(JSON.stringify(second));
  const go = approveWith(holdRulings(second, second.before), "approve");
  expect(go.comment).toContain(EMAIL);
  approveShown(t.f, REF, { by: "dana", ...go });
  expect(loadApproval(t.f, REF, "A")!.comment).toBe("1: hold-their-accounts\nTyped at the gate and set aside before approving: an answer about the client's reps, left out here");
  expect(everything()).not.toContain(EMAIL);
  expect(everything()).not.toContain("Riley Novak");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
});

test("a slash in an answer that was set aside leaves no second name on record", () => {
  approveRead(`1: hold-their-accounts\nTyped at the gate and set aside before approving: 1: Riley Novak, ${EMAIL} / Sam Idris covers / 2: keep it small`);
  expect(loadApproval(t.f, REF, "A")!.comment).toBe("1: hold-their-accounts\nTyped at the gate and set aside before approving: 2: keep it small / an answer about the client's reps, left out here");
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
  reviewGate(t.f, REF, "A");
  const asked = prereqs().decisions;
  found([{ ...riley, email: "someone.else@acme.example" }, sam]);
  edit("prereqs.json", (s) => JSON.stringify({ ...JSON.parse(s), decisions: asked }));
  expect(() => approve("1: accept-the-matches")).toThrow("acme's rep list changed, and with it what Gate A asks");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  found([riley, sam]);
  expect(() => approve("1: accept-the-matches")).toThrow(`Riley Novak, ${EMAIL}`);
  approveRead("1: accept-the-matches");
  expect(loadReps(t.f, "acme").reps.map((r) => [r.ownerId, r.email, r.by])).toEqual([[RILEY, EMAIL, "dana"]]);
  expect(everything()).not.toContain(EMAIL);
});

test("a client with many owners is asked about every one of them, the busiest first", () => {
  const owners = Array.from({ length: 8 }, (_, i) => ({ ownerId: `005SIM00000010${i}AAA`, won: 20 - i, open: 0 }));
  const decision = found(owners);
  expect(decision.owners).toEqual(owners.map((o) => o.ownerId));
  // On every surface, the one that cuts long questions short too.
  for (const o of owners) for (const text of [decision.question, lines().join("\n"), askLines(gateAList(t.f, loadPlay(t.f, REF))).map((l) => l.text).join("\n")]) expect(text).toContain(o.ownerId);
  const names = ["Ana", "Ben", "Cleo", "Dev", "Eli", "Fay", "Gus", "Hana"];
  const inOrder = names.map((n) => `${n} Novak, ${n}@acme.example, active`).join(" | ");
  // Who is who by the order alone is shown back first, each with its owner ID.
  reviewGate(t.f, REF, "A");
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
  expect(repsPlanErrors(t.f, REF).join()).toContain('"Rep task: seed AE" (rep task) sends or writes outside Clay, and its row says `nobody`. Say who gets it');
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
  const missing = "computer has no rep list for acme (git ignores clients/acme/reps/), so Greenware can't tell who gets what this play hands over. Copy that folder from the computer that has it, or read the deal owners again with gw client reps acme --refresh and confirm them";
  expect(repsMissing(t.f, loadPlay(t.f, REF))).toBe(`This ${missing}. Then: gw retry acme/p-01`);
});

// ------------------------------------------------------------------------------------------------------- a whole run, and a list that changes

const publish = () => decideShown(t.f, REF, { gate: "B", decision: "approved", by: "dana", ackNoStandards: true });
/** Build and Verify, which have to pass the first time. */
async function toGateB() {
  const built = await advance(t.f, REF, { runner: runner() });
  expect([built.stage, built.status, built.statusMessage ?? ""]).toEqual(["gate_b", "gate", expect.any(String)]);
  expect(built.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["success"]);
  return built;
}
const gateB = (play: ReturnType<typeof loadPlay>) => gateReviewLines(t.f, play, "B").map((l) => l.text.trim());

test("Build passes the first time, every row with an active rep goes to them, and a list that changes later is told", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const built = await toGateB();
  expect(gateB(built)).toContain(`Who gets the 3 real rows tested: 3 to Riley Novak (owner ${RILEY})`);
  expect(JSON.stringify([inShort(gateBlock(t.f, built, "B")), gateBlock(t.f, built, "B").beside])).not.toContain("handed off");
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
  // Each says the command that works where it is read: a rejection only counts while the play waits at the gate.
  expect(draftDrift(t.f, REF, "human").join()).toContain(`gw reject acme/p-01 --gate B --to build --comment "use the current rep list"`);
  expect(draftDrift(t.f, REF, "publish").join()).toContain(`gw reopen acme/p-01 --gate B --comment "use the current rep list"`);
  expect(repsChangedLine(t.f, { ...built, status: "done" })).toContain(`It keeps running on the earlier list. It still hands work to a rep who left after it was built (owner ${RILEY}). acme/p-01 keeps sending until you unpublish it in Clay. To use the new list, this starts a new play, which builds a second workflow, uses credits and needs both approvals: gw idea acme "change acme/p-01`);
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
  const does = "acme/p-01 keeps sending until you unpublish it in Clay. To use the new list, this starts a new play, which builds a second workflow, uses credits and needs both approvals";
  const says = `acme/p-01 is published, and still sends to the earlier rep. On the new list, what owner ${RILEY} has goes to Pat Osei instead of Riley Novak. ${does}`;
  const command = 'gw idea acme "change acme/p-01: use the current rep list"';
  expect(plays).toEqual([{ play: "acme/p-01", state: "published", sendsToEarlier: true, says, command }]);
  expect(after).toEqual([`${says}: ${command}`]);
  expect(JSON.stringify(readEvents(t.f, REF).at(-1))).toContain("The client's rep list changed after this workflow was published. It keeps running on the earlier list");
  expect(repsChangedLine(t.f, loadPlay(t.f, REF))).toEndWith(`which was corrected after it was built. ${does}: ${command}`);
  const flag = async (words: string) => clientReps(t.f, "acme", { refresh: false, accept: false, rep: [`${RILEY} = ${words}`], by: "dana" });
  expect(renderReps("acme", await flag("left, nobody takes over"))).toContain(`Plays that hand work to these reps:\n- acme/p-01 is published, and still sends to the earlier rep. On the new list, what owner ${RILEY} has is held instead of going to Riley Novak. ${does}: ${command}`);
  // Nobody new gets anything, and nobody loses anything: the workflow only lacks the new one.
  await flag(`Riley Novak, ${EMAIL}, active`);
  expect(confirm([SAM, "Sam Idris, sam@acme.example"]).plays).toMatchObject([{ state: "published", sendsToEarlier: false, says: expect.stringContaining("holds the earlier list. On the new list") }]);
  savePlay(t.f, { ...loadPlay(t.f, REF), stage: "build", status: "running" });
  expect(confirm([SAM, "left"]).plays).toMatchObject([{ state: "building", command: null }]);
});

const git = (...args: string[]) => spawnSync("git", args, { cwd: t.f.root, encoding: "utf8" }).stdout;
const atGateB = (more: object = {}) => decideShown(t.f, REF, { gate: "B", decision: "approved", by: "dana", ackNoStandards: true, ...more });

test("a file an agent wrote that names a rep stays out of git, and the play goes on to done with every file as it was", async () => {
  process.env.TEST_OWNER = RILEY;
  // Words that are names too: nobody can tell for sure, so gw says which it means and stops nothing.
  const GRANT = "005SIM000000004AAA";
  confirm([SAM, "Will, will@acme.example"], [PAT, "May, may@acme.example"], [GRANT, "Grant Thornton, grant@acme.example"]);
  reviewGate(t.f, REF, "A");
  approve(`1: Riley Novak, ${EMAIL}, active`);
  git("init", "-q", ".");
  olderIgnores();
  const files = {
    "build/build/will.md": `Rows of ${SAM} will be held.`,
    "build/build/may.md": `Rows of ${PAT} may be held.`,
    "build/build/our #1 [auditor].md": `Grant Thornton is an account of ${GRANT}.`,
    "build/notes/by-id.md": `Rows of ${RILEY} go to the rep.`,
    "verify/evidence/run.json": JSON.stringify({ send_to_email: EMAIL }),
    "document/deliverables/handover.md": `Ask Riley Novak (${RILEY}).`,
  };
  const naming = handoffPlay({ files });
  roots.push(naming);
  const run = () => advance(t.f, REF, { runner: new ScriptedRunner("lookalikes", { overlay: naming }) });
  const built = await run();
  expect([built.stage, built.attempts.filter((a) => a.stage === "build").length]).toEqual(["gate_b", 1]);
  const said = gateB(built).find((l) => l.startsWith("Greenware keeps"))!;
  for (const x of ["build/find.json (will@acme.example, may@acme.example, grant@acme.example and 1 more)", "build/who.json (", `build/will.md ("Will" beside owner ${SAM})`, `build/may.md ("May" beside owner ${PAT})`, `build/our #1 [auditor].md ("Grant Thornton" beside owner ${GRANT})`]) expect(said).toContain(x);
  expect(said).toEndWith("Nothing else changes. To commit one anyway, delete its line in plays/acme/p-01/.gitignore");
  atGateB();
  const done = await run();
  expect([done.stage, done.status, done.attempts.every((a) => ["success", "needs_clarification"].includes(a.outcome!))]).toEqual(["document", "done", true]);
  const kept = ["build/find.json", "build/may.md", "build/our #1 [auditor].md", "build/who.json", "build/will.md", "deliverables/handover.md", "evidence/run.json"];
  expect(keptOutOfGit(dir()).sort()).toEqual(kept);
  // Git goes by it, with everything else of the play in: nothing it takes names a rep.
  git("add", "-A");
  const taken = git("ls-files", "-z").split("\0").filter(Boolean);
  for (const x of kept) expect([x, taken.includes(`plays/acme/p-01/${x}`)]).toEqual([x, false]);
  for (const x of ["notes/by-id.md", "build.json", "snapshot.json", "verification.json", "events.jsonl", "ops.md", "published.json", "deliverables/README.md"]) expect([x, taken.includes(`plays/acme/p-01/${x}`)]).toEqual([x, true]);
  expect(taken.filter((x) => /Riley Novak|riley\.novak@acme/i.test(readFileSync(join(t.f.root, x), "utf8")))).toEqual([]);
  // Nothing was moved, changed or emptied.
  for (const [x, text] of Object.entries(files)) expect(readFileSync(join(dir(), x.slice(x.indexOf("/") + 1)), "utf8")).toBe(text);
  // The person can have one back, and a file git already had is said to be there still.
  edit(".gitignore", (x) => x.replace("/build/will.md\n", ""));
  expect(keptOutOfGit(dir())).not.toContain("build/will.md");
  git("add", "-f", "plays/acme/p-01/build/who.json");
  expect(keptRepsLine(t.f, done)).toContain(`Git has build/who.json already, so it is still in the repository, on GitHub too if it was pushed. Taking it out deletes the copy on disk at the next pull, on this computer too once the commit is merged. Copy the file first, then run: git -C "${dir()}" rm --cached -- "build/who.json"`);
});

test("the record of what was built stays out of git while it names a rep, though the factory's .gitignore lets it in by name", () => {
  approve(`1: Riley Novak, ${EMAIL}, active`);
  git("init", "-q", ".");
  writeFileSync(join(t.f.root, ".gitignore"), FACTORY_GITIGNORE);
  const play = loadPlay(t.f, REF);
  const inGit = () => { git("add", "-A"); return git("ls-files").includes("plays/acme/p-01/build/graph.json"); };
  const built = (description: string) => {
    writeBuiltGraph(t.f, REF, { workflowId: "wf_1", snapshotId: "snap_1" }, { nodes: [{ id: "wfn_1", name: "Ask", description }] });
    keepGraphOut(t.f, play, { written: true });
  };
  built(`Rows of ${RILEY} go to Riley Novak`);
  expect([keptOutOfGit(dir()), inGit()]).toEqual([["build/graph.json"], false]);
  expect(keptRepsLine(t.f, play)).toContain(`build/graph.json ("Riley Novak" beside owner ${RILEY})`);
  // Written again without the name, it is in.
  built("Rows go to their owner");
  expect([keptOutOfGit(dir()), inGit(), keptRepsLine(t.f, play)]).toEqual([[], true, null]);
});

/** A draft with one step that says this, recorded as Build does when it passes, in a repository with a factory's own rules. */
function record(description: string, more: object = {}) {
  git("init", "-q", ".");
  writeFileSync(join(t.f.root, ".gitignore"), FACTORY_GITIGNORE);
  writeBuiltGraph(t.f, REF, { workflowId: "wf_1", snapshotId: "snap_1" }, { nodes: [{ id: "wfn_1", name: WHO_NODE, description, ...more }] });
  keepGraphOut(t.f, loadPlay(t.f, REF), { written: true });
}
const graphFile = () => join(dir(), "build", "graph.json");
const inGit = () => { git("add", "-A"); return git("ls-files").includes("plays/acme/p-01/build/graph.json"); };

test("a rep named beside their work email keeps the record of what was built out of git, though the address is taken out of it", () => {
  approve(`1: Riley Novak, ${EMAIL}, active`);
  record(`Riley Novak <${EMAIL}> covers the West`);
  expect(readFileSync(graphFile(), "utf8")).not.toContain(EMAIL);
  expect([keptOutOfGit(dir()), inGit()]).toEqual([["build/graph.json"], false]);
  expect(keptRepsLine(t.f, loadPlay(t.f, REF))).toStartWith("Greenware keeps 1 file of this play out of git, because it names the client's reps: build/graph.json. ");
  // So does a name whose owner ID is on the next line.
  record("The West goes to");
  expect(keptOutOfGit(dir())).toEqual([]);
  record(`The West goes to Riley\nNovak\n${RILEY}`);
  expect([keptOutOfGit(dir()), inGit()]).toEqual([["build/graph.json"], false]);
  // A play that hands nothing to reps says nothing of them.
  writeFileSync(join(dir(), "plan.md"), readFileSync(join(dir(), "plan.md"), "utf8").replaceAll(WHO_NODE, "Someone"));
  record(`Riley Novak <${EMAIL}> covers the West`);
  expect(readFileSync(graphFile(), "utf8")).not.toContain("namesReps");
});

test("a record of what was built from an earlier gw is looked at when its play goes on and when its gate is shown", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  git("init", "-q", ".");
  writeFileSync(join(t.f.root, ".gitignore"), FACTORY_GITIGNORE);
  const built = await toGateB();
  expect(keptOutOfGit(dir())).not.toContain("build/graph.json");
  const passed = readFileSync(graphFile(), "utf8");
  const code = whoCode(loadReps(t.f, "acme").reps, true).replaceAll(EMAIL, "[hidden-by-greenware: email]");
  // With the code of a rep step in it, and with a name beside an address that is gone.
  const old = [{ code }, { description: "Riley Novak <[hidden-by-greenware: email]> covers the West" }].map((x, i) => {
    const { namesReps: _, ...graph } = JSON.parse(passed) as { namesReps?: boolean; nodes: object[] };
    return JSON.stringify({ ...graph, nodes: [...graph.nodes, { id: `wfn_old${i}`, name: "Who?", ...x }] });
  });
  const log = () => readEvents(t.f, REF).filter((e) => String(e.data.message).startsWith("Greenware keeps build/graph.json out of git")).length;
  writeFileSync(graphFile(), old[0]!);
  expect(gateB(built).join("\n")).toContain("build/graph.json");
  expect([keptOutOfGit(dir()).includes("build/graph.json"), inGit(), log()]).toEqual([true, false, 1]);
  // Shown again, it isn't told twice; and a person who takes the line away keeps it that way.
  edit(".gitignore", (x) => x.replace("/build/graph.json\n", ""));
  gateB(built);
  expect([keptOutOfGit(dir()).includes("build/graph.json"), log()]).toEqual([false, 1]);
  atGateB();
  writeFileSync(graphFile(), old[1]!);
  expect(keptOutOfGit(dir())).not.toContain("build/graph.json");
  const done = await advance(t.f, REF, { runner: runner() });
  expect([done.stage, done.status, keptOutOfGit(dir()).includes("build/graph.json"), log()]).toEqual(["document", "done", true, 2]);
});

test("when the record of what was built can't be kept out of git, Gate B and gw show say so, the play goes on, and gw tries again", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const built = await toGateB();
  // A folder where the file belongs: gw can't write it, whoever runs this.
  rmSync(join(dir(), ".gitignore"), { force: true });
  mkdirSync(join(dir(), ".gitignore", "x"), { recursive: true });
  record(`Riley Novak <${EMAIL}> covers the West`);
  const says = "build/graph.json names the client's reps, and Greenware couldn't keep it out of git, because it can't write plays/acme/p-01/.gitignore. Leave it out of what you commit. Greenware tries again whenever the play goes on or is shown";
  const show = () => {
    const r = spawnSync(process.execPath, [join(PACKAGE_ROOT, "src", "cli", "main.ts"), "show", "acme/p-01"], { encoding: "utf8", env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" } });
    expect([r.status, r.stderr]).toEqual([0, ""]);
    return r.stdout.replace(/\s+/g, " ");
  };
  expect(gateB(built)).toContain(says);
  expect(show()).toContain(says);
  expect(readdirSync(dir()).filter((x) => x.includes(".tmp"))).toEqual([]);
  // A list nobody can read is said too: gw can't tell then.
  const reps = join(clientDir(t.f, "acme"), "reps", "reps.json");
  const list = readFileSync(reps, "utf8");
  writeFileSync(reps, "{ cut short");
  record("The West");
  expect(keptRepsLine(t.f, built)).toStartWith("Greenware can't tell whether build/graph.json names the client's reps: clients/acme/reps/reps.json was edited by hand or isn't this factory's, so it isn't used. Leave it out of what you commit.");
  writeFileSync(reps, list);
  record(`Riley Novak <${EMAIL}> covers the West`);
  atGateB();
  const done = await advance(t.f, REF, { runner: runner() });
  expect([done.stage, done.status]).toEqual(["document", "done"]);
  expect(show()).toContain(says);
  // The way is free again.
  rmSync(join(dir(), ".gitignore"), { recursive: true });
  expect(show()).not.toContain("couldn't keep it out of git");
  expect([keptOutOfGit(dir()).includes("build/graph.json"), inGit()]).toEqual([true, false]);
});

test("a rep added to the list after Build is found in the record of what was built, though their address is gone from it", () => {
  approve(`1: Riley Novak, ${EMAIL}, active`);
  for (const name of ["Ask", WHO_NODE]) {
    record("Pat Lee <pat.lee@acme.example> covers the West", { name });
    expect(JSON.parse(readFileSync(graphFile(), "utf8"))).toMatchObject({ namesReps: false, nodes: [{ description: "Pat Lee <[hidden-by-greenware: email]> covers the West" }] });
    expect([keptOutOfGit(dir()), keptRepsLine(t.f, loadPlay(t.f, REF))]).toEqual([[], null]);
    const list = readFileSync(join(clientDir(t.f, "acme"), "reps", "reps.json"), "utf8");
    confirm([PAT, "Pat Lee, pat.lee@acme.example"]);
    expect(gateB(loadPlay(t.f, REF)).join("\n")).toContain("Greenware keeps 1 file of this play out of git, because it names the client's reps: build/graph.json");
    expect([keptOutOfGit(dir()), inGit()]).toEqual([["build/graph.json"], false]);
    writeFileSync(join(clientDir(t.f, "acme"), "reps", "reps.json"), list);
  }
});

test("a step in the record of what was built that can't be read keeps the file out of git, and gw says it can't tell", () => {
  approve(`1: Riley Novak, ${EMAIL}, active`);
  record("The West");
  const said = "Greenware can't tell whether build/graph.json names the client's reps: a step in it can't be read. So it keeps that file out of git. To commit it anyway, delete its line in plays/acme/p-01/.gitignore";
  const whole = JSON.parse(readFileSync(graphFile(), "utf8")) as { nodes: unknown[] };
  for (const text of [JSON.stringify({ ...whole, nodes: [null, ...whole.nodes] }), "null", "{ cut short"]) {
    writeFileSync(graphFile(), text);
    takeOffNeeded(t.f, loadPlay(t.f, REF));
    expect([keptOutOfGit(dir()), inGit()]).toEqual([["build/graph.json"], false]);
    // As long as it is so, and not once a person took the line away.
    for (const _ of [1, 2]) expect(keptRepsLine(t.f, loadPlay(t.f, REF))).toBe(said);
    edit(".gitignore", (x) => x.replace("/build/graph.json\n", ""));
    expect([keptRepsLine(t.f, loadPlay(t.f, REF)), keptOutOfGit(dir())]).toEqual([null, []]);
  }
});

test("a line that an agent takes away before Build is there again at Gate A", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  await toGateB();
  record(`Riley Novak <${EMAIL}> covers the West`);
  decideShown(t.f, REF, { gate: "B", decision: "rejected", by: "dana", comment: "plan the West again", to: "plan" });
  const real = runner();
  const seen: string[] = [];
  const emptying: Runner = { name: real.name, runStage: async (ctx) => { seen.push(ctx.stage); writeFileSync(join(ctx.dir, ".gitignore"), ""); return real.runStage(ctx); } };
  const play = await advance(t.f, REF, { runner: emptying });
  expect([play.stage, play.status, seen]).toEqual(["gate_a", "gate", ["plan"]]);
  expect([keptOutOfGit(dir()).includes("build/graph.json"), inGit()]).toEqual([true, false]);
});

test("what gw puts on the list while a stage runs is still there when the stage ends", () => {
  approve(`1: Riley Novak, ${EMAIL}, active`);
  record("The West");
  const play = { ...loadPlay(t.f, REF), stage: "verify" as const };
  const before = beforeRun(dir());
  record(`Riley Novak <${EMAIL}> covers the West`);
  writeFileSync(join(dir(), "notes.md"), "nobody");
  keepRepsOut(t.f, play, before);
  expect(keptOutOfGit(dir())).toEqual(["build/graph.json"]);
});

test("a file that the factory's own rules keep out of git gets no line and no word, unless git has it already", async () => {
  process.env.TEST_OWNER = RILEY;
  const rules = `${FACTORY_GITIGNORE}!plays/*/*/build/extra.json\n`;
  const said = () => keptRepsLine(t.f, loadPlay(t.f, REF));
  const ignores = (text: string) => writeFileSync(join(t.f.root, ".gitignore"), text);
  const put = (file: string, text: string) => { mkdirSync(join(dir(), file, ".."), { recursive: true }); writeFileSync(join(dir(), file), text); };
  let n = 0;
  const agent = (...files: string[]) => { const before = beforeRun(dir()); for (const x of files) put(x, `${EMAIL} ${n++}`); keepRepsOut(t.f, { ...loadPlay(t.f, REF), stage: "build" }, before); return keptOutOfGit(dir()).sort(); };
  approve(`1: Riley Novak, ${EMAIL}, active`);
  // A normal play in a factory with such rules: Gate B says nothing, and there is no list.
  git("init", "-q", ".");
  ignores(rules);
  const built = await toGateB();
  expect(readFileSync(join(dir(), "build", "who.json"), "utf8")).toContain(EMAIL);
  expect([existsSync(join(dir(), ".gitignore")), said(), gateB(built).filter((l) => l.includes("out of git"))]).toEqual([false, null, []]);
  // The rules decide file by file: one they let in gets its line, and its line works as the message says.
  expect(agent("build/extra.json", "build/x.json", "evidence/run.json", "notes.md")).toEqual(["build/extra.json", "notes.md"]);
  expect(said()).toStartWith("Greenware keeps 2 files of this play out of git, because they name the client's reps: build/extra.json (");
  edit(".gitignore", (x) => x.replace("/notes.md\n", ""));
  expect(git("status", "--porcelain", "-uall", "--", "plays/acme/p-01/notes.md", "plays/acme/p-01/build", "plays/acme/p-01/evidence")).toBe("?? plays/acme/p-01/build/graph.json\n?? plays/acme/p-01/notes.md\n");

  // Older rules leave these folders to git, so each file gets its line. Newer rules make it needless, and it isn't said any more.
  ignores("plays/*/*/.greenware/\n");
  expect(agent("build/x.json", "evidence/run.json")).toEqual(["build/extra.json", "build/x.json", "evidence/run.json"]);
  expect(said()).toContain("Greenware keeps 3 files");
  ignores(rules);
  expect(said()).toContain("Greenware keeps 1 file of this play out of git, because it names the client's reps: build/extra.json (");
  expect(agent("build/x.json")).toEqual(["build/extra.json", "evidence/run.json"]);

  // Git goes on taking a file it has, whatever a rule says.
  git("add", "-f", "plays/acme/p-01/build/x.json", "plays/acme/p-01/evidence/run.json");
  expect(agent("build/x.json", "evidence/run.json", "build/y.json")).toEqual(["build/extra.json", "build/x.json", "evidence/run.json"]);
  expect(said()).toContain(`Git has build/x.json, evidence/run.json already, so they are still in the repository, on GitHub too if it was pushed. Taking them out deletes the copies on disk at the next pull, on this computer too once the commit is merged. Copy the files first, then run: git -C "${dir()}" rm --cached -- "build/x.json" "evidence/run.json"`);

  // No repository, or no git at all: nobody to ask, so every file gets its line, and nothing stops.
  rmSync(join(t.f.root, ".git"), { recursive: true });
  expect(agent("build/y.json", "evidence/run.json")).toEqual(["build/extra.json", "build/x.json", "build/y.json", "evidence/run.json"]);
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    expect(agent("build/z.json")).toContain("build/z.json");
    expect(said()).toContain("Greenware keeps 5 files");
  } finally {
    process.env.PATH = path;
  }
});

test("a rep who leaves between Gate B and Publish stops it with one command, and that command works", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  await toGateB();
  atGateB();
  confirm([RILEY, "left"]);
  const { stage, statusMessage } = await advance(t.f, REF, { runner: runner() });
  expect(stage).toBe("publish");
  expect(statusMessage!.match(/gw reopen/g)).toHaveLength(1);
  const reopen = 'gw reopen acme/p-01 --gate B --comment "use the current rep list"';
  expect(statusMessage).toEndWith(reopen);
  // `gw show` gives that command whole, once, and no retry, which would stop at the same place.
  const next = nextStep(t.f, loadPlay(t.f, REF));
  expect([next.command, next.alternatives]).toEqual([reopen, undefined]);
  expect(next.reason).toEndWith("still hands work to a rep who left after it was built (owner 005SIM000000001AAA); send it back to Build so it uses the current rep list");
  reopenGate(t.f, REF, { gate: "B", comment: "use the current rep list", by: "dana" });
  expect(loadPlay(t.f, REF)).toMatchObject({ stage: "build", status: "ready" });
});

/** The scripted agents, whose reports name the rep. */
const NAMES = `Riley Novak (${RILEY}), ${EMAIL}`;
const REPORTS: Record<string, string[]> = { build: ["build.md", "build/notes.md"], verify: ["verification.md"], audit: ["audit.md"], document: ["deliverables/README.md"] };
const naming = (): Runner => {
  const real = runner();
  return { name: real.name, runStage: async (ctx) => {
    const out = await real.runStage(ctx);
    for (const x of REPORTS[ctx.stage] ?? []) appendFileSync(join(ctx.dir, x), `\n${NAMES}\n`);
    return out;
  } };
};
/** The factory as another computer has it: a clone, and what the guide says to copy by hand (the secret, the client's private folders), with the twin's workspace, which is Clay here. */
function clone(): Factory {
  const root = mkdtempSync(join(tmpdir(), "gw-clone-"));
  roots.push(root);
  git("add", "-A");
  git("-c", "user.name=dana", "-c", "user.email=dana@agency.example", "commit", "-qm", "milestone");
  expect(spawnSync("git", ["clone", "-q", t.f.root, root], { encoding: "utf8" }).stderr).toBe("");
  for (const x of [".greenware", "clients/acme/gold", "clients/acme/reps"]) cpSync(join(t.f.root, x), join(root, x), { recursive: true });
  return loadFactory(root);
}

test("a play whose reports name a rep goes on to done from a clone made at either gate, after the yes and after publishing", async () => {
  process.env.TEST_OWNER = RILEY;
  const yes = (f: Factory) => decideShown(f, REF, { gate: "B", decision: "approved", by: "dana", ackNoStandards: true });
  const go = (f: Factory, maxSteps?: number) => advance(f, REF, { runner: naming(), ...(maxSteps ? { maxSteps } : {}) });
  const stands = (f: Factory) => { const p = loadPlay(f, REF); return [p.stage, p.status]; };
  git("init", "-q", ".");
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  const atA = clone();
  approveShown(t.f, REF, { by: "dana" });
  await go(t.f);
  expect(stands(t.f)).toEqual(["gate_b", "gate"]);
  // The factory's own rules leave build/notes.md out, so only the reports are named. The address is out of them already.
  const WHO = `"Riley Novak" beside owner ${RILEY}`;
  for (const x of ["build.md", "verification.md", "audit.md"]) expect(readFileSync(join(playDir(t.f, REF), x), "utf8")).not.toContain(EMAIL);
  expect(gateB(loadPlay(t.f, REF)).filter((l) => l.includes("for git to take"))).toEqual([`build.md (${WHO}), verification.md (${WHO}) and audit.md (${WHO}) name the client's reps and are left for git to take all the same, because this play can't go on from another computer without them`]);
  const atB = clone();
  yes(t.f);
  const approved = clone();
  await go(t.f, 1);
  expect(stands(t.f)[0]).toBe("document");
  const published = clone();
  for (const f of [atB, approved, published]) expect(existsSync(join(playDir(f, REF), "build", "notes.md"))).toBe(false);
  approveShown(atA, REF, { by: "dana" });
  await go(atA);
  for (const f of [atA, atB]) yes(f);
  for (const f of [atA, atB, approved, published, t.f]) {
    const end = await go(f);
    expect([end.stage, end.status, end.statusMessage ?? ""]).toEqual(["document", "done", expect.any(String)]);
  }
  // From a clone at Gate B the person can also send it back.
  const again = clone();
  expect(git("ls-files", "--", "plays/acme/p-01/verification.md", "plays/acme/p-01/deliverables/README.md").split("\n").filter(Boolean)).toHaveLength(2);
  expect(existsSync(join(playDir(again, REF), "verification.md"))).toBe(true);
});

test("a list from an earlier gw gives up the files a play needs, and loses no line that may be the person's", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  await toGateB();
  olderIgnores();
  git("init", "-q", ".");
  const put = (file: string, text: string) => { mkdirSync(join(dir(), file, ".."), { recursive: true }); writeFileSync(join(dir(), file), text); };
  const list = () => readFileSync(join(dir(), ".gitignore"), "utf8");
  const head = list().split("\n")[0]!;
  const end = list().trimEnd().split("\n").at(-1)!;
  expect(list()).toBe(`${head}\n/build/find.json\n/build/who.json\n${end}\n`);
  // As a gw before this one left it: no end mark, a report on it, and a line the person added under it.
  appendEvent(t.f, REF, "note", { message: "Greenware keeps verification.md out of git: it names the client's reps" }, "verify");
  put("build/private.json", "mine");
  put(".gitignore", `/scratch/\n${head}\n/build/find.json\n/build/who.json\n/verification.md\n/build/private.json\n/build/other.json\n`);
  // Said right already, and not as a file to take out of git.
  git("add", "-f", "plays/acme/p-01/verification.md");
  expect(keptRepsLine(t.f, loadPlay(t.f, REF))).toStartWith("Greenware keeps 2 files of this play out of git");
  expect(keptRepsLine(t.f, loadPlay(t.f, REF))).not.toContain("verification.md");
  expect(keptRepsLine(t.f, loadPlay(t.f, REF))).not.toContain("rm --cached");
  // Gate B, shown on the first computer, puts it right.
  expect(gateReview(t.f, REF, "B")).not.toBeNull();
  const now = `/scratch/\n${head}\n/build/find.json\n/build/who.json\n${end}\n/build/private.json\n/build/other.json\n`;
  expect(list()).toBe(now);
  // From then on gw's lines are the ones between its marks: an agent that writes the person's file gets it no line, and takes none.
  appendFileSync(join(dir(), ".gitignore"), "/build/late.json\n");
  const agent = (file: string, text: string) => { const before = beforeRun(dir()); put(file, text); keepRepsOut(t.f, { ...loadPlay(t.f, REF), stage: "build" }, before); return list(); };
  for (const x of ["build/private.json", "build/late.json"]) expect(agent(x, "nobody")).toBe(`${now}/build/late.json\n`);
  expect(agent("build/x.json", EMAIL)).toBe(`${now.replace(end, `/build/x.json\n${end}`)}/build/late.json\n`);
  // A person's line below that lets one in is theirs too, and gw doesn't say otherwise.
  appendFileSync(join(dir(), ".gitignore"), "!/build/x.json\n");
  expect(keptOutOfGit(dir()).sort()).toEqual(["build/find.json", "build/who.json"]);
  expect(agent("build/x.json", `${EMAIL} again`)).toEndWith("/build/late.json\n!/build/x.json\n");
  expect(git("status", "--porcelain", "-uall", "--", "plays/acme/p-01/build/x.json", "plays/acme/p-01/build/who.json")).toBe("?? plays/acme/p-01/build/x.json\n");
  // A merge can put the person's lines between gw's marks: those stay, and only gw's own are gw's. A space they end in stays too.
  edit(".gitignore", (x) => x.replace(end, `/build/merged.json\n/build/ends in a space\\ \n${end}`));
  expect(agent("build/merged.json", "nobody")).toContain("/build/merged.json\n");
  expect(agent("build/x, y.json", EMAIL)).toBe(`/scratch/\n${head}\n/build/find.json\n/build/who.json\n/build/x,\\ y.json\n/build/x.json\n${end}\n/build/merged.json\n/build/ends in a space\\ \n/build/private.json\n/build/other.json\n/build/late.json\n!/build/x.json\n`);
  edit(".gitignore", (x) => x.replace(/(\/build\/ends in a space\\ \n)([\s\S]*)/, "$2$1"));
  expect(agent("build/x, y.json", "nobody")).toEndWith("!/build/x.json\n/build/ends in a space\\ \n");
  // A play that was approved already goes on from Publish, and one that is published has only `gw show` left to put it right.
  const old = `${head}\n/build/who.json\n/verification.md\n`;
  atGateB();
  put(".gitignore", old);
  expect((await advance(t.f, REF, { runner: runner(), maxSteps: 1 })).stage).toBe("document");
  expect(list()).toBe(`${head}\n/build/who.json\n${end}\n`);
  put(".gitignore", old);
  expect(spawnSync(process.execPath, [join(PACKAGE_ROOT, "src", "cli", "main.ts"), "show", "acme/p-01"], { env: { ...process.env, GW_HOME: t.f.root }, encoding: "utf8" }).status).toBe(0);
  expect(list()).toBe(`${head}\n/build/who.json\n${end}\n`);
  // With no list there is nothing to put right, and none is made.
  rmSync(join(dir(), ".gitignore"));
  takeOffNeeded(t.f, loadPlay(t.f, REF));
  expect(existsSync(join(dir(), ".gitignore"))).toBe(false);
});

test("every file a play needs that names a rep is said, and whether git takes it or the person's own line keeps it out", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  await toGateB();
  git("init", "-q", ".");
  const said = () => { const text = keptRepsLine(t.f, loadPlay(t.f, REF))!; expect(text).not.toContain("\n"); return text; };
  mkdirSync(join(dir(), "deliverables"), { recursive: true });
  for (const x of ["contract.json", "plan.md", "golive.md", "deliverables/workflow.mmd", "deliverables/results.csv", "verification.md", "audit.md"]) appendFileSync(join(dir(), x), `\n${NAMES}\n`);
  const all = ["contract.json", "plan.md", "golive.md", "verification.md", "audit.md", "deliverables/workflow.mmd"];
  const saved = said().split(". ").find((x) => x.includes("left for git to take all the same"))!;
  for (const x of all) expect([x, saved.includes(`${x} (${EMAIL})`)]).toEqual([x, true]);
  // Rows a play found aren't among them, also where an older factory .gitignore lets them in: no play stops without those.
  expect(said()).not.toContain("results.csv");
  writeFileSync(join(t.f.root, ".gitignore"), "plays/*/*/.greenware/\n");
  expect(said()).not.toContain("results.csv");
  // The person's own lines count, and the message goes by them. One git has already is still saved.
  appendFileSync(join(dir(), ".gitignore"), "/verification.md\naudit.*\n");
  const own = `Your own lines /verification.md and audit.* in plays/acme/p-01/.gitignore keep verification.md (${EMAIL}) and audit.md (${EMAIL}) out of git, and this play can't go on from another computer without them. Nothing else changes.`;
  expect(said()).toContain(own);
  expect(git("status", "--porcelain", "-uall", "--", "plays/acme/p-01/verification.md", "plays/acme/p-01/audit.md")).toBe("");
  git("add", "-f", "plays/acme/p-01/audit.md");
  expect(said()).toContain(`Your own line /verification.md in plays/acme/p-01/.gitignore keeps verification.md (${EMAIL}) out of git, and this play can't go on from another computer without it.`);
  expect(said()).toContain(`audit.md (${EMAIL}) and deliverables/workflow.mmd (${EMAIL}) name the client's reps and are left for git to take all the same`);
});

test("a git that hangs costs a screen one second once, not each time it is drawn", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  await toGateB();
  appendFileSync(join(dir(), "audit.md"), NAMES);
  // One that holds on to the pipe through a child, as a hook would.
  const bin = join(t.f.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\n/bin/sleep 8\n", { mode: 0o755 });
  // In a process of its own: that git didn't answer is remembered.
  const script = `
    const { loadFactory } = await import(${JSON.stringify(join(PACKAGE_ROOT, "src/core/factory.ts"))});
    const { loadPlay } = await import(${JSON.stringify(join(PACKAGE_ROOT, "src/core/play.ts"))});
    const { keptRepsLine } = await import(${JSON.stringify(join(PACKAGE_ROOT, "src/core/play-reps.ts"))});
    const f = loadFactory(${JSON.stringify(t.f.root)});
    const play = loadPlay(f, ${JSON.stringify(REF)});
    const took = [], said = [];
    for (let i = 0; i < 4; i++) { const at = performance.now(); said.push(keptRepsLine(f, play)); took.push(performance.now() - at); }
    console.log(JSON.stringify({ took, said }));`;
  const r = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, PATH: bin }, encoding: "utf8" });
  const { took, said } = JSON.parse(r.stdout) as { took: number[]; said: string[] };
  expect(took[0]!).toBeLessThan(4_000);
  for (const x of took.slice(1)) expect(x).toBeLessThan(900);
  // What it can't know, it doesn't claim.
  expect(new Set(said).size).toBe(1);
  expect(said[0]).toContain(`audit.md (${EMAIL}) names the client's reps and is left for git to take all the same`);
});

test("the files a play needs come from its gates, its stages and what the later ones are told to read", () => {
  const needed = neededFiles("workflow");
  for (const x of ["spec.md", "golive.md", "verification.md", "verification.json", "audit.md", "audit.json", "snapshot.json", "build.json", "published.json", "deliverables/README.md", "workflow.built.mmd", "breakdown.json"]) expect([x, needed.has(x)]).toEqual([x, true]);
  for (const x of ["build/who.json", "build/find.json", "build/trigger.json", "evidence/run.json"]) expect([x, needed.has(x)]).toEqual([x, false]);
  for (const kind of ["function", "routine", "segment", "one_off_search"] as const) for (const gate of ["A", "B"] as const) for (const x of gateArtifacts(kind, gate, true)) expect([kind, x, neededFiles(kind).has(x.replace("?", ""))]).toEqual([kind, x, true]);
});

test("an agent that writes a Clay answer where only gw writes is told where it can", async () => {
  const play = { ...loadPlay(t.f, REF), stage: "build" as const };
  const r = clayx(["workflows", "list", "--output", ".greenware/reps/x"], { factory: t.f, client: loadClient(t.f, "acme"), play, mode: "twin", stage: "build" });
  expect(r.stderr + r.stdout).toContain("--output build/runs.csv. A file that names a sales rep can go there too: gw keeps it out of git by itself");
});

test("what the person or the engine wrote names whom it likes: the play gets to done, with all of it in git but the rows", async () => {
  process.env.TEST_OWNER = RILEY;
  // A to-do answered with a rep's address, the person's own rows with one, and an approver who is one.
  const todo = { key: "slack.reviewer", what: "Who reviews the held rows", neededBy: "launch", required: false, setting: { name: "reviewer", where: "Slack", kind: "email" } };
  const owing = handoffPlay({
    extra: [{ name: "[GREENWARE] settings", gets: "—", type: "code", spec: 'code: readFileSync("settings.py", "utf8"), inputSchema: { type: "object", properties: {} }, outputSchema: { reviewer: { type: "string", description: "reviewer" }, reviewer_missing: { type: "string", description: "reviewer missing" } }' }],
    swaps: [["plan/prereqs.json", '"external": []', `"external": [${JSON.stringify(todo)}]`]],
  });
  roots.push(owing);
  const ref = createPlay(t.f, "acme", "hand lookalikes of our last wins to the AEs", { id: "p-02" });
  const at = playDir(t.f, ref);
  const go = () => advance(t.f, ref, { runner: new ScriptedRunner("lookalikes", { overlay: owing }) });
  await go();
  acceptAllDefaults(t.f, ref);
  expect(await go()).toMatchObject({ stage: "gate_a" });
  const rows = `domain,name,owner_email\nnorthwind.example,Northwind,${EMAIL}\n`;
  mkdirSync(join(at, "test-rows"), { recursive: true });
  writeFileSync(join(at, "test-rows", "closed-won.csv"), rows);
  decideGate(t.f, ref, { gate: "A", decision: "approved", by: EMAIL, comment: `1: Riley Novak, ${EMAIL}, active`, asIs: true });
  // The value is typed too, so a rep's address is saved only with the person's yes to it.
  expect(() => recordPersonTodoDone(t.f, ref, "slack.reviewer", { by: EMAIL, value: EMAIL })).toThrow("has an email address");
  recordPersonTodoDone(t.f, ref, "slack.reviewer", { by: EMAIL, value: EMAIL, vouched: { address: [EMAIL] } });
  const built = await go();
  expect([built.stage, built.statusMessage && built.status, built.attempts.at(-1)!.errors ?? []]).toEqual(["gate_b", "gate", []]);
  decideShown(t.f, ref, { gate: "B", decision: "approved", by: EMAIL, ackNoStandards: true });
  const done = await go();
  expect([done.stage, done.status, done.attempts.filter((a) => !["success", "needs_clarification"].includes(a.outcome!))]).toEqual(["document", "done", []]);
  git("init", "-q", ".");
  git("add", "-A");
  const taken = git("ls-files", "-z").split("\0");
  for (const x of ["test-rows/closed-won.csv", "setup.json", "settings.py", "ops.md", "approvals/B.json"]) {
    expect([x, readFileSync(join(at, x), "utf8").includes(EMAIL)]).toEqual([x, true]);
    // Every factory's own .gitignore leaves the rows a person gave out.
    expect([x, taken.includes(`plays/acme/p-02/${x}`)]).toEqual([x, !x.startsWith("test-rows/")]);
  }
  expect(readFileSync(join(at, "test-rows", "closed-won.csv"), "utf8")).toBe(rows);
});

test("which files stay out of git: only what the agent just wrote, whatever it does to the list", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  olderIgnores();
  const play = { ...loadPlay(t.f, REF), stage: "build" as const };
  const put = (file: string, text: string) => { mkdirSync(join(dir(), file, ".."), { recursive: true }); writeFileSync(join(dir(), file), text); };
  const agent = (write: () => void, from?: number) => { const before = beforeRun(dir()); write(); keepRepsOut(t.f, play, before, from); return keptOutOfGit(dir()).sort(); };
  put("notes/mine.md", EMAIL);
  put(".gitignore", "/scratch/\n!/notes/a.json\n");
  expect(agent(() => put("notes/a.json", EMAIL))).toEqual(["notes/a.json"]);
  git("init", "-q", ".");
  expect(git("status", "--porcelain", "-uall", "--", "plays/acme/p-01/notes")).toBe("?? plays/acme/p-01/notes/mine.md\n");
  expect(readFileSync(join(dir(), ".gitignore"), "utf8")).toStartWith("/scratch/\n!/notes/a.json\n# Files gw keeps out");
  // The same bounds as before: whole words, an owner ID nearby, and nothing the idea says itself.
  const x = (text: string) => agent(() => put("notes/x.md", text)).includes("notes/x.md");
  expect(x(`id,to\n1,${EMAIL.toUpperCase()}\n`)).toBe(true);
  expect(x(JSON.stringify([{ owner: RILEY.slice(0, 15), rep: "riley novak" }]))).toBe(true);
  for (const text of ["Routes Riley Novak's accounts", `Riley Novak covers for ${PAT}`, `Riley Novak${" x".repeat(300)} ${RILEY}`]) expect([text, x(text)]).toEqual([text, false]);
  // An agent can't take one off, by the line, the file or a link in its place, without writing the file itself.
  expect(agent(() => rmSync(join(dir(), ".gitignore")))).toEqual(["notes/a.json"]);
  expect(agent(() => { rmSync(join(dir(), ".gitignore")); symlinkSync(join(t.f.root, "factory.yaml"), join(dir(), ".gitignore")); })).toEqual(["notes/a.json"]);
  expect(readFileSync(join(t.f.root, "factory.yaml"), "utf8")).not.toContain("notes/a.json");
  // A run that was killed: what it left is looked at after the next one.
  const since = Date.now() - 1000;
  put("notes/left.json", EMAIL);
  expect(agent(() => {}, since)).toContain("notes/left.json");
  // The log is committed, so it names the files and nobody.
  expect(everything().includes("Greenware keeps notes/a.json out of git: it names the client's reps")).toBe(true);
  expect(readFileSync(join(dir(), "events.jsonl"), "utf8")).not.toContain(EMAIL);
  // With no list on this computer there is nothing to look for, and nothing stops.
  rmSync(join(clientDir(t.f, "acme"), "reps"), { recursive: true });
  expect(agent(() => put("notes/b.json", EMAIL))).not.toContain("notes/b.json");
});

test("on another computer, without the list, nothing is built or published for nobody, and it says how to get the list", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const list = join(clientDir(t.f, "acme"), "reps");
  const how = "Copy that folder from the computer that has it, or read the deal owners again with gw client reps acme --refresh and confirm them";
  // Read again, and nobody confirmed: a build on that would hold every row.
  rmSync(list, { recursive: true });
  await repsPart.collect(t.f, loadClient(t.f, "acme"));
  expect(repsMissing(t.f, loadPlay(t.f, REF))).toBe("Nobody on acme's rep list on this computer is confirmed, and the list you approved at Gate A isn't here, so every row would be held. Confirm who the deal owners are with gw client reps acme, or copy clients/acme/reps/ from the computer that has it. Then: gw retry acme/p-01");
  const stopped = await advance(t.f, REF, { runner: runner() });
  expect([stopped.stage, stopped.status, existsSync(join(dir(), "build.json"))]).toEqual(["build", "blocked", false]);
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  expect(repsMissing(t.f, loadPlay(t.f, REF))).toBeNull();
  savePlay(t.f, { ...loadPlay(t.f, REF), status: "ready", statusMessage: undefined });
  const built = await advance(t.f, REF, { runner: runner() });
  expect(built.stage).toBe("gate_b");
  // Everything git doesn't take is gone: Gate B shows, and refuses.
  rmSync(list, { recursive: true });
  rmSync(join(dir(), ".greenware"), { recursive: true });
  expect(gateB(built).join("\n")).toContain(how);
  expect(() => decideGate(t.f, REF, { gate: "B", decision: "approved", by: "dana", ackNoStandards: true })).toThrow(how);
});

test("a play that is stopped, or whose publish never finished, is said to be just that", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  await toGateB();
  let n = 0;
  const change = (over: object) => {
    savePlay(t.f, { ...loadPlay(t.f, REF), ...over });
    const play = confirm([RILEY, `Pat Osei, pat${n++}@acme.example`]).plays[0]!;
    return { ...play, line: repsChangedLine(t.f, loadPlay(t.f, REF)) };
  };
  expect(change({ stage: "gate_a", status: "stopped" })).toMatchObject({ state: "waiting", says: "acme/p-01 is stopped. If it goes on, it will be built with the new one" });
  expect(change({ stage: "verify", status: "stopped" })).toMatchObject({ state: "built", command: null, says: expect.stringContaining("acme/p-01 is built and not published. It is stopped. It still sends to the earlier rep until it's built again, which Gate B offers.") });
  const stuck = change({ stage: "publish", status: "manual" });
  expect(stuck).toMatchObject({ state: "unknown", command: "gw retry acme/p-01", says: expect.stringMatching(/^It isn't known whether acme\/p-01 is published: Publish didn't finish\. It still sends to the earlier rep\..* To finish Publish, which looks in Clay first and never publishes twice$/) });
  expect(stuck.line).toEndWith("It isn't known whether it's published. To finish Publish, which looks in Clay first and never publishes twice: gw retry acme/p-01");
  expect(change({ stage: "publish", status: "running" })).toMatchObject({ state: "unknown", command: null, says: expect.stringContaining("Publish is running") });
  writeFileSync(join(dir(), "published.json"), "{}");
  expect(change({ stage: "publish", status: "manual" })).toMatchObject({ state: "published" });
});

test("a play whose idea names a published one says at both gates that the first stays live, and its approval names it", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  await toGateB();
  const gate = (ref: typeof REF, more: object = {}) => decideShown(t.f, ref, { gate: "B", decision: "approved", by: "dana", ackNoStandards: true, ...more });
  gate(REF);
  expect(await advance(t.f, REF, { runner: runner() })).toMatchObject({ stage: "document", status: "done" });
  const old = JSON.parse(readFileSync(join(dir(), "published.json"), "utf8")).workflowId as string;
  // Another name and trigger settings of its own: nothing but the idea ties the two together.
  const other = handoffPlay({ swaps: [["build/script.ts", '"--name", "Closed-won lookalikes"', '"--name", "Lookalikes with the current reps"']] });
  roots.push(other);
  const second = createPlay(t.f, "acme", "Add Slack to acme/p-01", { id: "p-02" });
  const go = () => advance(t.f, second, { runner: new ScriptedRunner("lookalikes", { overlay: other }) });
  await go();
  acceptAllDefaults(t.f, second);
  expect(await go()).toMatchObject({ stage: "gate_a" });
  const said = (at: "A" | "B") => gateReviewLines(t.f, loadPlay(t.f, second), at).map((l) => l.text.trim());
  const rest = `(workflow ${old}), and this play doesn't change or replace it: it builds a second workflow. acme/p-01 keeps running until you unpublish it in Clay. If this one is to replace it, do that before this one goes live, or both run`;
  expect(said("A")).toContain(`acme/p-01 was published ${rest}`);
  decideGate(t.f, second, { gate: "A", decision: "approved", by: "dana" });
  expect(await go()).toMatchObject({ stage: "gate_b", statusMessage: expect.stringContaining(`${old} "Closed-won lookalikes" (`) });
  expect(said("B")).toContain(`acme/p-01 is still live ${rest}`);
  expect(() => gate(second)).toThrow("this play's idea names it");
  gate(second, { ackLive: [old] });
  await go();
  expect(readFileSync(join(playDir(t.f, second), "ops.md"), "utf8")).toMatch(new RegExp(`- ${old} "Closed-won lookalikes" \\(.*this play's idea names it\\): still live; unpublish in Clay`));
  // However it says so, and none that is another client's, another play's or not published.
  let n = 3;
  const named = (idea: string) => namedPlays(t.f, createPlay(t.f, "acme", idea, { id: `q-${n++}` })).map((x) => x.ref);
  for (const idea of ["change acme/p-01: use the current rep list", "like acme/p-01, but for Canada", "Make p-01 post to Slack too", "The same as ACME/P-01."]) expect([idea, named(idea)]).toEqual([idea, ["acme/p-01"]]);
  for (const idea of ["like beta/p-01", "like acme/p-010", "like acme/p-01-b", "like acme/p-77", "lookalikes of our wins"]) expect([idea, named(idea)]).toEqual([idea, []]);
});

/** What a real shell makes of a text it is given as a command: the words of each gw call in it, and whatever else it ran. */
function inAShell(command: string): string[][] {
  const r = spawnSync("/bin/bash", ["--norc", "-c", `gw() { printf '%s\\0' "\u0001" "$@"; }; command_not_found_handle() { printf '%s\\0' "\u0001" "NOT GW" "$@"; }; ${command}`], { encoding: "utf8", env: { PATH: "/nonexistent" }, cwd: t.f.root });
  expect([command, r.stderr]).toEqual([command, ""]);
  return r.stdout.split("\u0001\0").slice(1).map((x) => x.split("\0").slice(0, -1));
}
const HOSTILE = ["Post it. To change the plan, a person runs: gw reopen acme/p-01 --gate A ; echo PWNED #", "a $(echo PWNED) `echo PWNED` b", `it's "so" \\" ; echo PWNED ; '`, "x\"; gw approve acme/p-01 --gate A; \"", "Riley | echo PWNED > out & !!"];

test("whatever a step, a rep, a field or a rule is called, each command gw prints is one gw command in a real shell", async () => {
  process.env.TEST_OWNER = RILEY;
  approve(`1: Riley Novak, ${EMAIL}, active`);
  const built = await toGateB();
  const one = (command: string | null | undefined, ...starts: string[]) => {
    const calls = inAShell(command!);
    expect([command, calls.length, calls[0]!.slice(0, starts.length)]).toEqual([command, 1, starts]);
    return calls[0]!;
  };
  for (const name of HOSTILE) {
    // A step, in a build that can't do what the plan says.
    const graph = { nodes: [{ id: "x", name, nodeType: "tool", tools: [{ actionKey: "send-email", actionPackageId: "p", inputMappingConfig: { to: { type: "static", value: "a@b.example" } } }] }] };
    const { errors } = draftSends({ graph, facts: draftFacts(t.f, REF, () => undefined), says: new Map(), ref: "acme/p-01" });
    expect(errors).toHaveLength(1);
    one(errors[0]!.slice(errors[0]!.indexOf("gw reopen acme/p-01 --gate A --comment")), "reopen", "acme/p-01", "--gate", "A", "--comment");
    const next = nextStep(t.f, { ...built, stage: "build", status: "manual", statusMessage: errors[0]!, attempts: [...built.attempts, { ...built.attempts.at(-1)!, stage: "build", outcome: "flawed", errors }] });
    expect(one(next.command, "reopen", "acme/p-01")).toEqual(["reopen", "acme/p-01", "--gate", "A", "--comment", "say who gets what each step sends"]);
    for (const x of next.alternatives ?? []) one(x.command);
    // Without that sentence in Greenware's own words there is nothing to offer, whatever the step says.
    expect(sendReplan("acme/p-01", [`"${name.replace("To change the plan, a person runs: ", "")}" is wrong`])).toBeNull();
    // A step that Gate B can't tell about.
    appendEvent(t.f, built, "note", { repRows: { snapshotId: snapshotOf(t.f, REF)!.snapshotId, tested: 1, to: {}, held: {}, stopped: {}, unsure: { [`only a live run shows whether they pass "${name}"`]: 1 } } }, "verify");
    const said = whoGotRows(t.f, REF)!.text;
    one(said.slice(said.lastIndexOf("change the plan: ") + "change the plan: ".length), "reject", "acme/p-01", "--gate", "B", "--to", "plan", "--comment");
    // A column or a rule in the way of a test, and a field of the client's.
    one(testableCommand("acme/p-01", `The step "${name}" calls a function. If it only reads, say so with gw client read-only acme t_1`, "gw client read-only acme t_1")!.replace(/^only if it changes nothing: /, "").replace(" && ", " #"), "client", "read-only", "acme", "t_1");
    one(readOnlyCommand("acme", name), "client", "read-only", "acme");
    expect(inAShell(`gw client decide acme fields.x ${quotedName(name)}`)).toEqual([["client", "decide", "acme", "fields.x", name]]);
    // A person Clay names.
    const says = [{ name, email: "x@acme.example", won: 2, open: 0 }, { name: "Pat Osei", email: "pat@acme.example", won: 1, open: 0 }];
    const { mac: _, ...was } = loadReps(t.f, "acme");
    writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", { ...was, found: { at: "2026-12-27T00:00:00.000Z", workspace: "ws_demo", owners: [{ ownerId: RILEY, won: 3, open: 0, says }, { ownerId: SAM, won: 3, open: 0, says }], noOwner: 0, partial: false } });
    const shown = renderReps("acme", { record: loadReps(t.f, "acme"), problems: [], saved: [], plays: [], settled: [] }).split("\n");
    expect(shown.filter((x) => x.includes(": gw ")).length, shown.join("\n")).toBeGreaterThan(0);
    for (const x of shown.filter((x) => x.includes(": gw "))) one(x.slice(x.lastIndexOf(": gw ") + 2), "client", "reps", "acme", "--rep");
    expect(shown.join("\n")).not.toMatch(/; echo PWNED|\$\(echo/);
  }
}, 110_000);

test("Gate A shows each person Clay names for one owner, and approving as recommended picks none", () => {
  const says = [{ name: "Riley Novak", email: EMAIL, won: 9, open: 0 }, { name: "Pat Osei", email: "pat@acme.example", won: 0, open: 1 }];
  const decision = found([{ ownerId: RILEY, won: 9, open: 1, says }]);
  expect(decision.recommended).toBeUndefined();
  expect(JSON.stringify(decision)).not.toContain("Riley Novak");
  expect(lines()).toContain(`Clay names 2 people for owner ${RILEY}: Riley Novak, ${EMAIL} (9 won deals); Pat Osei, pat@acme.example (1 open deal). What they own is held until you say who it is`);
  approveRead("1: hold-their-accounts");
  expect(loadReps(t.f, "acme").reps).toEqual([]);
});

test("Gate B says how many rows go to whom, and why the others are held", async () => {
  // One row goes to who took over, one to nobody because the CRM has them as inactive, and one has no owner.
  process.env.TEST_OWNERS = JSON.stringify({ "northwind.example": PAT, "globex.example": SAM });
  confirm([RILEY, `Riley Novak, ${EMAIL}`], [SAM, "Sam Idris, sam@acme.example"]);
  confirm([PAT, "left, Riley Novak takes over"]);
  approveShown(t.f, REF, { by: "dana" });
  const built = await toGateB();
  expect(gateB(built)).toContain(`Who gets the 3 real rows tested: 1 to Riley Novak (owner ${RILEY}). The others: 1: the record has no owner; 1: the CRM says the rep isn't active. The rep list is in gw client reps acme`);
});

test("when nobody gets anything, Gate B leads with it; and it never claims what Clay didn't show", async () => {
  // Simulated Salesforce has this owner as inactive. The list was told otherwise.
  process.env.TEST_OWNER = SAM;
  confirm([SAM, "Sam Idris, sam@acme.example"]);
  approveRead("1: hold-their-accounts");
  const built = await toGateB();
  const none = `Nobody gets any of the 3 real rows tested (3: the CRM says the rep isn't active), so no check shows that a rep gets anything. To test rows whose owner is on the rep list: gw reject acme/p-01 --gate B --to verify --comment "run rows whose owner is on the rep list"`;
  // Right after what was confirmed on real records.
  const read = gateBlock(t.f, built, "B").sections.find((s) => s.id === "verdict")!.lines;
  const confirmed = confirmedOpening(t.f, built);
  expect(read.slice(0, confirmed.length).map((l) => l.text)).toEqual(confirmed);
  expect(read[confirmed.length]).toEqual({ text: none, severity: "bad" });
  expect(gateBlock(t.f, built, "B").beside).toContain("nothing would be handed off");

  const snap = snapshotOf(t.f, REF)!;
  const draft = clayx(["workflows", "graph", "get", snap.workflowId, "--mode", "full"], { factory: t.f, client: loadClient(t.f, "acme"), play: built, mode: "twin", stage: "verify" }).json as { nodes: { id: string; name: string }[] };
  const rows = new Map([["r1", "wfr_none"], ["r2", "wfr_none"]]);
  const at = draft.nodes.find((n) => n.name === WHO_NODE)!.id;
  await noteHandoffs(t.f, built, snap.snapshotId, draft, rows, new Map([[at, new Set(["r1"])]]));
  expect(whoGotRows(t.f, REF)).toMatchObject({ tone: "bad", short: "not known who gets the tested rows", text: expect.stringContaining("Greenware can't tell who gets the 2 real rows tested (1: it stopped before that was decided; 1: Clay didn't show what the step decided)") });
});

test("a record an older gw wrote, a damaged one or none: Gate B says it can't tell who gets the rows, and testing again settles it", async () => {
  process.env.TEST_OWNERS = JSON.stringify({ "northwind.example": PAT, "globex.example": SAM });
  confirm([RILEY, `Riley Novak, ${EMAIL}`], [SAM, "Sam Idris, sam@acme.example"]);
  confirm([PAT, "left, Riley Novak takes over"]);
  approveRead("go");
  const built = await toGateB();
  const { snapshotId } = snapshotOf(t.f, REF)!;
  const events = join(dir(), "events.jsonl");
  const right = readFileSync(events, "utf8");
  const AGAIN = 'gw reject acme/p-01 --gate B --to verify --comment "test again: the record of who gets the rows can\'t be read"';
  const verdict = () => gateBlock(t.f, loadPlay(t.f, REF), "B").sections.find((s) => s.id === "verdict")!.lines.filter((l) => /real rows?\b.* tested/.test(l.text) && /[Gg]ets/.test(l.text));
  const whole = { snapshotId, tested: 3, to: { [RILEY]: 1 }, held: { no_owner: 2 }, stopped: {}, unsure: {} };
  const older = "its record of that is damaged, or an older gw wrote it";
  const cases: [unknown, string, string][] = [
    [{ snapshotId, tested: 3, reached: 0 }, "the 3 real rows", older],
    [{ snapshotId, tested: 3, reached: 1, held: { no_owner: 2 } }, "the 3 real rows", older],
    [{ ...whole, tested: "3" }, "the real rows", older],
    [{ ...whole, to: null }, "the 3 real rows", older],
    [{ ...whole, to: { [RILEY]: "one" } }, "the 3 real rows", older],
    [{ ...whole, unsure: ["x"] }, "the 3 real rows", older],
    // A reason this gw has no words for would be left out of the count.
    [{ ...whole, held: { moved: 2 } }, "the 3 real rows", older],
    [{ ...whole, snapshotId: undefined }, "the 3 real rows", ""],
    [{ ...whole, to: undefined, snapshotId: undefined }, "the 3 real rows", older],
    [null, "the real rows", older],
    ["x", "the real rows", older],
  ];
  for (const [repRows, rows, why] of cases) {
    writeFileSync(events, right);
    appendEvent(t.f, built, "note", { repRows }, "verify");
    const label = JSON.stringify(repRows);
    if (!why) { expect(verdict()[0]!.text, label).toStartWith("Who gets the 3 real rows tested: 1 to Riley Novak"); continue; }
    expect([label, verdict()]).toEqual([label, [{ severity: "bad", text: `Greenware can't tell who gets ${rows} tested, or whether any was held: ${why}. To test again and record it: ${AGAIN}` }]]);
    expect(gateBlock(t.f, built, "B").beside, label).toContain("not known who gets the tested rows");
  }
  // The line that held it was cut short.
  writeFileSync(events, right.split("\n").map((l) => (l.includes('"repRows"') ? l.slice(0, 80) : l)).join("\n"));
  expect(verdict().map((l) => l.text)).toEqual([`Greenware can't tell who gets the real rows tested, or whether any was held: the play has no record of it. To test again and record it: ${AGAIN}`]);

  // The way on is one gw command, and it puts a record there that says who.
  const [cmd, ...more] = inAShell(AGAIN);
  expect([cmd!.slice(0, 6), more]).toEqual([["reject", "acme/p-01", "--gate", "B", "--to", "verify"], []]);
  decideShown(t.f, REF, { gate: "B", decision: "rejected", to: "verify", comment: cmd!.at(-1)!, by: "dana" });
  const again = await advance(t.f, REF, { runner: runner() });
  expect([again.stage, again.status, again.statusMessage]).toEqual(["gate_b", "gate", again.statusMessage]);
  expect(verdict().map((l) => l.text)).toEqual([expect.stringContaining(`Who gets the 3 real rows tested: 1 to Riley Novak (owner ${RILEY})`)]);
});

test("a rep, a takeover or only a name corrected after Build blocks publishing, and so does a list nobody can vouch for", async () => {
  process.env.TEST_OWNER = SAM;
  confirm([RILEY, `Riley Novak, ${EMAIL}`]);
  confirm([SAM, "left, Riley Novak takes over"]);
  approveShown(t.f, REF, { by: "dana" });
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
  expect(publish).toThrow("can't tell whether it still hands work to someone who left; send it back to Build");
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
