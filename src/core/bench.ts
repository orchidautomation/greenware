import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { HeadlessRunner } from "../runner/headless.ts";
import { SCRIPTED_DIR, ScriptedRunner } from "../runner/scripted.ts";
import type { Runner } from "../runner/types.ts";
import { agentSettings } from "./agents.ts";
import { creditEstimate, planEstimate } from "./credits.ts";
import { advance } from "./engine.ts";
import { pendingWait } from "./wait-out.ts";
import { addClient, type Factory, FactoryError, initFactory, loadFactory, PACKAGE_ROOT } from "./factory.ts";
import { decideGate, gateBCoverage, gateBStandards, needsReason, reviewGate } from "./gates.ts";
import { WITHOUT_RESULTS } from "./no-data.ts";
import { readyReason } from "./ready-reason.ts";
import { readYaml, writeAtomic, writeYaml } from "./fsutil.ts";
import { buildsFunction, pipelineFor } from "./pipeline.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents } from "./play.ts";
import { acceptAllDefaults, answerQuestion, openQuestions } from "./questions.ts";
import { pendingBuildTodos } from "./setup.ts";
import {
  AGENT_STAGES,
  BenchRecording,
  BenchResults,
  BenchStageRow,
  BenchSuite,
  type BenchTrial,
  type BenchConfiguration,
  FactoryConfig,
  type PlayState,
  STAGES,
  type StageId,
  Verification,
} from "./schemas.ts";

/**
 * `gw bench`: replay recorded plays on the Clay twin, once per model and effort configuration, and score each run from
 * what the engine already records (attempts, build loops, verification verdicts, credit estimates, agent cost).
 *
 * Every trial runs in a throwaway twin factory in the OS temp folder, with its own signing secret and its own twin
 * workspace. The user's factory is read (factory.yaml) and written only under benchmarks/<suite>/results/. The plays
 * before the measured range replay through the engine with the scripted runner over the recording; the measured
 * range runs with the suite's runner (headless, or scripted for a deterministic harness check).
 */

/** Recordings that ship with Greenware: `builtin:<name>` is fixtures/bench/recordings/<name>. */
export const BENCH_RECORDINGS_DIR = join(PACKAGE_ROOT, "fixtures", "bench", "recordings");
/** A headless bench that would start more stage agents than this needs `--yes`. */
export const COST_GUARD_RUNS = 10;
/** Engine steps one trial may take before the bench stops it and reports an error (a hang is a failure, never a retry). */
export const STEP_LIMIT = 100;

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const NO_SCENARIO = "<recording>";
/** Statuses where no driver moves the play on. */
const STOPPED: readonly PlayState["status"][] = ["done", "manual", "blocked", "stopped", "retired"];

export interface BenchPlayDef {
  name: string;
  /** The `recording:` entry as written. */
  recording: string;
  recordingDir: string;
  spec: BenchRecording;
  /** The stage ids of the recording's deliverable pipeline. */
  pipeline: StageId[];
  /** The agent stages from `start` to `end`. */
  measured: StageId[];
}

export interface LoadedSuite {
  name: string;
  dir: string;
  suite: BenchSuite;
  plays: BenchPlayDef[];
  configurations: Array<{ name: string; models: BenchConfiguration["models"]; effort: BenchConfiguration["agents"]["effort"] }>;
}

export interface BenchOptions {
  trials?: number;
  /** Confirm a headless bench above COST_GUARD_RUNS stage agents. */
  yes?: boolean;
  /** Leave each trial's factory on disk (its path goes into the results). */
  keep?: boolean;
  /** Called once the bench passed its checks and is about to start the first trial. */
  onStart?: (info: { suite: LoadedSuite; runner: "headless" | "scripted"; trials: number; agentRuns: number }) => void;
  onTrial?: (configuration: string, trial: BenchTrial) => void;
}

export function benchDir(f: Factory, suite: string): string {
  return join(f.root, "benchmarks", suite);
}

const isStage = (s: string): s is StageId => (STAGES as readonly string[]).includes(s);
const isAgentStage = (s: string) => (AGENT_STAGES as readonly string[]).includes(s);

