/**
 * An answer lands only on the question the person last saw (ORCHID-764). Correcting how the idea was read makes Clarify
 * ask other questions under the same numbers, and answers sent in the same breath used to be saved under those.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, stopPlay } from "../src/core/engine.ts";
import { correctReading, decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions, markShown, questionPrint, QuestionChanged, questionsPath } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

const runner = new ScriptedRunner("reread");
const all = (ref: PlayRef) => loadQuestions(t.f, ref)!.questions;
const question = (ref: PlayRef, id: string) => all(ref).find((x) => x.id === id)!;
const answers = (ref: PlayRef) => all(ref).filter((x) => x.answeredBy === "human").map((x) => `${x.question} => ${x.answer}`);

async function asked(show = true): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes of recent wins, to the AEs", { id: "m" });
  await advance(t.f, ref, { runner });
  if (show) markShown(t.f, ref, all(ref));
  return ref;
}

async function reread(show = true): Promise<PlayRef> {
  const ref = await asked(show);
  correctReading(t.f, ref, "It should email people, not make tasks");
  await advance(t.f, ref, { runner });
  expect(question(ref, "Q1").question).toBe("Which contacts must never be emailed?");
  return ref;
}

const env = (more: Record<string, string> = {}) => ({ ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_SCENARIO: "reread", GW_CLAY: "twin", ...more }) as Record<string, string>;
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
/** A real shell line, `gw` being this checkout. */
const shell = (line: string) => {
  const p = Bun.spawnSync(["sh", "-c", `gw() { "${process.execPath}" "${MAIN}" "$@"; }; ${line}`], { cwd: t.f.root, env: env(), stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

test("a correction chained with answers saves no answer, whatever the shell does next", async () => {
  const ref = await asked(false);
  expect(shell("gw questions acme/m").code).toBe(0);
  const chain = shell("gw answer acme/m reading 'It should email people, not make tasks' && gw answer acme/m Q1 'US only, over $50M' && gw answer acme/m Q2 'Yes' --detach");
  expect(chain.code).not.toBe(0);
  expect(chain.out).toContain("correction: It should email people, not make tasks");
  expect(shell("gw wait acme/m --timeout 50").code).toBe(0);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "clarify", status: "waiting_human" });
  // Trying again, as a script that waits for the questions would, changes nothing: refused is not shown.
  for (let i = 0; i < 2; i++) {
    const again = shell("gw answer acme/m Q1 'US only, over $50M'");
    expect(again.code).toBe(1);
    expect(again.err).toContain("Q1 changed since you last saw it, so nothing was recorded. Q1 now asks: Which contacts must never be emailed?");
  }
  expect(answers(ref)).toEqual(["Is this reading of your idea right (what it does, what starts it, where results go)? => It should email people, not make tasks"]);

  // Once they are read, they can be answered.
  expect(shell("gw questions acme/m").out).toContain("Which contacts must never be emailed?");
  expect(shell("gw answer acme/m Q1 'Anyone at Globex' --no-run").code).toBe(0);
  expect(question(ref, "Q1").answer).toBe("Anyone at Globex");
});

test("while the idea is read again no answer is taken, by hand or by default, and gw says to wait for the questions", async () => {
  const ref = await asked();
  correctReading(t.f, ref, "It should email people, not make tasks");
  const wait = "Its idea is being read again, so its questions may change. Run it on (gw run acme/m --detach). Wait until they are asked (gw wait acme/m), read them (gw questions acme/m), then answer.";
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow(`Q1 wasn't answered. ${wait}`);
  expect(() => acceptAllDefaults(t.f, ref)).toThrow(`No default was taken. ${wait}`);
  // Reading the old questions meanwhile, or stopping the play, doesn't open them.
  markShown(t.f, ref, all(ref));
  stopPlay(t.f, ref, { comment: "checking with the client" });
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow("Run it on (gw retry acme/m --detach). Wait until they are asked (gw wait acme/m)");
});

test("a changed question is refused with what it asks now, and the printed command answers it", async () => {
  const ref = await reread();
  let refusal = "";
  try {
    answerQuestion(t.f, ref, "Q1", "US only");
  } catch (e) {
    expect(e).toBeInstanceOf(QuestionChanged);
    refusal = (e as Error).message;
  }
  expect(refusal).toContain(`gw answer acme/m Q1 '<your answer>' --expect ${questionPrint(question(ref, "Q1"))}`);
  expect(() => answerQuestion(t.f, ref, "Q1", null)).toThrow(QuestionChanged); // its default changed too
  expect(() => answerQuestion(t.f, ref, "Q3", "US only")).toThrow("changed since you last saw it"); // Q3 was another question
  const said = shell(refusal.match(/gw answer .*/)![0].replace("<your answer>", "Anyone at Globex") + " --no-run --json");
  expect(JSON.parse(said.out)).toMatchObject({ recorded: ["Q1"], words: { answer: "Anyone at Globex" } });
  expect(shell(`gw answer acme/m Q2 'No' --expect 0000000000`).err).toContain("Q2 changed since you last saw it");
});

test("an unchanged question takes its answer after a correction, and a play whose questions gw never showed works as before", async () => {
  const ref = await asked();
  const before = question(ref, "Q2");
  correctReading(t.f, ref, "It runs daily, not weekly");
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  expect(question(ref, "Q2").question).toBe(before.question);
  answerQuestion(t.f, ref, "Q2", "Yes, add them");
  expect(question(ref, "Q2").answer).toBe("Yes, add them");
  t.cleanup();
  const other = await asked(false);
  answerQuestion(t.f, other, "Q1", "US only");
  expect(question(other, "Q1").answer).toBe("US only");
});

test("after a correction nobody's questions were shown for, nothing is answered blind: not one by one, not by default", async () => {
  const ref = await reread(false);
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow("Q1 is a question you haven't been shown");
  expect(() => acceptAllDefaults(t.f, ref)).toThrow("no default was taken");
  expect(question(ref, "Q1").status).toBe("open");
  markShown(t.f, ref, all(ref));
  acceptAllDefaults(t.f, ref);
  expect(question(ref, "Q1").status).toBe("assumed");
});

test("a stage's agent reading the questions, or a shown.json that can't be read, vouches for nothing", async () => {
  const ref = await reread();
  process.env.GW_STAGE = "clarify";
  try {
    markShown(t.f, ref, all(ref));
  } finally {
    delete process.env.GW_STAGE;
  }
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow(QuestionChanged);
  const shown = join(playDir(t.f, ref), ".greenware", "shown.json");
  expect(existsSync(shown)).toBe(true);
  writeFileSync(shown, "{");
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow(QuestionChanged);
});

test("answers in a gate comment are held to the same: a changed question refuses the whole comment", async () => {
  const ref = await reread();
  markShown(t.f, ref, all(ref));
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  const file = JSON.parse(readFileSync(questionsPath(t.f, ref), "utf8"));
  file.questions[0].question = "Which domains must never be emailed?";
  writeFileSync(questionsPath(t.f, ref), JSON.stringify(file));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Q1: US only" })).toThrow("Your comment answers Q1, which changed since you last saw it, so nothing was recorded. Q1 now asks: Which domains must never be emailed?");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  markShown(t.f, ref, all(ref));
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Q1: globex.com" });
  expect(question(ref, "Q1").answer).toBe("globex.com");
});
