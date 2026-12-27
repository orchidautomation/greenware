import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { reopenGate } from "../src/core/gates.ts";
import { appendEvent, createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions } from "../src/core/questions.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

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
  const file = join(playDir(t.f, ref), "research.md");
  const before = readFileSync(file, "utf8").replace(/\n### Audience resolution:[^\n]*\n(?:- [^\n]*\n)+/, "");
  for (const status of ["ready", "manual"]) {
    const p = await advance(t.f, ref, { runner: rechoose, maxSteps: 1 });
    expect(p).toMatchObject({ stage: "research", status });
    expect(errorsOf(p, "research")).toStartWith("research.md was not rewritten by this run");
    expect(readFileSync(file, "utf8")).toBe(before); // the engine's old rows are out, and none are added
  }
});

test("--from the failed stage itself is a person starting it over: its files are written again", async () => {
  const ref = await researchManual();
  resetForRetry(t.f, ref, "research");
  const p = await advance(t.f, ref, { runner: agent(risks), maxSteps: 1 });
  expect(errorsOf(p, "research")).toStartWith("requirements.json was not rewritten by this run");
});

test("a changed answer asks for every output, also after a rejection that named another file", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: "Correct golive.md, the destination is wrong" });
  // The rejection alone leaves Research's files be.
  let p = await advance(t.f, ref, { runner: agent(noRisks) });
  expect(p).toMatchObject({ stage: "research", status: "manual" });
  expect(errorsOf(p, "research")).not.toContain("was not rewritten");
  stopPlay(t.f, ref, { comment: "changing an assumed answer first" });
  const assumed = loadQuestions(t.f, ref)!.questions.find((q) => q.status === "assumed")!;
  answerQuestion(t.f, ref, assumed.id, "EMEA only");
  resetForRetry(t.f, ref); // back to manual
  resetForRetry(t.f, ref);
  p = await advance(t.f, ref, { runner: nothing, maxSteps: 1 });
  for (const name of ["research.md", "requirements.json"]) expect(errorsOf(p, "research")).toContain(`${name} was not rewritten by this run`);
});

test("a run that dies while its attempt is being recorded still leaves its files owed", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: "The market is EMEA, not the US" });
  // The attempt is on record and open when the engine next asks the runner's name: die there.
  const dies: Runner = {
    get name(): string {
      const last = loadPlay(t.f, ref).attempts.at(-1);
      if (last?.stage === "research" && !last.endedAt) throw new Error("killed");
      return "dies";
    },
    runStage: async () => ({ ok: true }),
  };
  const p = await advance(t.f, ref, { runner: dies, maxSteps: 1 });
  expect(p).toMatchObject({ stage: "research", status: "blocked" });
  resetForRetry(t.f, ref);
  expect(errorsOf(await advance(t.f, ref, { runner: nothing, maxSteps: 1 }), "research")).toContain("research.md was not rewritten by this run");
});

test("a gate decision starts a new visit whatever the stage's last run looked like", async () => {
  // A run closed as interrupted after the fact (gw stop --force racing its driver) is the last one on record.
  const interrupted = (ref: PlayRef) => appendEvent(t.f, ref, "stage.ended", { outcome: "interrupted", errors: ["stopped"] }, "plan");
  const owed = async (ref: PlayRef) => expect(errorsOf(await advance(t.f, ref, { runner: nothing, maxSteps: 1 }), "plan")).toContain("plan.md was not rewritten by this run");
  let ref = await atGateA();
  interrupted(ref);
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "plan", comment: "Fix the plan" });
  await owed(ref);
  t.cleanup();
  ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Pilot has no holdout labels" });
  expect(await advance(t.f, ref, { runner: { name: "crash", runStage: async () => ({ ok: false, error: "claude exited 1" }) } })).toMatchObject({ stage: "build", status: "blocked" });
  interrupted(ref);
  reopenGate(t.f, ref, { gate: "A", comment: "Replan for the EMEA market" });
  await owed(ref);
});

test("a finished stage run again owes its files, also when an older gw sent it back without a record", async () => {
  const ref = await atGateA();
  stopPlay(t.f, ref, { comment: "the plan needs another look" });
  resetForRetry(t.f, ref, "plan");
  // An older gw recorded no `retryFrom`: the last thing in its log is Plan's own success.
  const log = join(playDir(t.f, ref), "events.jsonl");
  writeFileSync(log, readFileSync(log, "utf8").split("\n").filter((l) => !l.includes('"retryFrom"')).join("\n"));
  expect(errorsOf(await advance(t.f, ref, { runner: nothing, maxSteps: 1 }), "plan")).toContain("plan.md was not rewritten by this run");
});

test("--from asks for every output, also after a rejection that named another file, until each is written", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: "Correct golive.md, the destination is wrong" });
  expect(await advance(t.f, ref, { runner: agent(noRisks) })).toMatchObject({ stage: "research", status: "manual" });
  resetForRetry(t.f, ref, "research");
  let p = await advance(t.f, ref, { runner: agent(risks), maxSteps: 1 });
  expect(errorsOf(p, "research")).toStartWith("requirements.json was not rewritten by this run");
  p = await advance(t.f, ref, { runner: nothing, maxSteps: 1 });
  expect(errorsOf(p, "research")).toStartWith("requirements.json was not rewritten by this run");
  // A later rejection is the newer word: only what it names is owed again.
  resetForRetry(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: "Correct golive.md once more" });
  expect(errorsOf(await advance(t.f, ref, { runner: nothing, maxSteps: 1 }), "research")).toBe("");
});
