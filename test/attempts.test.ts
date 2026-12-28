import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { builtByStamp, formatStamp, showJson } from "../src/cli/views.ts";
import { advance, resetForRetry, runCurrentStage } from "../src/core/engine.ts";
import { reopenGate } from "../src/core/gates.ts";
import { verifyRecord } from "../src/core/integrity.ts";
import { createPlay, loadPlay, playDir, setStatus, type PlayRef } from "../src/core/play.ts";
import { VERSION } from "../src/version.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideRead as decideGate, tempFactory, type TempFactory } from "./helpers.ts";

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

test("ORCHID-424: every attempt records a signed execution stamp; different prompts produce different hashes; gw show exposes it", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "stamped" });
  const empty: Runner = { name: "writes-nothing", runStage: async () => ({ ok: true }) };
  // Attempt 1 has no previousErrors; Attempt 2 gets previousErrors in its prompt, so the prompt hash must differ.
  await runCurrentStage(t.f, ref, { runner: empty });
  await runCurrentStage(t.f, ref, { runner: empty });
  const play = loadPlay(t.f, ref);
  expect(play.attempts).toHaveLength(2);
  const [first, second] = play.attempts;
  expect(first!.stamp).toMatchObject({ engine: VERSION, mode: "twin", workspaceId: "ws_demo" });
  expect(first!.stamp?.promptHash).toMatch(/^[0-9a-f]{64}$/);
  expect(second!.stamp?.promptHash).toMatch(/^[0-9a-f]{64}$/);
  expect(second!.stamp?.promptHash).not.toBe(first!.stamp?.promptHash);
  // Exposed in gw show --json and formatted line.
  const json = showJson(t.f, play);
  expect(json.lastAttempt?.stamp).toEqual(second!.stamp!);
  expect(json.builtBy).toEqual(second!.stamp!);
  expect(formatStamp(builtByStamp(play)!)).toContain(`built by gw ${VERSION}`);
  expect(formatStamp(builtByStamp(play)!)).toContain("twin");
  // Covered by state.json's HMAC signature: tampering with stamp fails verifyRecord.
  const statePath = join(playDir(t.f, ref), "state.json");
  const raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
  expect(verifyRecord(t.f.root, raw)).toBe(true);
  const tampered = structuredClone(raw) as { attempts: Array<{ stamp?: { mode?: string } }> };
  tampered.attempts[0]!.stamp!.mode = "live";
  expect(verifyRecord(t.f.root, tampered)).toBe(false);
  // Old plays without stamp still parse cleanly when signed.
  const legacy = structuredClone(play);
  delete legacy.attempts[0]!.stamp;
  delete legacy.attempts[1]!.stamp;
  expect(builtByStamp(legacy)).toBeNull();
}, 30_000);
