/**
 * What a real play showed at Gate A (ORCHID-739): two decisions the person had already made in Clarify, a reason for
 * missing data read as a no, and a risk only plan.md named, on which Build then stopped. The words are that play's.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { KEPT_FILE } from "../src/core/kept.ts";
import { settledItems } from "../src/core/blocked-build.ts";
import { advance } from "../src/core/engine.ts";
import { askLines, gateAList } from "../src/core/gate-asks.ts";
import { decisionErrors, gateDecisions, settledInClarify } from "../src/core/gate-decisions.ts";
import { applyAutoApprove, gateHash, loadApproval } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { planRisks, riskErrors } from "../src/core/plan-risks.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { App } from "../src/tui/App.tsx";
import { decideConfirmed as decideGate, approveShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory | undefined;
let made: string[] = [];
afterEach(() => {
  t?.cleanup();
  t = undefined;
  for (const d of made) rmSync(d, { recursive: true, force: true });
  made = [];
});

type Raw = Record<string, any>;
const REF: PlayRef = { client: "acme", id: "once-01" };
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

const WHO = "The AE who owns the won deal it resembles. If that deal has no owner or the owner is inactive, hold the company and list it in the run export for a person to assign.";
const WHERE = "A Slack DM to the assigned AE, with no new CRM records.";
const QUESTIONS = [
  { id: "Q1", question: "Which AE should get each new lookalike company: the AE who owns the won deal it resembles, or the AE whose territory it falls in?" },
  { id: "Q2", question: "Where should AEs receive these companies: a Slack DM, a Salesforce task, or a HubSpot task?" },
].map((x) => ({ ...x, why: "It decides the routing", default: "The seed account's owner AE", source: "human", priority: "P0", status: "open" }));

const profile: Raw = { id: "which-profile", question: "Which companies count as a match?", recommended: "won-accounts", options: [{ id: "won-accounts", action: "approve", what: "Companies like the won accounts" }, { id: "field-service", action: "replan", what: "Field service companies" }] };
const whoGetsIt: Raw = { id: "who-gets-it", question: "Which AE should get each new company?", recommended: "deal-owner", clarify: { question: "Q1", answer: "deal-owner" }, options: [
  { id: "deal-owner", action: "approve", what: "The AE who owns the won deal it resembles; with no active owner, the company is held for a person to assign. Today one AE gets everything" },
  { id: "by-territory", action: "later", what: "By territory" },
] };
const whereItArrives: Raw = { id: "where-it-arrives", question: "Where should AEs receive the companies?", recommended: "slack-dm", clarify: { question: "Q2", answer: "slack-dm" }, options: [
  { id: "slack-dm", action: "approve", what: "A Slack DM to the AE, with no new CRM records" },
  { id: "crm-task", action: "later", what: "A CRM task" },
] };
const crmInstead: Raw = { ...whereItArrives, recommended: "crm-task", clarify: { question: "Q2", answer: "slack-dm", changed: "Slack isn't connected in this workspace, and the CRM is" }, options: [{ id: "slack-dm", action: "replan", what: "A Slack DM to the AE" }, { id: "crm-task", action: "approve", what: "A CRM task for the AE" }] };
const RISK: Raw = { effect: "build_stops", what: "The first lookup might fail in this workspace. Build tests Find won deals first and stops if it fails", youCan: "Run Find won deals once in Clay before you approve" };
const RISK_LINE = "Build may stop: The first lookup might fail in this workspace. Build tests Find won deals first and stops if it fails. What you can do: Run Find won deals once in Clay before you approve";

/** The sample play driven to Gate A, with these two questions asked in Clarify and this in the plan's prereqs.json. */
async function toGateA(plan: Raw, answers: Record<string, string> = { Q1: WHO, Q2: WHERE }, gold = true): Promise<string> {
  t = tempFactory({ gold });
  const sample = new ScriptedRunner("lookalikes");
  const runner: Runner = {
    name: "asked-once",
    runStage: async (ctx) => {
      const r = await sample.runStage(ctx);
      const edit = (name: string, change: (x: Raw) => Raw) => writeFileSync(join(ctx.dir, name), JSON.stringify(change(JSON.parse(readFileSync(join(ctx.dir, name), "utf8")))));
      if (ctx.stage === "clarify") edit("questions.json", (q) => ({ ...q, questions: q.questions.map((x: Raw) => ({ ...x, ...(q.round === 1 && x.status === "open" ? QUESTIONS.find((y) => y.id === x.id) : {}) })) }));
      if (ctx.stage === "plan") edit("prereqs.json", (p) => ({ ...p, ...plan }));
      return r;
    },
  };
  createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: REF.id });
  await advance(t.f, REF, { runner });
  for (const [id, said] of Object.entries(answers)) answerQuestion(t.f, REF, id, said);
  if (Object.keys(answers).length < 2) acceptAllDefaults(t.f, REF);
  const play = await advance(t.f, REF, { runner });
  expect([play.stage, play.status, play.attempts.flatMap((a) => a.errors)]).toEqual(["gate_a", "gate", []]);
  return playDir(t.f, REF);
}

