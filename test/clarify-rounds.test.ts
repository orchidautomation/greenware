/**
 * Clarify's question budget and rounds: every P0 is asked (maxQuestionsPerRound caps P1/P2 only), a typed
 * answer gets one follow-up round up to maxClarifyRounds, and every answer nobody typed shows at Gate A.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { createPlay, loadPlay, playDir, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, assumedAnswers, loadQuestions, openQuestions } from "../src/core/questions.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { renderPlay } from "../src/herdr/watch.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const runner = new ScriptedRunner("many-p0s");
const IDEA = "lookalikes off last 45 days of closed-won, routed to AEs";
const clarifyRuns = (ref: { client: string; id: string }) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "clarify").length;

async function waiting() {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", IDEA, { id: "many-01" });
  const play = await advance(t.f, ref, { runner });
  expect({ stage: play.stage, status: play.status }).toEqual({ stage: "clarify", status: "waiting_human" });
  return ref;
}

test("six open P0s are all asked in one round, past maxQuestionsPerRound", async () => {
  const ref = await waiting();
  const open = openQuestions(loadQuestions(t.f, ref));
  expect(open.filter((x) => x.priority === "P0").map((x) => x.id)).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5", "Q6"]);
  expect(t.f.config.maxQuestionsPerRound).toBe(5);
  expect(loadPlay(t.f, ref).statusMessage).toBe("8 questions waiting for you (Clarify round 1 of 2)");
});

test("taking the defaults goes on without a second round; Gate A lists every assumed answer and how to change it", async () => {
  const ref = await waiting();
  acceptAllDefaults(t.f, ref);
  const play = await advance(t.f, ref, { runner });
  expect({ stage: play.stage, status: play.status }).toEqual({ stage: "gate_a", status: "gate" });
  expect(clarifyRuns(ref)).toBe(1);
  expect(assumedAnswers(loadQuestions(t.f, ref)).map((x) => x.id)).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "Q10"]);
  expect(play.statusMessage).toContain("10 assumed answers to check (gw show acme/many-01)");
  const view = renderPlay(t.f, play, { color: false });
  expect(view).toContain("Assumed answers (defaults and the agent's own answers)");
  expect(view).toContain("Q9 [P2] Should company names in the output be normalized? assumed: Use Clay's normalized company name (default)");
  expect(view).toContain("Q10 [P0] What marks an opportunity as closed-won? assumed: Opportunity stage = Closed Won (client CLAUDE.md, Systems) (agent)");
  expect(view).toContain('change one: gw stop acme/many-01 --comment "change Qn" && gw answer acme/many-01 Qn "<your answer>" && gw retry acme/many-01 --from research');
  expect(() => answerQuestion(t.f, ref, "Q9", "Keep the CRM name")).toThrow('Q9 is already assumed; change it with gw stop acme/many-01 --comment "change Q9" && gw answer acme/many-01 Q9 "<your answer>" && gw retry acme/many-01 --from research');
});

test("the gates popup shows the assumed answers at Gate A", async () => {
  const ref = await waiting();
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  const printed: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => printed.push(a.join(" "));
  try {
    await gatesPopup(t.f, { asker: { question: async () => "s", close() {} } });
  } finally {
    console.log = log;
  }
  const out = printed.join("\n");
  expect(out).toContain("Assumed answers (defaults and the agent's own answers)");
  expect(out).toContain("  Q4 [P0] What is the monthly credit ceiling for this play? assumed: 300 credits a month (default)");
  expect(out).toContain('change one: gw stop acme/many-01 --comment "change Qn" && gw answer');
  expect(loadPlay(t.f, ref).status).toBe("gate");
});

test("a typed answer gets a follow-up round; at the round limit Clarify stops for the person, then moves on", async () => {
  const ref = await waiting();
  answerQuestion(t.f, ref, "Q1", "US only, 100-500 employees");
  acceptAllDefaults(t.f, ref);
  let play = await advance(t.f, ref, { runner });
  // Round 2 followed up on Q1 and asked one new P0; it is the last round, and the person is told so.
  expect({ stage: play.stage, status: play.status, clarifyRounds: play.clarifyRounds }).toEqual({ stage: "clarify", status: "waiting_human", clarifyRounds: 2 });
  expect(play.statusMessage).toBe("1 question waiting for you (Clarify round 2 of 2, the last: Research starts once they're answered)");
  expect(openQuestions(loadQuestions(t.f, ref)).map((x) => x.id)).toEqual(["Q11"]);
  expect(existsSync(join(playDir(t.f, ref), "questions-round-1.json"))).toBe(true);
  // A typed answer in the last round is used, and Clarify does not run a third time.
  answerQuestion(t.f, ref, "Q11", "Yes, the seeds too");
  play = await advance(t.f, ref, { runner });
  expect({ stage: play.stage, status: play.status }).toEqual({ stage: "gate_a", status: "gate" });
  expect(clarifyRuns(ref)).toBe(2);
  const q = loadQuestions(t.f, ref)!;
  expect(q.round).toBe(2);
  expect(q.questions.find((x) => x.id === "Q1")).toMatchObject({ answer: "US only, 100-500 employees", answeredBy: "human" });
});

test("a failed follow-up attempt leaves the person's answers in questions.json, and the retry starts from them", async () => {
  const ref = await waiting();
  answerQuestion(t.f, ref, "Q1", "US only, 100-500 employees");
  acceptAllDefaults(t.f, ref);
  const dropsAnswers = { name: "drops-answers", async runStage(ctx: StageContext) {
    const file = join(ctx.dir, "questions.json");
    const q = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ round: 2, questions: q.questions.map((x: Record<string, unknown>) => ({ ...x, status: "open", answer: undefined, answeredBy: undefined })) }));
    return { ok: true };
  } };
  const play = await advance(t.f, ref, { runner: dropsAnswers, maxSteps: 3 });
  expect({ stage: play.stage, status: play.status }).toEqual({ stage: "clarify", status: "manual" });
  expect(play.attempts.filter((a) => a.stage === "clarify").map((a) => a.outcome)).toEqual(["needs_clarification", "flawed", "flawed"]);
  expect(loadQuestions(t.f, ref)!.questions.find((x) => x.id === "Q1")).toMatchObject({ status: "answered", answer: "US only, 100-500 employees", answeredBy: "human" });
  resetForRetry(t.f, ref);
  const retried = await advance(t.f, ref, { runner });
  expect({ stage: retried.stage, status: retried.status }).toEqual({ stage: "clarify", status: "waiting_human" });
  expect(openQuestions(loadQuestions(t.f, ref)).map((x) => x.id)).toEqual(["Q11"]);
});

test("maxClarifyRounds 1 keeps Clarify to a single round", async () => {
  const ref = await waiting();
  t.f.config.maxClarifyRounds = 1;
  answerQuestion(t.f, ref, "Q1", "US only");
  acceptAllDefaults(t.f, ref);
  const play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_a");
  expect(clarifyRuns(ref)).toBe(1);
});

test("while Clarify waits, the person can replace an assumed default or an agent answer with gw answer", async () => {
  const ref = await waiting();
  expect(renderPlay(t.f, loadPlay(t.f, ref), { color: false })).toContain('change one: gw answer acme/many-01 Qn "<your answer>"');
  answerQuestion(t.f, ref, "Q9", "Keep the CRM's own name");
  answerQuestion(t.f, ref, "Q10", "Stage = Closed Won or Renewal Won");
  const q = loadQuestions(t.f, ref)!;
  expect(q.questions.find((x) => x.id === "Q9")).toMatchObject({ status: "answered", answer: "Keep the CRM's own name", answeredBy: "human" });
  expect(q.questions.find((x) => x.id === "Q10")).toMatchObject({ status: "answered", answeredBy: "human" });
  expect(() => answerQuestion(t.f, ref, "Q10", "again")).toThrow("Q10 is already answered");
  expect(() => answerQuestion(t.f, ref, "Q9", null)).toThrow("Q9 is already answered");
  expect(openQuestions(q)).toHaveLength(8);
});

test("retry --from clarify starts a fresh round budget", async () => {
  const ref = await waiting();
  answerQuestion(t.f, ref, "Q1", "US only");
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref).clarifyRounds).toBe(2);
  setStatus(t.f, savePlay(t.f, loadPlay(t.f, ref)), "manual", "test: start over");
  resetForRetry(t.f, ref, "clarify");
  expect(loadPlay(t.f, ref).clarifyRounds).toBe(0);
  expect(existsSync(join(playDir(t.f, ref), "questions-round-1.json"))).toBe(false);
  const play = await advance(t.f, ref, { runner });
  expect({ status: play.status, round: loadQuestions(t.f, ref)!.round }).toEqual({ status: "waiting_human", round: 1 });
});
