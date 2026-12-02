import { afterEach, expect, test } from "bun:test";
import { advance } from "../src/core/engine.ts";
import { createPlay, loadPlay } from "../src/core/play.ts";
import { activitySentence, renderPlay } from "../src/herdr/watch.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// The play tab's live view (ORCHID-277): a glanceable status that fits its pane, in a person's words.

let t: TempFactory;
afterEach(() => t?.cleanup());

async function clarifyWaiting() {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won, routed to AEs", { id: "many-01" });
  await advance(t.f, ref, { runner: new ScriptedRunner("many-p0s") });
  return loadPlay(t.f, ref);
}

test("a Clarify play's view leads with its status and what's needed, and fits the pane", async () => {
  const play = await clarifyWaiting();
  for (const [width, height] of [[100, 40], [60, 20]] as const) {
    const lines = renderPlay(t.f, play, { color: false, driving: true, width, height }).split("\n");
    expect(lines.length).toBeLessThanOrEqual(height);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(width);
    expect(lines[0]).toBe("acme/many-01");
    expect(lines).toContain("? Clarify · waiting on you · 8 questions");
    expect(lines).toContain("Now");
    expect(lines).toContain("  8 questions only you can answer.");
    expect(lines.some((l) => l.startsWith("  next: gw questions acme/many-01"))).toBe(true);
    expect(lines).toContain("Activity");
  }
});

test("questions take one line each, assumed answers are a count, and activity is plain words", async () => {
  const play = await clarifyWaiting();
  const view = renderPlay(t.f, play, { color: false, driving: true, width: 100, height: 60 });
  expect(view).toContain("Questions 8 open · 2 assumed answers (1 by the agent, 1 default)");
  expect(view).toContain("  Q2 How far back do closed-won seeds go?");
  // The defaults and the assumed answers' text stay in gw questions.
  expect(view).not.toContain("default:");
  expect(view).not.toContain("assumed:");
  // No engine bookkeeping: no JSON, no event type names.
  expect(view).not.toMatch(/[{}]/);
  expect(view).not.toMatch(/agent\.(result|tool)|status\.changed|stage\.(started|ended)/);
  expect(view).toMatch(/\d\d:\d\d Clarify finished: it has questions for you/);
});

test("a pane too short for everything cuts a section with a count and where to see the rest", async () => {
  const play = await clarifyWaiting();
  const view = renderPlay(t.f, play, { color: false, driving: true, width: 80, height: 24 });
  expect(view.split("\n").length).toBeLessThanOrEqual(24);
  expect(view).toMatch(/… \d+ more · gw questions acme\/many-01/);
});

test("activity sentences skip bookkeeping and say what happened", () => {
  expect(activitySentence({ type: "agent.result", stage: "clarify", data: { ok: true } })).toBeNull();
  expect(activitySentence({ type: "status.changed", stage: "clarify", data: { from: "ready", to: "running" } })).toBeNull();
  expect(activitySentence({ type: "stage.ended", stage: "plan", data: { outcome: "flawed" } })).toBe("Plan's output didn't pass the checks");
  expect(activitySentence({ type: "status.changed", stage: "gate_a", data: { from: "running", to: "gate", message: "Gate A" } })).toBe("Gate A");
  expect(activitySentence({ type: "stage.started", stage: "plan", data: { attempt: 2 } })).toBe("Plan started again (attempt 2)");
});

test("the question being asked is marked, and answered ones show the person's words", async () => {
  const play = await clarifyWaiting();
  const { answerQuestion, markAsking } = await import("../src/core/questions.ts");
  answerQuestion(t.f, play, "Q2", "the last 90 days, not 45");
  markAsking(t.f, play, "Q3");
  const view = renderPlay(t.f, loadPlay(t.f, play), { color: false, driving: true, width: 100, height: 60 });
  expect(view).toContain("Questions 7 open · 1 answered");
  expect(view).toContain("  ✓ Q2 the last 90 days, not 45");
  expect(view).toContain("→ Q3 ");
  // Once Q3 is answered, nothing points at it any more.
  answerQuestion(t.f, play, "Q3", "yes");
  const after = renderPlay(t.f, loadPlay(t.f, play), { color: false, driving: true, width: 100, height: 60 });
  expect(after).not.toContain("→ ");
  expect(after).toContain("  ✓ Q3 yes");
  expect(() => markAsking(t.f, play, "Q3")).toThrow("isn't an open question");
});

test("the view shows the board's progress strip with the stage in words, and the legend only where it fits", async () => {
  const play = await clarifyWaiting();
  const wide = renderPlay(t.f, play, { color: false, driving: true, width: 100, height: 60 });
  expect(wide).toContain("✓?·········· Clarify · 2 of 12");
  expect(wide).toContain("✓ done  ◐ working  ? asks you  ⛨ gate  ✗ stopped  · to do");
  // No three-letter stage codes the person would have to decode.
  expect(wide).not.toMatch(/DEC\s+CLA/);
  const narrow = renderPlay(t.f, play, { color: false, driving: true, width: 40, height: 60 });
  expect(narrow).toContain("✓?·········· Clarify · 2 of 12");
  expect(narrow).not.toContain("◐ working");
});

test("questions wrap instead of being cut with an ellipsis, and the cost line is in words", async () => {
  const play = await clarifyWaiting();
  const view = renderPlay(t.f, play, { color: false, driving: true, width: 40, height: 80 });
  expect(view).not.toContain("…");
  // A command is never cut, so it may run past a very narrow pane; prose always fits.
  for (const l of view.split("\n").filter((x) => !/^\s+gw /.test(x))) expect([l, l.length <= 40]).toEqual([l, true]);
  expect(view.replace(/\s+/g, " ")).toMatch(/cost .*credits? spent/);
});
