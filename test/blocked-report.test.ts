import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { rmSync, writeFileSync } from "node:fs";
import { advance, resetForRetry, runCurrentStage } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, readEvents, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { recordPersonTodoDone } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

async function atVerify(): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "blocked-report" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "Run Verify again" });
  return ref;
}

test("a fresh Verify blocked report stops once and gw retry runs the stage again", async () => {
  const ref = await atVerify();
  // A real blocked run left no valid Verify artifacts; the earlier successful pass's files don't count.
  for (const name of ["verification.md", "verification.json", "audit.md", "audit.json"]) rmSync(join(playDir(t.f, ref), name), { force: true });
  let runs = 0;
  const blocked: Runner = {
    name: "environment-blocker",
    runStage: async (ctx) => {
      runs++;
      writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({
        blocked: true,
        kind: "environment",
        blockedReason: "The required CLI version is unavailable",
        personAction: "Install the supported CLI version and rerun Verify",
      }));
      return { ok: true };
    },
  };
  const first = await runCurrentStage(t.f, ref, { runner: blocked });
  expect(first).toMatchObject({ stage: "verify", status: "blocked" });
  expect(first.statusMessage).toContain("Install the supported CLI version and rerun Verify");
  expect(first.attempts.filter((a) => a.stage === "verify").at(-1)?.outcome).toBe("blocked");
  expect(first.attempts.filter((a) => a.outcome === "flawed")).toHaveLength(0);
  resetForRetry(t.f, ref);
  const retried = await advance(t.f, ref, { runner: blocked, maxSteps: 1 });
  expect(retried.status).toBe("blocked");
  expect(runs).toBe(2);
  // The blocked attempt stays in the signed record: loadPlay verifies state.json's signature.
  const verifyAttempts = retried.attempts.filter((a) => a.stage === "verify").map((a) => [a.attempt, a.outcome]);
  expect(verifyAttempts).toEqual([[1, "success"], [2, "blocked"], [3, "blocked"]]);
  expect(retried.attempts.length).toBe(retried.attemptSeq);
  // The ledger agrees with the play's own count.
  const started = readEvents(t.f, ref).filter((e) => e.type === "stage.started");
  expect(started).toHaveLength(retried.attemptSeq);
  expect(started.at(-1)?.data.totalAttempt).toBe(retried.attemptSeq);
}, 30_000);

test("a blocked report on a valid artifact is refused, not a stop", async () => {
  const ref = await atVerify();
  const blocked: Runner = {
    name: "valid-verifier-that-blocks",
    runStage: async (ctx) => {
      writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({
        blocked: true,
        kind: "environment",
        blockedReason: "The required CLI version is unavailable",
        personAction: "Install the supported CLI version and rerun Verify",
      }));
      return { ok: true };
    },
  };
  // atVerify leaves the stage's own artifacts in place, so only blocked.json is new.
  const play = await runCurrentStage(t.f, ref, { runner: blocked });
  expect(play.status).toBe("ready");
  expect(play.attempts.at(-1)).toMatchObject({ stage: "verify", outcome: "flawed" });
  expect(play.attempts.at(-1)?.errors.join(" ")).toContain("artifacts are valid");
  expect(play.statusMessage).toContain("failed validation");
}, 30_000);

test("a blocked report names an outstanding prerequisite, and is refused once setup.json records it done", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "blocked-prereq" });
  const source = new ScriptedRunner("blocked-build");
  await advance(t.f, ref, { runner: source });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: source });
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["signal.news"] });
  const blocked: Runner = {
    name: "prereq-blocker",
    runStage: async (ctx) => {
      writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({
        blocked: true,
        kind: "person_todo",
        prereq: "signal.news",
        blockedReason: "No Audiences News signal exists in the workspace",
        personAction: "Create the Audiences News signal, paused, in Clay",
      }));
      return { ok: true };
    },
  };
  const first = await runCurrentStage(t.f, ref, { runner: blocked });
  expect(first.status).toBe("blocked");
  expect(first.statusMessage).toContain("engine observed: setup.json does not record signal.news done");
  recordPersonTodoDone(t.f, ref, "signal.news", { value: "sig_abc" });
  resetForRetry(t.f, ref);
  const second = await runCurrentStage(t.f, ref, { runner: blocked });
  expect(second.attempts.at(-1)).toMatchObject({ stage: "build", outcome: "flawed" });
  expect(second.attempts.at(-1)?.errors.join(" ")).toContain("records it done");
}, 30_000);

test("a blocked report with a failed runner records both the agent's reason and the exit code", async () => {
  const ref = await atVerify();
  const failed: Runner = {
    name: "failed-after-report",
    runStage: async (ctx) => {
      writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({
        blocked: true,
        kind: "environment",
        blockedReason: "The required CLI version is unavailable",
        personAction: "Install the supported CLI version and rerun Verify",
      }));
      return { ok: false, error: "claude exited 17: connection reset" };
    },
  };
  const play = await runCurrentStage(t.f, ref, { runner: failed });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("The required CLI version is unavailable");
  expect(play.statusMessage).toContain("engine observed: claude exited 17");
  expect(play.attempts.at(-1)?.errors.join(" ")).toContain("claude exited 17");
}, 30_000);

test("a malformed blocked.json is a normal flawed validation attempt", async () => {
  const ref = await atVerify();
  const malformed: Runner = {
    name: "malformed-blocker",
    runStage: async (ctx) => {
      writeFileSync(join(ctx.dir, "blocked.json"), "{ blocked: true");
      return { ok: true };
    },
  };
  const play = await runCurrentStage(t.f, ref, { runner: malformed });
  expect(play).toMatchObject({ stage: "verify", status: "ready" });
  expect(play.attempts.at(-1)).toMatchObject({ outcome: "flawed" });
  expect(play.attempts.at(-1)?.errors.join(" ")).toContain("blocked.json is invalid JSON");
}, 30_000);
