import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, type ClayCallOptions } from "../src/clay/clayx.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { runHere } from "../src/cli/drive.ts";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { acquireLease, hostName, newRunId } from "../src/core/lease.ts";
import { nextStep } from "../src/core/next.ts";
import { clayPassing, modelPassing } from "../src/core/passing.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { decideGate } from "../src/core/gates.ts";
import { AGENT_WAITS_MS, type Clock, goesOnByItself, unknownWrite, pendingWait } from "../src/core/wait-out.ts";
import { HeadlessRunner } from "../src/runner/headless.ts";
import { SCRIPTED_DIR, ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideShown, factoryAtGateA, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-761: a failure that passes with time makes the play wait and try again by itself.
setDefaultTimeout(60_000);

const MIN = 60_000;
const HOUR = 60 * MIN;
const oldBin = process.env.GW_CLAY_BIN;
let t: TempFactory;
afterEach(() => {
  if (oldBin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = oldBin;
  t?.cleanup();
});

/** A clock that jumps to the end of each wait, and says how long each was. `during` runs while the play waits. */
function fakeClock(during?: (n: number) => void): Clock & { waits: number[] } {
  let now = Date.now();
  const waits: number[] = [];
  return {
    waits,
    now: () => now,
    async sleep(until) {
      waits.push(Math.round((until - now) / 1000) * 1000);
      now = Math.max(now, until);
      during?.(waits.length);
    },
  };
}

const RESET = Math.floor(Date.now() / 1000) + 3 * 3600;
/** What Claude Code 2.1.358 prints for each API failure (recorded from the real CLI against a local fake API). */
const CLAUDE = {
  network: [`{"type":"assistant","error":"server_error","message":{"content":[{"type":"text","text":"API Error"}]}}`, `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":null,"api_error":"connection_failed","result":"API Error: Connection error.","session_id":"s"}`],
  server: [`{"type":"assistant","error":"server_error","message":{"content":[]}}`, `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":500,"result":"API Error: 500","session_id":"s"}`],
  overloaded: [`{"type":"assistant","error":"server_error","message":{"content":[]}}`, `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":529,"result":"API Error: 529 Overloaded","session_id":"s"}`],
  rate_limit: [`{"type":"assistant","error":"rate_limit","message":{"content":[]}}`, `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":429,"result":"API Error: 429","session_id":"s"}`],
  usage_limit: [`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":${RESET},"rateLimitType":"five_hour"}}`, `{"type":"assistant","error":"rate_limit","message":{"content":[]}}`, `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":429,"api_error":"usage_limit_reached","result":"You've hit your limit","session_id":"s"}`],
  credits: [`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":${RESET},"errorCode":"credits_required"}}`, `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":429,"api_error":"usage_limit_reached","result":"Buy credits","session_id":"s"}`],
  login: [`{"type":"assistant","error":"authentication_failed","message":{"content":[]}}`, `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":401,"result":"Invalid API key","session_id":"s"}`],
  bad_request: [`{"type":"assistant","error":"unknown","message":{"content":[]}}`, `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":400,"result":"API Error: 400 network error 503 rate limit, try again later","session_id":"s"}`],
  // The agent's words say network; no field does.
  words: [`{"type":"assistant","message":{"content":[{"type":"text","text":"network error, 503, rate limit"}]}}`, `{"type":"result","subtype":"error_during_execution","is_error":true,"terminal_reason":"tool_error","result":"network error: 503 Service Unavailable, rate limit, try again later","session_id":"s"}`],
} as const;

/** A fake `claude` that fails `times` times as `kind`, then writes Decompose's fixture. */
function fakeClaude(root: string, kind: keyof typeof CLAUDE, times: number): HeadlessRunner {
  const bin = join(root, "fake-claude");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
if [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
cat > /dev/null
echo x >> "${root}/claude-runs"
if [ "$(wc -l < "${root}/claude-runs")" -le ${times} ]; then
cat <<'OUT'
${CLAUDE[kind].join("\n")}
OUT
exit 1
fi
cp "${join(SCRIPTED_DIR, "lookalikes", "decompose")}"/* .
echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0,"session_id":"s"}'
`,
  );
  chmodSync(bin, 0o755);
  return new HeadlessRunner(bin);
}
const claudeRuns = () => readFileSync(join(t.f.root, "claude-runs"), "utf8").trim().split("\n").length;

/** Decompose with this runner, then the fixtures. */
const decomposeWith = (first: Runner): Runner => ({ name: "headless", runStage: (ctx) => (ctx.stage === "decompose" ? first.runStage(ctx) : new ScriptedRunner("lookalikes").runStage(ctx)) });

const newPlay = (id = "p1") => createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id });
const outcomes = (ref: PlayRef, stage: string) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === stage).map((a) => a.outcome);

describe("what passes with time is read from exit codes and error fields", () => {
  const err = (code: string, details?: unknown) => JSON.stringify({ error: { code, message: "network error 503 rate limit", ...(details ? { details } : {}) } });

  test("Clay", () => {
    const kind = (exitCode: number, stderr = "") => clayPassing({ exitCode, stderr })?.kind ?? null;
    expect(kind(5, err("network_error"))).toBe("network");
    expect(kind(81, err("timeout"))).toBe("network");
    expect(kind(82, err("workspace_check_unavailable", { cause: "rate_limit" }))).toBe("rate_limit");
    expect(kind(1, err("server_error"))).toBe("server");
    expect(clayPassing({ exitCode: 4, stderr: err("rate_limited", { retryAfter: 90 }) })).toEqual({ kind: "rate_limit", source: "clay", retryAfterMs: 90_000 });
    expect(kind(79, err("budget_unverifiable", { lockHeld: true }))).toBe("lock");
    expect(kind(3, err("auth_required"))).toBe("login");
    expect(kind(3, err("auth_invalid"))).toBe("login");
    expect(kind(78, err("clay_session_expired"))).toBe("login");
    // Everything else stays what it was, whatever its message says.
    for (const [exit, code] of [[1, "quota_exceeded"], [1, "conflict"], [1, "plan_upgrade_required"], [2, "validation_error"], [3, "auth_forbidden"], [5, "spawn_failed"], [6, "not_found"], [77, "stage_permission_denied"], [78, "workspace_mismatch"], [79, "budget_exhausted"], [79, "budget_unverifiable"]] as const) {
      expect([exit, code, kind(exit, err(code))]).toEqual([exit, code, null]);
    }
    expect(kind(1, "network error, 503, rate limited")).toBeNull();
    expect(kind(3)).toBeNull();
  });

  test("the model", () => {
    expect(modelPassing({ status: 503 })?.kind).toBe("server");
    expect(modelPassing({ status: null, apiError: "connection_failed" })?.kind).toBe("network");
    // A machine never signed in: "Not logged in · Please run /login" (recorded from Claude Code 2.1.358).
    expect(modelPassing({ status: null, apiError: "no_credential", category: "authentication_failed" })?.kind).toBe("login");
    expect(modelPassing({ status: 429, limit: { status: "allowed_warning", resetsAt: RESET } })?.kind).toBe("rate_limit");
    expect(modelPassing({ status: 429, apiError: "usage_limit_reached" })?.kind).toBe("rate_limit"); // no reset time to wait for
    for (const e of [{}, { status: 400 }, { status: 403 }, { status: null }, { category: "billing_error", status: 429 }, { category: "model_not_found", status: 404 }]) expect(modelPassing(e)).toBeNull();
  });
});

describe("the model's failures", () => {
  for (const kind of ["network", "server", "overloaded", "rate_limit"] as const) {
    test(`${kind}: waits 1, 15 and 90 minutes, then goes on without using a retry`, async () => {
      t = tempFactory();
      const ref = newPlay();
      const clock = fakeClock();
      const play = await runHere(t.f, ref, { runner: decomposeWith(fakeClaude(t.f.root, kind, 3)), clock, say: () => {} });
      expect(clock.waits).toEqual([1 * MIN, 15 * MIN, 90 * MIN]);
      expect(play.status).toBe("waiting_human"); // Clarify's questions: the first thing only a person can do
      expect(outcomes(ref, "decompose")).toEqual(["interrupted", "interrupted", "interrupted", "success"]);
      expect(play.wait).toBeUndefined();
    });
  }

  test("a usage limit: waits until its reset time", async () => {
    t = tempFactory();
    const ref = newPlay();
    const clock = fakeClock();
    const said: string[] = [];
    const play = await runHere(t.f, ref, { runner: decomposeWith(fakeClaude(t.f.root, "usage_limit", 1)), clock, say: (l) => said.push(l) });
    expect(play.status).toBe("waiting_human");
    expect(Math.abs(clock.waits[0]! - (3 * HOUR + MIN))).toBeLessThan(10_000); // a minute after the reset
    expect(said[0]).toContain("the Claude usage limit is reached");
  });

  test("while it waits, status says what for and until when, and nothing asks a person", async () => {
    t = tempFactory();
    const ref = newPlay();
    const play = await advance(t.f, ref, { runner: fakeClaude(t.f.root, "server", 9) });
    expect(claudeRuns()).toBe(1); // it returned at once: whoever drives it does the waiting
    expect(play).toMatchObject({ stage: "decompose", status: "ready", wait: { kind: "server", source: "model", tries: 1, waitedMs: MIN } });
    expect(play.statusMessage).toMatch(/^Waiting until \d\d:\d\d( on \d+ \w+)?: Claude had a server error\. Decompose then starts again by itself/);
    expect(play.statusMessage).toContain("stops for you after 4 h of waiting");
    expect(nextStep(t.f, play)).toMatchObject({ action: "run", needsHuman: false });
    expect(goesOnByItself(t.f, play)).toBe(false);
    expect(goesOnByItself(t.f, play, Date.now() + 2 * MIN)).toBe(true);
  });

  test("a service that answers and keeps failing is paid for four times, then a person is asked, with the reason", async () => {
    t = tempFactory();
    const ref = newPlay();
    const clock = fakeClock();
    const play = await runHere(t.f, ref, { runner: fakeClaude(t.f.root, "server", 999), clock, say: () => {} });
    expect(claudeRuns()).toBe(4);
    expect(clock.waits).toEqual(AGENT_WAITS_MS);
    expect(play).toMatchObject({ status: "blocked", stage: "decompose" });
    expect(play.statusMessage).toContain("Claude had a server error");
    expect(play.statusMessage).toContain("ran 4 times without finishing, over 1 h 46 min of waiting");
    expect(play.statusMessage).toContain("gw retry acme/p1");
    expect(nextStep(t.f, play)).toMatchObject({ action: "retry", needsHuman: true });
    // gw retry starts afresh, with a whole wait of its own.
    resetForRetry(t.f, ref);
    expect((await advance(t.f, ref, { runner: fakeClaude(t.f.root, "server", 999) })).wait).toMatchObject({ waitedMs: MIN, runs: 1 });
  });

  test("a usage limit reached again and again without the stage finishing stops for a person", async () => {
    t = tempFactory();
    const ref = newPlay();
    let resets = RESET;
    const clock = fakeClock();
    const runner: Runner = { name: "headless", runStage: async () => ({ ok: false, error: "limit", passing: { kind: "usage_limit", source: "model", resetsAt: new Date((resets += 5 * 3600) * 1000).toISOString() } }) };
    const play = await runHere(t.f, ref, { runner, clock, say: () => {} });
    expect(clock.waits).toHaveLength(3);
    expect(play).toMatchObject({ status: "blocked" });
    expect(play.statusMessage).toContain("ran 4 times without finishing");
  });

  for (const kind of ["credits", "bad_request", "words"] as const) {
    test(`${kind}: not a matter of time, so it blocks at once as before`, async () => {
      t = tempFactory();
      const ref = newPlay();
      const play = await advance(t.f, ref, { runner: fakeClaude(t.f.root, kind, 9) });
      expect(play).toMatchObject({ status: "blocked", stage: "decompose" });
      expect(play.wait).toBeUndefined();
      expect(outcomes(ref, "decompose")).toEqual(["blocked"]);
    });
  }

  test("an expired Claude login asks for it, and the play goes on once it works, with no second command", async () => {
    t = tempFactory();
    const ref = newPlay();
    const runner = decomposeWith(fakeClaude(t.f.root, "login", 3));
    const asked = await runHere(t.f, ref, { runner, clock: fakeClock() });
    expect(asked).toMatchObject({ status: "blocked", wait: { kind: "login", source: "model" } });
    expect(asked.statusMessage).toContain("claude auth login");
    expect(nextStep(t.f, asked)).toMatchObject({ action: "login", command: "claude auth login", needsHuman: true });
    // The keeper gw leaves in the background tries again by itself.
    const askedAt: string[] = [];
    const clock = fakeClock(() => askedAt.push(loadPlay(t.f, ref).wait!.since));
    const play = await runHere(t.f, ref, { runner, clock, keep: true, say: () => {} });
    expect(clock.waits.length).toBe(3);
    expect(new Set(askedAt)).toEqual(new Set([asked.wait!.since])); // one ask, however often gw tries
    expect(play.status).toBe("waiting_human");
    expect(outcomes(ref, "decompose")).toEqual(["interrupted", "interrupted", "interrupted", "success"]);
  });
});

describe("a bad file is never temporary", () => {
  test("an invalid file still gets one retry and then a person, also when the last Clay call failed on the network", async () => {
    t = tempFactory();
    const ref = newPlay();
    const clock = fakeClock();
    let runs = 0;
    const runner: Runner = {
      name: "scripted",
      async runStage(ctx: StageContext) {
        runs++;
        writeFileSync(join(ctx.dir, "breakdown.json"), `{"run":${runs}}`);
        injectFault(t.f.root, { command: "audiences list", kind: "error", exitCode: 5, code: "network_error", times: 1 });
        clayx(["audiences", "list", "--entity-type", "people"], { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin", stage: "decompose" });
        return { ok: true };
      },
    };
    const play = await runHere(t.f, ref, { runner, clock });
    expect(clock.waits).toEqual([]);
    expect(runs).toBe(2);
    expect(play.status).toBe("manual");
    expect(outcomes(ref, "decompose")).toEqual(["flawed", "flawed"]);
  });

  test("waits between two invalid files don't give the stage more retries", async () => {
    t = tempFactory();
    const ref = newPlay();
    let runs = 0;
    const runner: Runner = {
      name: "headless",
      async runStage(ctx: StageContext) {
        runs++;
        if (runs === 2) return { ok: false, error: "529", passing: { kind: "server", source: "model" } };
        writeFileSync(join(ctx.dir, "breakdown.json"), `{"run":${runs}}`);
        return { ok: true };
      },
    };
    const play = await runHere(t.f, ref, { runner, clock: fakeClock(), say: () => {} });
    expect(play.status).toBe("manual");
    expect(outcomes(ref, "decompose")).toEqual(["flawed", "interrupted", "flawed"]);
  });
});

/** A play at Build (Gate A approved). */
async function atBuild(): Promise<PlayRef> {
  t = await factoryAtGateA();
  const ref = { client: "acme", id: "p-01" };
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  return ref;
}
const scripted = () => new ScriptedRunner("lookalikes");
const callOptions = (ref: PlayRef, stage: ClayCallOptions["stage"]): ClayCallOptions => ({ factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin", stage });

describe("Clay's failures", () => {
  const failures = [
    { name: "network", fault: { exitCode: 5, code: "network_error" } },
    { name: "server", fault: { exitCode: 1, code: "server_error" } },
    { name: "rate_limit", fault: { exitCode: 4, code: "rate_limited" } },
  ] as const;
  for (const { name, fault } of failures) {
    test(`${name} during the engine's own checks of Build: waits, then runs only the checks again`, async () => {
      const ref = await atBuild();
      let built = 0;
      const runner: Runner = {
        name: "scripted",
        async runStage(ctx) {
          const r = await scripted().runStage(ctx);
          if (ctx.stage === "build" && ++built === 1) injectFault(t.f.root, { command: "workflows snapshots list", kind: "error", ...fault, times: 2 });
          return r;
        },
      };
      const clock = fakeClock();
      const play = await runHere(t.f, ref, { runner, clock, say: () => {} });
      expect(clock.waits).toEqual([1 * MIN, 2 * MIN]);
      expect(built).toBe(1); // the finished draft was kept: the agent isn't paid for twice
      expect(outcomes(ref, "build")).toEqual(["interrupted", "interrupted", "success"]);
      expect(play).toMatchObject({ stage: "gate_b", status: "gate" }); // and no further: the gate is a person's
    });
  }

  test("an agent stopped by a network failure waits by what the ledger says; its words alone block as before", async () => {
    for (const real of [true, false]) {
      const ref = await atBuild();
      let runs = 0;
      const runner: Runner = {
        name: "scripted",
        async runStage(ctx) {
          if (ctx.stage !== "build" || ++runs > 1) return scripted().runStage(ctx);
          if (real) injectFault(t.f.root, { command: "workflows list", kind: "error", exitCode: 5, code: "network_error", times: 1 });
          clayx(["workflows", "list"], callOptions(ref, "build"));
          writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({ blocked: true, kind: "environment", blockedReason: "Clay network error, exit 5" }));
          return { ok: true };
        },
      };
      const play = await advance(t.f, ref, { runner, maxSteps: 1 });
      if (real) expect(play).toMatchObject({ status: "ready", wait: { kind: "network", source: "clay" } });
      else expect(play.status).toBe("blocked");
      expect(play.stage).toBe("build");
      t.cleanup();
    }
    t = tempFactory();
  });

  test("a lock another call holds: the refusal says so in a field, and the stage it stopped waits", async () => {
    const ref = await atBuild();
    const runner: Runner = {
      name: "scripted",
      async runStage(ctx) {
        const other = acquireLease(t.f, { ...ref, id: `${ref.id}.build-test` }, newRunId());
        const r = clayx(["workflows", "test-data", "run", "wf_x", "--rows", "r1"], callOptions(ref, "build"));
        expect(r.exitCode).toBe(79);
        if ("release" in other) other.release();
        writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({ blocked: true, kind: "environment", blockedReason: "a test is in flight" }));
        return { ok: true };
      },
    };
    const play = await advance(t.f, ref, { runner, maxSteps: 1 });
    expect(play).toMatchObject({ status: "ready", stage: "build", wait: { kind: "lock", source: "clay" } });
  });

  test("a stage that had paid for test runs starts over once by itself, then stops: another start may pay for them again", async () => {
    const ref = await atBuild();
    let agents = 0;
    const runner: Runner = {
      name: "headless",
      async runStage() {
        agents++;
        const args = ["workflows", "runs", "test", "wf_1"];
        appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ ts: new Date().toISOString(), play: "acme/p-01", stage: "build", mode: "twin", args, class: "spend", exitCode: 0 })}\n`);
        return { ok: false, error: "API Error: 529", passing: { kind: "server", source: "model" } };
      },
    };
    const clock = fakeClock();
    const play = await runHere(t.f, ref, { runner, clock, say: () => {} });
    expect(agents).toBe(2);
    expect(clock.waits).toEqual([MIN]);
    expect(play).toMatchObject({ status: "blocked", stage: "build" });
    expect(play.statusMessage).toContain("paying for test runs");
  });

  test("a play at its credit limit never waits: the refusal isn't temporary, and it blocks", async () => {
    const ref = await atBuild();
    t.f.config.maxCreditsPerPlay = 0;
    const refusals: string[] = [];
    const runner: Runner = {
      name: "scripted",
      async runStage(ctx) {
        const made = clayx(["workflows", "create", "--name", "draft"], callOptions(ref, "build"));
        const wf = (made.json as { id: string }).id;
        const r = clayx(["workflows", "nodes", "test", wf, "n1", "--inputs", "{}"], callOptions(ref, "build"));
        refusals.push((JSON.parse(r.stderr) as { error: { code: string } }).error.code);
        writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({ blocked: true, kind: "environment", blockedReason: "no credits left" }));
        return { ok: true };
      },
    };
    const play = await advance(t.f, ref, { runner, maxSteps: 1 });
    expect(refusals).toEqual(["budget_exhausted"]);
    expect(play.status).toBe("blocked");
    expect(play.wait).toBeUndefined();
  });
});

describe("a call whose result nobody knows is never repeated", () => {
  /** Build's agent makes `args`, which ends as `fault` says, and then the model drops out. */
  const dropsAfter = (ref: PlayRef, args: string[], fault?: Record<string, unknown>): Runner => ({
    name: "headless",
    async runStage() {
      if (fault) injectFault(t.f.root, { command: args.slice(0, 3).join(" "), kind: "error", times: 1, ...fault } as Parameters<typeof injectFault>[1]);
      clayx(args, callOptions(ref, "build"));
      return { ok: false, error: "API Error: 529", passing: { kind: "server", source: "model" } };
    },
  });

  test("a draft edit that got no answer stops for a person, naming the call", async () => {
    const ref = await atBuild();
    const wf = (clayx(["workflows", "create", "--name", "draft"], callOptions(ref, "build")).json as { id: string }).id;
    const play = await advance(t.f, ref, { runner: dropsAfter(ref, ["workflows", "nodes", "create", wf, "--input", '{"name":"x","nodeType":"code"}'], { exitCode: 5, code: "network_error" }), maxSteps: 1 });
    expect(play).toMatchObject({ status: "blocked", stage: "build" });
    expect(play.statusMessage).toContain("`clay workflows nodes create` may or may not have reached Clay");
    expect(play.wait).toBeUndefined();
    expect(nextStep(t.f, play)).toMatchObject({ action: "retry", needsHuman: true });
  });

  test("one Clay refused by name is known, so the play waits", async () => {
    const ref = await atBuild();
    const wf = (clayx(["workflows", "create", "--name", "draft"], callOptions(ref, "build")).json as { id: string }).id;
    const play = await advance(t.f, ref, { runner: dropsAfter(ref, ["workflows", "nodes", "create", wf, "--input", '{"name":"x","nodeType":"code"}'], { exitCode: 1, code: "conflict" }), maxSteps: 1 });
    expect(play).toMatchObject({ status: "ready", wait: { kind: "server" } });
  });

  test("a create gw reads back by name goes on, and the next try adopts the one Clay made", async () => {
    const ref = await atBuild();
    const create = ["workflows", "create", "--name", "draft"];
    injectFault(t.f.root, { command: "workflows create", kind: "error", exitCode: 5, code: "network_error", times: 1, commit: true });
    const play = await advance(t.f, ref, { runner: dropsAfter(ref, create), maxSteps: 1 });
    expect(play).toMatchObject({ status: "ready", wait: { kind: "server" } });
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "running" });
    expect(clayx(create, callOptions(ref, "build")).json).toMatchObject({ adopted: true });
    const list = clayx(["workflows", "list"], callOptions(ref, "build")).json as { data: { name: string }[] };
    expect(list.data.filter((w) => w.name === "draft")).toHaveLength(1);
  });

  test("a call cut off before Clay answered: a test run only counts when the agent that made it would start over", () => {
    t = tempFactory();
    const ref = newPlay();
    const start = (args: string[], cls: string, callId: string) =>
      appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ phase: "started", callId, ts: new Date().toISOString(), play: "acme/p1", stage: "build", mode: "twin", args, class: cls, pid: 1, host: hostName(), start: "0", deadline: new Date(Date.now() - 1000).toISOString() })}\n`);
    mkdirSync(join(t.f.root, "clients", "acme"), { recursive: true });
    const since = new Date(Date.now() - 1000).toISOString();
    start(["workflows", "test-data", "run", "wf", "--rows", "r1"], "spend", "c1");
    expect(unknownWrite(t.f, loadPlay(t.f, ref), since)).toMatchObject({ callId: "c1" });
    expect(unknownWrite(t.f, loadPlay(t.f, ref), since, false)).toBeNull(); // only gw's own checks run again
    start(["workflows", "create", "--name", "draft"], "build", "c2");
    expect(unknownWrite(t.f, loadPlay(t.f, ref), since, false)).toMatchObject({ callId: "c2" });
  });
});

describe("Publish", () => {
  const toGateB = async () => {
    const ref = await atBuild();
    const play = await advance(t.f, ref, { runner: scripted() });
    expect(play.stage).toBe("gate_b");
    decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
    return ref;
  };
  const publishes = () => readFileSync(ledgerPath(t.f, "acme"), "utf8").split("\n").filter((l) => l.includes('"publish","') && l.includes('"exitCode"') && JSON.parse(l).args.slice(0, 2).join(" ") === "workflows publish").length;

  test("a publish Clay made but never answered is read from the workflow at once, and is never sent twice", async () => {
    const ref = await toGateB();
    injectFault(t.f.root, { command: "workflows publish", kind: "error", exitCode: 5, code: "network_error", times: 1, commit: true });
    const clock = fakeClock();
    const play = await runHere(t.f, ref, { runner: scripted(), clock, say: () => {} });
    expect(clock.waits).toEqual([]);
    expect(play.status).toBe("done");
    expect(publishes()).toBe(1);
    expect(JSON.parse(readFileSync(join(playDir(t.f, ref), "published.json"), "utf8")).recoveredAfterInterruption).toBe(true);
  });

  test("an approval Clay asks for and then doesn't take stops for a person: publishing again would ask for a second one", async () => {
    const ref = await toGateB();
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    injectFault(t.f.root, { command: "approvals approve", kind: "error", exitCode: 4, code: "rate_limited", times: 1 });
    const play = await advance(t.f, ref, { runner: scripted() }).finally(() => delete process.env.GW_TWIN_PUBLISH_APPROVAL);
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain("publish needs Clay approval aar_");
    expect(play.wait).toBeUndefined();
    expect(publishes()).toBe(1);
  });

  test("a wait never carries a play past a gate a person took back", async () => {
    const ref = await toGateB();
    injectFault(t.f.root, { command: "workflows get", kind: "error", exitCode: 5, code: "network_error", times: 1 });
    // While it waits, the reviewed files change: the approval no longer covers them.
    const clock = fakeClock(() => writeFileSync(join(playDir(t.f, ref), "audit.md"), "# changed\n"));
    const play = await runHere(t.f, ref, { runner: scripted(), clock, say: () => {} });
    expect(clock.waits).toEqual([MIN]);
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(publishes()).toBe(0);
  });
});

describe("while a play waits", () => {
  test("no lease is held: a person can stop it, and the wait ends there", async () => {
    t = tempFactory();
    const ref = newPlay();
    const clock = fakeClock(() => stopPlay(t.f, ref, { comment: "The client paused this one" }));
    const play = await runHere(t.f, ref, { runner: fakeClaude(t.f.root, "server", 9), clock, say: () => {} });
    expect(play.status).toBe("stopped");
    expect(claudeRuns()).toBe(1);
  });

  test("another process that tries it first is left alone", async () => {
    t = tempFactory();
    const ref = newPlay();
    const clock = fakeClock(() => {
      const got = acquireLease(t.f, ref, newRunId());
      if ("release" in got) taken.push(got);
    });
    const taken: { release(): void }[] = [];
    const play = await runHere(t.f, ref, { runner: fakeClaude(t.f.root, "server", 9), clock, say: () => {} });
    expect(play.stage).toBe("decompose");
    expect(claudeRuns()).toBe(1);
    for (const l of taken) l.release();
  });

  test("each wait is in the play's log", async () => {
    t = tempFactory();
    const ref = newPlay();
    await advance(t.f, ref, { runner: fakeClaude(t.f.root, "rate_limit", 9) });
    expect(readEvents(t.f, ref).filter((e) => e.type === "note" && e.data.wait)).toHaveLength(1);
    expect(pendingWait(loadPlay(t.f, ref))?.kind).toBe("rate_limit");
  });
});

describe("an expired Clay login", () => {
  test("asks for it, waits for nothing else, and goes on from the finished files once the login works", async () => {
    process.env.GW_SCENARIO = "segment";
    try {
      t = tempFactory();
      const ref = createPlay(t.f, "acme", "Save a segment of existing companies", { id: "seg" });
      const segment = new ScriptedRunner("segment");
      let specs = 0;
      const runner: Runner = {
        name: "scripted",
        async runStage(ctx) {
          const r = await segment.runStage(ctx);
          if (ctx.stage === "spec" && ++specs === 1) {
            process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"whoami ") echo '{"error":{"code":"auth_required","message":"login expired"}}' >&2; exit 3;;`);
            t.f.config.clay = "live";
          }
          return r;
        },
      };
      const clock = fakeClock();
      let play = await runHere(t.f, ref, { runner, clock });
      expect(clock.waits).toEqual([]);
      expect(play).toMatchObject({ stage: "spec", status: "blocked", wait: { kind: "login", source: "clay" } });
      expect(nextStep(t.f, play)).toMatchObject({ action: "login", command: "gw client login acme", needsHuman: true });
      expect(goesOnByItself(t.f, play)).toBe(false);
      // A passing call, as gw client login makes one, says the login works again.
      process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"whoami ") echo '{"workspace":{"id":"ws_demo"}}';;`);
      expect(clayx(["whoami"], { factory: t.f, client: loadClient(t.f, "acme"), mode: "live", stage: "human" }).exitCode).toBe(0);
      expect(goesOnByItself(t.f, loadPlay(t.f, ref))).toBe(true);
      t.f.config.clay = "twin";
      play = resetForRetry(t.f, ref);
      expect(play.status).toBe("ready");
      play = await advance(t.f, ref, { runner });
      expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
      expect(specs).toBe(1);
      expect(existsSync(join(playDir(t.f, ref), ".clay-recheck.json"))).toBe(false);
    } finally {
      delete process.env.GW_SCENARIO;
    }
  });
});