/** Where a `recording:` entry points: `builtin:<name>`, or a folder inside the suite's own folder. */
function recordingFolder(suiteDir: string, entry: string, where: string): string {
  if (entry.startsWith("builtin:")) {
    const name = entry.slice("builtin:".length);
    const bundled = existsSync(BENCH_RECORDINGS_DIR) ? readdirSync(BENCH_RECORDINGS_DIR).sort() : [];
    if (!NAME.test(name) || !bundled.includes(name)) {
      throw new FactoryError(`${where}: recording "${entry}" isn't bundled with Greenware${bundled.length ? ` (bundled: ${bundled.map((b) => `builtin:${b}`).join(", ")})` : ""}.`);
    }
    return join(BENCH_RECORDINGS_DIR, name);
  }
  const dir = resolve(suiteDir, entry);
  const inside = (base: string, path: string) => {
    const rel = relative(base, path);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };
  if (!inside(suiteDir, dir)) throw new FactoryError(`${where}: recording "${entry}" is outside the suite's folder; keep recordings inside ${suiteDir}, or use builtin:<name>.`);
  if (!existsSync(join(dir, "recording.yaml"))) throw new FactoryError(`${where}: recording "${entry}" has no recording.yaml (looked in ${dir}).`);
  if (!inside(realpathSync(suiteDir), realpathSync(dir))) throw new FactoryError(`${where}: recording "${entry}" resolves outside the suite's folder through a link; keep recordings inside ${suiteDir}.`);
  return dir;
}

function scriptedFor(spec: BenchRecording, recordingDir: string): ScriptedRunner {
  // The scenario is always explicit: GW_SCENARIO in the caller's environment must not change what a recording replays.
  return new ScriptedRunner(spec.scenario ?? NO_SCENARIO, { overlay: recordingDir });
}

/**
 * Read and check a suite completely, before anything runs: the file, every recording, the stage range against each
 * play's pipeline, and that the recording can replay every stage before `start` (and the measured stages when the
 * runner is scripted). Throws a FactoryError naming the bad entry.
 */
export function loadSuite(f: Factory, name: string): LoadedSuite {
  if (!NAME.test(name)) throw new FactoryError(`"${name}" isn't a suite name: suite names are lowercase letters, digits and dashes, and name a folder under benchmarks/.`);
  const dir = benchDir(f, name);
  const file = join(dir, "suite.yaml");
  if (!existsSync(file)) {
    const known = listSuiteNames(f);
    throw new FactoryError(`No benchmark suite "${name}": ${file} doesn't exist.${known.length ? ` This factory has: ${known.join(", ")}.` : " Write benchmarks/<suite>/suite.yaml first (docs.greenware.sh/cookbook/model-and-effort-tuning)."}`);
  }
  const suite = readYaml(file, BenchSuite, "Fix it by hand; docs.greenware.sh/cookbook/model-and-effort-tuning shows the format.");
  const envRunner = benchRunner(suite);
  const plays = suite.plays.map((p, i): BenchPlayDef => {
    const where = `plays[${i}] (${p.name})`;
    const recordingDir = recordingFolder(dir, p.recording, where);
    let spec: BenchRecording;
    try {
      spec = readYaml(join(recordingDir, "recording.yaml"), BenchRecording, "Fix the recording's recording.yaml.");
    } catch (e) {
      throw new FactoryError(`${where}: ${(e as Error).message}`);
    }
    if (spec.scenario && !existsSync(join(SCRIPTED_DIR, spec.scenario))) {
      throw new FactoryError(`${where}: recording scenario "${spec.scenario}" isn't a bundled scripted scenario (fixtures/scripted/${spec.scenario}).`);
    }
    const pipeline = pipelineFor(spec.deliverable).map((s) => s.id);
    const agents = pipeline.filter(isAgentStage);
    for (const key of ["start", "end"] as const) {
      if (!pipeline.includes(suite[key])) throw new FactoryError(`${key}: "${suite[key]}" isn't a stage of ${where}'s ${spec.deliverable.replace(/_/g, " ")} pipeline (its agent stages: ${agents.join(", ")}).`);
    }
    const from = pipeline.indexOf(suite.start);
    const to = pipeline.indexOf(suite.end);
    if (to < from) throw new FactoryError(`end: "${suite.end}" comes before start "${suite.start}" in ${where}'s pipeline; the range runs from start to end.`);
    const replay = scriptedFor(spec, recordingDir);
    const measured = pipeline.slice(from, to + 1).filter(isAgentStage);
    const needed = [...pipeline.slice(0, from).filter(isAgentStage).map((s) => ({ stage: s, why: `it comes before start "${suite.start}", so the recording replays it` })), ...(envRunner === "scripted" ? measured.map((s) => ({ stage: s, why: "the scripted runner plays the measured stages from the recording" })) : [])];
    for (const { stage, why } of needed) {
      if (!replay.hasFixture(stage)) {
        throw new FactoryError(`${where}: the recording has no "${stage}" folder${spec.scenario ? ` and scenario "${spec.scenario}" has none either` : " (name a scenario in recording.yaml to fill the stages it lacks)"}, but ${why}.`);
      }
    }
    return { name: p.name, recording: p.recording, recordingDir, spec, pipeline, measured };
  });
  const configurations = Object.entries(suite.configurations).map(([cfg, c]) => ({ name: cfg, models: c.models, effort: c.agents.effort }));
  return { name, dir, suite, plays, configurations };
}

