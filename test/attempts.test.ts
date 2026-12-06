import { afterEach, expect, test } from "bun:test";
import { advance, resetForRetry, runCurrentStage } from "../src/core/engine.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, setStatus, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

async function atGateA(id: string): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  return ref;
}

test("attemptSeq survives a retry that clears flawed attempts", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "counter-retry" });
  const empty: Runner = { name: "writes-nothing", runStage: async () => ({ ok: true }) };
  await runCurrentStage(t.f, ref, { runner: empty });
  const second = await runCurrentStage(t.f, ref, { runner: empty });
  expect(second.status).toBe("manual");
  expect(second.attemptSeq).toBe(2);
  resetForRetry(t.f, ref);

  let runningMessage = "";
  const recording: Runner = {
    name: "recording-scripted",
    runStage: async (ctx) => {
      runningMessage = loadPlay(t.f, ref).statusMessage ?? "";
      return scripted.runStage(ctx);
    },
  };
  const third = await runCurrentStage(t.f, ref, { runner: recording });
  expect(runningMessage).toContain("attempt 1 of this visit, 3 total");
  expect(third.attemptSeq).toBe(3);
}, 30_000);

test("a Verify retry describes the Build change count without calling it a retry count", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "counter-loop-wording" });
  const play = loadPlay(t.f, ref);
  setStatus(t.f, { ...play, stage: "verify", buildLoops: 1 }, "manual", "Verify stopped");
  const retried = resetForRetry(t.f, ref);
  expect(retried.statusMessage).toBe("Retrying Verify (Build change 1 of 3)");
  expect(retried.statusMessage).not.toContain("build loops");
}, 30_000);

test("attemptSeq keeps increasing across a Gate A reopen", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGateA("counter-reopen");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  const before = loadPlay(t.f, ref);
  setStatus(t.f, before, "blocked", "test stop");
  reopenGate(t.f, ref, { gate: "A", comment: "Recheck the plan's routing summary" });
  let runningMessage = "";
  const recording: Runner = {
    name: "recording-scripted",
    runStage: async (ctx) => {
      if (ctx.stage === "plan") runningMessage = loadPlay(t.f, ref).statusMessage ?? "";
      return scripted.runStage(ctx);
    },
  };
  const after = await advance(t.f, ref, { runner: recording, maxSteps: 1 });
  expect(runningMessage).toContain(`attempt 2 of this visit, ${before.attemptSeq + 1} total`);
  expect(after.attemptSeq).toBe(before.attemptSeq + 1);
}, 30_000);
