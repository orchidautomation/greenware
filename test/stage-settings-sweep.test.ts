/**
 * ORCHID-449: a stage's settings file can hold the user's API key, so it lives only while the stage's agent runs.
 * A run killed hard (SIGKILL, a power loss) can't clean up; its leftovers are swept before the next stage launches
 * and by `gw doctor --fix`, and never while a live run lease says someone is still using them.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stageSettingsCheck } from "../src/cli/doctor.ts";
import { advance } from "../src/core/engine.ts";
import { acquireLease } from "../src/core/lease.ts";
import { createPlay } from "../src/core/play.ts";
import { staleStageSettings, sweepStageSettings } from "../src/runner/headless.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { stageSettingsFiles } from "./run-helpers.ts";

setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let t: TempFactory;
afterEach(() => t?.cleanup());

/** What a killed run leaves: a settings file and a half-written copy, in the play's stage folder. */
function leave(root: string, play: string, stage = "decompose"): string[] {
  const dir = join(root, ".greenware", "stages", play);
  mkdirSync(dir, { recursive: true });
  const files = [join(dir, `${stage}-1.settings.json`), join(dir, `${stage}-2.settings.json.123.1700000000000.tmp`)];
  for (const f of files) writeFileSync(f, '{"env":{"ANTHROPIC_API_KEY":"sk-ant-leftover"}}\n', { mode: 0o600 });
  return files;
}

test("the sweep removes a stopped play's files and half-written copies, and keeps a play with a live run lease", () => {
  t = tempFactory();
  const dead = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "dead" });
  const live = createPlay(t.f, "acme", "route inbound demo requests", { id: "live" });
  const deadFiles = leave(t.f.root, `acme--${dead.id}`);
  const liveFiles = leave(t.f.root, `acme--${live.id}`, "research");
  const lease = acquireLease(t.f, live, "r-live");
  if ("busy" in lease) throw new Error("busy");
  try {
    expect(staleStageSettings(t.f).sort()).toEqual(deadFiles.sort()); // negative: the live play's files are not listed
    expect(sweepStageSettings(t.f)).toBe(2);
    expect(deadFiles.some(existsSync)).toBe(false);
    expect(liveFiles.every(existsSync)).toBe(true); // negative: a running stage keeps the file its agent reads
    expect(sweepStageSettings(t.f)).toBe(0);
  } finally {
    lease.release();
  }
  // Once the run has ended, the next sweep clears the rest.
  expect(sweepStageSettings(t.f)).toBe(2);
  expect(stageSettingsFiles(t.f.root)).toEqual([]);
});

test("the sweep leaves other files in the stage folders alone, and a factory with no stage folder has nothing to sweep", () => {
  t = tempFactory();
  expect(sweepStageSettings(t.f)).toBe(0);
  const [file] = leave(t.f.root, "acme--p1");
  const other = join(file!, "..", "notes.txt");
  writeFileSync(other, "keep");
  writeFileSync(join(t.f.root, ".greenware", "stages", "stray.settings.json"), "{}"); // not in a play's folder
  expect(sweepStageSettings(t.f)).toBe(2);
  expect(existsSync(other)).toBe(true);
  expect(existsSync(join(t.f.root, ".greenware", "stages", "stray.settings.json"))).toBe(true);
});

test("a stage launch sweeps what an earlier killed run left, but not a live play's files", async () => {
  t = tempFactory();
  const dead = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "dead" });
  const live = createPlay(t.f, "acme", "route inbound demo requests", { id: "live" });
  const deadFiles = leave(t.f.root, `acme--${dead.id}`);
  const liveFiles = leave(t.f.root, `acme--${live.id}`, "research");
  const lease = acquireLease(t.f, live, "r-live");
  if ("busy" in lease) throw new Error("busy");
  try {
    const next = createPlay(t.f, "acme", "score closed-won accounts", { id: "next" });
    await advance(t.f, next, { maxSteps: 1 }); // the scripted runner; the engine sweeps before any runner
    expect(deadFiles.some(existsSync)).toBe(false);
    expect(liveFiles.every(existsSync)).toBe(true);
  } finally {
    lease.release();
  }
});

test("gw doctor reports leftovers (and only then), and gw doctor --fix removes them", () => {
  t = tempFactory();
  expect(stageSettingsCheck(t.f)).toBeNull(); // nothing to report: no check at all
  const files = leave(t.f.root, "acme--gone");
  const check = stageSettingsCheck(t.f)!;
  expect(check).toMatchObject({ name: "factory stage settings", ok: false });
  expect(check.detail).toContain("2 leftover stage settings files");
  expect(check.detail).toContain("may hold your Claude Code key");
  expect(check.fix).toContain("gw doctor --fix");

  const env = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1", COLUMNS: "120", GW_CLAY_BIN: join(t.f.root, "no-clay") };
  const plain = Bun.spawnSync(["bun", MAIN, "doctor"], { env });
  expect(plain.stdout.toString()).toContain("factory stage settings");
  expect(files.every(existsSync)).toBe(true); // reporting removes nothing

  const fixed = Bun.spawnSync(["bun", MAIN, "doctor", "--fix"], { env });
  expect(fixed.stdout.toString()).toContain("✓ Removed 2 leftover stage settings files");
  expect(files.some(existsSync)).toBe(false);
  expect(Bun.spawnSync(["bun", MAIN, "doctor"], { env }).stdout.toString()).not.toContain("factory stage settings");
  rmSync(join(t.f.root, ".greenware", "stages"), { recursive: true, force: true });
});
