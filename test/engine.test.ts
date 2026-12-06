import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, inspectRun, PlayBusyError, recoverInterrupted, resetForRetry, RunSupersededError, stopPlay } from "../src/core/engine.ts";
import { acquireLease, bootId, breakLease, hostName, leasePath, pidAlive, procStartTime } from "../src/core/lease.ts";
import { decideGate, isGateApproved } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions } from "../src/core/questions.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { spawnDriver, until } from "./run-helpers.ts";

// Several tests here run real gw driver processes; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

const IDEA = "lookalikes off last 45 days of closed-won, routed to AEs";

describe("AC1/AC2: idea to Gate A (scripted runner, twin Clay)", () => {
  test("runs Decompose→Clarify, waits on humans, resumes after answers, stops at Gate A with every artifact", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "lookalikes-01" });
    const runner = new ScriptedRunner("lookalikes");

    let play = await advance(t.f, ref, { runner });
    expect(play.stage).toBe("clarify");
    expect(play.status).toBe("waiting_human");
    expect(play.blueprint).toBe("lookalikes");
    expect(existsSync(join(playDir(t.f, ref), "questions.md"))).toBe(true);

    answerQuestion(t.f, ref, "Q1", "US only, 100-500 employees");
    expect(loadPlay(t.f, ref).status).toBe("waiting_human"); // Q2 still open
    answerQuestion(t.f, ref, "Q2", null); // accept default
    expect(loadPlay(t.f, ref).status).toBe("ready");
    const q = loadQuestions(t.f, ref)!;
    expect(q.questions.find((x) => x.id === "Q1")!.answeredBy).toBe("human");
    expect(q.questions.find((x) => x.id === "Q2")!.answeredBy).toBe("default");

    play = await advance(t.f, ref, { runner });
    expect(play.stage).toBe("gate_a");
    expect(play.status).toBe("gate");
    for (const file of ["breakdown.md", "breakdown.json", "questions.json", "research.md", "spec.md", "contract.json", "plan.md", "workflow.mmd"]) {
      expect(existsSync(join(playDir(t.f, ref), file))).toBe(true);
    }
    // Q1 was answered in the person's own words, so Clarify ran a second round to follow up on it (and asked nothing new).
    expect(play.attempts.filter((a) => a.stage === "clarify").map((a) => a.outcome)).toEqual(["needs_clarification", "success"]);
    expect(play.clarifyRounds).toBe(2);
    expect(loadQuestions(t.f, ref)!.questions.find((x) => x.id === "Q1")!.answer).toBe("US only, 100-500 employees");
  });

  test("approving Gate A moves the play to a ready Build stage", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "lookalikes-01" });
    const runner = new ScriptedRunner("lookalikes");
    await advance(t.f, ref, { runner });
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner });
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
    const play = loadPlay(t.f, ref);
    expect(play.stage).toBe("build");
    expect(play.status).toBe("ready");
    expect(isGateApproved(t.f, ref, "A")).toBe(true);
  });

  test("rejecting Gate A requires a comment and sends the play back to Plan with feedback on disk", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "lookalikes-01" });
    const runner = new ScriptedRunner("lookalikes");
    await advance(t.f, ref, { runner });
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner });
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected" })).toThrow(/comment/);
    decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Cap candidates at 10 per seed" });
    expect(loadPlay(t.f, ref).stage).toBe("plan");
    const play = await advance(t.f, ref, { runner });
    expect(play.stage).toBe("gate_a");
    expect(play.attempts.filter((a) => a.stage === "plan")).toHaveLength(2);
  });
});