/** Everything the popup prints before it asks for the approval. */
async function popup(): Promise<string> {
  const popped: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void popped.push(a.join(" "));
  try {
    await gatesPopup(t!.f, { asker: { question: async (q) => (popped.push(q), popped.filter((x) => x === q).length > 1 ? null : "s"), close() {} } });
  } finally {
    console.log = log;
  }
  return flat(popped.join(" "));
}
/** The board after `a`, its play's pane without borders or spaces. */
async function board(): Promise<string> {
  const s = await testRender(() => <App factory={t!.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 230, height: 130 });
  const draw = async () => {
    for (let i = 0; i < 3; i++) await s.renderOnce();
    return s.captureCharFrame();
  };
  try {
    await draw();
    s.mockInput.pressKey("a");
    return (await draw()).split("\n").map((row) => row.split("││")[1]?.replace(/│\s*$/, "") ?? "").join("").replace(/[\s█▀▄]/g, "");
  } finally {
    s.renderer.destroy();
  }
}
const review = () => gateReviewLines(t!.f, loadPlay(t!.f, REF), "A").map((l) => flat(l.text));

// ---------------------------------------------------------------------------------------------------------------------
// Asked twice

test("a decision that keeps a Clarify answer isn't asked again: Gate A shows it as settled, with that answer, everywhere", async () => {
  await toGateA({ decisions: [whoGetsIt, profile, whereItArrives] });
  const list = gateAList(t!.f, loadPlay(t!.f, REF));
  expect(list.asks.map((a) => a.text)).toEqual(["1. Which companies count as a match? (recommended: Companies like the won accounts)"]);
  const settled = [
    `Which AE should get each new company? You answered Q1 in Clarify: "${WHO}". The plan: The AE who owns the won deal it resembles; with no active owner, the company is held for a person to assign. Today one AE gets everything`,
    `Where should AEs receive the companies? You answered Q2 in Clarify: "${WHERE}". The plan: A Slack DM to the AE, with no new CRM records`,
  ];
  expect(list.settled).toEqual({ lines: settled, change: 'To change it: gw reject acme/once-01 --gate A --to research --comment "Q1: <your answer>"' });
  const [shown, popped, drawn] = [review(), await popup(), await board()];
  for (const line of ["Not asked, because the plan keeps your answer from Clarify:", ...settled, list.settled!.change]) {
    expect(shown).toContain(line);
    expect(popped).toContain(line);
    expect(drawn).toContain(line.replace(/\s/g, ""));
  }
  expect(nextStep(t!.f, loadPlay(t!.f, REF)).reason).toContain(settled[0]!);
  // One answer is all it takes, and Build is told what they said in Clarify.
  approveShown(t!.f, REF, { comment: "1: as recommended" });
  expect(settledItems(t!.f, loadPlay(t!.f, REF)).find((x) => x.id === "decision.who-gets-it")?.what).toContain(`you answered Q1 in Clarify: "The AE who owns the won deal it resembles.`);
});

test("a decision that departs from a Clarify answer is asked, with the answer they gave and what changed", async () => {
  await toGateA({ decisions: [whoGetsIt, crmInstead] });
  const list = gateAList(t!.f, loadPlay(t!.f, REF));
  const line = `1. Where should AEs receive the companies? (recommended: A CRM task for the AE). Earlier you answered Q2 in Clarify: "${WHERE}". What changed: Slack isn't connected in this workspace, and the CRM is`;
  expect(list.asks.map((a) => a.text)).toEqual([line]);
  expect(list.settled?.lines).toHaveLength(1);
  expect(review()).toContain(line);
  expect(await popup()).toContain(line);
  expect(await board()).toContain(line.replace(/\s/g, ""));
  expect(refusal(() => decideGate(t!.f, REF, { gate: "A", decision: "approved" }))).toContain("Still open: 1. Where should AEs receive the companies?");
});

