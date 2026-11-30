import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_BUDGET } from "../src/clay/clayx.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { approvalPath, decideGate, loadApproval } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, refString } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { showJson } from "../src/cli/views.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

/**
 * Captain decision on fan-out pricing: a person-stated maximum fan-out per item, given at Gate A and signed into
 * the approval, prices a fan-out graph's test runs at floor × that maximum against the hard ceiling. Without it,
 * Verify test runs on a fan-out graph stay refused (credit-ceiling.test.ts).
 */

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const errorOf = (r: { stderr: string }) => (JSON.parse(r.stderr.trim()) as { error: { code: string; message: string; details?: { hint?: string } } }).error;
const json = (r: { json?: unknown }) => r.json as Record<string, any>;

/** A twin play at Gate A whose plan fans out, and a separate draft with a repeat node that Verify may test. */
async function fanOutPlay(maxFanout?: number) {
  t = tempFactory({ gold: true });
  const play = createPlay(t.f, "acme", "Fan-out probe", { id: "fan" });
  await advance(t.f, play, { runner: scripted });
  acceptAllDefaults(t.f, play);
  await advance(t.f, play, { runner: scripted });
  const planPath = join(playDir(t.f, play), "plan.md");
  writeFileSync(planPath, readFileSync(planPath, "utf8") + "\nFan-out: each seed expands to up to 25 candidates.\n");
  if (maxFanout !== undefined) decideGate(t.f, play, { gate: "A", decision: "approved", maxFanout });
  const client = loadClient(t.f, "acme");
  const build = { factory: t.f, client, play, stage: "build" as const, mode: "twin" as const };
  const verify = { ...build, stage: "verify" as const };
  const wf: string = json(clayx(["workflows", "create", "--name", "Probe"], build)).id;
  let prev: string = json(clayx(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}'], build)).workflowNodeId;
  for (const nodeType of ["agent", "agent", "repeat"]) {
    prev = json(clayx(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType, name: nodeType + prev.slice(-3), agentPrompt: "x", incomingEdges: [{ sourceNode: prev }] })], build)).nodeId;
  }
  const est = json(clayx(["workflows", "estimate-credits", wf], build)).estimatedCredits as { data: number; action: number; hasFanOut: boolean };
  expect(est.hasFanOut).toBe(true);
  const rows: string[] = json(clayx(["workflows", "test-data", "seed", wf], verify)).data.map((r: { id: string }) => r.id);
  const run = () => clayx(["workflows", "test-data", "run", wf, "--rows", rows[0]!], verify);
  return { play, wf, floor: est.data + est.action, run };
}

test("without a stated maximum, a fan-out graph's test run is refused and the refusal names --max-fanout", async () => {
  const d = await fanOutPlay();
  const r = d.run();
  expect(r.exitCode).toBe(EXIT_BUDGET);
  expect(errorOf(r).code).toBe("budget_unverifiable");
  expect(errorOf(r).message).toContain("per-item floor");
  expect(errorOf(r).details?.hint).toContain("--max-fanout");
});

test("with --max-fanout N signed into Gate A, each run is priced at floor × N against the hard ceiling", async () => {
  const d = await fanOutPlay(3);
  expect(loadApproval(t.f, d.play, "A")?.maxFanout).toBe(3);
  t.f.config.maxCreditsPerPlay = d.floor * 3 - 1;
  const refused = d.run();
  expect(refused.exitCode).toBe(EXIT_BUDGET);
  expect(errorOf(refused).code).toBe("budget_would_exceed");
  expect(errorOf(refused).message).toContain("the fan-out floor × the 3 a person approved at Gate A");
  expect(errorOf(refused).message).toContain(`${d.floor * 3} in all`);
  t.f.config.maxCreditsPerPlay = d.floor * 3;
  expect(d.run().exitCode).toBe(0);
});

test("the maximum is the person's, bound to the approval's signature, and applies only to a workflow Gate A approval", async () => {
  const d = await fanOutPlay(4);
  const p = approvalPath(t.f, d.play, "A");
  const signed = JSON.parse(readFileSync(p, "utf8"));
  expect(signed.maxFanout).toBe(4);
  writeFileSync(p, JSON.stringify({ ...signed, maxFanout: 4000 }));
  expect(loadApproval(t.f, d.play, "A")).toBeNull();

  const fresh = await fanOutPlay();
  for (const bad of [0, -2, 1.5]) expect(() => decideGate(t.f, fresh.play, { gate: "A", decision: "approved", maxFanout: bad })).toThrow("--max-fanout needs a whole number");
  expect(() => decideGate(t.f, fresh.play, { gate: "A", decision: "rejected", comment: "no", maxFanout: 3 })).toThrow("only to approving a workflow at Gate A");
  const stage = process.env.GW_STAGE;
  process.env.GW_STAGE = "verify";
  try {
    expect(() => decideGate(t.f, fresh.play, { gate: "A", decision: "approved", maxFanout: 3 })).toThrow("requires a person at the terminal");
  } finally {
    if (stage === undefined) delete process.env.GW_STAGE;
    else process.env.GW_STAGE = stage;
  }
  expect(loadApproval(t.f, fresh.play, "A")).toBeNull();
});

test("Gate A shows the floor and, once stated, floor × the maximum next to the ceiling", async () => {
  const d = await fanOutPlay();
  const before = showJson(t.f, loadPlay(t.f, d.play));
  expect(before.credits).toMatchObject({ planned: 320, atLeast: true, maxFanout: null, worstCase: null });
  expect(before.gate?.summary.join("\n")).toContain("at least ~320/run planned");
  expect(before.gate?.summary.join("\n")).toContain("--max-fanout <N>");
  decideGate(t.f, d.play, { gate: "A", decision: "approved", maxFanout: 4 });
  const credits = showJson(t.f, loadPlay(t.f, d.play)).credits;
  expect(credits).toMatchObject({ planned: 320, atLeast: true, maxFanout: 4, worstCase: 1280 });
  const shown = Bun.spawnSync(["bun", MAIN, "show", refString(d.play)], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" } }).stdout.toString();
  expect(shown).toContain("at least ~320/run planned");
});

test("gw approve --max-fanout records the number and refuses a non-number", async () => {
  const d = await fanOutPlay();
  const gw = (...args: string[]) => Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1", GW_RUNNER: "scripted", GW_CLAY: "twin" } });
  const bad = gw("approve", refString(d.play), "--gate", "A", "--max-fanout", "lots", "--no-run");
  expect(bad.exitCode).not.toBe(0);
  expect(loadApproval(t.f, d.play, "A")).toBeNull();
  const ok = gw("approve", refString(d.play), "--gate", "A", "--max-fanout", "5", "--no-run");
  expect(ok.stderr.toString()).toBe("");
  expect(loadApproval(t.f, d.play, "A")?.maxFanout).toBe(5);
});
