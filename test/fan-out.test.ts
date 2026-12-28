import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { approvalPath, isGateApproved, loadApproval, reviewGate } from "../src/core/gates.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { createPlay, loadPlay, refString } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { showJson } from "../src/cli/views.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

/**
 * `--max-fanout` used to price a fan-out graph's test runs. Since ORCHID-740 nothing is priced ahead of a run: the flag
 * is still taken, changes nothing, and approvals that carry it still load. A fan-out draft's test runs without it are
 * in credit-ceiling.test.ts.
 */

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");

async function atGateA() {
  t = tempFactory({ gold: true });
  const play = createPlay(t.f, "acme", "Fan-out probe", { id: "fan" });
  await advance(t.f, play, { runner: scripted });
  acceptAllDefaults(t.f, play);
  await advance(t.f, play, { runner: scripted });
  return play;
}

test("--max-fanout is accepted at Gate A with any value, and nothing records it", async () => {
  const play = await atGateA();
  decideGate(t.f, play, { gate: "A", decision: "approved", maxFanout: 0 });
  expect(loadApproval(t.f, play, "A")).not.toHaveProperty("maxFanout");
  expect(isGateApproved(t.f, play, "A")).toBe(true);
});

test("an approval signed with a maximum before ORCHID-740 still loads and still approves its plan", async () => {
  const play = await atGateA();
  decideGate(t.f, play, { gate: "A", decision: "approved" });
  const { mac: _mac, ...approval } = loadApproval(t.f, play, "A") as unknown as Record<string, unknown>;
  writeSignedRecord(t.f, approvalPath(t.f, play, "A"), "approval", { ...approval, maxFanout: 150 });
  expect(loadApproval(t.f, play, "A")?.maxFanout).toBe(150);
  expect(isGateApproved(t.f, play, "A")).toBe(true);
});

test("gw approve --max-fanout still approves", async () => {
  const play = await atGateA();
  reviewGate(t.f, play, "A");
  const r = Bun.spawnSync(["bun", MAIN, "approve", refString(play), "--gate", "A", "--max-fanout", "5", "--no-run"], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1", GW_RUNNER: "scripted", GW_CLAY: "twin" } });
  expect([r.exitCode, isGateApproved(t.f, play, "A")]).toEqual([0, true]);
});

test("Gate A shows the metered limit and never asks for a maximum", async () => {
  const play = await atGateA();
  const { gate, credits, next } = showJson(t.f, loadPlay(t.f, play));
  const summary = gate!.summary.join("\n");
  expect(summary).toContain("Testing, once: up to 500 metered credits for all of this play's tests. Tests try one row first");
  expect(summary).toContain("the last run can go over, by more if rows run together");
  expect(gate!.creditWarning).toBeNull();
  expect(JSON.stringify({ gate, next })).not.toContain("max-fanout");
  expect(credits).toMatchObject({ planned: 40, measured: null });
  expect(credits).not.toHaveProperty("maxFanout");
});