/** The runner that plays the measured stages: `GW_RUNNER`, else the suite's. Herdr is refused: a pane needs a person. */
function benchRunner(suite: BenchSuite): "headless" | "scripted" {
  const env = process.env.GW_RUNNER;
  const runner = env !== undefined && env !== "" ? env : suite.runner;
  if (runner !== "headless" && runner !== "scripted") {
    throw new FactoryError(`gw bench runs the measured stages with the headless or scripted runner, not "${runner}": a Herdr pane waits for a person, so a bench would never finish. Unset GW_RUNNER (or set it to headless or scripted).`);
  }
  return runner;
}

function listSuiteNames(f: Factory): string[] {
  const root = join(f.root, "benchmarks");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, "suite.yaml")))
    .map((d) => d.name)
    .sort();
}

/** The most recent results file of a suite (its name), if any. */
function lastResult(dir: string): string | undefined {
  const results = join(dir, "results");
  if (!existsSync(results)) return undefined;
  return readdirSync(results).filter((n) => n.endsWith(".json")).sort().at(-1);
}

/** `gw bench list`: every suite in the factory, valid or not (an invalid one carries its problem). */
export function listSuites(f: Factory): Array<{ name: string; suite?: LoadedSuite; problem?: string; lastResult?: string }> {
  return listSuiteNames(f).map((name) => {
    const last = lastResult(benchDir(f, name));
    try {
      return { name, suite: loadSuite(f, name), ...(last ? { lastResult: last } : {}) };
    } catch (e) {
      return { name, problem: (e as Error).message, ...(last ? { lastResult: last } : {}) };
    }
  });
}

/** How many stage agents a bench starts at the least (retries and build loops start more). */
export function benchAgentRuns(loaded: LoadedSuite, trials: number): number {
  return loaded.plays.reduce((n, p) => n + p.measured.length, 0) * loaded.configurations.length * trials;
}

/** The trial factory's config: the user's effective config, on the twin, with the configuration's settings layered on top. */
function trialConfig(base: FactoryConfig, runner: FactoryConfig["runner"], cfg: LoadedSuite["configurations"][number]): FactoryConfig {
  return FactoryConfig.parse({
    ...base,
    runner,
    clay: "twin",
    models: { ...base.models, ...cfg.models },
    agents: { ...base.agents, effort: { ...base.agents.effort, ...cfg.effort } },
  });
}

/** Run `fn` with these environment variables set (undefined deletes), restoring every one afterwards. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const stageIndex = (play: PlayState, stage: StageId) => pipelineFor(play.deliverable).findIndex((s) => s.id === stage);

/**
 * Move a play on, one engine step at a time, until `stop` says so: answer Clarify with its defaults and decide each
 * gate the way `gw demo` does (a person's decisions, made by the bench), then run the stage with `runner`. State
 * changes only through engine functions. Anything that throws, or a hang past STEP_LIMIT, comes back as `error`.
 */
