import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { waitFor } from "../src/cli/drive.ts";
import { advance, recoverInterrupted, resetForRetry } from "../src/core/engine.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { markLedger } from "../src/core/ledger-mark.ts";
import { hostName, inspectRun, leasePath } from "../src/core/lease.ts";
import { decideGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { PlayWait } from "../src/core/schemas.ts";
import { goesOnByItself, stillGoesOn } from "../src/core/wait-out.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, LEDGER_START, type TempFactory, tempFactory } from "./helpers.ts";
import { until } from "./run-helpers.ts";

// ORCHID-761: a play whose process died, or whose wait or login is over, goes on by itself, once.
setDefaultTimeout(90_000);

const SRC = join(import.meta.dir, "..", "src");
const MIN = 60_000;
let t: TempFactory;
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  t?.cleanup();
});

const scripted = () => new ScriptedRunner("lookalikes");
const newPlay = (id: string) => createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id });

/** A gw that runs the play on with the fixtures and hangs in `stage`, killed there the way a crash or a reboot ends it. */
async function killedIn(ref: PlayRef, stage: string): Promise<void> {
  const driver = join(t.f.root, "driver.ts");
  writeFileSync(driver, `import { advance } from "${SRC}/core/engine.ts";
import { loadFactory } from "${SRC}/core/factory.ts";
import { ScriptedRunner } from "${SRC}/runner/scripted.ts";
const [root, id, stage] = process.argv.slice(2);
const scripted = new ScriptedRunner("lookalikes");
const runner = { name: "scripted", runStage: (ctx) => ctx.stage === stage ? new Promise(() => setInterval(() => {}, 1000)) : scripted.runStage(ctx) };
await advance(loadFactory(root), { client: "acme", id }, { runner });
`);
  const p = Bun.spawn([process.execPath, driver, t.f.root, ref.id, stage], { env: { ...process.env, GW_HOME: t.f.root }, stdout: "ignore", stderr: "ignore" });
  pids.push(p.pid);
  await until(() => {
    const play = loadPlay(t.f, ref);
    return play.stage === stage && play.status === "running" && play.attempts.at(-1)?.owner?.pid === p.pid && !play.attempts.at(-1)?.endedAt;
  });
  p.kill("SIGKILL");
  await p.exited;
  expect(inspectRun(t.f, loadPlay(t.f, ref)).state).toBe("stale");
}

/** A play left `running` by a process that is gone. */
function dead(ref: PlayRef, over: Parameters<typeof savePlay>[1] | object = {}): void {
  const gone = Bun.spawnSync(["true"]).pid;
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "running", attempts: [{ stage: "decompose", attempt: 1, startedAt: new Date(Date.now() - 1000).toISOString(), ledger: LEDGER_START, errors: [], runner: "scripted", runId: "r-old", owner: { pid: gone, host: hostName() } }], attemptSeq: 1, ...over });
}

test("killed in every stage: the next driver carries the play on by itself, and it still stops at both gates", async () => {
  t = tempFactory({ gold: true });
  const ref = newPlay("p1");
  await killedIn(ref, "decompose");
  await killedIn(ref, "clarify");
  await advance(t.f, ref, { runner: scripted() });
  acceptAllDefaults(t.f, ref);
  for (const stage of ["research", "spec", "plan"]) await killedIn(ref, stage);
  expect(await advance(t.f, ref, { runner: scripted() })).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  for (const stage of ["build", "verify", "audit"]) await killedIn(ref, stage);
  expect(await advance(t.f, ref, { runner: scripted() })).toMatchObject({ stage: "gate_b", status: "gate" });
  decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
  // Publish has no agent to hang: the state is what a kill during it leaves.
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "running", began: { stage: "publish", ledger: markLedger(t.f, "acme") } });
  await killedIn(ref, "document");
  const play = await advance(t.f, ref, { runner: scripted() });
  expect(play.status).toBe("done");
  const interrupted = play.attempts.filter((a) => a.outcome === "interrupted").map((a) => a.stage);
  expect(interrupted).toEqual(["decompose", "clarify", "research", "spec", "plan", "build", "verify", "audit", "document"]);
  expect(play.died).toBeUndefined();
});

test("a second death in the same stage stops for a person; gw retry goes on and counts afresh", async () => {
  t = tempFactory();
  const ref = newPlay("p1");
  dead(ref);
  const once = recoverInterrupted(t.f, ref);
  expect(once).toMatchObject({ status: "ready", died: { stage: "decompose", times: 1 } });
  dead(ref, { died: once.died });
  let ran = 0;
  const play = await advance(t.f, ref, { runner: { name: "scripted", runStage: async () => (ran++, { ok: true }) } });
  expect(ran).toBe(0);
  expect(play).toMatchObject({ status: "blocked", stage: "decompose" });
  expect(play.statusMessage).toContain("cut off 2 times");
  expect(play.statusMessage).toContain("gw retry acme/p1");
  expect(nextStep(t.f, play)).toMatchObject({ action: "retry", needsHuman: true });
  const back = resetForRetry(t.f, ref);
  expect(back.status).toBe("ready");
  expect(back.died).toBeUndefined();
});

