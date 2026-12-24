import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions } from "../src/core/questions.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

// When a stage must write its files again: after a person's feedback, never because of a plain `gw retry` (ORCHID-731).
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");
const nothing: Runner = { name: "writes-nothing", runStage: async () => ({ ok: true }) };

/** Runs the agent's own code in the play folder, after `inner` when given. */
const agent = (edit: (dir: string) => void, inner?: Runner): Runner => ({
  name: "agent",
  runStage: async (ctx) => {
    const r = inner ? await inner.runStage(ctx) : { ok: true };
    edit(ctx.dir);
    return r;
  },
});
const edit = (name: string, change: (text: string) => string) => (dir: string) => writeFileSync(join(dir, name), change(existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : ""));
const noRisks = edit("research.md", (s) => s.replace("## Risks", "## Dangers"));
const risks = edit("research.md", (s) => s.replace("## Dangers", "## Risks"));
const errorsOf = (p: PlayState, stage: string) => p.attempts.filter((a) => a.stage === stage).at(-1)!.errors.join("\n");

async function atResearch(audiences?: Record<string, unknown>): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  if (audiences) writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts({ audiences })));
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "again" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted, maxSteps: 1 });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "research", status: "ready" });
  return ref;
}

/** Research has failed its two attempts on research.md alone; requirements.json was fine each time. */
async function researchManual(): Promise<PlayRef> {
  const ref = await atResearch();
  const p = await advance(t.f, ref, { runner: agent(noRisks, scripted) });
  expect(p).toMatchObject({ stage: "research", status: "manual" });
  return ref;
}

async function atGateA(): Promise<PlayRef> {
  const ref = await atResearch();
  expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "gate_a", status: "gate" });
  return ref;
}

test("failure 6: after a plain gw retry, a stage may leave alone a file that was never the problem", async () => {
  const ref = await researchManual();
  resetForRetry(t.f, ref);
  const p = await advance(t.f, ref, { runner: agent(risks), maxSteps: 1 });
  expect(errorsOf(p, "research")).toBe("");
  expect(p).toMatchObject({ stage: "spec", status: "ready" });
});

test("a plain retry with nothing fixed still fails, on what is wrong", async () => {
  const ref = await researchManual();
  resetForRetry(t.f, ref);
  const p = await advance(t.f, ref, { runner: nothing, maxSteps: 1 });
  expect(errorsOf(p, "research")).toBe('research.md is missing the heading "## Risks"');
});

test("an interrupted or blocked run doesn't make its retry write everything again", async () => {
  const ref = await atResearch();
  const crash: Runner = { name: "crash", runStage: async (ctx) => (await scripted.runStage(ctx), { ok: false, error: "claude exited 1" }) };
  expect(await advance(t.f, ref, { runner: crash })).toMatchObject({ stage: "research", status: "blocked" });
  resetForRetry(t.f, ref);
  expect(await advance(t.f, ref, { runner: nothing, maxSteps: 1 })).toMatchObject({ stage: "spec", status: "ready" });
});

test("after a gate rejection the rule holds, and a plain retry doesn't lift it", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: "The market is EMEA, not the US" });
  let p = await advance(t.f, ref, { runner: nothing });
  expect(p).toMatchObject({ stage: "research", status: "manual" });
  for (const name of ["research.md", "requirements.json"]) expect(errorsOf(p, "research")).toContain(`${name} was not rewritten by this run`);
  resetForRetry(t.f, ref);
  // One of the two is written: only the other is still owed, through this retry and the next.
  p = await advance(t.f, ref, { runner: agent(edit("research.md", (s) => s)), maxSteps: 1 });
  expect(errorsOf(p, "research")).toStartWith("requirements.json was not rewritten by this run");
  expect(errorsOf(p, "research")).not.toContain("research.md was not rewritten");
  p = await advance(t.f, ref, { runner: nothing, maxSteps: 1 });
  expect(p.status).toBe("manual");
  resetForRetry(t.f, ref);
  p = await advance(t.f, ref, { runner: nothing, maxSteps: 1 });
  expect(errorsOf(p, "research")).toStartWith("requirements.json was not rewritten by this run");
  p = await advance(t.f, ref, { runner: agent(edit("requirements.json", (s) => s)), maxSteps: 1 });
  expect(p).toMatchObject({ stage: "spec", status: "ready" });
});

test("an answer the person changed after the failure is new feedback: the stage writes its files again", async () => {
  const ref = await researchManual();
  stopPlay(t.f, ref, { comment: "changing an assumed answer first" });
  const assumed = loadQuestions(t.f, ref)!.questions.find((q) => q.status === "assumed")!;
  answerQuestion(t.f, ref, assumed.id, "EMEA only");
  resetForRetry(t.f, ref); // back to manual
  resetForRetry(t.f, ref);
  const p = await advance(t.f, ref, { runner: agent(risks), maxSteps: 1 });
  expect(errorsOf(p, "research")).toStartWith("requirements.json was not rewritten by this run");
});

test("going back to a finished stage with --from still asks it to write its files again", async () => {
  const ref = await atResearch();
  await advance(t.f, ref, { runner: scripted, maxSteps: 1 });
  const p = await advance(t.f, ref, { runner: { name: "spec-writes-nothing", runStage: async () => ({ ok: true }) } });
  expect(p).toMatchObject({ stage: "spec", status: "manual" });
  resetForRetry(t.f, ref, "research");
  expect(errorsOf(await advance(t.f, ref, { runner: nothing, maxSteps: 1 }), "research")).toContain("research.md was not rewritten by this run");
});

test("the engine's own write never makes a file the agent left alone look rewritten", async () => {
  const filter = { type: "GroupOp", combinationMode: "And", items: [] };
  const audiences = { companies: [{ id: "audseg_closedwon45d", name: "Closed-won last 45d", description: null, filter, count: 3, usedBy: [], pinnedBy: [] }] };
  const ref = await atResearch(audiences);
  expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: "The market is EMEA, not the US" });
  // A new choice in audiences.json would change research.md's rows, but the agent never touched research.md.
  const rechoose = agent((dir) => {
    edit("requirements.json", (s) => s)(dir);
    edit("audiences.json", (s) => s.replace('"chosen": "audseg_closedwon45d"', '"chosen": "new"'))(dir);
  });
  const before = readFileSync(join(playDir(t.f, ref), "research.md"), "utf8");
  for (const status of ["ready", "manual"]) {
    const p = await advance(t.f, ref, { runner: rechoose, maxSteps: 1 });
    expect(p).toMatchObject({ stage: "research", status });
    expect(errorsOf(p, "research")).toStartWith("research.md was not rewritten by this run");
    expect(readFileSync(join(playDir(t.f, ref), "research.md"), "utf8")).toBe(before);
  }
});
