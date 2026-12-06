import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { advance, resetForRetry, runCurrentStage } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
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