describe("AC1-neg: invalid stage output never advances", () => {
  class BrokenDecompose implements Runner {
    readonly name = "broken";
    calls = 0;
    async runStage(ctx: StageContext) {
      this.calls++;
      writeFileSync(join(ctx.dir, "breakdown.md"), "# Breakdown\n\n## Job\nsomething\n");
      return { ok: true };
    }
  }

  test("flawed output retries once with the validation errors, then stops as manual", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA);
    const runner = new BrokenDecompose();
    const play = await advance(t.f, ref, { runner });
    expect(runner.calls).toBe(2);
    expect(play.stage).toBe("decompose");
    expect(play.status).toBe("manual");
    const attempts = play.attempts.filter((a) => a.stage === "decompose");
    expect(attempts.map((a) => a.outcome)).toEqual(["flawed", "flawed"]);
    expect(attempts[0]!.errors.some((e) => e.includes("## Trigger"))).toBe(true);
    expect(attempts[0]!.errors.some((e) => e.includes("breakdown.json is missing"))).toBe(true);
  });

  test("the retry prompt carries the previous validation errors", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA);
    const prompts: string[] = [];
    const runner: Runner = {
      name: "spy",
      async runStage(ctx) {
        prompts.push(ctx.prompt);
        return { ok: true };
      },
    };
    await advance(t.f, ref, { runner });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("previous attempt failed");
    expect(prompts[1]).toContain("previous attempt failed validation");
    expect(prompts[1]).toContain("breakdown.md is missing");
  });

  test("an attempt that fails with exactly the errors it was handed stops, with budget left (GitHub #163)", async () => {
    t = tempFactory();
    t.f.config.maxStageAttempts = 3;
    const ref = createPlay(t.f, "acme", IDEA);
    const runner: Runner = { name: "unchanged", runStage: async () => ({ ok: true }) };
    const play = await advance(t.f, ref, { runner });
    expect(play.attempts.map((a) => a.outcome)).toEqual(["flawed", "flawed"]); // not a third attempt on the same inputs
    expect(play.status).toBe("manual");
    expect(play.statusMessage).toMatch(/^Decompose failed validation 2 times: attempt 2 failed with the same errors as attempt 1, so another attempt on the same inputs can't pass: /);
  });

  test("a different failure still retries; the first exact repeat stops (GitHub #163)", async () => {
    t = tempFactory();
    t.f.config.maxStageAttempts = 4;
    const ref = createPlay(t.f, "acme", IDEA);
    let calls = 0;
    const runner: Runner = {
      name: "partial",
      async runStage(ctx) {
        if (++calls >= 2) writeFileSync(join(ctx.dir, "breakdown.md"), "# Breakdown\n");
        return { ok: true };
      },
    };
    const play = await advance(t.f, ref, { runner });
    expect(play.attempts.map((a) => a.outcome)).toEqual(["flawed", "flawed", "flawed"]);
    expect(play.attempts[0]!.errors).not.toEqual(play.attempts[1]!.errors);
    expect(play.status).toBe("manual");
    expect(play.statusMessage).toContain("attempt 3 failed with the same errors as attempt 2");
  });

  test("a runner failure (e.g. claude missing) blocks instead of retrying", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA);
    const runner: Runner = { name: "down", runStage: async () => ({ ok: false, error: "could not start claude" }) };
    const play = await advance(t.f, ref, { runner });
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain("could not start claude");
  });
});

test("a one-off search request leaves the workflow route after Decompose: its Spec must write search.json, and Clarify never runs", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "find me 20 series B fintechs in NYC");
  const runner: Runner = {
    name: "search",
    async runStage(ctx) {
      await new ScriptedRunner("lookalikes").runStage(ctx);
      const p = join(ctx.dir, "breakdown.json");
      const b = JSON.parse(await Bun.file(p).text());
      writeFileSync(p, JSON.stringify({ ...b, requestType: "one_off_search", blueprint: null }));
      return { ok: true };
    },
  };
  const play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ deliverable: "one_off_search", stage: "spec", status: "manual" });
  expect(play.statusMessage).toContain("search.json");
  expect(play.attempts.map((a) => a.stage)).toEqual(["decompose", "spec", "spec"]);
});

// ---------------------------------------------------------------------------------------------------------
// Run ownership: a killed run is recoverable, a live one is never run twice (src/core/lease.ts).

function caught(fn: () => unknown): Error {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a throw");
}

