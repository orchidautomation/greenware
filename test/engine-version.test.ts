import { afterEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { engineSkew, setInstalledEngineVersionForTest } from "../src/core/engine-version.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, savePlay } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { VERSION } from "../src/version.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory | undefined;
const savedBin = process.env.GW_CLAY_BIN;
afterEach(() => {
  setInstalledEngineVersionForTest(undefined);
  if (savedBin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = savedBin;
  t?.cleanup();
  t = undefined;
});

const runner = new ScriptedRunner("lookalikes");

test("engineSkew reports only a different installed release", () => {
  setInstalledEngineVersionForTest(VERSION);
  expect(engineSkew()).toBeNull();
  setInstalledEngineVersionForTest("9.9.9");
  expect(engineSkew()).toEqual({ running: VERSION, installed: "9.9.9" });
  setInstalledEngineVersionForTest(null);
  expect(engineSkew()).toBeNull();
});

test("a process left behind by gw update stops before spending an attempt", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "plan", status: "ready" });
  setInstalledEngineVersionForTest("9.9.9");
  const play = await advance(t.f, ref, { runner });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("restart this pane");
  expect(play.statusMessage).toContain(VERSION);
  expect(play.statusMessage).toContain("9.9.9");
  expect(play.statusMessage).toContain("then gw retry");
  expect(loadPlay(t.f, ref).attempts).toHaveLength(0);
});

test("a stale process refuses a gate decision, naming the same decision as the recovery", () => {
  t = tempFactory();
  const f = t.f;
  const ref = createPlay(f, "acme", "lookalikes");
  savePlay(f, { ...loadPlay(f, ref), stage: "gate_a", status: "gate" });
  setInstalledEngineVersionForTest("9.9.9");
  // A gated play refuses gw retry, so the message names the decision the person was making, not a retry.
  expect(() => decideGate(f, ref, { gate: "A", decision: "approved", waiveGold: "Pilot has no holdout labels" })).toThrow(/restart this pane.*run the same gw approve/);
  expect(() => decideGate(f, ref, { gate: "A", decision: "rejected", comment: "Change the plan" })).toThrow(/restart this pane.*run the same gw reject/);
});

test("a live factory with the wrong Clay CLI version stops before the stage runs", async () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const bin = join(t.f.root, "clay-old");
  writeFileSync(bin, `#!/usr/bin/env bash\n[ "$1" = "--version" ] && { echo 1.24.0; exit 0; }\necho '{"workspace":{"id":"ws_demo"}}'\n`);
  chmodSync(bin, 0o755);
  process.env.GW_CLAY_BIN = bin;
  const ref = createPlay(t.f, "acme", "lookalikes");
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "plan", status: "ready" });
  const play = await advance(t.f, ref, { runner });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("1.24.0");
  expect(play.statusMessage).toContain("gw doctor --fix");
  expect(loadPlay(t.f, ref).attempts).toHaveLength(0);
});
