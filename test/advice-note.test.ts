/**
 * What an assistant advised and a person agreed to are the assistant's words (ORCHID-764): only a rejection may carry
 * them, nothing reads them as the person's answer, reason or yes, and every view says whose they are.
 */
import { splitAdvice } from "../src/core/advice.ts";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eventSummary } from "../src/cli/views.ts";
import { advance, acceptFindingsRuled } from "../src/core/engine.ts";
import { reopenGate } from "../src/core/gates.ts";
import { personsWords } from "../src/core/open-decisions.ts";
import { loadPlay, type PlayRef, playDir, readEvents } from "../src/core/play.ts";
import { type AnswerRuling, answerQuestion, loadQuestions } from "../src/core/questions.ts";
import { rulingAnswers } from "../src/core/reasons.ts";
import { gateBLines, gateBReport } from "../src/core/review.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());
const REF: PlayRef = { client: "acme", id: "p-01" };
const runner = new ScriptedRunner("lookalikes");
const YES = "yes, let's do that";
const note = (words: string, advice: string) => `${words} (they agreed to this advice: ${advice})`;
const WHOSE = "the assistant's words, not theirs, which they agreed to";
const reject = (comment: string, more: Partial<Parameters<typeof decideGate>[2]> = {}) => decideGate(t.f, REF, { gate: "A", decision: "rejected", comment, ...more });

test("Q1: inside the advice is never the person's answer, and gw says that Q1 didn't change", async () => {
  t = await factoryAtGateA();
  const was = loadQuestions(t.f, REF)!.questions[0]!;
  let answers: AnswerRuling[] = [];
  reject(note(YES, "change Q1: US only, over $50M"), { to: "research", answered: (a) => (answers = a) });
  expect(loadQuestions(t.f, REF)!.questions[0]).toEqual(was);
  expect(answers).toEqual([{ id: "Q1", applied: false, message: expect.stringContaining("Q1 not changed: only the advice names it") }]);
  expect(rulingAnswers(note("Q2: yes", "Q1: US only"))).toEqual({ answers: [{ id: "Q2", text: "yes" }], mentioned: [] });
});

test("the default way back to Plan says the same of an answer only the advice names", async () => {
  t = await factoryAtGateA();
  const was = readFileSync(join(playDir(t.f, REF), "questions.json"), "utf8");
  for (const comment of [note(YES, "Q1: US only, over $50M"), note("Q99: yes", "Q1: US only")]) {
    const said: string[] = [];
    let answers: AnswerRuling[] = [];
    reject(comment, { to: "plan", answered: (a) => (answers = a), report: (line) => said.push(line) });
    expect(answers.at(-1)).toEqual({ id: "Q1", applied: false, message: expect.stringContaining("Q1 not changed: only the advice names it") });
    expect(said.join("\n")).toContain("Q1 not changed: only the advice names it");
    expect(readFileSync(join(playDir(t.f, REF), "questions.json"), "utf8")).toBe(was);
    t.cleanup();
    t = await factoryAtGateA();
  }
  // Without a stage named too.
  let answers: AnswerRuling[] = [];
  reject(note(YES, "Q1: US only"), { answered: (a) => (answers = a) });
  expect(loadPlay(t.f, REF).stage).toBe("plan");
  expect(answers).toMatchObject([{ id: "Q1", applied: false }]);
});

test("a character nobody sees inside the note leaves its words the assistant's", () => {
  // Zero-width space, joiners, word joiner, soft hyphen, grapheme joiner, variation selector, Hangul fillers, BOM, direction marks, a tag, a control code, a blank braille cell.
  const hidden = [0x200b, 0x200c, 0x200d, 0x2060, 0xad, 0x34f, 0xfe0f, 0x3164, 0x115f, 0xfeff, 0x202e, 0x2066, 0xe0041, 0x180e, 0x7, 0x2800].map((c) => String.fromCodePoint(c));
  const whole = "(they agreed to this advice: ";
  for (const h of hidden) {
    for (let at = 0; at < whole.length; at++) {
      const said = `${YES} ${whole.slice(0, at)}${h}${whole.slice(at)}Q1: US only)`;
      expect(rulingAnswers(said), `U+${h.codePointAt(0)!.toString(16)} at ${at}`).toEqual({ answers: [], mentioned: [] });
    }
    expect(rulingAnswers(`${YES} (they${h}agreed${h}to${h}this${h}advice${h}: Q1: US only)`)).toEqual({ answers: [], mentioned: [] });
  }
  // Words that only look like it stay the person's.
  expect(rulingAnswers("they agreed to this advices list. Q1: US only").answers).toHaveLength(1);
});

test("the person's own answer beside the advice still counts", async () => {
  t = await factoryAtGateA();
  reject(note("Q1: Canada only, and yes to the rest", "cap it at 25, Q2: no"));
  const [q1, q2] = loadQuestions(t.f, REF)!.questions;
  expect(q1!.answer).toBe("Canada only, and yes to the rest");
  expect(q2!.answeredBy).not.toBe("human");
});

