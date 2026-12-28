/**
 * An answer lands only on the question the person last saw (ORCHID-764). Correcting how the idea was read makes Clarify
 * ask other questions under the same numbers, and answers sent in the same breath used to be saved under those.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { correctReading, decideGate } from "../src/core/gates.ts";
import { KEPT_FILE } from "../src/core/kept.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions, markShown, questionPrint, QuestionChanged, questionsPath, questionsPrint } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { cutShort, type TempFactory, tempFactory } from "./helpers.ts";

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

/** The questions as they now read, as a window that just read them names them. */
const readNow = (ref: PlayRef) => ({ print: questionsPrint(loadQuestions(t.f, ref)), named: true });
/** One question as it now reads, as a window that just read it names it. */
const readOne = (ref: PlayRef, id: string) => ({ expect: questionPrint(question(ref, id)) });
const CANT_TELL = (id: string) => `This play's idea was read again since its questions were first asked, and gw can't tell which ${id} you read, so nothing was recorded. ${id} now asks: `;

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

  // Once they are read, they can be answered, with the print that stands beside them: another window may still show the old ones.
  expect(shell("gw questions acme/m").out).toContain("Which contacts must never be emailed?");
  expect(shell("gw answer acme/m Q1 'Anyone at Globex' --no-run").err).toContain(CANT_TELL("Q1"));
  expect(question(ref, "Q1").status).toBe("open");
  expect(shell(`gw answer acme/m Q1 'Anyone at Globex' --no-run --expect ${readNow(ref).print}`).code).toBe(0);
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

test("an unchanged question takes its answer after a correction once it is said which was read, and a play whose questions gw never showed works as before", async () => {
  const ref = await asked();
  const before = question(ref, "Q2");
  correctReading(t.f, ref, "It runs daily, not weekly");
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  expect(question(ref, "Q2").question).toBe(before.question);
  expect(() => answerQuestion(t.f, ref, "Q2", "Yes, add them")).toThrow(CANT_TELL("Q2"));
  answerQuestion(t.f, ref, "Q2", "Yes, add them", readOne(ref, "Q2"));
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
  acceptAllDefaults(t.f, ref, readNow(ref));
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
  acceptAllDefaults(t.f, ref, readNow(ref));
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  const file = JSON.parse(readFileSync(questionsPath(t.f, ref), "utf8"));
  file.questions[0].question = "Which domains must never be emailed?";
  writeFileSync(questionsPath(t.f, ref), JSON.stringify(file));
  // What gw saved of the settled questions goes with them: Clarify asked these afresh.
  rmSync(join(playDir(t.f, ref), KEPT_FILE));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Q1: US only" })).toThrow("Your comment answers Q1, which changed since you last saw it, so nothing was recorded. Q1 now asks: Which domains must never be emailed?");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  markShown(t.f, ref, all(ref));
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Q1: globex.com", readFrom: readNow(ref) });
  expect(question(ref, "Q1").answer).toBe("globex.com");
});

const shownFile = (ref: PlayRef) => join(playDir(t.f, ref), ".greenware", "shown.json");

test("gw retry --from decompose or clarify reads the idea again: no answer or default lands on questions nobody saw", async () => {
  for (const from of ["decompose", "clarify"] as const) {
    for (const show of [true, false]) {
      const ref = await asked(show);
      stopPlay(t.f, ref, { comment: "checking with the client" });
      // The scenario asks its second set of questions once feedback is on file.
      mkdirSync(join(playDir(t.f, ref), "feedback"), { recursive: true });
      writeFileSync(join(playDir(t.f, ref), "feedback", "note.md"), "Email the buyers\n");
      resetForRetry(t.f, ref, from);
      expect(() => answerQuestion(t.f, ref, "Q2", "Yes, email them all")).toThrow("Q2 wasn't answered. Its idea is being read again");
      await advance(t.f, ref, { runner });
      expect(loadPlay(t.f, ref)).toMatchObject({ stage: "clarify", status: "waiting_human" });
      expect(() => answerQuestion(t.f, ref, "Q2", "Yes, email them all")).toThrow(show ? "Q2 changed since you last saw it" : "Q2 is a question you haven't been shown");
      expect(() => acceptAllDefaults(t.f, ref)).toThrow(show ? "changed since you last saw the questions, so no default was taken" : "You haven't been shown Q1, Q2");
      markShown(t.f, ref, all(ref));
      answerQuestion(t.f, ref, "Q2", "No, never", readOne(ref, "Q2"));
      expect(question(ref, "Q2").answer).toBe("No, never");
      t.cleanup();
    }
  }
});

