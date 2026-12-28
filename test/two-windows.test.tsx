/**
 * Two windows on one play (ORCHID-764): once its idea was read again, one window can show questions the other never saw.
 * Taking the defaults, and `Qn:` answers in a gate comment, then name the questions they were read from.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { advance, stopPlay } from "../src/core/engine.ts";
import { correctReading } from "../src/core/gates.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, setStatus } from "../src/core/play.ts";
import { loadQuestions, markShown, questionsPrint } from "../src/core/questions.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { decideConfirmed as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

const runner = new ScriptedRunner("reread");
const REF: PlayRef = { client: "acme", id: "m" };
const all = () => loadQuestions(t.f, REF)!.questions;
const print = () => questionsPrint(loadQuestions(t.f, REF))!;
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
/** A real shell line, `gw` being this checkout. */
const shell = (line: string) => {
  const env = { ...process.env, GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_SCENARIO: "reread", GW_CLAY: "twin", NO_COLOR: "1" } as Record<string, string>;
  const p = Bun.spawnSync(["sh", "-c", `gw() { "${process.execPath}" "${MAIN}" "$@"; }; ${line}`], { cwd: t.f.root, env, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
async function untilRendered(s: Awaited<ReturnType<typeof testRender>>, cond: () => boolean): Promise<void> {
  for (const end = Date.now() + 30_000; ; await Bun.sleep(20)) {
    await s.renderOnce();
    if (cond()) return;
    if (Date.now() > end) throw new Error(`timed out waiting: ${s.captureCharFrame()}`);
  }
}
/** The one command in a refusal that ends in `--expect <print>`. */
const printed = (err: string) => /(gw (?:answer|reject|reopen) acme\/m (?:(?!gw ).)*--expect [0-9a-f]{10})/.exec(err)?.[1] ?? "";

/** Both windows read the old questions; window 2 corrects the reading, and reads what is asked then. */
async function reread(): Promise<void> {
  t = tempFactory({ gold: true });
  createPlay(t.f, "acme", "lookalikes of recent wins, to the AEs", { id: "m" });
  await advance(t.f, REF, { runner });
  expect(shell("gw questions acme/m").code).toBe(0);
  correctReading(t.f, REF, "It should email people, not make tasks");
  await advance(t.f, REF, { runner });
  expect(shell("gw questions acme/m").out).toContain("Which contacts must never be emailed?");
}

test("--defaults from a window that saw the old questions takes none, once, and shows what is asked now", async () => {
  await reread();
  const stale = shell("gw answer acme/m --defaults --no-run");
  expect(stale.code).toBe(1);
  expect(stale.err).toContain("so no default was taken");
  for (const q of all().filter((x) => x.status === "open")) expect(stale.err).toContain(`${q.id} now asks: ${q.question} (default: ${q.default})`);
  expect(all().filter((x) => x.status === "open").length).toBeGreaterThan(1);
  // The same command, as it was typed, with the print.
  expect(printed(stale.err)).toBe(`gw answer acme/m --defaults --no-run --expect ${print()}`);
  expect(shell(printed(stale.err)).code).toBe(0);
  expect(all().filter((x) => x.status === "open")).toEqual([]);
});

test("gw questions and gw show print the command and the print that take the defaults, and an old print takes none", async () => {
  await reread();
  expect(shell("gw questions acme/m").out).toContain(`gw answer acme/m --defaults --expect ${print()}`);
  expect(JSON.parse(shell("gw questions acme/m --json").out).print).toBe(print());
  expect(JSON.parse(shell("gw show acme/m --json").out).questionsPrint).toBe(print());
  const old = shell("gw answer acme/m --defaults --expect 0123456789 --no-run");
  expect(old.err).toContain("This play's questions changed since you read them, so no default was taken");
  // Answering one question changes no other, so the print still holds.
  const before = print();
  expect(shell(`gw answer acme/m Q1 'Anyone at Globex' --no-run --expect ${before}`).code).toBe(0);
  expect(print()).toBe(before);
  expect(shell(`gw answer acme/m --defaults --expect ${before} --no-run`).code).toBe(0);
  expect(all()[0]!.answer).toBe("Anyone at Globex");
});

test("Q lines in a gate comment from that window save nothing, and the printed command asks for them again", async () => {
  await reread();
  expect(shell(`gw answer acme/m --defaults --expect ${print()} --no-run`).code).toBe(0);
  await advance(t.f, REF, { runner });
  const was = all();
  const stale = shell("gw reject acme/m --gate A --to research --no-run --comment 'Q1: US only, over $50M\nAnd keep it short'");
  expect(stale.code).toBe(1);
  expect(stale.err).toContain(`so nothing was recorded. Q1 now asks: ${was[0]!.question}`);
  expect(all()).toEqual(was);
  expect(loadPlay(t.f, REF)).toMatchObject({ stage: "gate_a", status: "gate" });
  // What was typed for the old Q1 is never put in a command. The loose words go first: after "Q1:" they would read as part of its answer.
  expect(printed(stale.err)).toBe(`gw reject acme/m --gate A --to research --no-run --comment "And keep it short; Q1: <your answer>" --expect ${print()}`);
  // As it stands it answers nothing.
  expect(shell(printed(stale.err)).err).toContain("nothing was recorded");
  expect(all()).toEqual(was);
  expect(shell(printed(stale.err).replace("<your answer>", "globex.com")).code).toBe(0);
  expect(all()[0]!.answer).toBe("globex.com");
  expect(loadPlay(t.f, REF).stage).toBe("research");
});

test("gw reopen asks for the print too, and a comment without answers never needs it", async () => {
  await reread();
  expect(shell(`gw answer acme/m --defaults --expect ${print()} --no-run`).code).toBe(0);
  await advance(t.f, REF, { runner });
  decideGate(t.f, REF, { gate: "A", decision: "rejected", comment: "Keep it to 25 companies per seed" });
  await advance(t.f, REF, { runner });
  decideGate(t.f, REF, { gate: "A", decision: "approved" });
  stopPlay(t.f, REF, { comment: "The client called" });
  const stale = shell("gw reopen acme/m --gate A --comment 'Q1: US only' --no-run");
  expect(stale.err).toContain("Your comment answers Q1, but this play's idea was read again");
  expect(loadPlay(t.f, REF).status).toBe("stopped");
  expect(shell(printed(stale.err).replace("<your answer>", "globex.com")).code).toBe(0);
  expect(all()[0]!.answer).toBe("globex.com");
});

test("--expect on a rejection is the questions' print: a gate hash, or one at Gate B, is refused as a usage error", async () => {
  await reread();
  expect(shell(`gw reject acme/m --gate A --comment 'Q1: US only' --expect ${"a".repeat(64)}`)).toMatchObject({ code: 2, err: expect.stringContaining("The gate hash goes with gw approve") });
  expect(shell("gw reject acme/m --gate B --comment 'Fix it' --expect 0123456789")).toMatchObject({ code: 2, err: expect.stringContaining("which only Gate A takes") });
});

test("on a finished play the printed command holds the person's own words, and an idea with a blank in it starts nothing", async () => {
  await reread();
  setStatus(t.f, loadPlay(t.f, REF), "done");
  for (const decide of ["approve acme/m --gate A", `reject acme/m --gate A --expect ${print()}`]) {
    const refused = shell(`gw ${decide} --comment 'Q1: US only'`);
    expect(refused.code).toBe(1);
    expect(refused.err, decide).toContain('start a new one: gw idea acme "change acme/m: Q1: US only"');
    expect(refused.err).not.toContain("<your answer>");
  }
  const files = () => [...new Bun.Glob("**/*").scanSync({ cwd: t.f.root, dot: true })].filter((x) => !x.startsWith("state/")).sort().map((x) => [x, Bun.hash(readFileSync(join(t.f.root, x)))]);
  const before = files();
  for (const blank of ["<your answer>", "<what to change>"]) {
    const idea = shell(`gw idea acme 'change acme/m: ${blank}' --no-run`);
    expect(idea.code).not.toBe(0);
    expect(idea.err).toContain(`must be real text, so nothing was recorded. Replace ${blank} with your own words`);
  }
  expect(files()).toEqual(before); // nothing was started, and nothing was saved
  expect(listPlays(t.f).map((p) => p.id)).toEqual(["m"]);
});

test("a play whose idea was read once is as before: no print asked for, none printed", async () => {
  t = tempFactory({ gold: true });
  createPlay(t.f, "acme", "lookalikes of recent wins, to the AEs", { id: "m" });
  await advance(t.f, REF, { runner });
  const shown = shell("gw questions acme/m").out;
  expect(shown).toContain("gw answer acme/m --defaults\n");
  expect(shown).not.toContain("--expect");
  expect(shell("gw answer acme/m --defaults --no-run").code).toBe(0);
  await advance(t.f, REF, { runner });
  expect(shell("gw show acme/m").out).toContain('--to research --comment "Qn: <your answer>"\n');
  expect(shell("gw reject acme/m --gate A --comment 'Q1: US only' --no-run").code).toBe(0);
  expect(all()[0]!.answer).toBe("US only");
});

test("the board never sends an answer it kept with the print of newer questions", async () => {
  t = tempFactory({ gold: true });
  createPlay(t.f, "acme", "lookalikes of recent wins, to the AEs", { id: "m" });
  await advance(t.f, REF, { runner });
  expect(shell(`gw answer acme/m --defaults --no-run`).code).toBe(0);
  await advance(t.f, REF, { runner });
  const s = await testRender(() => <App factory={t.f} refreshMs={50} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 150, height: 44 });
  const frame = () => s.captureCharFrame().replace(/\s+/g, " ");
  const send = async (words: string) => {
    await s.mockInput.typeText(words);
    await s.renderOnce();
    s.mockInput.pressEnter();
  };
  await untilRendered(s, () => frame().includes("1 at a gate"));
  s.mockInput.pressKey("x");
  await untilRendered(s, () => frame().includes("what should change?"));
  // Another window corrects the reading, and the play comes back to the gate with other questions.
  decideGate(t.f, REF, { gate: "A", decision: "rejected", to: "decompose", comment: "It should email people, not make tasks" });
  await advance(t.f, REF, { runner });
  expect(shell(`gw answer acme/m --defaults --no-run --expect ${print()}`).code).toBe(0);
  await advance(t.f, REF, { runner });
  expect(loadPlay(t.f, REF)).toMatchObject({ stage: "gate_a", status: "gate" });
  const was = all();
  await send("Q1: US only");
  await untilRendered(s, () => frame().includes("Your words are kept"));
  for (let i = 0; i < 2; i++) {
    s.mockInput.pressKey("x");
    // Their words stay on screen beside what Q1 asks now, and the box leaves its answer to write again.
    await untilRendered(s, () => frame().includes("You typed this for the questions as they were: Q1: US only"));
    expect(frame()).toContain("Q1: <your answer>");
    expect(frame()).toContain(was[0]!.question.slice(0, 40));
    s.mockInput.pressEnter();
    await untilRendered(s, () => frame().includes("must be real text"));
    expect(all()).toEqual(was);
    expect(loadPlay(t.f, REF)).toMatchObject({ stage: "gate_a", status: "gate" });
  }
  // Written for the question it asks now, it is taken.
  s.mockInput.pressKey("x");
  await untilRendered(s, () => frame().includes("You typed this for"));
  for (let i = 0; i < "<your answer>".length; i++) s.mockInput.pressBackspace();
  await send("Anyone at Globex");
  await untilRendered(s, () => loadPlay(t.f, REF).stage !== "gate_a");
  expect(all()[0]!.answer).toBe("Anyone at Globex");
  s.renderer.destroy();
});

test("the popup and the board send the print of what they showed, so an answer there is taken the first time", async () => {
  for (const where of ["popup", "board"]) {
    await reread();
    expect(shell(`gw answer acme/m --defaults --expect ${print()} --no-run`).code).toBe(0);
    await advance(t.f, REF, { runner });
    if (where === "popup") {
      const keys = ["reject", "Q1: globex.com", "n"];
      const log = console.log;
      console.log = () => {};
      try {
        await gatesPopup(t.f, { asker: { question: async () => keys.shift() ?? null, close() {} } });
      } finally {
        console.log = log;
      }
    } else {
      markShown(t.f, REF, all());
      const s = await testRender(() => <App factory={t.f} refreshMs={50} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 150, height: 34 });
      await untilRendered(s, () => s.captureCharFrame().includes("1 at a gate"));
      s.mockInput.pressKey("x");
      await untilRendered(s, () => s.captureCharFrame().includes("what should change?"));
      await s.mockInput.typeText("Q1: globex.com");
      await s.renderOnce();
      s.mockInput.pressEnter();
      await untilRendered(s, () => loadPlay(t.f, REF).stage !== "gate_a");
      s.renderer.destroy();
    }
    expect(all()[0]!.answer, where).toBe("globex.com");
    t.cleanup();
  }
});