test("a default the person took counts as their answer, and one the agent assumed doesn't", async () => {
  const dir = await toGateA({ decisions: [whoGetsIt] }, { Q2: WHERE });
  expect(gateAList(t!.f, loadPlay(t!.f, REF)).settled?.lines[0]).toStartWith(`Which AE should get each new company? You took the default for Q1 in Clarify: "The seed account's owner AE". The plan: `);
  // Q5 is the sample's: assumed by the agent, and only listed as an assumption.
  const prereqs = join(dir, "prereqs.json");
  writeFileSync(prereqs, JSON.stringify({ ...JSON.parse(readFileSync(prereqs, "utf8")), decisions: [{ ...whoGetsIt, clarify: { question: "Q5", answer: "deal-owner" } }] }));
  expect(settledInClarify(dir, "workflow")).toEqual([]);
  expect(gateDecisions(dir, "workflow").map((d) => d.id)).toEqual(["who-gets-it"]);
  expect(decisionErrors(dir, "workflow")).toEqual([`prereqs.json: decision who-gets-it says it comes from Q5, which the person didn't answer in Clarify (they answered Q1, Q2). Leave "clarify" out, and Gate A asks it as new`]);
});

test("an approval is bound to the Clarify answers the plan names", async () => {
  const dir = await toGateA({ decisions: [whoGetsIt] });
  const before = gateHash(t!.f, REF, "A");
  const file = join(dir, "questions.json");
  writeFileSync(file, readFileSync(file, "utf8").replace("If that deal has no owner", "Unless the deal has no owner"));
  // The answer gw saved is the one shown and approved, whatever the file says; without it, the file's is.
  expect(gateHash(t!.f, REF, "A")).toBe(before);
  rmSync(join(dir, KEPT_FILE));
  expect(gateHash(t!.f, REF, "A")).not.toBe(before);
});

/** Only the files the reader needs, with Q1 answered by the person. */
function folder(prereqs: Raw, files: Raw = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-asked-once-"));
  made.push(dir);
  const questions = { round: 1, questions: [{ ...QUESTIONS[0], status: "answered", answer: WHO, answeredBy: "human" }] };
  for (const [name, x] of Object.entries({ "prereqs.json": prereqs, "questions.json": questions, ...files })) writeFileSync(join(dir, name), JSON.stringify(x));
  return dir;
}

test("a claim that doesn't hold is asked, and fails Plan with what to change", () => {
  const blocked = { "requirements.json": { decisions: [{ id: "D1", title: "Who" }], requirements: [{ key: "routing.owner", decisions: ["D1"], need: "Who owns it", status: "blocked", answer: "", source: "none", evidence: "", recommendation: "ask" }] } };
  const legal = [{ id: "deal-owner", action: "approve", what: "Only once legal signs" }];
  const cases: [string, Raw, Raw, string | null][] = [
    ["a question nobody answered", { clarify: { question: "Q9", answer: "deal-owner" } }, {}, "which the person didn't answer in Clarify"],
    ["an answer that isn't an option", { clarify: { question: "Q1", answer: "nobody" } }, {}, 'clarify.answer is "nobody", which isn\'t one of its options (deal-owner, by-territory)'],
    ["another recommendation, and not what changed", { clarify: { question: "Q1", answer: "by-territory" } }, {}, 'recommends "deal-owner", and the person answered "by-territory" (Q1). Recommend their answer, or say in clarify.changed what changed'],
    ["their answer, and something changed", { clarify: { question: "Q1", answer: "deal-owner", changed: "One AE gets all" } }, {}, "Leave clarify.changed out, or recommend what the plan does instead"],
    ["a question that isn't an id", { clarify: { question: "routing", answer: "deal-owner" } }, {}, "clarify.question: a Clarify question's id, like Q1"],
    // These are right as data, and still the person's to answer.
    ["a blocked requirement", { settles: "routing.owner" }, blocked, null],
    ["a text that could mean a wait", { options: legal }, {}, null],
  ];
  for (const [name, change, files, error] of cases) {
    const dir = folder({ decisions: [{ ...whoGetsIt, ...change }] }, files);
    expect([name, gateDecisions(dir, "workflow").length, settledInClarify(dir, "workflow").length]).toEqual([name, 1, 0]);
    const errors = decisionErrors(dir, "workflow").join("\n");
    if (error) expect([name, errors]).toEqual([name, expect.stringContaining(error)]);
    else expect([name, errors]).toEqual([name, ""]);
  }
  const right = folder({ decisions: [whoGetsIt] });
  expect([gateDecisions(right, "workflow").length, settledInClarify(right, "workflow").length, decisionErrors(right, "workflow")]).toEqual([0, 1, []]);
});

