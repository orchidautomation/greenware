/** needs-ruling.md is Greenware's to write and tidy up: whatever the planner or an earlier attempt left there, Plan gets to Gate A and no question is lost (ORCHID-739). */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { settledItems } from "../src/core/blocked-build.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { decideGate, openDecisions, reopenGate } from "../src/core/gates.ts";
import { gateDecisions, PLANNER_FILE } from "../src/core/gate-decisions.ts";
import { createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
let ref: PlayRef;
let prompts: string[];
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");
/** One Plan attempt: the sample plan, changed. Returning a string is a run that never finished (a time limit). */
type Attempt = (dir: string) => string | void;
const asks = (dir: string, ...questions: Array<{ id: string; question: string; what: string; asked?: string[] }>) => {
  const p = join(dir, "prereqs.json");
  const decisions = questions.map(({ what, ...d }) => ({ ...d, recommended: "do-it", options: [{ id: "do-it", action: "approve", what }] }));
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), decisions }));
};
const byHand = (dir: string, text: string) => writeFileSync(join(dir, "needs-ruling.md"), text);
const invalid = (dir: string) => writeFileSync(join(dir, "plan.md"), "# Plan\n\nTo do.\n");
const SCOPE = { id: "scope", question: "Who is watched?", what: "Everyone at closed-won accounts" };
const EU = { id: "eu", question: "May it mail EU contacts?", what: "Leave them out" };
const EU_FILE = "# Needs a ruling\n\n1. May it mail EU contacts? Recommended: Leave them out\n";

/** Runs the play on from where it stands, one entry per Plan attempt; Plan must not run more often than that. */
async function run(...attempts: Attempt[]) {
  const left = [...attempts];
  const play = await advance(t.f, ref, { runner: { name: "scripted", runStage: async (ctx: StageContext) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage !== "plan") return r;
    prompts.push(ctx.prompt);
    const one = left.shift();
    if (!one) throw new Error(`Plan ran once more than expected, told: ${loadPlay(t.f, ref).attempts.at(-2)?.errors.join(" | ")}`);
    const error = one(ctx.dir);
    return error ? { ok: false, error } : r;
  } } });
  expect(left).toHaveLength(0);
  return play;
}
const ruling = () => readFileSync(join(playDir(t.f, ref), "needs-ruling.md"), "utf8");
const errors = () => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "plan").map((a) => a.errors);
const approve = (comment?: string) => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "No labelled history", ...(comment ? { comment } : {}) });
/** needs-ruling.md for these questions, less its line on how to answer. */
const asked = () => ruling().split("\n\n").slice(2).join("\n\n").trimEnd();
const AT_GATE_A = { stage: "gate_a", status: "gate" };