test("without shown.json (deleted, or picked up on another computer) a play read again still asks to be read first", async () => {
  const ref = await asked();
  correctReading(t.f, ref, "It should email people, not make tasks");
  rmSync(shownFile(ref));
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow("Its idea is being read again");
  await advance(t.f, ref, { runner });
  rmSync(shownFile(ref), { force: true });
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow("Q1 is a question you haven't been shown, so nothing was recorded. Q1 asks: Which contacts must never be emailed?");
  expect(() => acceptAllDefaults(t.f, ref)).toThrow("You haven't been shown Q1, Q2, Q3, so no default was taken");
  markShown(t.f, ref, all(ref));
  answerQuestion(t.f, ref, "Q1", "Anyone at Globex", readOne(ref, "Q1"));
  expect(question(ref, "Q1").answer).toBe("Anyone at Globex");
});

test("a play whose Clarify ran on another computer isn't held by this one's older note", async () => {
  const ref = await asked();
  correctReading(t.f, ref, "It should email people, not make tasks");
  const reading = readFileSync(shownFile(ref), "utf8");
  expect(reading).toContain("reading");
  await advance(t.f, ref, { runner });
  writeFileSync(shownFile(ref), reading);
  markShown(t.f, ref, all(ref));
  answerQuestion(t.f, ref, "Q1", "Anyone at Globex", readOne(ref, "Q1"));
  expect(question(ref, "Q1").answer).toBe("Anyone at Globex");
});

test("a gate comment on a question gw never showed is refused only once the idea was read again, and says so", async () => {
  // Read once, nothing else was ever asked under that number: the answer is taken.
  const once = await asked(false);
  answerQuestion(t.f, once, "Q1", "US only");
  acceptAllDefaults(t.f, once);
  await advance(t.f, once, { runner });
  expect(existsSync(shownFile(once))).toBe(false);
  markShown(t.f, once, [question(once, "Q1")]); // the board's answer box shows one question, and nobody saw Q2
  decideGate(t.f, once, { gate: "A", decision: "rejected", comment: "Q2: Yes, add their direct competitors" });
  expect(question(once, "Q2").answer).toBe("Yes, add their direct competitors");
  t.cleanup();

  const ref = await reread();
  markShown(t.f, ref, all(ref));
  answerQuestion(t.f, ref, "Q1", "Anyone at Globex", readOne(ref, "Q1"));
  acceptAllDefaults(t.f, ref, readNow(ref));
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  rmSync(shownFile(ref)); // picked up on another computer
  expect(shell("gw show acme/m").code).toBe(0); // shows the assumed answers, not this question
  const said = shell("gw reject acme/m --gate A --to research --comment 'Q1: globex.com' --no-run");
  expect(said.code).toBe(1);
  expect(said.err).toContain(`Your comment answers Q1, which you haven't been shown yet, so nothing was recorded. Q1 asks: ${question(ref, "Q1").question}`);
  expect(said.err).not.toContain("changed since");
  expect(shell(`gw reject acme/m --gate A --to research --comment 'Q1: globex.com' --no-run --expect ${readNow(ref).print}`).code).toBe(0);
  expect(question(ref, "Q1").answer).toBe("globex.com");
});

test("a play stopped before its idea was read again: gw reject prints the way on that works, not answers it would refuse", async () => {
  for (const gone of [false, true]) {
    const ref = await asked();
    correctReading(t.f, ref, "It should email people, not make tasks");
    stopPlay(t.f, ref, { comment: "checking with the client" });
    if (gone) rmSync(shownFile(ref));
    const said = shell("gw reject acme/m --gate A --comment 'Q1: US only' --no-run");
    expect(said.code).toBe(1);
    expect(said.err).toContain("Your comment answers Q1, so nothing was recorded. Its idea is being read again, so its questions may change. Run it on (gw retry acme/m --detach). Wait until they are asked (gw wait acme/m), read them (gw questions acme/m), then answer.");
    expect(said.err).not.toContain("--from research");
    // What it prints, one after the other.
    expect(shell("gw retry acme/m --detach && gw wait acme/m --timeout 50 && gw questions acme/m").code).toBe(0);
    expect(shell(`gw answer acme/m Q1 'Anyone at Globex' --no-run --expect ${readNow(ref).print}`).code).toBe(0);
    expect(question(ref, "Q1").answer).toBe("Anyone at Globex");
    t.cleanup();
  }
});

test("after every way to read the idea again, neither --defaults nor a gate comment lands before anyone was shown the new questions", async () => {
  const ref = await reread();
  expect(shell("gw answer acme/m --defaults --no-run").err).toContain("so no default was taken");
  expect(shell("gw reject acme/m --gate A --comment 'Q1: US only' --no-run").err).toContain("Your comment answers Q1, which changed since you last saw it");
  markShown(t.f, ref, all(ref));
  acceptAllDefaults(t.f, ref, readNow(ref));
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "decompose", comment: "Read it again, for the US team" });
  expect(shell("gw reject acme/m --gate A --comment 'Q1: US only' --no-run").err).toContain("Its idea is being read again");
  expect(shell("gw answer acme/m --defaults --no-run").err).toContain("No default was taken. Its idea is being read again");
  expect(all(ref).filter((x) => x.answeredBy === "human").map((x) => x.answer)).not.toContain("US only");
});