async function drive(f: Factory, ref: PlayRef, runner: Runner, stop: (play: PlayState) => boolean, hasGold: boolean): Promise<{ play: PlayState; error?: string }> {
  for (let step = 0; step < STEP_LIMIT; step++) {
    const play = loadPlay(f, ref);
    if (stop(play) || STOPPED.includes(play.status)) return { play };
    try {
      if (play.status === "waiting_human" && play.stage === "clarify") for (const x of openQuestions(acceptAllDefaults(f, ref))) answerQuestion(f, ref, x.id, null); // also one a standing answer speaks of: nobody is there to ask
      else if (play.status === "gate") {
        const workflow = play.deliverable === "workflow";
        if (play.stage === "gate_a") {
          // A person-owned to-do Build needs is acknowledged, not done: Build then stops on it (blocked), which the bench reports.
          const ackTodos = workflow ? pendingBuildTodos(f, ref).map((x) => x.key) : [];
          decideGate(f, ref, { gate: "A", decision: "approved", by: "gw bench", expectedArtifactHash: reviewGate(f, ref, "A").hash, ...(workflow && !hasGold ? { waiveGold: WITHOUT_RESULTS } : {}), ...(ackTodos.length ? { ackTodos } : {}) });
        } else {
          // Whatever the play and its gold data, a check nothing or only a step test confirmed needs a reason here.
          const checked = workflow || buildsFunction(play.deliverable);
          decideGate(f, ref, { gate: "B", decision: "approved", by: "gw bench", expectedArtifactHash: reviewGate(f, ref, "B").hash, ...(checked && gateBCoverage(f, ref).requiresAcceptance ? { acceptUnverified: readyReason("--accept-unverified", needsReason(gateBCoverage(f, ref))["--accept-unverified"]) } : {}), ...(workflow && gateBStandards(f, ref).requiresAck ? { ackNoStandards: true } : {}) });
        }
      } else if (pendingWait(play)) return { play, error: play.statusMessage }; // a trial measures; it doesn't sit an outage out
      else if (play.status === "ready") await advance(f, ref, { runner, maxSteps: 1 });
      else return { play };
    } catch (e) {
      return { play: loadPlay(f, ref), error: (e as Error).message.split("\n")[0]! };
    }
  }
  return { play: loadPlay(f, ref), error: `step limit: the bench stopped this trial after ${STEP_LIMIT} engine steps` };
}

const nonEmptyDir = (dir: string) => existsSync(dir) && readdirSync(dir).length > 0;

/** Results never carry the trial's temp folder: it differs on every run. */
function scrub(text: string, roots: string[]): string {
  return roots.reduce((t, r) => t.replaceAll(r, "<trial>"), text);
}