describe("run ownership", () => {
  test("a killed run is recoverable with retry; while it was alive, retry, stop and run refused naming its pid", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    const proc = spawnDriver(t.f.root, "p1", "hang");
    await until(() => loadPlay(t.f, ref).status === "running");

    const busy = caught(() => resetForRetry(t.f, ref));
    expect(busy).toBeInstanceOf(PlayBusyError);
    expect(busy.message).toContain(`pid ${proc.pid}`);
    expect((busy as PlayBusyError).lease.host).toBe(hostName());
    expect(caught(() => stopPlay(t.f, ref, { comment: "wait" }))).toBeInstanceOf(PlayBusyError);
    await expect(advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") })).rejects.toBeInstanceOf(PlayBusyError);
    expect(inspectRun(t.f, loadPlay(t.f, ref)).state).toBe("live");

    proc.kill("SIGKILL"); // what a Bash tool timeout does to a foreground gw
    await proc.exited;
    expect(loadPlay(t.f, ref).status).toBe("running"); // nothing cleaned up after it
    expect(inspectRun(t.f, loadPlay(t.f, ref)).state).toBe("stale");

    const p = resetForRetry(t.f, ref);
    expect(p.status).toBe("ready");
    expect(p.statusMessage).toStartWith("Interrupted: ");
    expect(p.statusMessage).toContain(`pid ${proc.pid}`);
    expect(p.attempts).toHaveLength(1);
    expect(p.attempts[0]).toMatchObject({ stage: "decompose", outcome: "interrupted", owner: { pid: proc.pid, host: hostName() } });

    const after = await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
    expect(after.status).toBe("waiting_human");
    expect(after.attempts.filter((a) => a.stage === "decompose").map((a) => a.outcome)).toEqual(["interrupted", "success"]);
  });

  test("gw run (advance) recovers a stale running play by itself", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    const proc = spawnDriver(t.f.root, "p1", "hang");
    await until(() => loadPlay(t.f, ref).status === "running");
    proc.kill("SIGKILL");
    await proc.exited;
    const play = await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
    expect(play.status).toBe("waiting_human");
    expect(play.attempts[0]!.outcome).toBe("interrupted");
  });

  test("stop works on a stale running play: recovered, then stopped; retry puts it back to ready", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    const ts = new Date().toISOString();
    const dead = Bun.spawnSync(["true"]).pid;
    savePlay(t.f, {
      ...loadPlay(t.f, ref),
      status: "running",
      attempts: [{ stage: "decompose", attempt: 1, startedAt: ts, errors: [], runner: "headless", runId: "r-old", owner: { pid: dead, host: hostName() } }],
    });
    const stopped = stopPlay(t.f, ref, { comment: "pausing" });
    expect(stopped.status).toBe("stopped");
    expect(stopped.attempts[0]!.outcome).toBe("interrupted");
    expect(resetForRetry(t.f, ref).status).toBe("ready");
  });

  test("gw stop writes the comment to feedback/ so a retried stage reads why", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    stopPlay(t.f, ref, { comment: "The client paused the project until January; hold every Clay change", by: "sam" });
    const dir = join(playDir(t.f, ref), "feedback");
    const stops = readdirSync(dir).filter((name) => name.startsWith("stop-"));
    expect(stops).toHaveLength(1);
    const text = readFileSync(join(dir, stops[0]!), "utf8");
    expect(text).toContain("Stopped by sam");
    expect(text).toContain("The client paused the project until January");
    // The next attempt clears statusMessage but the stage prompt still carries the person's reason.
    resetForRetry(t.f, ref);
    const back = loadPlay(t.f, ref);
    expect(back.status).toBe("ready");
    expect(renderStagePrompt(t.f, back, back.stage, [])).toContain("The client paused the project until January");
  });

  test("two concurrent advance calls on one play: exactly one runs, the other is busy", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    let calls = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const runner: Runner = {
      name: "slow",
      async runStage(ctx) {
        calls++;
        await held; // the stage runs until the second advance has been refused
        return new ScriptedRunner("lookalikes").runStage(ctx);
      },
    };
    const first = advance(t.f, ref, { runner });
    const second = advance(t.f, ref, { runner });
    await second.catch(() => {});
    release();
    const results = await Promise.allSettled([first, second]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(PlayBusyError);
    const play = loadPlay(t.f, ref);
    expect(play.attempts.filter((a) => a.stage === "decompose")).toHaveLength(1);
    expect(play.attempts.filter((a) => a.stage === "decompose")[0]!.attempt).toBe(1);
    expect(calls).toBe(2); // decompose + clarify, by the one run
  });

  test("a late writer can't close an attempt another process recovered: its result is discarded", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runner: Runner = {
      name: "late",
      async runStage(ctx) {
        await gate;
        return new ScriptedRunner("lookalikes").runStage(ctx);
      },
    };
    const run = advance(t.f, ref, { runner });
    await until(() => loadPlay(t.f, ref).status === "running");
    breakLease(t.f, ref); // as if this process had stopped heartbeating and another took over
    const recovered = recoverInterrupted(t.f, ref, "taken over");
    expect(recovered.status).toBe("ready");
    release();
    await expect(run).rejects.toBeInstanceOf(RunSupersededError);
    await run.catch(() => {});
    const play = loadPlay(t.f, ref);
    expect(play.stage).toBe("decompose");
    expect(play.status).toBe("ready");
    expect(play.attempts.map((a) => a.outcome)).toEqual(["interrupted"]);
  });

  test("an interrupted attempt doesn't count toward the retry budget, and the retry still gets the last errors", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    const prompts: string[] = [];
    let ctl = new AbortController();
    const runner: Runner = {
      name: "broken",
      async runStage(ctx) {
        prompts.push(ctx.prompt);
        if (prompts.length === 2) {
          ctl.abort(new Error("signal to gw"));
          return { ok: false, interrupted: true, error: "interrupted" };
        }
        writeFileSync(join(ctx.dir, "breakdown.md"), "# Breakdown\n");
        return { ok: true };
      },
    };
    let play = await advance(t.f, ref, { runner, signal: ctl.signal });
    expect(play.status).toBe("ready");
    expect(play.attempts.map((a) => a.outcome)).toEqual(["flawed", "interrupted"]);
    expect(play.statusMessage).toContain("signal to gw");
    ctl = new AbortController();
    play = await advance(t.f, ref, { runner, signal: ctl.signal });
    expect(play.attempts.map((a) => a.outcome)).toEqual(["flawed", "interrupted", "flawed"]);
    expect(play.status).toBe("manual"); // two flawed attempts, the interrupted one between them doesn't reset or spend the budget
    expect(prompts[2]).toContain("previous attempt failed validation");
  });
});