test("a correction that makes the play a saved segment, which asks nothing, leaves no wait behind", async () => {
  const ref = await asked();
  correctReading(t.f, ref, "Just save the audience, build no workflow");
  await advance(t.f, ref, { runner: new ScriptedRunner("segment") });
  expect(loadPlay(t.f, ref)).toMatchObject({ deliverable: "segment", stage: "gate_a" });
  for (const gone of [false, true]) {
    if (gone) rmSync(shownFile(ref));
    let said = "";
    try {
      answerQuestion(t.f, ref, "Q1", "US only", readOne(ref, "Q1"));
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said).toContain("gate_a");
    expect(said).not.toContain("being read again");
  }
});

test("a rejection to read the idea again that was cut short leaves the gate as it was: its questions still take an answer", async () => {
  const ref = await asked();
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  const { play } = await cutShort(t.f, ref, () => decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "decompose", comment: "It should email people, not make tasks" }));
  expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
  for (const gone of [false, true]) {
    if (gone) rmSync(shownFile(ref), { force: true });
    expect(() => answerQuestion(t.f, ref, "Q1", "US only", readOne(ref, "Q1"))).toThrow(`gw reject acme/m --gate A --to research --expect ${readNow(ref).print} --comment "Q1: US only"`);
  }
  markShown(t.f, ref, all(ref));
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Q1: US only", readFrom: readNow(ref) });
  expect(question(ref, "Q1").answer).toBe("US only");
});

test("the gates popup shows the assumed answers, so a rejection there can change one after the idea was read again", async () => {
  const ref = await reread();
  markShown(t.f, ref, all(ref));
  acceptAllDefaults(t.f, ref, readNow(ref));
  await advance(t.f, ref, { runner });
  rmSync(shownFile(ref));
  // As the popup and the board send it: the print of what they showed, which vouches for nothing they didn't.
  const reject = () => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Q1: globex.com", readFrom: { print: questionsPrint(loadQuestions(t.f, ref)) } });
  expect(reject).toThrow("which you haven't been shown yet");
  const log = console.log;
  console.log = () => {};
  try {
    await gatesPopup(t.f, { asker: { question: async () => null, close() {} } });
  } finally {
    console.log = log;
  }
  reject();
  expect(question(ref, "Q1").answer).toBe("globex.com");
});

test("an assumed answer that changes while its review is read in the popup is shown before it counts as seen", async () => {
  const ref = await reread();
  acceptAllDefaults(t.f, ref, readNow(ref));
  await advance(t.f, ref, { runner });
  rmSync(shownFile(ref));
  const path = questionsPath(t.f, ref);
  const printed: string[] = [];
  let reviews = 0;
  let asks = 0;
  const log = console.log;
  console.log = (...a: unknown[]) => void printed.push(a.join(" "));
  try {
    await gatesPopup(t.f, { asker: { question: async (prompt: string) => {
      // Somebody else changes what Q1 is taken as while the first pages are read.
      if (prompt.includes("enter for more")) {
        if (!asks++) {
          const file = JSON.stringify({ ...loadQuestions(t.f, ref)!, questions: all(ref).map((x) => (x.id === "Q1" ? { ...x, answer: "nobody at Initech" } : x)) });
          rmSync(join(playDir(t.f, ref), KEPT_FILE)); // gw did it, so its copy isn't the old answer
          writeFileSync(path, file);
        }
        return "";
      }
      reviews++;
      return null;
    }, close() {} }, size: () => ({ columns: 80, rows: 12 }) } as never);
  } finally {
    console.log = log;
  }
  expect([asks > 0, reviews]).toEqual([true, 1]);
  const text = printed.join(" ").replace(/\s+/g, " ");
  expect(text).toContain("An answer that nobody typed changed while you read acme/m, so here is its review again.");
  expect(text.slice(text.indexOf("here is its review again"))).toContain("nobody at Initech");
  expect(existsSync(shownFile(ref))).toBe(true);
});

test("while a new reading waits for Clay or a model by itself, nobody is told to retry it", async () => {
  const ref = await asked();
  correctReading(t.f, ref, "It should email people, not make tasks");
  const at = new Date().toISOString();
  const wait = { source: "model" as const, stage: "decompose" as const, since: at, until: new Date(Date.now() + 60_000).toISOString(), tries: 1, waitedMs: 60_000, runs: 1, checks: 0 };
  const play = loadPlay(t.f, ref);
  savePlay(t.f, { ...play, status: "blocked", wait: { ...play.wait, ...wait, kind: "login" } as never });
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow("Sign in first (claude auth login). Wait until they are asked");
  savePlay(t.f, { ...play, status: "ready", wait: { ...play.wait, ...wait, kind: "server" } as never });
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow("Run it on (gw run acme/m --detach)");
});