async function runTrial(t: {
  loaded: LoadedSuite;
  play: BenchPlayDef;
  configuration: LoadedSuite["configurations"][number];
  trial: number;
  runner: "headless" | "scripted";
  base: FactoryConfig;
  keep: boolean;
}): Promise<BenchTrial> {
  const { play: def, runner, loaded } = t;
  const root = mkdtempSync(join(tmpdir(), "gw-bench-"));
  const roots = [...new Set([root, realpathSync(root)])];
  const head = { play: def.name, trial: t.trial };
  const fail = (result: BenchTrial["result"], finalStage: string, finalStatus: string, message: string): BenchTrial => ({ ...head, result, finalStage, finalStatus, message: scrub(message, roots), stages: [], ...(t.keep ? { keptAt: root } : {}) });
  try {
    return await withEnv({ GW_CLAY: "twin", GW_HOME: root, GW_TWIN_WORKSPACE: def.spec.twin, GW_SCENARIO: undefined }, async () => {
      const config = trialConfig(t.base, runner, t.configuration);
      initFactory(root, { runner, clay: "twin" });
      writeYaml(join(root, "factory.yaml"), config);
      const loadedTrial = loadFactory(root);
      if (loadedTrial.config.clay !== "twin") throw new FactoryError(`the trial factory loads as clay: ${loadedTrial.config.clay}; the bench only runs on the twin.`);
      const measuredF: Factory = { root, config };
      // The replayed stages run through the scripted runner, so the factory says so for them: the runner checks a
      // Claude Code install only for a headless factory.
      const replayF: Factory = { root, config: { ...config, runner: "scripted" } };
      const client = def.spec.client;
      addClient(measuredF, { id: client.id, ...(client.name ? { name: client.name } : {}), ...(client.domain ? { domain: client.domain } : {}), clayWorkspaceId: "ws_demo" });
      if (existsSync(join(def.recordingDir, "CLAUDE.md"))) cpSync(join(def.recordingDir, "CLAUDE.md"), join(root, "clients", client.id, "CLAUDE.md"));
      const hasGold = nonEmptyDir(join(def.recordingDir, "gold"));
      if (hasGold) cpSync(join(def.recordingDir, "gold"), join(root, "clients", client.id, "gold"), { recursive: true });

      const replay = scriptedFor(def.spec, def.recordingDir);
      const ref: PlayRef = { client: client.id, id: def.name };
      const { start, end } = loaded.suite;
      let play: PlayState;
      let error: string | undefined;
      // 1. The recorded prefix: every stage before `start`, through the engine.
      try {
        createPlay(replayF, client.id, def.spec.idea, { id: def.name });
        ({ play, error } = await drive(replayF, ref, replay, (p) => p.stage === start && p.status === "ready", hasGold));
      } catch (e) {
        return fail("setup_failed", "decompose", "ready", (e as Error).message.split("\n")[0]!);
      }
      const replayed = def.pipeline.indexOf(start) > 0;
      if (error || play.stage !== start || play.status !== "ready") {
        return fail("setup_failed", play.stage, play.status, `the recording didn't replay up to ${start}: ${error ?? play.statusMessage ?? `the play stopped at ${play.stage} (${play.status})`}`);
      }
      if (replayed && play.deliverable !== def.spec.deliverable) {
        return fail("setup_failed", play.stage, play.status, `recording.yaml says deliverable ${def.spec.deliverable}, but Decompose read the idea as ${play.deliverable}`);
      }

      // 2. The measured range, with the configuration's runner.
      const mark = { attempts: play.attempts.length, events: readEvents(measuredF, ref).length, buildLoops: play.buildLoops };
      const measuredRunner: Runner = runner === "scripted" ? replay : new HeadlessRunner();
      const endIndex = (p: PlayState) => stageIndex(p, end);
      ({ play, error } = await drive(measuredF, ref, measuredRunner, (p) => endIndex(p) < 0 || stageIndex(p, p.stage) > endIndex(p), hasGold));

      // 3. Score what the engine recorded.
      const ran = play.attempts.slice(mark.attempts).filter((a) => a.outcome !== undefined && a.outcome !== "interrupted");
      const results = readEvents(measuredF, ref).slice(mark.events).filter((e) => e.type === "agent.result");
      const stages = STAGES.filter((s): s is Extract<StageId, (typeof AGENT_STAGES)[number]> => isAgentStage(s) && ran.some((a) => a.stage === s)).map((stage) => {
        const mine = ran.filter((a) => a.stage === stage);
        const costs = results.filter((e) => e.stage === stage).map((e) => (e.data as { costUsd?: unknown }).costUsd).filter((c): c is number => typeof c === "number");
        const verification = stage === "verify" ? Verification.safeParse(readJsonOrNull(join(playDir(measuredF, ref), "verification.json"))) : undefined;
        const count = (status: "passed" | "step_tested" | "failed" | "unverified") => (verification?.success ? verification.data.verdicts.filter((v) => v.status === status).length : 0);
        const plan = stage === "plan" ? planEstimate(measuredF, ref) : null;
        const built = stage === "build" ? creditEstimate(measuredF, ref) : null;
        return {
          stage,
          attempts: mine.length,
          firstAttemptPass: mine[0]?.outcome === "success",
          outcomes: mine.map((a) => a.outcome!),
          costUsd: costs.length ? round(costs.reduce((a, b) => a + b, 0), 6) : null,
          wallMs: mine.reduce((ms, a) => ms + Math.max(0, Date.parse(a.endedAt ?? a.startedAt) - Date.parse(a.startedAt)), 0),
          buildLoops: stage === "build" ? play.buildLoops - mark.buildLoops : null,
          verdicts: verification?.success ? { passed: count("passed"), stepTested: count("step_tested"), failed: count("failed"), unverified: count("unverified") } : null,
          creditsPerRun: plan ? plan.perRun : built && built.source !== "plan" ? built.total : null,
          creditsPerMonth: plan ? plan.perMonth : null,
        };
      });
      const past = endIndex(play) >= 0 && stageIndex(play, play.stage) > endIndex(play);
      const completed = !error && (past || play.status === "done");
      return {
        ...head,
        result: completed ? "completed" : "failed",
        finalStage: play.stage,
        finalStatus: play.status,
        message: completed ? null : scrub(error ?? play.statusMessage ?? `the play stopped at ${play.stage} (${play.status})`, roots),
        stages,
        ...(t.keep ? { keptAt: root } : {}),
      } satisfies BenchTrial;
    });
  } catch (e) {
    return fail("setup_failed", "decompose", "ready", (e as Error).message.split("\n")[0]!);
  } finally {
    if (!t.keep) rmSync(root, { recursive: true, force: true });
  }
}

