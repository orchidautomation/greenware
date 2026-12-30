import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planNobodyFunctionErrors } from "../src/core/plan-nobody.ts";
import { planRows } from "../src/core/plan-graph.ts";
import { replannedLines } from "../src/core/review.ts";
import { acquireLease } from "../src/core/lease.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { stageEnv } from "../src/core/engine.ts";
import { stageCheck } from "../src/core/stage-check.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("gw validate runs the engine's file-only checks for the stage, without writing files", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const dir = playDir(t.f, play);
  cpSync(join(SCRIPTED_DIR, "lookalikes", "plan"), dir, { recursive: true });
  cpSync(join(SCRIPTED_DIR, "lookalikes", "spec", "contract.json"), join(dir, "contract.json"));
  writeFileSync(join(dir, "plan.md"), "# Plan\n\nTo do.\n");
  const state = { ...loadPlay(t.f, play), stage: "plan" as const };
  savePlay(t.f, state);
  const errors = stageCheck(t.f, state);
  expect(errors.length).toBeGreaterThan(0);
  for (const e of validateStage("plan", dir, t.f.config, "acme/p1", "workflow")) expect(errors).toContain(e);

  // A Research validation leaves the play's audiences.json and research.md untouched.
  const rdir = playDir(t.f, createPlay(t.f, "acme", "research play", { id: "r1" }));
  cpSync(join(SCRIPTED_DIR, "lookalikes", "research"), rdir, { recursive: true });
  const research = { ...loadPlay(t.f, { client: "acme", id: "r1" }), stage: "research" as const };
  const before = ["audiences.json", "research.md"].map((f) => readFileSync(join(rdir, f), "utf8"));
  stageCheck(t.f, research);
  const after = ["audiences.json", "research.md"].map((f) => readFileSync(join(rdir, f), "utf8"));
  expect(after).toEqual(before);
});

test("Plan refuses nobody on a step that cites a function Greenware can't read, and names the fix (GitHub #464)", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const dir = playDir(t.f, play);
  cpSync(join(SCRIPTED_DIR, "lookalikes", "plan"), dir, { recursive: true });
  const plan = readFileSync(join(dir, "plan.md"), "utf8");
  writeFileSync(join(dir, "plan.md"), plan);
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "functions.json"), JSON.stringify({ functions: [{ id: "t_unreadable1", name: "suppression_check", kind: "table_function", inputs: ["domain"], outputs: ["suppressed"] }] }));
  // A step named only by name is left to Build, as before.
  expect(planNobodyFunctionErrors(t.f, loadPlay(t.f, play))).toEqual([]);
  writeFileSync(join(dir, "plan.md"), plan.replace("4. Tool (clay_function): suppression_check. [verified]", "4. Tool (clay_function): suppression_check (`t_unreadable1`). [verified]"));
  const errors = planNobodyFunctionErrors(t.f, loadPlay(t.f, play));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain('plan.md "## Graph": "Suppression check" says `nobody` and calls t_unreadable1');
  expect(errors[0]).toContain("gw client read-only acme t_unreadable1 --play p1");
});

test("a replan that changed only Who gets it shows just those cells at Gate A (GitHub #464)", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const dir = playDir(t.f, play);
  cpSync(join(SCRIPTED_DIR, "lookalikes", "plan"), dir, { recursive: true });
  const before = readFileSync(join(dir, "plan.md"), "utf8");
  const rows = (planRows(before) ?? []).map((r) => ({ name: r.name, type: r.type, goes: r.goes.map((g) => ({ to: g.to, on: g.on })), gets: r.gets ?? "" }));
  const changed = before.replace("| Find similar companies | tool | Suppression check | nobody |", "| Find similar companies | tool | Suppression check | a system: Clay tables |");
  writeFileSync(join(dir, "plan.md"), changed);
  const state = { ...play, replanned: { at: "2026-12-29T00:00:00Z", why: "Back to Plan by itself: say who gets what", errors: [], unseen: true, kept: { gaps: [], todos: [], tables: [] }, rows } };
  const lines = replannedLines(t.f, state);
  expect(lines.map((l) => l.text)).toEqual([
    "Back to Plan by itself: say who gets what",
    'In the Graph table, only "Who gets it" changed from the plan you approved:',
    "  Find similar companies: nobody → a system: Clay tables",
  ]);
});

test("inside a stage, gw validate refuses another play before reading it", () => {
  t = tempFactory();
  const mine = createPlay(t.f, "acme", "mine", { id: "p1" });
  const other = createPlay(t.f, "acme", "other", { id: "p2" });
  writeFileSync(join(playDir(t.f, other), "plan.md"), "SECRET_OTHER_PLAY_MARKER\n");
  const runId = "run-stage-1";
  const startedAt = new Date().toISOString();
  const running = { ...loadPlay(t.f, mine), stage: "plan" as const, status: "running" as const, attempts: [{ stage: "plan" as const, attempt: 1, startedAt, errors: [], runner: "headless", runId }] };
  acquireLease(t.f, mine, runId);
  savePlay(t.f, running);
  const env = { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", ...stageEnv(t.f, loadPlay(t.f, mine)) };
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "validate", "acme/p2", "--json"], { env, cwd: t.f.root });
  expect(r.exitCode).toBe(77);
  const out = `${r.stdout}${r.stderr}`;
  expect(out).toContain("gw validate only checks this stage's own play");
  expect(out).not.toContain("SECRET_OTHER_PLAY_MARKER");
});
