import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { clayx, type ClayCallOptions } from "../src/clay/clayx.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { type RunHereOptions, runHere } from "../src/cli/drive.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { advance, recoverInterrupted, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { reopenGate } from "../src/core/gates.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { hostName } from "../src/core/lease.ts";
import { nextStep, waysNamed } from "../src/core/next.ts";
import type { Passing } from "../src/core/passing.ts";
import { createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import type { PlayWait } from "../src/core/schemas.ts";
import { BACKOFF_MS, type Clock, goesOnByItself, MAX_WAIT_MS, stillGoesOn, takeTurn, TURN_MS, unknownWrite } from "../src/core/wait-out.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { HeadlessRunner } from "../src/runner/headless.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideRead as decideGate, decideShown, factoryAtGateA, LEDGER_START, type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-761: what a play that goes on by itself may never do: pay twice, pass a limit set meanwhile, use up agent runs
// on an outage, or start long after anyone expects it.
setDefaultTimeout(90_000);

const SRC = join(import.meta.dir, "..", "src");
const MIN = 60_000;
const HOUR = 60 * MIN;
let t: TempFactory;
const pids: number[] = [];
const oldUrl = process.env.ANTHROPIC_BASE_URL;
afterEach(() => {
  if (oldUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
  else process.env.ANTHROPIC_BASE_URL = oldUrl;
  delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  t?.cleanup();
});

/** Jumps to the end of each wait. `during` runs while the play waits. */
function fakeClock(during?: (n: number) => void): Clock & { waits: number[] } {
  let now = Date.now();
  const waits: number[] = [];
  return {
    waits,
    now: () => now,
    async sleep(to) {
      waits.push(Math.round((to - now) / 1000) * 1000);
      now = Math.max(now, to);
      during?.(waits.length);
    },
  };
}
const quiet: RunHereOptions = { say: () => {} };
const SERVER: Passing = { kind: "server", source: "model" };
const dropped = { ok: false as const, error: "API Error: 529", passing: SERVER };
const newPlay = (id = "p1") => createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id });
const waiting = (over: Partial<PlayWait> = {}): PlayWait => ({ kind: "network", source: "clay", stage: "decompose", since: new Date().toISOString(), until: new Date(Date.now() - 1000).toISOString(), tries: 1, waitedMs: MIN, runs: 1, checks: 0, paid: 0, ...over });
const scripted = () => new ScriptedRunner("lookalikes");
const callOptions = (ref: PlayRef, stage: ClayCallOptions["stage"]): ClayCallOptions => ({ factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin", stage });

async function atBuild(): Promise<PlayRef> {
  t = await factoryAtGateA();
  const ref = { client: "acme", id: "p-01" };
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  return ref;
}
async function atGateB(): Promise<PlayRef> {
  const ref = await atBuild();
  expect((await advance(t.f, ref, { runner: scripted() })).stage).toBe("gate_b");
  decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
  return ref;
}

/** A play left `running` by a process that died `ago` ms ago. */
function dead(ref: PlayRef, ago = 1000, stage: PlayWait["stage"] = "decompose"): void {
  const at = new Date(Date.now() - ago).toISOString();
  const attempts = [{ stage, attempt: 1, startedAt: at, ledger: LEDGER_START, errors: [], runner: "scripted", runId: "r-old", owner: { pid: Bun.spawnSync(["true"]).pid, host: hostName() } }];
  // Not savePlay: it would say the play changed just now.
  writeSignedRecord(t.f, join(playDir(t.f, ref), "state.json"), "state.json", { ...loadPlay(t.f, ref), stage, status: "running", attempts, attemptSeq: 1, updatedAt: at });
}

describe("1. a paid call with no clear answer is never made again by gw", () => {
  test("a Verify test run Clay ran but never answered: one run, and a person is asked", async () => {
    const ref = await atBuild();
    let agents = 0;
    let wf = "";
    const runs = () => (clayx(["workflows", "runs", "list", wf], callOptions(ref, "verify")).json as { data: unknown[] }).data.length;
    let before = 0;
    const runner: Runner = {
      name: "headless",
      async runStage(ctx) {
        if (ctx.stage !== "verify") return scripted().runStage(ctx);
        agents++;
        wf = (JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")) as { workflowId: string }).workflowId;
        const added = clayx(["workflows", "test-data", "add", wf, "--rows", JSON.stringify([{ inputs: {} }])], callOptions(ref, "verify"));
        expect(added.exitCode).toBe(0);
        const row = JSON.stringify(added.json).match(/wfts_\w+/)![0];
        if (agents === 1) before = runs();
        injectFault(t.f.root, { command: "workflows test-data run", kind: "timeout", times: 99 });
        clayx(["workflows", "test-data", "run", wf, "--rows", row], callOptions(ref, "verify"));
        return dropped;
      },
    };
    const clock = fakeClock();
    const play = await runHere(t.f, ref, { ...quiet, runner, clock });
    expect(agents).toBe(1);
    expect(clock.waits).toEqual([]);
    expect(runs() - before).toBe(1);
    expect(play).toMatchObject({ stage: "verify", status: "blocked" });
    expect(play.statusMessage).toContain("`clay workflows test-data run` may or may not have reached Clay");
  });

  const SPENDS = [["workflows", "test-data", "run", "wf_1", "--rows", "r1"], ["workflows", "runs", "test", "wf_1"], ["workflows", "nodes", "test", "wf_1", "n1"], ["workflows", "actions", "test", "a1"], ["workflows", "runs", "create", "wf_1"], ["approvals", "approve", "aar_1"]];
  for (const args of SPENDS) {
    test(`${args.slice(0, 3).join(" ")}: an unclear ending, and a start with no answer, both count`, () => {
      t = tempFactory();
      const ref = newPlay();
      const path = ledgerPath(t.f, "acme");
      mkdirSync(dirname(path), { recursive: true });
      const unknown = (record: object) => {
        writeFileSync(path, `${JSON.stringify({ ts: new Date().toISOString(), play: "acme/p1", stage: "verify", mode: "twin", args, class: "spend", ...record })}\n`);
        return unknownWrite(t.f, loadPlay(t.f, ref), LEDGER_START) !== null;
      };
      expect(unknown({ exitCode: 81 })).toBe(true);
      expect(unknown({ exitCode: 5, code: "network_error" })).toBe(true);
      expect(unknown({ exitCode: 1, code: "server_error" })).toBe(true);
      expect(unknown({ phase: "started", callId: "c1", pid: 1, host: hostName(), start: "0", deadline: new Date(Date.now() - 1000).toISOString() })).toBe(true);
      expect(unknown({ exitCode: 1, code: "quota_exceeded" })).toBe(false); // refused by name: nothing ran
      expect(unknown({ exitCode: 0 })).toBe(false);
    });
  }

  test("a run that died during a test run isn't carried on", async () => {
    t = tempFactory();
    const ref = newPlay();
    dead(ref, 60_000);
    const path = ledgerPath(t.f, "acme");
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ phase: "started", callId: "call-7", ts: new Date().toISOString(), play: "acme/p1", stage: "verify", mode: "twin", args: SPENDS[0], class: "spend", pid: 1, host: hostName(), start: "0", deadline: new Date(Date.now() - 1000).toISOString() })}\n`);
    expect(recoverInterrupted(t.f, ref)).toMatchObject({ status: "blocked" });
    expect(loadPlay(t.f, ref).statusMessage).toContain("gw client resolve-call acme call-7");
  });
});

describe("2. what the person set during a wait holds for the next try", () => {
  const factoryYaml = () => join(t.f.root, "factory.yaml");

  test("a credit limit lowered during the wait refuses the next test run", async () => {
    const ref = await atBuild();
    const refusals: string[] = [];
    let agents = 0;
    const runner: Runner = {
      name: "headless",
      async runStage(ctx) {
        if (ctx.stage !== "verify") return scripted().runStage(ctx);
        if (++agents === 1) return dropped;
        const { workflowId } = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")) as { workflowId: string };
        const o = { ...callOptions(ref, "verify"), factory: ctx.factory };
        const added = clayx(["workflows", "test-data", "add", workflowId, "--rows", JSON.stringify([{ inputs: {} }])], o);
        const r = clayx(["workflows", "test-data", "run", workflowId, "--rows", JSON.stringify(added.json).match(/wfts_\w+/)![0]], o);
        refusals.push((JSON.parse(r.stderr) as { error: { code: string } }).error.code);
        return { ok: false, error: "stopped here" };
      },
    };
    const clock = fakeClock(() => {
      const plain = readFileSync(factoryYaml(), "utf8").replace(/^maxCreditsPerPlay:.*\n/m, "");
      writeFileSync(factoryYaml(), `${plain}\nmaxCreditsPerPlay: 0\n`);
    });
    await runHere(t.f, ref, { ...quiet, runner, clock });
    expect(clock.waits).toEqual([MIN]);
    expect(refusals).toEqual(["budget_exhausted"]);
  });

  for (const file of ["factory.yaml", "clients/acme/client.yaml"]) {
    test(`a broken ${file} stops the play and is named; no agent starts`, async () => {
      t = tempFactory();
      const ref = newPlay();
      let agents = 0;
      const runner: Runner = { name: "headless", runStage: async () => (agents++, dropped) };
      const play = await runHere(t.f, ref, { ...quiet, runner, clock: fakeClock(() => writeFileSync(join(t.f.root, file), "schema: [broken\n")) });
      expect(agents).toBe(1);
      expect(play).toMatchObject({ status: "blocked" });
      expect(play.statusMessage).toContain(file);
      expect(play.statusMessage).toContain("gw retry acme/p1");
      expect(nextStep(t.f, play)).toMatchObject({ action: "retry", needsHuman: true });
    });
  }

  test("the Herdr viewer reads them again too, and stops when it can't", async () => {
    t = tempFactory();
    const ref = newPlay();
    const seen: number[] = [];
    const watch = () => runWatch(t.f, ref, { drive: true, herdr: null, intervalMs: 5, maxTicks: 4, render: () => {}, advance: async (f) => (seen.push(f.config.maxCreditsPerPlay), savePlay(t.f, { ...loadPlay(t.f, ref), status: "stopped" })) });
    const plain = readFileSync(factoryYaml(), "utf8").replace(/^maxCreditsPerPlay:.*\n/m, "");
    savePlay(t.f, { ...loadPlay(t.f, ref), wait: waiting() });
    writeFileSync(factoryYaml(), `${plain}\nmaxCreditsPerPlay: 7\n`);
    await watch();
    expect(seen).toEqual([7]);
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "ready", wait: waiting() });
    writeFileSync(factoryYaml(), "schema: [broken\n");
    await watch();
    expect(seen).toEqual([7]);
    expect(loadPlay(t.f, ref)).toMatchObject({ status: "blocked" });
    expect(loadPlay(t.f, ref).statusMessage).toContain("factory.yaml");
  });
});

describe("3. an outage costs almost no agent runs", () => {
  /** A `claude` that always fails this way, and says it is signed in or not. */
  function claude(result: string, loggedIn = true): HeadlessRunner {
    const bin = join(t.f.root, "fake-claude");
    writeFileSync(bin, `#!/usr/bin/env bash
if [ "$1" = auth ]; then echo '${JSON.stringify(loggedIn ? { loggedIn: true, authMethod: "claude.ai" } : { loggedIn: false, authMethod: "none" })}'; exit 0; fi
cat > /dev/null
echo x >> "${t.f.root}/claude-runs"
echo '{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error",${result},"result":"API Error","session_id":"s"}'
exit 1
`);
    chmodSync(bin, 0o755);
    return new HeadlessRunner(bin);
  }
  const agentRuns = () => readFileSync(join(t.f.root, "claude-runs"), "utf8").trim().split("\n").length;
  const NETWORK = '"api_error_status":null,"api_error":"connection_failed"';

  test("while Claude can't be reached, one agent run; the rest are looks, for four hours", async () => {
    t = tempFactory();
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9"; // nothing listens there
    const clock = fakeClock();
    const play = await runHere(t.f, newPlay(), { ...quiet, runner: claude(NETWORK), clock });
    expect(agentRuns()).toBe(1);
    expect(clock.waits.slice(0, 6)).toEqual([MIN, ...BACKOFF_MS.slice(1)]);
    expect(clock.waits.reduce((a, b) => a + b, 0)).toBe(MAX_WAIT_MS);
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain("over 4 h of waiting");
  });

  test("Claude answers a connection but every run fails: four agent runs, then a person", async () => {
    t = tempFactory();
    const server = createServer((c) => c.destroy());
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const clock = fakeClock();
      const play = await runHere(t.f, newPlay(), { ...quiet, runner: claude(NETWORK), clock });
      expect(agentRuns()).toBe(4);
      expect(clock.waits).toEqual([MIN, 15 * MIN, 90 * MIN]);
      expect(play.statusMessage).toContain("ran 4 times without finishing");
    } finally {
      server.close();
    }
  });

  test("while nobody is signed in to Claude, no more agent runs start", async () => {
    t = tempFactory();
    const runner = claude('"api_error_status":401', false);
    const ref = newPlay();
    expect(await runHere(t.f, ref, { ...quiet, runner, clock: fakeClock() })).toMatchObject({ status: "blocked", wait: { kind: "login" } });
    const play = await runHere(t.f, ref, { ...quiet, runner, clock: fakeClock(), keep: true }); // the process gw leaves behind
    expect(play.wait).toBeUndefined(); // it gave up
    expect(agentRuns()).toBe(1);
    expect(play.status).toBe("blocked");
  });

  test("while Clay is down, gw asks Clay who it is instead of starting the agent", async () => {
    const ref = await atBuild();
    let agents = 0;
    const runner: Runner = {
      name: "scripted",
      async runStage(ctx) {
        if (ctx.stage !== "build" || ++agents > 1) return scripted().runStage(ctx);
        injectFault(t.f.root, { command: "whoami", kind: "error", exitCode: 5, code: "network_error", times: 3 });
        injectFault(t.f.root, { command: "workflows list", kind: "error", exitCode: 5, code: "network_error", times: 1 });
        clayx(["workflows", "list"], callOptions(ref, "build"));
        writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({ blocked: true, kind: "environment", blockedReason: "Clay did not answer" }));
        return { ok: true };
      },
    };
    const clock = fakeClock();
    const play = await runHere(t.f, ref, { ...quiet, runner, clock });
    expect(clock.waits).toEqual([1, 2, 5, 10].map((m) => m * MIN));
    expect(agents).toBe(2);
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
  });
});

describe("4. a publish Clay holds for approval", () => {
  test("gw ended before it approved it: the next driver stops for a person, and publishes nothing", async () => {
    const ref = await atGateB();
    const wf = (JSON.parse(readFileSync(join(playDir(t.f, ref), "build.json"), "utf8")) as { workflowId: string }).workflowId;
    savePlay(t.f, { ...loadPlay(t.f, ref), stage: "publish", status: "ready" });
    // What a kill between the two calls leaves: the play running with nobody behind it, and Clay's answer on record.
    const killed = join(t.f.root, "killed.ts");
    writeFileSync(killed, `import { setStatus, loadPlay } from "${SRC}/core/play.ts";
import { markLedger } from "${SRC}/core/ledger-mark.ts";
import { loadFactory, loadClient } from "${SRC}/core/factory.ts";
import { clayx } from "${SRC}/clay/clayx.ts";
import { acquireLease, newRunId } from "${SRC}/core/lease.ts";
const f = loadFactory(process.argv[2]);
const ref = { client: "acme", id: "p-01" };
acquireLease(f, ref, newRunId());
setStatus(f, { ...loadPlay(f, ref), began: { stage: "publish", ledger: markLedger(f, "acme") } }, "running", "Publishing the approved snapshot");
const r = clayx(["workflows", "publish", "${wf}", "--no-launch-sequences", "--name", "greenware p-01"], { factory: f, client: loadClient(f, "acme"), play: ref, mode: "twin", stage: "publish" });
if (!r.stderr.includes("approval")) console.log(r.exitCode, r.stderr);
process.kill(process.pid, "SIGKILL");
`);
    const r = Bun.spawnSync([process.execPath, killed, t.f.root], { env: { ...process.env, GW_HOME: t.f.root, GW_TWIN_PUBLISH_APPROVAL: "1" } });
    expect(r.stdout.toString()).toBe("");
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    const play = await advance(t.f, ref, { runner: scripted(), mayGoOn: stillGoesOn(t.f) });
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain("Clay holds the publish for approval");
    expect(play.statusMessage).toContain("gw retry acme/p-01");
    const sent = readFileSync(ledgerPath(t.f, "acme"), "utf8").split("\n").filter((l) => l.includes('"exitCode"') && (JSON.parse(l) as { args: string[] }).args.slice(0, 2).join(" ") === "workflows publish");
    expect(sent).toHaveLength(1);
    // Only a retry that says they looked in Clay goes on, so that is the step, and a bare one is no way on. The code is for the person to read.
    const next = nextStep(t.f, play);
    expect(next).toMatchObject({ action: "retry", command: 'gw retry acme/p-01 --looked "<the code in its message>"', needsHuman: true });
    expect(next.alternatives!.map((x) => x.command)).toEqual(["gw logs acme/p-01"]);
    const code = /--looked (\w+)/.exec(play.statusMessage!)![1]!;
    expect(waysNamed(play)).toEqual([`gw retry acme/p-01 --looked ${code}`]);
    expect(() => resetForRetry(t.f, ref)).toThrow(`--looked ${code}`);
    expect(() => reopenGate(t.f, ref, { gate: "B", comment: "Publish it under another name" })).toThrow(`Once you have looked in Clay, gw retry acme/p-01 --looked ${code} checks Clay`);
    expect(resetForRetry(t.f, ref, undefined, { looked: code }).status).toBe("ready");
  });
});

const env = () => ({ ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" });
const gw = (...args: string[]) => Bun.spawn([process.execPath, join(SRC, "cli", "main.ts"), ...args], { env: env(), stdout: "pipe", stderr: "pipe" });

test("5. two gw run at once leave one process behind for each waiting play", async () => {
  t = tempFactory();
  const ids = ["a", "b", "c", "d", "e", "f"];
  for (const id of ids) savePlay(t.f, { ...loadPlay(t.f, newPlay(id)), wait: waiting({ until: new Date(Date.now() + HOUR).toISOString() }) });
  const both = [gw("run"), gw("run")];
  expect(await Promise.all(both.map((p) => p.exited))).toEqual([0, 0]);
  const started = ids.map((id) => readFileSync(join(t.f.root, ".greenware", "logs", `acme--${id}.log`), "utf8").match(/detached by pid/g)!.length);
  for (const id of ids) pids.push(loadPlay(t.f, { client: "acme", id }).wait!.by!.pid);
  expect(started).toEqual(ids.map(() => 1));
  expect(new Set(pids).size).toBe(ids.length);
  // A third leaves them be.
  expect(await gw("run").exited).toBe(0);
  expect(readFileSync(join(t.f.root, ".greenware", "logs", "acme--a.log"), "utf8").match(/detached by pid/g)).toHaveLength(1);
});

describe("6. a run that died long ago", () => {
  test("isn't started by a bare gw run or the viewer, and is shown with the command to go on", async () => {
    t = tempFactory();
    const ref = newPlay();
    dead(ref, 25 * HOUR);
    const as = loadPlay(t.f, ref);
    expect(goesOnByItself(t.f, as)).toBe(false);
    const p = gw("run");
    expect(await p.exited).toBe(0);
    const out = await new Response(p.stdout).text();
    expect(out).toContain("more than 24 hours ago");
    expect(out).toContain("gw retry acme/p1");
    let advanced = 0;
    await runWatch(t.f, ref, { drive: true, herdr: null, intervalMs: 5, maxTicks: 5, render: () => {}, advance: async () => (advanced++, loadPlay(t.f, ref)) });
    expect(advanced).toBe(0);
    expect(loadPlay(t.f, ref)).toEqual(as);
    expect(nextStep(t.f, as)).toMatchObject({ action: "retry", command: "gw retry acme/p1", needsHuman: true });
    // The person's own command goes on with it.
    expect(resetForRetry(t.f, ref).status).toBe("ready");
  });

  test("one that died an hour ago still goes on by itself", () => {
    t = tempFactory();
    const ref = newPlay();
    dead(ref, HOUR);
    expect(goesOnByItself(t.f, loadPlay(t.f, ref))).toBe(true);
  });
});

test("7. plays that waited for the same usage limit start two minutes apart", async () => {
  t = tempFactory();
  const reset = new Date(Date.now() + 3 * HOUR).toISOString();
  const starts: number[] = [];
  let now = Date.now();
  // One clock for all of them, moved by whoever has the least left to wait, as real time would.
  const sleeping: { to: number; wake: () => void }[] = [];
  const plays = ["a", "b", "c"].map((id) => newPlay(id));
  const clock: Clock = {
    now: () => now,
    sleep: (to) => new Promise<void>((wake) => {
      sleeping.push({ to, wake });
      if (sleeping.length < plays.length - done) return;
      wakeNext();
    }),
  };
  let done = 0;
  const wakeNext = () => {
    const next = Math.min(...sleeping.map((s) => s.to));
    now = Math.max(now, next);
    for (const s of sleeping.splice(0).filter((x) => (x.to <= now ? true : (sleeping.push(x), false)))) s.wake();
  };
  const tried = new Set<string>();
  const runner = (id: string): Runner => ({
    name: "headless",
    async runStage(ctx) {
      if (!tried.has(id)) return tried.add(id), { ok: false, error: "limit", passing: { kind: "usage_limit", source: "model", resetsAt: reset } };
      if (ctx.stage === "decompose") starts.push(now);
      return scripted().runStage(ctx);
    },
  });
  const ends = await Promise.all(plays.map((ref) => runHere(t.f, ref, { ...quiet, clock, runner: runner(ref.id) }).finally(() => {
    done++;
    if (sleeping.length && sleeping.length >= plays.length - done) wakeNext();
  })));
  expect(ends.map((p) => p.status)).toEqual(["waiting_human", "waiting_human", "waiting_human"]);
  expect(starts).toHaveLength(3);
  expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(TURN_MS);
  expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(TURN_MS);
});

test("7. nor does the board, a bare gw run or a viewer start the next one before its turn", () => {
  t = tempFactory();
  const due = savePlay(t.f, { ...loadPlay(t.f, newPlay("a")), wait: waiting({ kind: "usage_limit", source: "model" }) });
  const now = Date.now();
  expect(goesOnByItself(t.f, due, now)).toBe(true);
  expect(takeTurn(t.f, now)).toBe(now);
  expect(goesOnByItself(t.f, due, now + 1000)).toBe(false);
  expect(stillGoesOn(t.f)(due)).toBe(false);
  expect(goesOnByItself(t.f, due, now + TURN_MS)).toBe(true);
});

describe("8. gw retry with a flag during a wait", () => {
  for (const [flags, opts] of [["--from decompose", { from: "decompose" }], ["--fresh-budget", { freshBudget: true }]] as const) {
    test(`${flags} says to stop the play first, and changes nothing`, () => {
      t = tempFactory();
      const ref = newPlay();
      const as = savePlay(t.f, { ...loadPlay(t.f, ref), buildLoops: 2, wait: waiting({ until: new Date(Date.now() + HOUR).toISOString() }) });
      const before = loadPlay(t.f, ref);
      expect(as.wait).toBeDefined();
      const retry = () => ("from" in opts ? resetForRetry(t.f, ref, opts.from) : resetForRetry(t.f, ref, undefined, opts));
      expect(retry).toThrow(`gw stop acme/p1 --comment "retrying it myself" && gw retry acme/p1 ${flags}`);
      expect(loadPlay(t.f, ref)).toEqual(before);
      // The command it names works.
      stopPlay(t.f, ref, { comment: "retrying it myself" });
      const back = retry();
      expect(back).toMatchObject({ status: "ready", stage: "decompose" });
      expect(back.wait).toBeUndefined();
      if (!("from" in opts)) expect(back.buildLoops).toBe(0);
    });
  }
});
