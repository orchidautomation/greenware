import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { KEPT_FILE } from "../src/core/kept.ts";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, loadQuestions, questionsPath } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { detailLines, graphAscii, loadBoard } from "../src/tui/model.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

let t: TempFactory;
let setup: Awaited<ReturnType<typeof testRender>> | undefined;
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  t?.cleanup();
});

const runner = new ScriptedRunner("lookalikes");

/** Render until `cond` holds (a key press is handled on a later tick), instead of sleeping and hoping it has. */
async function untilRendered(s: Awaited<ReturnType<typeof testRender>>, cond: () => boolean): Promise<string> {
  const end = Date.now() + 30_000;
  for (;;) {
    await s.renderOnce();
    if (cond()) return s.captureCharFrame();
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

async function render(kicked: string[] = []) {
  setup = await testRender(
    () => <App factory={t.f} refreshMs={50} actions={{ kick: (r) => kicked.push(`${r.client}/${r.id}`), retry: () => {}, quit: () => {} }} />,
    { width: 150, height: 34 },
  );
  await setup.renderOnce();
  return setup;
}

test("the board model counts questions and gates across plays", async () => {
  t = tempFactory();
  const a = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "a-01" });
  await advance(t.f, a, { runner }); // waits at Clarify with 2 questions
  const b = createPlay(t.f, "acme", "another lookalikes play", { id: "b-01" });
  await advance(t.f, b, { runner });
  acceptAllDefaults(t.f, b);
  await advance(t.f, b, { runner }); // at Gate A
  const m = loadBoard(t.f);
  expect(m.rows.map((r) => r.ref)).toEqual(["acme/a-01", "acme/b-01"]);
  expect(m.counts.questions).toBe(2);
  expect(m.counts.gates).toBe(1);
  expect(m.oldestWaitMin).not.toBeNull();
});

test("the board renders plays × stages, and approving a gate with `a` advances the play and kicks it", async () => {
  t = tempFactory({ gold: true });
  const p = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "lookalikes-01" });
  await advance(t.f, p, { runner });
  acceptAllDefaults(t.f, p);
  await advance(t.f, p, { runner });
  const kicked: string[] = [];
  const s = await render(kicked);
  let frame = s.captureCharFrame();
  expect(frame).toContain("greenware");
  expect(frame).toContain("acme/lookalikes-01");
  expect(frame).toContain("⛨ 1 at a gate");
  expect(frame).toMatch(/✓✓✓✓✓⛨·+ Gate A · 6 of 12/);
  s.mockInput.pressKey("a");
  // One key never approves: the confirm step shows what is being approved and waits for the word.
  await untilRendered(s, () => s.captureCharFrame().includes("Type approve to confirm"));
  expect(loadPlay(t.f, p).stage).toBe("gate_a");
  // The review is longer than this screen: it is read to its end before the word counts.
  for (let i = 0; i < 5; i++) {
    s.mockInput.pressKey("\x1b[6~");
    await s.renderOnce();
  }
  await s.mockInput.typeText("approve");
  await s.renderOnce();
  s.mockInput.pressEnter();
  frame = await untilRendered(s, () => loadPlay(t.f, p).stage === "build" && s.captureCharFrame().includes("Approved Gate A"));
  expect(loadPlay(t.f, p).stage).toBe("build");
  expect(kicked).toEqual(["acme/lookalikes-01"]);
  expect(frame).toContain("Approved Gate A");
});

test("the inbox answers questions inline: d accepts the default", async () => {
  t = tempFactory();
  const p = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "lookalikes-01" });
  await advance(t.f, p, { runner });
  const kicked: string[] = [];
  const s = await render(kicked);
  s.mockInput.pressKey("2");
  await s.renderOnce();
  expect(s.captureCharFrame()).toContain("Inbox (2)");
  s.mockInput.pressKey("d");
  await untilRendered(s, () => kicked.length === 1);
  s.mockInput.pressKey("d");
  await untilRendered(s, () => kicked.length === 2);
  expect(loadPlay(t.f, p).status).toBe("ready");
  expect(kicked.length).toBe(2);
});

test("detail tabs: the graph renders as box drawing and the contract shows verdict marks", async () => {
  t = tempFactory();
  const p = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "lookalikes-01" });
  await advance(t.f, p, { runner });
  acceptAllDefaults(t.f, p);
  await advance(t.f, p, { runner });
  const graph = detailLines(t.f, loadPlay(t.f, p), "Graph").map((l) => l.text).join("\n");
  expect(graph).toContain("Planned graph");
  expect(graph).toMatch(/[╭┌│►]/);
  const contract = detailLines(t.f, loadPlay(t.f, p), "Contract");
  expect(contract[0]!.text).toStartWith("· A1");
  expect(graphAscii("flowchart LR\n A --> B")).toContain("A");
  expect(graphAscii("flowchart TD\n A --> B")).not.toContain("\x1b"); // regression: ANSI codes leaked into a real terminal
});