test("an approval, a reason, an acceptance and an answer refuse it, and say to ask the person", async () => {
  t = await factoryAtGateA(false);
  const says = "Ask the person for their own";
  const approve = (d: Partial<Parameters<typeof decideGate>[2]>) => () => decideGate(t.f, REF, { gate: "A", decision: "approved", ...d });
  expect(approve({ comment: note("yes", "build it") })).toThrow(says);
  expect(approve({ comment: note("yes", "build it"), asIs: true })).toThrow(says);
  expect(approve({ waiveGold: note("Sure", "it's a small pilot") })).toThrow("--waive-gold holds advice they agreed to");
  expect(approve({ waiveGold: "Sure, they agreed to this advice: it's a small pilot" })).toThrow(says);
  expect(approve({ acceptUnverified: note("Sure", "no holdouts") })).toThrow(says);
  expect(() => reject(note("yes", "Plan limit: cap 25 -> 10"), { approveReplan: true })).toThrow(says);
  expect(() => reopenGate(t.f, REF, { gate: "A", comment: note("yes", "Plan limit: cap 25 -> 10"), approve: true })).toThrow(says);
  expect(() => acceptFindingsRuled(t.f, REF, { comment: note("ok", "the budget is fine") })).toThrow(says);
  expect(() => answerQuestion(t.f, REF, "Q1", note("yes", "US only"))).toThrow(says);
  expect(loadPlay(t.f, REF)).toMatchObject({ stage: "gate_a", status: "gate" });
});

test("a note that can't be told from the person's words around it is refused, so no answer after it is lost", async () => {
  t = await factoryAtGateA();
  for (const comment of [`${note(YES, "cap it at 25")}\nQ1: US only`, `${YES} (they agreed to this advice: cap it at 25`, `${YES}, they agreed to this advice: cap it at 25`]) {
    expect(() => reject(comment), comment).toThrow("must come last, in one pair of brackets");
  }
  expect(() => reject(note("", "cap it at 25"))).toThrow("none of the person's own words");
  expect(loadPlay(t.f, REF).status).toBe("gate");
  reject(note(YES, "cap it at 25 (not 50) per seed"));
  expect(loadPlay(t.f, REF).stage).toBe("plan");
});

test("the plan, the history and Gate B show the advice as the assistant's words, and the person's as theirs", async () => {
  t = await factoryAtGateA();
  reject(note(YES, "add a task for the AE"));
  const dir = join(playDir(t.f, REF), "feedback");
  const name = readdirSync(dir).find((n) => n.startsWith("gate-A-"))!;
  const file = readFileSync(join(dir, name), "utf8");
  expect(file).toContain(`The change to make, in ${WHOSE}: add a task for the AE`);
  // A check on what the person ruled on reads only their part.
  expect(personsWords(name, file)).toContain(YES);
  expect(personsWords(name, file)).not.toContain("add a task");
  for (const stage of ["plan", "verify"] as const) expect(renderStagePrompt(t.f, loadPlay(t.f, REF), stage, [])).toContain(`in ${WHOSE}: add a task for the AE`);
  expect(eventSummary(readEvents(t.f, REF).filter((e) => e.type === "gate.decided").at(-1)!)).toBe(`rejected Gate A: "${YES}" · ${WHOSE}: "add a task for the AE"`);
  const report = gateBReport(t.f, loadPlay(t.f, REF));
  expect(report.gateAComments).toMatchObject([{ decision: "rejected", text: YES, advice: "add a task for the AE" }]);
  expect(gateBLines(report).map((l) => l.text).join("\n")).toContain(`"${YES}" · ${WHOSE}: "add a task for the AE"`);
});

test("Gate B leaves a bare yes from Gate A out: it says nothing a test could prove", async () => {
  for (const comment of ["Yes, build it as it is", "looks good, thanks", "yes\nWe have no past results"]) {
    t = await factoryAtGateA(!comment.includes("past results"));
    decideGate(t.f, REF, { gate: "A", decision: "approved", comment });
    const play = await advance(t.f, REF, { runner });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    const report = gateBReport(t.f, play);
    expect(report.gateAComments, comment).toEqual([]);
    expect(gateBLines(report).map((l) => l.text).join("\n")).not.toContain("no assertion tests it");
    t.cleanup();
  }
});

test("a text full of characters nobody sees is read as fast as any other", () => {
  for (const run of ["\u200b".repeat(20_000), " \u200b".repeat(10_000), "\u{E0001}".repeat(10_000)]) {
    const started = performance.now();
    expect(splitAdvice(`yes${run}`).advice).toBeNull();
    expect(splitAdvice(`yes${run}(${run}they agreed to${run} this advice: add a task)`)).toEqual({ words: expect.stringMatching(/^yes/), advice: "add a task" });
    // 4,000 of them took over 8 seconds.
    expect(performance.now() - started).toBeLessThan(2_000);
  }
});