function readJsonOrNull(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

const round = (n: number, places = 3) => Math.round(n * 10 ** places) / 10 ** places;
const mean = (values: number[]) => (values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null);

/** One configuration's trials, summed into a row per stage the bench measured. */
function stageRows(settings: Factory, measured: StageId[], trials: BenchTrial[]): BenchStageRow[] {
  const seen = new Set<StageId>([...measured, ...trials.flatMap((t) => t.stages.map((s) => s.stage))]);
  return STAGES.filter((s): s is Extract<StageId, (typeof AGENT_STAGES)[number]> => isAgentStage(s) && seen.has(s)).map((stage) => {
    const mine = trials.map((t) => t.stages.find((s) => s.stage === stage)).filter((s): s is NonNullable<typeof s> => s !== undefined);
    const stopped = trials.filter((t) => t.result === "failed" && t.finalStage === stage);
    const settingsFor = agentSettings(settings, stage);
    const costs = mine.map((s) => s.costUsd).filter((c): c is number => c !== null);
    const verdicts = mine.map((s) => s.verdicts).filter((v): v is NonNullable<typeof v> => v !== null);
    const attempts = mine.reduce((n, s) => n + s.attempts, 0);
    const pass = mine.filter((s) => s.firstAttemptPass).length;
    const loops = mine.map((s) => s.buildLoops).filter((n): n is number => n !== null);
    return {
      stage,
      model: settingsFor.model.value,
      effort: settingsFor.effort.value,
      trials: trials.length,
      reached: mine.length,
      firstAttemptPass: pass,
      firstAttemptPassRate: mine.length ? round(pass / mine.length) : null,
      attempts,
      meanAttempts: mine.length ? round(attempts / mine.length) : null,
      ended: {
        manual: stopped.filter((t) => t.finalStatus === "manual").length,
        blocked: stopped.filter((t) => t.finalStatus === "blocked").length,
        error: stopped.filter((t) => t.finalStatus !== "manual" && t.finalStatus !== "blocked").length,
      },
      costUsd: costs.length ? round(costs.reduce((a, b) => a + b, 0), 6) : null,
      wallMs: mine.reduce((n, s) => n + s.wallMs, 0),
      buildLoops: stage === "build" ? { total: loops.reduce((a, b) => a + b, 0), mean: mean(loops) } : null,
      verdicts: stage === "verify" && verdicts.length ? { passed: sum(verdicts, "passed"), stepTested: sum(verdicts, "stepTested"), failed: sum(verdicts, "failed"), unverified: sum(verdicts, "unverified") } : null,
      credits:
        stage === "plan" || stage === "build"
          ? { meanPerRun: mean(mine.map((s) => s.creditsPerRun).filter((c): c is number => c !== null)), meanPerMonth: mean(mine.map((s) => s.creditsPerMonth).filter((c): c is number => c !== null)) }
          : null,
    };
  });
}

const sum = <K extends string>(list: Array<Record<K, number>>, key: K) => list.reduce((n, x) => n + x[key], 0);

/** `2026-12-11T18-50-30Z`: the UTC time as a file name (no colons). */
function stamp(date: Date): string {
  return date.toISOString().replace(/\.\d+Z$/, "Z").replaceAll(":", "-");
}

function resultsPath(dir: string, at: Date): string {
  const results = join(dir, "results");
  mkdirSync(results, { recursive: true });
  const base = stamp(at);
  for (let n = 0; ; n++) {
    const path = join(results, `${base}${n ? `-${n + 1}` : ""}.json`);
    if (!existsSync(path)) return path;
  }
}

/**
 * Run a suite: every play under every configuration, `trials` times each, one at a time. Checks first (a live
 * factory, the Herdr runner, the suite itself, the cost guard) and writes nothing until they pass. A trial that
 * stops at `manual` or `blocked` is a result, and the rest still run; the results file is written at the end.
 */
export async function runBench(f: Factory, suite: string, opts: BenchOptions = {}): Promise<{ results: BenchResults; file: string }> {
  if (f.config.clay === "live") {
    throw new FactoryError(
      `gw bench never touches a live Clay workspace, and this factory runs Clay live (clay: live in factory.yaml, or GW_CLAY=live). Every trial runs on the twin in a throwaway factory, so run it with the twin and leave factory.yaml as it is: GW_CLAY=twin gw bench run ${suite}`,
    );
  }
  const loaded = loadSuite(f, suite);
  const runner = benchRunner(loaded.suite);
  const trials = opts.trials ?? loaded.suite.trials;
  if (!Number.isInteger(trials) || trials < 1) throw new FactoryError(`--trials needs a whole number of at least 1; got ${trials}.`);
  const agentRuns = benchAgentRuns(loaded, trials);
  if (runner === "headless" && agentRuns > COST_GUARD_RUNS && !opts.yes) {
    throw new FactoryError(
      `This bench would start about ${agentRuns} stage agents on your Claude login (${loaded.plays.length} plays × ${loaded.configurations.length} configurations × ${trials} trials × the measured stages; retries and build loops start more), above the ${COST_GUARD_RUNS} that run without asking. Rerun with --yes to spend them, or lower --trials.`,
    );
  }
  opts.onStart?.({ suite: loaded, runner, trials, agentRuns });
  const startedAt = new Date();
  const configurations: BenchResults["configurations"] = [];
  const measured = [...new Set(loaded.plays.flatMap((p) => p.measured))];
  for (const configuration of loaded.configurations) {
    const results: BenchTrial[] = [];
    for (const play of loaded.plays) {
      for (let n = 1; n <= trials; n++) {
        const trial = await runTrial({ loaded, play, configuration, trial: n, runner, base: f.config, keep: opts.keep === true });
        results.push(trial);
        opts.onTrial?.(configuration.name, trial);
      }
    }
    const settings: Factory = { root: f.root, config: trialConfig(f.config, runner, configuration) };
    configurations.push({
      name: configuration.name,
      trials: results.length,
      completed: results.filter((r) => r.result === "completed").length,
      failed: results.filter((r) => r.result === "failed").length,
      setupFailed: results.filter((r) => r.result === "setup_failed").length,
      stages: stageRows(settings, measured, results),
      results,
    });
  }
  const finishedAt = new Date();
  const out = BenchResults.parse({
    schema: "greenware.bench-results/v1",
    suite,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    runner,
    start: loaded.suite.start,
    end: loaded.suite.end,
    trialsPerPlay: trials,
    plays: loaded.plays.map((p) => p.name),
    configurations,
  });
  const file = resultsPath(loaded.dir, startedAt);
  writeAtomic(file, `${JSON.stringify(out, null, 2)}\n`);
  return { results: out, file };
}