test("one key never approves: a wrong word or escape leaves the gate open, and the Review tab shows the engine's verdicts (GREE-14 #13)", async () => {
  t = tempFactory({ gold: true });
  const p = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "lookalikes-01" });
  await advance(t.f, p, { runner });
  acceptAllDefaults(t.f, p);
  await advance(t.f, p, { runner });
  decideGate(t.f, p, { gate: "A", decision: "approved" });
  await advance(t.f, p, { runner });
  expect(loadPlay(t.f, p).stage).toBe("gate_b");
  const kicked: string[] = [];
  const s = await render(kicked);
  s.mockInput.pressKey("a");
  const frame = await untilRendered(s, () => s.captureCharFrame().includes("Type approve to confirm"));
  expect(frame).toContain("VERDICT");
  expect(frame).toContain("confirmed on real records");
  await s.mockInput.typeText("yes");
  s.mockInput.pressEnter();
  await untilRendered(s, () => s.captureCharFrame().includes("Not approved"));
  expect(loadPlay(t.f, p).stage).toBe("gate_b");
  s.mockInput.pressKey("a");
  await untilRendered(s, () => s.captureCharFrame().includes("Type approve to confirm"));
  s.mockInput.pressKey("ESCAPE");
  await untilRendered(s, () => !s.captureCharFrame().includes("Type approve to confirm"));
  expect(loadPlay(t.f, p).stage).toBe("gate_b");
  expect(kicked).toEqual([]);
  const lines = detailLines(t.f, loadPlay(t.f, p), "Review").map((l) => l.text).join("\n");
  expect(lines).toContain("confirmed on real records");
  expect(lines).toMatch(/^ *Audit: /m);
}, 30_000);

test("the board keeps what was typed for a rejection gw refused: the next x opens with it", async () => {
  t = tempFactory({ gold: true });
  const p = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "lookalikes-01" });
  await advance(t.f, p, { runner });
  const s = await render();
  const type = async (text: string) => {
    await s.mockInput.typeText(text);
    await s.renderOnce();
    s.mockInput.pressEnter();
  };
  // Q1 in the answer box, Q2's default with d: the board never opened Q2.
  s.mockInput.pressKey("2");
  await untilRendered(s, () => s.captureCharFrame().includes("Which hard ICP filters"));
  s.mockInput.pressEnter();
  await untilRendered(s, () => s.captureCharFrame().includes("enter = default"));
  await type("US only");
  await untilRendered(s, () => s.captureCharFrame().includes("Answered Q1"));
  s.mockInput.pressKey("d");
  await untilRendered(s, () => loadPlay(t.f, p).status === "ready");
  await advance(t.f, p, { runner });
  s.mockInput.pressKey("1");
  await untilRendered(s, () => s.captureCharFrame().includes("1 at a gate"));

  const open = async () => {
    s.mockInput.pressKey("x");
    return untilRendered(s, () => s.captureCharFrame().includes("what should change?"));
  };
  // Any refusal: here a comment that says nothing to change.
  await open();
  await type("looks good");
  expect(await untilRendered(s, () => s.captureCharFrame().includes("Your words are kept"))).toContain("press x on acme/lookalikes-01");
  expect(loadPlay(t.f, p).status).toBe("gate");
  expect(await open()).toContain("looks good");
  for (let i = 0; i < "looks good".length; i++) s.mockInput.pressBackspace();
  // And one from a file that moved: Q1 asks something else by now.
  const q = loadQuestions(t.f, p)!;
  const asked = q.questions[0]!.question;
  q.questions[0]!.question = "Which domains must never be emailed?";
  writeFileSync(questionsPath(t.f, p), JSON.stringify(q));
  // What gw saved of the settled questions goes with them: Clarify asked these afresh.
  rmSync(join(playDir(t.f, p), KEPT_FILE));
  await type("Q1: US and Canada");
  await untilRendered(s, () => s.captureCharFrame().includes("Your words are kept"));
  expect(await open()).toContain("Q1: US and Canada");
  s.mockInput.pressEscape();
  await untilRendered(s, () => !s.captureCharFrame().includes("what should change?"));
  q.questions[0]!.question = asked;
  writeFileSync(questionsPath(t.f, p), JSON.stringify(q));
  // Left with esc, they are still there. Q2, which gw never showed, takes its answer: the idea was read once.
  expect(await open()).toContain("Q1: US and Canada");
  await type("; Q2: Yes, add their direct competitors");
  await untilRendered(s, () => s.captureCharFrame().includes("Rejected at Gate A"));
  expect(loadQuestions(t.f, p)!.questions.slice(0, 2).map((x) => x.answer)).toEqual(["US and Canada", "Yes, add their direct competitors"]);
});