describe("ORCHID-423: a rebooted host or a reused pid never wedges a play or signals a stranger", () => {
  /** A live process on this host that has nothing to do with the play; its own group, so a group signal lands on it. */
  function stranger(): { pid: number; stop: () => void } {
    const p = Bun.spawn(["setsid", "sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    return { pid: p.pid, stop: () => p.kill() };
  }

  function runningWith(ref: { client: string; id: string }, childPid: number, childStart: string) {
    const ts = new Date().toISOString();
    return savePlay(t.f, {
      ...loadPlay(t.f, ref),
      stage: "decompose",
      status: "running",
      attempts: [{ stage: "decompose", attempt: 1, startedAt: ts, errors: [], runner: "headless", runId: "r-old", owner: { pid: childPid, host: hostName(), bootId: bootId(), start: childStart }, childPid, childStart }],
    });
  }

  test("recovery reclaims a lease whose pid now names another process, and signals nothing", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    const s = stranger();
    try {
      const ts = new Date().toISOString();
      const tmp = acquireLease(t.f, ref, "tmp");
      if ("busy" in tmp) throw new Error("busy");
      tmp.release(); // creates the locks folder
      // What a lease and attempt from before a reboot look like after the pid was reused: alive, different process.
      writeFileSync(leasePath(t.f, ref), JSON.stringify({ pid: s.pid, host: hostName(), runId: "r-old", startedAt: ts, heartbeatAt: ts, bootId: bootId(), pidStart: "0" }));
      const play = runningWith(ref, s.pid, "0");
      expect(inspectRun(t.f, play).state).toBe("stale");
      const recovered = recoverInterrupted(t.f, ref, "after a reboot");
      expect(recovered.status).toBe("ready");
      expect(recovered.attempts[0]!.outcome).toBe("interrupted");
      expect(pidAlive(s.pid)).toBe(true);
    } finally {
      s.stop();
    }
  });

  test("recovery still kills the stage agent when the attempt names that very process", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    const s = stranger();
    const started = procStartTime(s.pid);
    expect(started).not.toBeNull();
    try {
      runningWith(ref, s.pid, started!);
      expect(recoverInterrupted(t.f, ref, "taken over").status).toBe("ready");
      await until(() => !pidAlive(s.pid));
    } finally {
      s.stop();
    }
  });

  test("gw stop --force on a live run kills no pid the attempt can't identify", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
    const s = stranger();
    try {
      // This process holds the live lease; the open attempt claims a stage agent whose recorded start doesn't match.
      const lease = acquireLease(t.f, ref, "r-old");
      if ("busy" in lease) throw new Error("busy");
      runningWith(ref, s.pid, "0");
      const stopped = stopPlay(t.f, ref, { comment: "practising a forced stop", force: true, by: "sam", killGraceMs: 200 });
      expect(stopped.status).toBe("stopped");
      expect(pidAlive(s.pid)).toBe(true);
      lease.release();
    } finally {
      s.stop();
    }
  });
});
