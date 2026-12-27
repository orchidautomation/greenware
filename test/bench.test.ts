/**
 * `gw bench`: replays recorded plays on the twin under several model/effort configurations and scores them from what the
 * engine records. The numbers asserted for the bundled suites come from the scripted fixtures themselves
 * (fixtures/scripted/lookalikes), not from the bench's own arithmetic. Core functions run in-process; the CLI is spawned only for
 * exit codes and help.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { COST_GUARD_RUNS, listSuites, loadSuite, runBench } from "../src/core/bench.ts";
import { advance } from "../src/core/engine.ts";
import { FactoryError, loadFactory } from "../src/core/factory.ts";
import { createPlay, listPlays } from "../src/core/play.ts";
import { type BenchResults } from "../src/core/schemas.ts";
import { SCRIPTED_DIR, ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// Each trial replays a whole play through scripted agents that spawn `gw clay`; bun's 5 s default is too tight.
setDefaultTimeout(60_000);

const SUITES = join(import.meta.dir, "..", "fixtures", "bench", "suites");
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");

let t: TempFactory;
let scratch = "";
const saved: Record<string, string | undefined> = {};
const ENV = ["TMPDIR", "GW_RUNNER", "GW_CLAY", "GW_SCENARIO", "GW_CLAUDE_BIN", "GW_HOME", "CLAUDE_CONFIG_DIR"];

beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k];
  // A test-owned TMPDIR: whatever a bench creates in the OS temp folder lands here, and can be counted.
  scratch = mkdtempSync(join(tmpdir(), "gw-bench-test-"));
  process.env.TMPDIR = scratch;
  delete process.env.GW_RUNNER;
  delete process.env.GW_CLAY;
  delete process.env.GW_SCENARIO;
  delete process.env.GW_HOME;
  t = tempFactory();
});

afterEach(() => {
  t.cleanup();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(scratch, { recursive: true, force: true });
});

/** Put a bundled fixture suite into the factory, as a person would write it. */
function install(name: string): string {
  const dest = join(t.f.root, "benchmarks", name);
  cpSync(join(SUITES, name), dest, { recursive: true });
  return dest;
}

/** Write a suite of our own: `suite` is the YAML text, `recordings` maps a folder (inside the suite) to its files. */
function writeSuite(name: string, suite: string, recordings: Record<string, Record<string, string>> = {}): void {
  const dir = join(t.f.root, "benchmarks", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "suite.yaml"), suite);
  for (const [folder, files] of Object.entries(recordings)) {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(dir, folder, file, ".."), { recursive: true });
      writeFileSync(join(dir, folder, file), text);
    }
  }
}

const RECORDING = (extra = "scenario: lookalikes") => `schema: greenware.bench-recording/v1
idea: lookalikes off last 45 days of closed-won, routed to AEs
client: { id: acme, name: Acme, domain: acme.com }
${extra}
`;

const SUITE = (over: { start?: string; end?: string; plays?: string; configurations?: string; runner?: string } = {}) => `schema: greenware.bench/v1
start: ${over.start ?? "spec"}
end: ${over.end ?? "verify"}
runner: ${over.runner ?? "scripted"}
plays:
${over.plays ?? "  - { name: lookalikes, recording: builtin:lookalikes }"}
configurations:
${over.configurations ?? "  default: {}\n  plan-mid:\n    models: { plan: sonnet }\n    agents: { effort: { plan: high } }"}
`;