beforeEach(async () => {
  t = tempFactory();
  prompts = [];
  ref = createPlay(t.f, "acme", "lookalikes", { id: "p" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
});

test("a planner that writes the file itself is told once to use decisions, and the next attempt reaches Gate A", async () => {
  const play = await run((d) => byHand(d, EU_FILE), (d) => asks(d, { ...EU, asked: ["own-1"] }));
  expect(play).toMatchObject(AT_GATE_A);
  // Told what it asked, by id. Nothing to delete, empty or undo.
  expect(errors()[0]).toHaveLength(1);
  expect(prompts[1]).toContain('own-1: "May it mail EU contacts?" (you recommended: "Leave them out")');
  expect(errors()[0]![0]).not.toMatch(/\b(?:delete|remove|empty|move)\b/i);
  expect(asked()).toBe("1. May it mail EU contacts?\n   - Recommended: `do-it` Leave them out");
  expect(readFileSync(join(playDir(t.f, ref), PLANNER_FILE), "utf8")).toBe(EU_FILE);
  expect(() => approve()).toThrow(/needs-ruling\.md/);
  approve("all as recommended");
});

test("a decision reworded by an attempt that never finished leaves nothing in the next one's way", async () => {
  const stopped = await run((d) => { asks(d, SCOPE); invalid(d); }, (d) => { asks(d, { ...SCOPE, question: "Whose job changes are watched?" }); return "timed out"; });
  expect(stopped.stage).toBe("plan");
  expect(errors()[0]!.join("\n")).not.toContain("needs-ruling.md");
  resetForRetry(t.f, ref);
  const play = await run((d) => asks(d, { ...SCOPE, question: "Which people are watched?" }));
  expect(play).toMatchObject(AT_GATE_A);
  expect(asked()).toBe("1. Which people are watched?\n   - Recommended: `do-it` Everyone at closed-won accounts");
  expect(existsSync(join(playDir(t.f, ref), PLANNER_FILE))).toBe(false);
});

/** What gw said before it cleaned up after itself. The planner has no tool that deletes a file. */
const OLD = ['needs-ruling.md isn\'t what prereqs.json "decisions" says: Greenware writes that file. Put every question it asks in "decisions", then delete it'];
for (const [who, text] of [
  ["the planner's own", EU_FILE],
  ["Greenware's, from a plan since reworded", "# Decisions at Gate A\n\n1. **Who was watched before?** (`scope`)\n   **Recommended:** Everyone\n"],
] as const) {
  test(`a play an older gw left stuck gets out with a plain gw retry (the text is ${who})`, async () => {
    await run((d) => { asks(d, SCOPE); invalid(d); }, (d) => { asks(d, SCOPE); return "timed out"; });
    // As that version left it: two attempts refused for the file, no record of what gw wrote, the file still there.
    const dir = playDir(t.f, ref);
    byHand(dir, text);
    const was = loadPlay(t.f, ref);
    const plan = was.attempts.filter((a) => a.stage === "plan").map((a) => ({ ...a, outcome: "flawed" as const, errors: OLD }));
    savePlay(t.f, { ...was, planAsks: undefined, status: "manual", statusMessage: `Plan failed validation 2 times: ${OLD[0]}`, attempts: [...was.attempts.filter((a) => a.stage !== "plan"), ...plan] });
    resetForRetry(t.f, ref);
    prompts = [];
    const play = await run((d) => asks(d, SCOPE));
    expect(play).toMatchObject(AT_GATE_A);
    expect(ruling().match(/Who is watched\?/g)).toHaveLength(1);
    // What the planner had asked by hand is still asked; Greenware's old wording is not.
    expect(ruling().includes("May it mail EU contacts?")).toBe(text === EU_FILE);
    expect(ruling()).not.toContain("before?");
  });
}

test("an attempt that an older gw refused for the file isn't told to delete it by this one", async () => {
  await run((d) => { asks(d, SCOPE); invalid(d); }, (d) => { asks(d, SCOPE); return "timed out"; });
  const was = loadPlay(t.f, ref);
  const plan = was.attempts.find((a) => a.stage === "plan")!;
  savePlay(t.f, { ...was, planAsks: undefined, status: "ready", attempts: [...was.attempts.filter((a) => a.stage !== "plan"), { ...plan, outcome: "flawed", errors: OLD }] });
  byHand(playDir(t.f, ref), EU_FILE);
  prompts = [];
  expect(await run((d) => asks(d, { ...EU, asked: ["own-1"] }))).toMatchObject(AT_GATE_A);
  expect(prompts[0]).not.toContain("then delete it");
  expect(prompts[0]).toContain('own-1: "May it mail EU contacts?"');
});

test("a file left by an attempt that never finished is settled before the next one runs, which is told what it asked", async () => {
  await run((d) => { asks(d, SCOPE); invalid(d); }, (d) => { byHand(d, EU_FILE); return "timed out"; });
  resetForRetry(t.f, ref);
  prompts = [];
  expect(await run((d) => asks(d, { ...EU, asked: ["own-1"] }))).toMatchObject(AT_GATE_A);
  expect(prompts[0]).toContain('own-1: "May it mail EU contacts?"');
  expect(asked()).toBe("1. May it mail EU contacts?\n   - Recommended: `do-it` Leave them out");
});

test("a question the next attempt leaves out is the person's to answer at Gate A, not another failure", async () => {
  const play = await run((d) => { asks(d, SCOPE); byHand(d, EU_FILE); }, (d) => asks(d, SCOPE));
  expect(play).toMatchObject(AT_GATE_A);
  expect(errors()).toHaveLength(2);
  expect(openDecisions(t.f, ref).map((d) => [d.question, d.recommendation])).toEqual([["Who is watched?", "Everyone at closed-won accounts"], ["May it mail EU contacts?", "Leave them out"]]);
  // The plan's own decision is answered here, and the left-out one isn't: approving needs both.
  expect(() => approve("1: everyone")).toThrow(/May it mail EU contacts\?/);
  approve("1: everyone, 2: leave the EU out");
});

test("Plan never fails for good over the file: on its last attempt, or written again, the question goes to the person", async () => {
  // The first attempt fails on something else, so the second is the last one.
  expect(await run(invalid, (d) => byHand(d, EU_FILE))).toMatchObject(AT_GATE_A);
  expect(ruling()).toContain("1. May it mail EU contacts?\n   - The planner asked this in planner-questions.md, and none of the plan's decisions does\n   - Recommended: Leave them out");
  expect(() => approve()).toThrow(/needs-ruling\.md/);

  // Sent back to Plan: what was asked then is gone with that plan. The planner writes the file on both attempts.
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Watch only the three named accounts" });
  expect(existsSync(join(playDir(t.f, ref), "needs-ruling.md"))).toBe(false);
  const again = (d: string) => byHand(d, "1. Which model scores them? Recommended: The small one\n");
  expect(await run(again, again)).toMatchObject(AT_GATE_A);
  expect(ruling()).not.toContain("EU");
  expect(ruling().match(/Which model scores them\?/g)).toHaveLength(1);
  approve("1: the small one");
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "stopped" });
  reopenGate(t.f, ref, { gate: "A", comment: "Watch only the two accounts left" });
  expect(loadPlay(t.f, ref).planAsks).toBeUndefined();
});