// ---------------------------------------------------------------------------------------------------------------------
// A reason for missing data

test("a reason for missing gold data is taken as the reason, whatever it starts with, and kept word for word", async () => {
  for (const reason of ["No past closed-won list to hand", "Not exported yet, Dana has it until Monday", "Only 3 deals so far"]) {
    await toGateA({}, undefined, false);
    decideGate(t!.f, REF, { gate: "A", decision: "approved", waiveGold: reason });
    expect(loadApproval(t!.f, REF, "A")).toMatchObject({ decision: "approved", waiveGold: reason });
    t!.cleanup();
  }
  t = undefined;
});

// ---------------------------------------------------------------------------------------------------------------------
// A risk the plan names

test("a risk the plan names stands at the top of Gate A, with what the person can do, everywhere", async () => {
  await toGateA({ risks: [RISK, { effect: "nothing_found", what: "No won deal is newer than 45 days", youCan: "Ask for a longer window" }] });
  const risks = ["Before you approve, the plan itself says:", RISK_LINE, "Nothing may be found: No won deal is newer than 45 days. What you can do: Ask for a longer window"];
  const shown = review();
  const lines = risks.slice(1).map((l) => `The plan itself says: ${l}`);
  const at = shown.indexOf("READ THIS FIRST");
  expect(at).toBe(2); // under the play and the workspace
  expect(shown.slice(at + 1, at + 3)).toEqual(lines);
  expect(shown.filter((l) => l.includes(RISK_LINE))).toHaveLength(1);
  expect(askLines(gateAList(t!.f, loadPlay(t!.f, REF))).slice(0, 3).map((l) => flat(l.text))).toEqual(risks);
  const [popped, drawn] = [await popup(), await board()];
  for (const line of lines) {
    expect(popped).toContain(line);
    expect(drawn).toContain(line.replace(/\s/g, ""));
  }
  expect(nextStep(t!.f, loadPlay(t!.f, REF)).reason).toContain(`tell the user first what the plan itself says: ${RISK_LINE}`);
});

test("a risk that can't be read is still named at Gate A, and fails Plan", () => {
  const dir = folder({ risks: [{ effect: "might_fail", what: "x" }] });
  expect(planRisks(dir)).toEqual(["The plan names a risk that can't be read (prereqs.json risks[0])"]);
  expect(riskErrors(dir)[0]).toMatch(/^prereqs\.json: risks\[0\]: effect: must be one of build_stops, nothing_sent, nothing_found; youCan: .* Example: \{"effect":"build_stops"/);
  expect(planRisks(folder({ risks: "Build may stop" }))).toHaveLength(1);
  expect([planRisks(folder({ risks: [] })), riskErrors(folder({ risks: [] })), riskErrors(folder({ risks: [RISK] }))]).toEqual([[], [], []]);
});

test("a standing --approve covers neither a risk nor a claim to have been answered: only the person can check them", async () => {
  for (const [plan, why] of [[{ risks: [RISK] }, "the plan names a risk you haven't seen: Build may stop"], [{ decisions: [whoGetsIt] }, 'the plan says you already settled "Which AE should get each new company?" in Clarify']] as const) {
    await toGateA(plan);
    savePlay(t!.f, { ...loadPlay(t!.f, REF), autoApprove: { gate: "A", by: "sam", at: new Date().toISOString(), comment: "Plan limit: cap 25 -> 10" } });
    expect(applyAutoApprove(t!.f, loadPlay(t!.f, REF))).toBe(false);
    expect(loadPlay(t!.f, REF).statusMessage).toContain(why);
    t!.cleanup();
  }
  t = undefined;
});