test("a stage that finished in between starts the count again", async () => {
  t = tempFactory();
  const ref = newPlay("p1");
  dead(ref);
  const play = await advance(t.f, ref, { runner: scripted(), maxSteps: 1 });
  expect(play).toMatchObject({ stage: "clarify", status: "ready" });
  expect(play.died).toBeUndefined();
});

test("a run that died in the middle of a Clay write isn't carried on: the person is told which call", async () => {
  t = tempFactory();
  const ref = newPlay("p1");
  dead(ref);
  const path = ledgerPath(t.f, "acme");
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify({ phase: "started", callId: "call-9", ts: new Date().toISOString(), play: "acme/p1", stage: "build", mode: "twin", args: ["workflows", "nodes", "create", "wf_1"], class: "build", pid: 1, host: hostName(), start: "0", deadline: new Date(Date.now() - 1000).toISOString() })}\n`);
  const play = await advance(t.f, ref, { runner: scripted() });
  expect(play).toMatchObject({ status: "blocked", stage: "decompose" });
  expect(play.statusMessage).toContain('gw client resolve-call acme call-9');
});

const waiting = (over: Partial<PlayWait> = {}): PlayWait => ({ kind: "network", source: "clay", stage: "decompose", since: new Date().toISOString(), until: new Date(Date.now() - 1000).toISOString(), tries: 1, waitedMs: MIN, runs: 1, checks: 0, paid: 0, ...over });
const alive = (): PlayWait["by"] => ({ pid: process.pid, host: "another-computer" });

const env = () => ({ ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", GW_WAIT_IDLE_MS: "200" });
const gw = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, join(SRC, "cli", "main.ts"), ...args], { env: env() });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

test("gw run (cron) goes on with a dead run and a wait that is over; a live run, another computer's and a wait still on are left alone", async () => {
  t = tempFactory();
  dead(newPlay("dead"));
  savePlay(t.f, { ...loadPlay(t.f, newPlay("due")), wait: waiting() });
  savePlay(t.f, { ...loadPlay(t.f, newPlay("later")), wait: waiting({ until: new Date(Date.now() + 30 * MIN).toISOString() }) });
  savePlay(t.f, { ...loadPlay(t.f, newPlay("held")), wait: waiting({ until: new Date(Date.now() + 30 * MIN).toISOString(), by: alive() }) });
  const away = newPlay("away");
  dead(away);
  const now = new Date().toISOString();
  mkdirSync(dirname(leasePath(t.f, away)), { recursive: true });
  writeFileSync(leasePath(t.f, away), JSON.stringify({ pid: 1, host: "another-computer", runId: "r-old", startedAt: now, heartbeatAt: now }));
  expect(goesOnByItself(t.f, loadPlay(t.f, away))).toBe(false);

  const r = gw("run", "--json");
  expect(r.code).toBe(0);
  const results = JSON.parse(r.out).results as { ref: string; to: { status: string } }[];
  expect(Object.fromEntries(results.map((x) => [x.ref, x.to.status]))).toEqual({ "acme/dead": "waiting_human", "acme/due": "waiting_human" });
  expect(loadPlay(t.f, away).status).toBe("running");
  expect(loadPlay(t.f, { client: "acme", id: "held" }).attempts).toHaveLength(0);
  // The wait still on gets a process of its own, so it goes on after this command.
  const later = { client: "acme", id: "later" };
  await until(() => loadPlay(t.f, later).wait?.by !== undefined);
  const by = loadPlay(t.f, later).wait!.by!;
  pids.push(by.pid);
  expect(by.host).toBe(hostName());
  expect(loadPlay(t.f, later).attempts).toHaveLength(0);
});

test("a stage that fails for a while during gw run leaves the other plays running, and is waited for in the background", async () => {
  t = tempFactory();
  for (const id of ["a", "b"]) newPlay(id);
  const bin = join(t.f.root, "claude");
  writeFileSync(bin, `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "2.1.358 (Claude Code)"; exit 0; fi
cat > /dev/null
echo '{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":529,"result":"API Error: 529","session_id":"s"}'
exit 1
`);
  chmodSync(bin, 0o755);
  const r = Bun.spawnSync([process.execPath, join(SRC, "cli", "main.ts"), "run"], { env: { ...env(), GW_RUNNER: "headless", GW_CLAUDE_BIN: bin, CLAUDE_CONFIG_DIR: join(t.f.root, "claude-config") } });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toContain("Waiting until");
  for (const id of ["a", "b"]) {
    const ref = { client: "acme", id };
    await until(() => loadPlay(t.f, ref).wait?.by !== undefined);
    pids.push(loadPlay(t.f, ref).wait!.by!.pid);
    expect(loadPlay(t.f, ref)).toMatchObject({ status: "ready", stage: "decompose", wait: { kind: "server", tries: 1 } });
  }
});

test("gw client login starts the plays that waited for it, with no second command", async () => {
  t = tempFactory();
  const ref = newPlay("p1");
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "blocked", wait: waiting({ kind: "login" }) });
  const other = newPlay("p2");
  savePlay(t.f, { ...loadPlay(t.f, other), status: "blocked" });
  const r = gw("client", "login", "acme");
  expect(r.code).toBe(0);
  expect(r.out).toContain("acme/p1 goes on with Decompose");
  await until(() => loadPlay(t.f, ref).status === "waiting_human");
  expect(loadPlay(t.f, other).status).toBe("blocked"); // stopped for another reason: still the person's
});

test("gw wait stays with a wait someone sits out, and says so", async () => {
  t = tempFactory();
  const ref = newPlay("p1");
  savePlay(t.f, { ...loadPlay(t.f, ref), statusMessage: "Waiting until 14:05: no answer from Clay (network)", wait: waiting({ until: new Date(Date.now() + 30 * MIN).toISOString(), by: alive() }) });
  const said: string[] = [];
  const io = { json: false, print: (l: string) => void said.push(l), emit: () => {} };
  expect(await waitFor(t.f, io, ref, 1, 50, 100)).toBe(124);
  expect(said.join("\n")).toContain("Waiting until 14:05");
});

test("the Herdr viewer starts a waiting play only once it is due", async () => {
  t = tempFactory();
  const ref = newPlay("p1");
  let started = 0;
  const watch = () => runWatch(t.f, ref, { drive: true, herdr: null, intervalMs: 1, maxTicks: 3, render: () => {}, advance: async () => (started++, loadPlay(t.f, ref)) });
  savePlay(t.f, { ...loadPlay(t.f, ref), wait: waiting({ until: new Date(Date.now() + 30 * MIN).toISOString() }) });
  await watch();
  expect(started).toBe(0);
  savePlay(t.f, { ...loadPlay(t.f, ref), wait: waiting() });
  await watch();
  expect(started).toBeGreaterThan(0);
});

const started = (ref: PlayRef, stage: string) => readEvents(t.f, ref).filter((e) => e.type === "stage.started" && e.stage === stage).length;

test("two gw processes see the same wait end: one goes on, the other leaves the play alone without an error", async () => {
  t = tempFactory();
  const ref = newPlay("p1");
  savePlay(t.f, { ...loadPlay(t.f, ref), wait: waiting() });
  const run = () => Bun.spawn([process.execPath, join(SRC, "cli", "main.ts"), "run", "--json"], { env: env(), stdout: "pipe", stderr: "pipe" });
  const both = [run(), run()];
  expect(await Promise.all(both.map((p) => p.exited))).toEqual([0, 0]);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "clarify", status: "waiting_human" });
  expect(started(ref, "decompose")).toBe(1);
  expect(started(ref, "clarify")).toBe(1);
});

test("a driver that saw a wait end checks again once it holds the play: what another process did meanwhile stands", async () => {
  t = tempFactory();
  const ref = newPlay("p1");
  let ran = 0;
  const go = () => advance(t.f, ref, { mayGoOn: stillGoesOn(t.f), runner: { name: "scripted", runStage: async () => (ran++, { ok: true }) } });
  // The other one tried, failed again and waits anew; or it stopped for a person.
  for (const over of [{ wait: waiting({ tries: 2, until: new Date(Date.now() + 2 * MIN).toISOString() }) }, { status: "blocked" as const, wait: undefined }, { status: "stopped" as const, wait: waiting() }]) {
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "ready", ...over });
    const as = loadPlay(t.f, ref);
    expect(await go()).toEqual(as);
  }
  expect(ran).toBe(0);
});

test("a gw killed right after it planned a wait leaves nothing that looks like a run cut short", () => {
  t = tempFactory();
  const ref = newPlay("p1");
  const gone = Bun.spawnSync(["true"]).pid;
  const at = new Date().toISOString();
  mkdirSync(dirname(leasePath(t.f, ref)), { recursive: true });
  writeFileSync(leasePath(t.f, ref), JSON.stringify({ pid: gone, host: hostName(), runId: "r-old", startedAt: at, heartbeatAt: at }));
  const play = loadPlay(t.f, ref);
  expect(inspectRun(t.f, play).lease).toBeDefined(); // a plain ready play still shows what died
  expect(inspectRun(t.f, savePlay(t.f, { ...play, wait: waiting({ until: new Date(Date.now() + MIN).toISOString() }) })).lease).toBeUndefined();
});
