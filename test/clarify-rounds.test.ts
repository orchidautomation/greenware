/**
 * Clarify's question budget and rounds: every P0 is asked (maxQuestionsPerRound caps P1/P2 only), a typed
 * answer gets one follow-up round up to maxClarifyRounds, and every answer nobody typed shows at Gate A.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { createPlay, loadPlay, playDir, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, assumedAnswers, loadQuestions, openQuestions } from "../src/core/questions.ts";
import { waitOf } from "../src/core/waits.ts";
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

test("a waiting play says how many questions are still open after each answer, and it is still the same wait (ORCHID-757)", async () => {
  const ref = await waiting();
  const since = waitOf(t.f, loadPlay(t.f, ref));
  answerQuestion(t.f, ref, "Q1", "US only");
  expect(loadPlay(t.f, ref).statusMessage).toBe("7 questions waiting for you (Clarify round 1 of 2)");
  expect(waitOf(t.f, loadPlay(t.f, ref))).toEqual(since);
  answerQuestion(t.f, ref, "Q1", "US and Canada"); // changed, not one fewer
  expect(loadPlay(t.f, ref).statusMessage).toBe("7 questions waiting for you (Clarify round 1 of 2)");
  // Answered while stopped: it waits for what is open now, not for what was open then.
  stopPlay(t.f, ref, { comment: "asking the client", by: "sam" });
  for (const id of ["Q2", "Q3", "Q4", "Q5", "Q6"]) answerQuestion(t.f, ref, id, null);
  expect(resetForRetry(t.f, ref).statusMessage).toBe("2 questions waiting for you (Clarify round 1 of 2)");
  answerQuestion(t.f, ref, openQuestions(loadQuestions(t.f, ref))[0]!.id, "The account owner");
  const play = loadPlay(t.f, ref);
  expect([play.status, play.statusMessage]).toEqual(["waiting_human", "1 question waiting for you (Clarify round 1 of 2)"]);
});

test("taking the defaults goes on without a second round; Gate A lists every assumed answer and how to change it", async () => {
  const ref = await waiting();
  acceptAllDefaults(t.f, ref);
  const play = await advance(t.f, ref, { runner });
  expect({ stage: play.stage, status: play.status }).toEqual({ stage: "gate_a", status: "gate" });
  expect(clarifyRuns(ref)).toBe(1);
  expect(assumedAnswers(loadQuestions(t.f, ref)).map((x) => x.id)).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "Q10"]);
  expect(play.statusMessage).toContain("10 assumed answers to check (gw show acme/many-01)");
  // The live view lists what approving keeps, as every view of the gate does.
  // It wraps long lines to the pane: compare its text with the wrapping undone.
  const view = renderPlay(t.f, play, { color: false, width: 100, height: 90 }).replace(/\n +/g, " ");
  expect(view).toContain("Approving keeps these 10 answers, defaults and the agent's own:");
  expect(view).toContain('change one: gw reject acme/many-01 --gate A --to research --comment "Qn: <your answer>"');
  expect(view).toContain("Q9 Should company names in the output be normalized? Use Clay's normalized company name (the default)");
  // Nobody was asked Q9, so nobody accepted its default.
  for (const q of assumedAnswers(loadQuestions(t.f, ref))) expect(view).toContain(`${q.id} ${q.question}${/[?.!:]$/.test(q.question) ? "" : ":"} ${q.answer} (${q.answeredBy === "agent" ? "the agent's answer" : q.id === "Q9" ? "the default" : "you accepted the default"})`);
  expect(() => answerQuestion(t.f, ref, "Q9", "Keep the CRM name")).toThrow('Q9 is already assumed. To change it: gw reject acme/many-01 --gate A --to research --comment "Q9: Keep the CRM name"');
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
  // The popup wraps to its width, so the words are what counts, not where a line breaks.
  const out = printed.join("\n").replace(/\s+/g, " ");
  expect(out).toContain("Approving keeps these 10 answers, defaults and the agent's own:");
  expect(out).toContain("Q4 Who reviews each account before anyone contacts it? The account owner (you accepted the default)");
  expect(out).toContain('change one: gw reject acme/many-01 --gate A --to research');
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
  expect(renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 100, height: 60 }).replace(/\n +/g, " ")).toContain('change an assumed one: gw answer acme/many-01 Qn "<your answer>"');
  answerQuestion(t.f, ref, "Q9", "Keep the CRM's own name");
  answerQuestion(t.f, ref, "Q10", "Stage = Closed Won or Renewal Won");
  const q = loadQuestions(t.f, ref)!;
  expect(q.questions.find((x) => x.id === "Q9")).toMatchObject({ status: "answered", answer: "Keep the CRM's own name", answeredBy: "human" });
  expect(q.questions.find((x) => x.id === "Q10")).toMatchObject({ status: "answered", answeredBy: "human" });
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