/** Every file under a folder with its sha256, in a stable order: what "untouched" means. */
function fingerprint(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${p.slice(dir.length)} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`);
    }
  };
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) walk(dir);
  else if (existsSync(dir)) out.push(`${dir} ${createHash("sha256").update(readFileSync(dir)).digest("hex")}`);
  return out.join("\n");
}

/** The only fields two scripted runs may disagree on: the clock. */
function masked(results: BenchResults): unknown {
  return JSON.parse(JSON.stringify(results), (key, value) => (key === "startedAt" || key === "finishedAt" || key === "wallMs" ? undefined : value));
}

const benchTempFolders = () => readdirSync(scratch).filter((n) => n.startsWith("gw-bench-") && !n.startsWith("gw-bench-test-"));

test("bench run writes one row per configuration and measured stage, scored from the engine's own records", async () => {
  install("lookalikes-bench");
  const { results, file } = await runBench(t.f, "lookalikes-bench");

  expect(file).toContain(join("benchmarks", "lookalikes-bench", "results"));
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(results);
  expect(results.configurations.map((c) => c.name)).toEqual(["default", "plan-mid"]);
  for (const c of results.configurations) {
    expect(c).toMatchObject({ trials: 1, completed: 1, failed: 0, setupFailed: 0 });
    expect(c.stages.map((s) => s.stage)).toEqual(["spec", "plan", "build", "verify"]);
    for (const row of c.stages) {
      expect(row).toMatchObject({ trials: 1, reached: 1, firstAttemptPass: 1, firstAttemptPassRate: 1, meanAttempts: 1, ended: { manual: 0, blocked: 0, error: 0 }, costUsd: null });
      expect(row.wallMs).toBeGreaterThanOrEqual(0);
    }
    const byStage = Object.fromEntries(c.stages.map((s) => [s.stage, s]));
    // fixtures/scripted/lookalikes/plan/plan.md: `Estimate: 40 credits/run; 1300 credits/month`
    expect(byStage.plan!.credits).toEqual({ meanPerRun: 40, meanPerMonth: 1300 });
    expect(byStage.build!.buildLoops).toEqual({ total: 0, mean: 0 });
    expect(byStage.build!.credits!.meanPerRun).not.toBeNull();
    // fixtures/scripted/lookalikes/verify/script.ts: A1, A3, A4 pass; A2 is unverified without gold holdouts.
    expect(byStage.verify!.verdicts).toEqual({ passed: 3, stepTested: 0, failed: 0, unverified: 1 });
    expect(byStage.spec!.buildLoops).toBeNull();
    expect(byStage.spec!.verdicts).toBeNull();
  }
  // The configurations differ where the suite says they do: the file records what each one resolved.
  const plan = (name: string) => results.configurations.find((c) => c.name === name)!.stages.find((s) => s.stage === "plan")!;
  expect([plan("default").model, plan("default").effort]).toEqual(["opus", "medium"]);
  expect([plan("plan-mid").model, plan("plan-mid").effort]).toEqual(["sonnet", "high"]);
  expect(results.configurations[0]!.stages.find((s) => s.stage === "spec")!.model).toBe("opus");
  // Trials run in throwaway factories that are gone afterwards, and the results name no temp path.
  expect(benchTempFolders()).toEqual([]);
  expect(JSON.stringify(results)).not.toContain(scratch);
});

test("two scripted bench runs give identical numbers, whatever the environment says", async () => {
  install("lookalikes-bench");
  const first = await runBench(t.f, "lookalikes-bench");
  // A dirty environment must not leak into the replay: GW_SCENARIO names a scenario the bench never reads.
  process.env.GW_SCENARIO = "blocked-build";
  const second = await runBench(t.f, "lookalikes-bench");
  expect(second.file).not.toBe(first.file);
  expect(masked(second.results)).toEqual(masked(first.results));
  // The masking is not a blanket compare: a changed number is a difference.
  const changed = structuredClone(second.results);
  changed.configurations[0]!.stages[0]!.meanAttempts = 2;
  expect(masked(changed)).not.toEqual(masked(first.results));
  // The two runs wrote two files; the factory's environment was put back.
  expect(readdirSync(join(t.f.root, "benchmarks", "lookalikes-bench", "results"))).toHaveLength(2);
  expect(process.env.GW_SCENARIO).toBe("blocked-build");
});

test("a workflow with gold data doesn't stop at Gate B for want of a reason (ORCHID-782)", async () => {
  // Gold data that matches no test row: the holdout stays unverified, and Gate B asks why to publish. (A function's
  // measured stages end at Verify, so no suite takes one through its Gate B.)
  writeSuite("flow", SUITE({ start: "verify", end: "document", plays: "  - { name: flow, recording: recordings/r }", configurations: "  default: {}" }), {
    "recordings/r": { "recording.yaml": RECORDING(), "gold/closed_won.csv": "domain,close_date\nnomatch.example,2026-11-01\n" },
  });
  const { results } = await runBench(t.f, "flow");
  expect(results.configurations[0]!).toMatchObject({ trials: 1, completed: 1, failed: 0, setupFailed: 0 });
}, 60_000);

test("bench refuses a live factory before creating anything", async () => {
  install("lookalikes-bench");
  const live = { ...t.f, config: { ...t.f.config, clay: "live" as const } };
  const refusal = runBench(live, "lookalikes-bench");
  await expect(refusal).rejects.toBeInstanceOf(FactoryError);
  await expect(refusal).rejects.toThrow(/GW_CLAY=twin gw bench run lookalikes-bench/);
  // The environment says live although factory.yaml says twin.
  process.env.GW_CLAY = "live";
  const fromEnv = loadFactory(t.f.root);
  expect(fromEnv.config.clay).toBe("live");
  await expect(runBench(fromEnv, "lookalikes-bench")).rejects.toThrow(/never touches a live Clay workspace/);
  expect(existsSync(join(t.f.root, "benchmarks", "lookalikes-bench", "results"))).toBe(false);
  expect(benchTempFolders()).toEqual([]);
});

test("bench never changes the factory's own plays, clients or factory.yaml", async () => {
  install("lookalikes-bench");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "mine" });
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes"), maxSteps: 2 });
  const watched = ["plays", "clients", "factory.yaml", ".greenware"].map((p) => join(t.f.root, p));
  const before = watched.map(fingerprint);
  const plays = listPlays(t.f).map((p) => ({ ...p }));
  await runBench(t.f, "lookalikes-bench");
  expect(watched.map(fingerprint)).toEqual(before);
  expect(listPlays(t.f)).toEqual(plays);
  // Its own results are the only new files.
  expect(readdirSync(join(t.f.root, "benchmarks", "lookalikes-bench")).sort()).toEqual(["results", "suite.yaml"]);
});

test("the bench refuses the herdr runner, and a GW_RUNNER of headless or scripted wins over the suite", async () => {
  install("lookalikes-bench");
  process.env.GW_RUNNER = "herdr";
  await expect(runBench(t.f, "lookalikes-bench")).rejects.toThrow(/headless or scripted runner, not "herdr"/);
  expect(benchTempFolders()).toEqual([]);
  process.env.GW_RUNNER = "scripted";
  const { results } = await runBench(t.f, "lookalikes-bench");
  expect(results.runner).toBe("scripted");
});

const BAD_SUITES: Array<[string, () => void, RegExp]> = [
  ["an unknown bundled recording", () => writeSuite("bad", SUITE({ plays: "  - { name: lookalikes, recording: builtin:nope }" })), /plays\[0\] \(lookalikes\): recording "builtin:nope" isn't bundled/],
  ["a misspelled start stage", () => writeSuite("bad", SUITE({ start: "plna" })), /start: Invalid option/],
  ["an end before its start", () => writeSuite("bad", SUITE({ start: "build", end: "plan" })), /end: "plan" comes before start "build" in plays\[0\] \(lookalikes\)/],
  ["an unknown models key", () => writeSuite("bad", SUITE({ configurations: "  default: {}\n  plan-mid:\n    models: { plann: sonnet }" })), /configurations\.plan-mid\.models\.plann: unknown key "plann"/],
  ["an unknown effort level", () => writeSuite("bad", SUITE({ configurations: "  default:\n    agents: { effort: { plan: extreme } }" })), /configurations\.default\.agents\.effort\.plan: Invalid option/],
  ["an unknown effort key", () => writeSuite("bad", SUITE({ configurations: "  default:\n    agents: { effort: { verfy: high } }" })), /configurations\.default\.agents\.effort\.verfy: unknown key "verfy"/],
  ["an unknown key in a configuration", () => writeSuite("bad", SUITE({ configurations: "  default:\n    model: { plan: sonnet }" })), /configurations\.default: unknown key "model"/],
  ["a duplicate play name", () => writeSuite("bad", SUITE({ plays: "  - { name: a, recording: builtin:lookalikes }\n  - { name: a, recording: builtin:lookalikes }" })), /plays\.1\.name: duplicate play name "a"/],
  ["a recording outside the suite's folder", () => writeSuite("bad", SUITE({ plays: "  - { name: a, recording: ../../elsewhere }" })), /plays\[0\] \(a\): recording "\.\.\/\.\.\/elsewhere" is outside the suite's folder/],
  ["a recording with no recording.yaml", () => writeSuite("bad", SUITE({ plays: "  - { name: a, recording: recordings/none }" })), /plays\[0\] \(a\): recording "recordings\/none" has no recording\.yaml/],
  ["a recording that can't replay a stage before start", () => writeSuite("bad", SUITE({ start: "plan", end: "plan", plays: "  - { name: a, recording: recordings/a }" }), { "recordings/a": { "recording.yaml": RECORDING("twin: seeded") } }), /plays\[0\] \(a\): the recording has no "decompose" folder.*comes before start "plan"/],
  ["a bundled scenario that doesn't exist", () => writeSuite("bad", SUITE({ plays: "  - { name: a, recording: recordings/a }" }), { "recordings/a": { "recording.yaml": RECORDING("scenario: nope") } }), /plays\[0\] \(a\): recording scenario "nope"/],
  ["a start the recording's own pipeline lacks (a segment has no build)", () => writeSuite("bad", SUITE({ start: "build", end: "verify", plays: "  - { name: seg, recording: recordings/seg }" }), { "recordings/seg": { "recording.yaml": RECORDING("deliverable: segment\nscenario: segment") } }), /start: "build" isn't a stage of plays\[0\] \(seg\)'s segment pipeline \(its agent stages: decompose, spec\)/],
  ["an unknown key in suite.yaml", () => writeSuite("bad", `${SUITE()}trails: 3\n`), /unknown key "trails"/],
];

for (const [what, make, message] of BAD_SUITES) {
  test(`a bad suite (${what}) fails validation naming the entry, before any agent starts`, async () => {
    make();
    const run = runBench(t.f, "bad");
    await expect(run).rejects.toBeInstanceOf(FactoryError);
    await expect(run).rejects.toThrow(message);
    expect(benchTempFolders()).toEqual([]);
    expect(existsSync(join(t.f.root, "benchmarks", "bad", "results"))).toBe(false);
    expect(existsSync(join(t.f.root, "plays", "acme", "lookalikes"))).toBe(false);
  });
}

test("a suite that doesn't exist names the ones that do", () => {
  install("lookalikes-bench");
  expect(() => loadSuite(t.f, "nope")).toThrow(/No benchmark suite "nope".*This factory has: lookalikes-bench/);
  expect(() => loadSuite(t.f, "../etc")).toThrow(/isn't a suite name/);
});

test("a trial that ends manual or blocked is reported, counted as a failure, and the rest still run", async () => {
  install("failures-bench");
  const { results } = await runBench(t.f, "failures-bench");
  const [c] = results.configurations;
  expect(c).toMatchObject({ trials: 3, completed: 1, failed: 2, setupFailed: 0 });
  const trial = (play: string) => c!.results.find((r) => r.play === play)!;
  expect(trial("lookalikes")).toMatchObject({ result: "completed", message: null });
  // fixtures/scripted/lookalikes/spec with a contract with no assertions: validation fails on both attempts, then the play stops for a person.
  expect(trial("broken-spec")).toMatchObject({ result: "failed", finalStage: "spec", finalStatus: "manual" });
  expect(trial("broken-spec").message).toContain("failed validation");
  expect(trial("broken-spec").stages.map((s) => [s.stage, s.attempts, s.firstAttemptPass])).toEqual([["spec", 2, false]]);
  // build-prereqs.test.ts: Build stops on a connection only a person can make. Simulated Clay has no Attio.
  expect(trial("blocked-build")).toMatchObject({ result: "failed", finalStage: "build", finalStatus: "blocked" });
  expect(trial("blocked-build").message).toContain("crm.attio");
  const row = (stage: string) => c!.stages.find((s) => s.stage === stage)!;
  expect(row("spec")).toMatchObject({ reached: 3, firstAttemptPass: 2, ended: { manual: 1, blocked: 0, error: 0 }, attempts: 4 });
  expect(row("spec").meanAttempts).toBeCloseTo(1.333, 3);
  // The stop spends no attempt (ORCHID-739), so only the play that built reaches Build.
  expect(row("build")).toMatchObject({ reached: 1, ended: { manual: 0, blocked: 1, error: 0 } });
  expect(row("verify")).toMatchObject({ reached: 1, ended: { manual: 0, blocked: 0, error: 0 }, verdicts: { passed: 3, failed: 0, unverified: 1 } });
});

test("a recording that doesn't replay up to start is a setup failure, and the other trials still run", async () => {
  const garbagePlan = { "recording.yaml": RECORDING(), "plan/plan.md": "# Plan\n\nNot a plan.\n" };
  writeSuite("setup-bench", SUITE({ start: "build", end: "verify", plays: "  - { name: lookalikes, recording: builtin:lookalikes }\n  - { name: bad-plan, recording: recordings/bad-plan }", configurations: "  default: {}" }), { "recordings/bad-plan": garbagePlan });
  const { results } = await runBench(t.f, "setup-bench");
  const [c] = results.configurations;
  expect(c).toMatchObject({ trials: 2, completed: 1, failed: 0, setupFailed: 1 });
  const bad = c!.results.find((r) => r.play === "bad-plan")!;
  expect(bad).toMatchObject({ result: "setup_failed", finalStage: "plan", stages: [] });
  expect(bad.message).toContain("the recording didn't replay up to build");
  expect(c!.stages.map((s) => [s.stage, s.reached])).toEqual([["build", 1], ["verify", 1]]);
});

test("bench list shows each suite's range and latest results, and an invalid suite's problem", async () => {
  install("lookalikes-bench");
  writeSuite("broken", "schema: greenware.bench/v1\nstart: plna\n");
  const before = listSuites(t.f);
  expect(before.map((s) => s.name)).toEqual(["broken", "lookalikes-bench"]);
  expect(before[0]!.problem).toContain("start");
  expect(before[1]!.suite!.plays.map((p) => p.name)).toEqual(["lookalikes"]);
  expect(before[1]!.lastResult).toBeUndefined();
  const { file } = await runBench(t.f, "lookalikes-bench");
  expect(listSuites(t.f)[1]!.lastResult).toBe(file.split("/").at(-1));
});

/** A stand-in for `claude -p` that writes Decompose's recorded artifacts and reports a cost, or fails when asked to. */
function fakeClaude(opts: { fail?: boolean } = {}): string {
  const bin = join(scratch, "fake-claude");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
# The engine asks the binary for its version first; that is not an agent run.
[ "$1" = "--version" ] && { echo "2.1.400 (Claude Code)"; exit 0; }
echo ran >> "${scratch}/claude-ran.txt"
cat > /dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-1"}'
${opts.fail ? "" : `cp "${join(SCRIPTED_DIR, "lookalikes", "decompose")}"/* .`}
${opts.fail ? `echo '{"type":"result","subtype":"error_max_turns","is_error":true,"result":"out of turns","session_id":"sess-1"}'` : `echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.25,"session_id":"sess-1"}'`}
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

const HEADLESS = (plays: number, configs: number, end = "plan") =>
  SUITE({
    start: "decompose",
    end,
    runner: "headless",
    plays: Array.from({ length: plays }, (_, i) => `  - { name: p${i}, recording: builtin:lookalikes }`).join("\n"),
    configurations: Array.from({ length: configs }, (_, i) => `  c${i}: {}`).join("\n"),
  });

test("a headless bench above the cost guard needs --yes, and starts no agent without it", async () => {
  process.env.GW_CLAUDE_BIN = fakeClaude({ fail: true });
  process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude");
  writeSuite("big", HEADLESS(2, 2)); // 2 plays × 2 configurations × 5 stages (decompose … plan) = 20
  const refusal = runBench(t.f, "big");
  await expect(refusal).rejects.toThrow(/about 20 stage agents on your Claude login.*above the 10.*--yes/s);
  expect(COST_GUARD_RUNS).toBe(10);
  expect(existsSync(join(scratch, "claude-ran.txt"))).toBe(false);
  expect(benchTempFolders()).toEqual([]);
  // At the threshold it asks for nothing (2 configurations × 5 stages = 10); with --yes the bigger one runs (here every agent stops at once).
  writeSuite("small", HEADLESS(1, 2));
  expect((await runBench(t.f, "small")).results.configurations).toHaveLength(2);
  let announced = 0;
  const { results } = await runBench(t.f, "big", { yes: true, onStart: (i) => (announced = i.agentRuns) });
  expect(announced).toBe(20);
  expect(results.configurations.map((c) => [c.completed, c.failed])).toEqual([[0, 2], [0, 2]]);
  expect(results.configurations[0]!.stages.find((s) => s.stage === "decompose")!.ended.manual + results.configurations[0]!.stages.find((s) => s.stage === "decompose")!.ended.blocked).toBe(2);
});

test("headless trials report the cost Claude Code gave, summed over every agent run", async () => {
  process.env.GW_CLAUDE_BIN = fakeClaude();
  process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude");
  writeSuite("cost", SUITE({ start: "decompose", end: "decompose", runner: "headless", configurations: "  default: {}" }));
  const { results } = await runBench(t.f, "cost");
  const [c] = results.configurations;
  expect(c).toMatchObject({ completed: 1, failed: 0 });
  expect(c!.stages).toHaveLength(1);
  expect(c!.stages[0]).toMatchObject({ stage: "decompose", reached: 1, attempts: 1, firstAttemptPass: 1, costUsd: 0.25 });
});

test("gw bench from the command line: help, exit codes and --json", () => {
  const root = t.f.root;
  install("lookalikes-bench");
  install("failures-bench");
  writeSuite("setup-bench", SUITE({ start: "build", end: "verify", plays: "  - { name: bad-plan, recording: recordings/bad-plan }", configurations: "  default: {}" }), { "recordings/bad-plan": { "recording.yaml": RECORDING(), "plan/plan.md": "# Plan\n" } });
  const gw = (env: Record<string, string>, ...args: string[]) => {
    const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", ...env } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const ok = gw({}, "bench", "run", "lookalikes-bench", "--json");
  expect(ok.code).toBe(0);
  const parsed = JSON.parse(ok.out) as { file: string; results: BenchResults };
  expect(parsed.file).toMatch(/^benchmarks\/lookalikes-bench\/results\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ(-\d+)?\.json$/);
  expect(parsed.results.configurations).toHaveLength(2);
  // A failed trial is a result, not a failure of the command.
  expect(gw({}, "bench", "run", "failures-bench").code).toBe(0);
  // A recording that won't replay is a broken suite: the results are written, and the exit says so.
  const setup = gw({}, "bench", "run", "setup-bench");
  expect(setup.code).toBe(1);
  expect(setup.out).toContain("setup failed");
  expect(readdirSync(join(root, "benchmarks", "setup-bench", "results"))).toHaveLength(1);
  // Refusals and mistakes exit 1 (usage: 2) with one line and a docs link.
  const live = gw({ GW_CLAY: "live" }, "bench", "run", "lookalikes-bench");
  expect(live.code).toBe(1);
  expect(live.err).toContain("GW_CLAY=twin gw bench run lookalikes-bench");
  expect(gw({}, "bench", "run", "lookalikes-bench", "--trial", "2").code).toBe(2);
  expect(gw({}, "bench", "nope").err).toContain('Unknown bench subcommand "nope"');
  const list = gw({}, "bench", "list");
  expect(list.code).toBe(0);
  expect(list.out).toContain("lookalikes-bench");
  expect(list.out).toContain("setup-bench");
  const help = gw({}, "bench", "run", "--help");
  expect(help.out).toContain("gw bench run <suite> [--trials <n>] [--json] [--yes] [--keep]");
  // --trials replaces the suite's count; --keep leaves the throwaway factory for a look.
  const kept = JSON.parse(gw({}, "bench", "run", "lookalikes-bench", "--trials", "2", "--keep", "--json").out) as { results: BenchResults };
  expect(kept.results.trialsPerPlay).toBe(2);
  expect(kept.results.configurations[0]!.results.map((r) => r.trial)).toEqual([1, 2]);
  const keptAt = kept.results.configurations[0]!.results[0]!.keptAt!;
  expect(existsSync(join(keptAt, "plays", "acme", "lookalikes", "state.json"))).toBe(true);
  rmSync(keptAt, { recursive: true, force: true });
  rmSync(kept.results.configurations[0]!.results[1]!.keptAt!, { recursive: true, force: true });
  for (const c of kept.results.configurations.slice(1)) for (const r of c.results) rmSync(r.keptAt!, { recursive: true, force: true });
});