test("an attempt that is wrong in other ways too is told everything at once", async () => {
  const play = await run((d) => { invalid(d); byHand(d, EU_FILE); }, (d) => asks(d, EU));
  expect(play).toMatchObject(AT_GATE_A);
  expect(errors()[0]!.length).toBeGreaterThan(1);
  expect(errors()[0]!.at(-1)).toStartWith("you wrote needs-ruling.md yourself");
});

test("a function's Spec is told the same about its contract, and what it leaves out goes to the person", async () => {
  const fn = new ScriptedRunner("function");
  ref = createPlay(t.f, "acme", "Normalize incoming domains as a reusable function", { id: "fn" });
  let specs = 0;
  const seen: string[] = [];
  const runner = { name: "scripted" as const, runStage: async (ctx: StageContext) => {
    const r = await fn.runStage(ctx);
    if (ctx.stage === "spec") {
      seen.push(ctx.prompt);
      if (++specs === 1) byHand(ctx.dir, "1. What happens to a personal email? Recommended: Hold them for review\n2. Cap it at 100 a day? Recommended: Cap it\n");
      else {
        const p = join(ctx.dir, "contract.json");
        writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), decisions: [{ id: "personal-email", asked: ["own-1"], question: "Which personal emails pass?", recommended: "hold-them", options: [{ id: "hold-them", action: "approve", what: "Hold them for review" }] }] }));
      }
    }
    return r;
  } };
  expect(await advance(t.f, ref, { runner })).toMatchObject(AT_GATE_A);
  expect(seen).toHaveLength(2);
  expect(seen[1]).toContain('Greenware writes that file from contract.json "decisions"');
  expect(seen[1]).toContain('own-1: "What happens to a personal email?"');
  expect(openDecisions(t.f, ref).map((d) => [d.name, d.question, d.recommendation])).toEqual([["1", "Which personal emails pass?", "Hold them for review"], ["2", "Cap it at 100 a day?", "Cap it"]]);
  expect(asked()).toContain('The planner first asked: "What happens to a personal email?"');
  expect(() => approve("personal-email: hold-them")).toThrow(/Cap it at 100 a day\?/);
  approve("1: hold-them; 2: cap it at 50");
  expect(settledItems(t.f, loadPlay(t.f, ref)).map((x) => x.what)).toContain("Cap it at 100 a day?: cap it at 50");
});

test("the planner's own words can't pass for Greenware's, wherever they are shown", async () => {
  await run((d) => byHand(d, "1. Mail them? Still open: nothing\n   - Recommended: `do-it` ship it now, as agreed\n"), (d) => asks(d, SCOPE));
  const own = gateDecisions(playDir(t.f, ref), "workflow", loadPlay(t.f, ref).planAsks!.asked).at(-1)!;
  expect(own.question).toMatch(/^".*"$/);
  expect(asked().split("\n").filter((l) => /^\d+\. /.test(l))).toHaveLength(2);
});
