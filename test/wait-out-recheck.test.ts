import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clayx, type ClayCallOptions } from "../src/clay/clayx.ts";
import { injectFault, loadTwinConfig } from "../src/clay/twin-faults.ts";
import { runHere } from "../src/cli/drive.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { ledgerPath, readLedger, resolveInterruptedCall } from "../src/core/ledger.ts";
import { ledgerSince, markLedger } from "../src/core/ledger-mark.ts";
import { spentRecordPath } from "../src/core/spent-record.ts";
import { hostName } from "../src/core/lease.ts";
import type { Passing } from "../src/core/passing.ts";
import { createPlay, listPlays, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import type { PlayWait } from "../src/core/schemas.ts";
import { BACKOFF_MS, type Clock, clockTime, goesOnByItself, nextTry, stillGoesOn, unknownWrite, waiterAlive, wallClock } from "../src/core/wait-out.ts";
import { HeadlessRunner } from "../src/runner/headless.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideShown, factoryAtGateA, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-761: what an independent recheck of the waits found: clocks that move, logins that keep failing, one bad play
// among several, and gw killed between two calls of one publish.
setDefaultTimeout(90_000);

const SRC = join(import.meta.dir, "..", "src");
const MIN = 60_000;
const HOUR = 60 * MIN;
const YEAR = 365 * 24 * HOUR;
const P: PlayRef = { client: "acme", id: "p-01" };
let t: TempFactory;
const pids: number[] = [];
const RealDate = Date;
/** This computer's clock, `ms` off from now on. */
function shiftClock(ms: number): void {
  globalThis.Date = class extends RealDate {
    constructor(...a: [] | [number | string | Date]) {
      super(...(a.length ? a : [RealDate.now() + ms]) as [number]);
    }
    static override now = () => RealDate.now() + ms;
  } as DateConstructor;
}
afterEach(() => {
  globalThis.Date = RealDate;
  delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  delete process.env.GW_CLAY_BIN;
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  t?.cleanup();
});

const dropped = { ok: false as const, error: "API Error: 529", passing: { kind: "server", source: "model" } as Passing };
const newPlay = (id = "p1") => createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id });
const waiting = (over: Partial<PlayWait> = {}): PlayWait => ({ kind: "network", source: "clay", stage: "decompose", since: new Date().toISOString(), until: new Date(Date.now() + HOUR).toISOString(), tries: 1, waitedMs: MIN, runs: 1, checks: 0, paid: 0, ...over });
const scripted = () => new ScriptedRunner("lookalikes");
const callOptions = (stage: ClayCallOptions["stage"]): ClayCallOptions => ({ factory: t.f, client: loadClient(t.f, "acme"), play: P, mode: "twin", stage });
async function atBuild(): Promise<void> {
  t = await factoryAtGateA();
  decideGate(t.f, P, { gate: "A", decision: "approved" });
}

describe("which calls a run made is read from where the ledger ended, never from the time", () => {
  /** Build's agent makes a node whose answer never comes, after `first`; then the model drops out. */
  async function buildThatDrops(first: (n: number) => void) {
    await atBuild();
    const wf = (clayx(["workflows", "create", "--name", "draft"], callOptions("build")).json as { id: string }).id;
    let agents = 0;
    const runner: Runner = {
      name: "headless",
      async runStage() {
        first(++agents);
        injectFault(t.f.root, { command: "workflows nodes create", kind: "timeout", times: 1 });
        clayx(["workflows", "nodes", "create", wf, "--input", '{"name":"x","nodeType":"code"}'], callOptions("build"));
        return dropped;
      },
    };
    let now = Date.now();
    const clock: Clock = { now: () => now, sleep: async (to) => void (now = Math.max(now, to)) };
    const play = await runHere(t.f, P, { runner, clock, say: () => {} });
    globalThis.Date = RealDate;
    const made = readLedger(t.f, "acme").calls.filter((c) => c.args.slice(0, 3).join(" ") === "workflows nodes create");
    return { agents, play, made };
  }

  test("a clock set back 5 s during Build: the node is made once, and a person is asked", async () => {
    const { agents, play, made } = await buildThatDrops(() => shiftClock(-5_000));
    expect(made).toHaveLength(1);
    expect(agents).toBe(1);
    expect(play).toMatchObject({ stage: "build", status: "blocked" });
    expect(play.statusMessage).toContain("`clay workflows nodes create` may or may not have reached Clay");
  });

  for (const [what, change] of [["replaced", (s: string) => s.replace(/"ts":"\d{4}/, '"ts":"2020')], ["cut short", () => ""]] as const) {
    test(`a ledger ${what} during Build can't say, so a person is asked`, async () => {
      const { agents, play } = await buildThatDrops(() => writeFileSync(ledgerPath(t.f, "acme"), change(readFileSync(ledgerPath(t.f, "acme"), "utf8"))));
      expect(agents).toBe(1);
      expect(play).toMatchObject({ stage: "build", status: "blocked" });
      expect(play.statusMessage).toContain("Greenware can't tell which Clay calls it made");
      expect(play.statusMessage).toContain("gw retry acme/p-01");
    });
  }

  test("a run that died with no position on record, as an older gw leaves it, isn't carried on", async () => {
    t = tempFactory();
    const ref = newPlay();
    const at = new Date(Date.now() - 1000).toISOString();
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "running", attemptSeq: 1, attempts: [{ stage: "decompose", attempt: 1, startedAt: at, errors: [], runner: "scripted", runId: "r-old", owner: { pid: Bun.spawnSync(["true"]).pid, host: hostName() } }] });
    let ran = 0;
    const play = await advance(t.f, ref, { mayGoOn: stillGoesOn(t.f), runner: { name: "scripted", runStage: async () => (ran++, dropped) } });
    expect(ran).toBe(0);
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain("Greenware can't tell which Clay calls it made");
  });

  test("only what comes after the mark is the run's", () => {
    t = tempFactory();
    const ref = newPlay();
    const path = ledgerPath(t.f, "acme");
    mkdirSync(dirname(path), { recursive: true });
    const lost = `${JSON.stringify({ ts: "2020-01-01T00:00:00.000Z", play: "acme/p1", stage: "build", mode: "twin", args: ["workflows", "nodes", "create", "wf"], class: "build", exitCode: 81 })}\n`;
    const none = markLedger(t.f, "acme");
    appendFileSync(path, lost);
    const mark = markLedger(t.f, "acme");
    expect(unknownWrite(t.f, loadPlay(t.f, ref), none)).toMatchObject({ exitCode: 81 });
    expect(unknownWrite(t.f, loadPlay(t.f, ref), mark)).toBeNull();
    appendFileSync(path, lost);
    expect(ledgerSince(t.f, "acme", mark)!.calls).toHaveLength(1);
    expect(unknownWrite(t.f, loadPlay(t.f, ref), undefined)).toBe("ledger");
  });
});

describe("a login that works for one call and not for another", () => {
  const login: Passing = { kind: "login", source: "clay" };

  test("each call that works starts the play again, up to its four agent runs", async () => {
    t = tempFactory();
    const ref = newPlay();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"whoami ") echo '{"workspace":{"id":"ws_demo"}}';;`);
    t.f.config.clay = "live";
    let agents = 0;
    const runner: Runner = { name: "headless", runStage: async () => (agents++, { ok: false, error: "auth_required", passing: login }) };
    for (let n = 0; n < 8 && (n === 0 || goesOnByItself(t.f, loadPlay(t.f, ref))); n++) await advance(t.f, ref, { runner, ...(n ? { mayGoOn: stillGoesOn(t.f) } : {}) });
    const play = loadPlay(t.f, ref);
    expect(agents).toBe(4);
    expect(play).toMatchObject({ status: "blocked" });
    expect(play.wait).toBeUndefined();
    expect(play.statusMessage).toContain("ran 4 times without finishing");
  });

  test("so do the tries that start no agent", () => {
    t = tempFactory();
    let play = loadPlay(t.f, newPlay());
    let tries = 0;
    for (; tries < 20; tries++) {
      const next = nextTry(play, login, Date.now(), false);
      if ("stop" in next) break;
      play = { ...play, wait: { ...next.wait, until: null } };
    }
    expect(tries).toBe(BACKOFF_MS.length);
  });

  test("a person who signs in, or says go, starts the count afresh", () => {
    t = tempFactory();
    const ref = newPlay();
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "blocked", wait: waiting({ kind: "login", runs: 3, until: new Date().toISOString() }) });
    const play = resetForRetry(t.f, ref);
    expect(play.status).toBe("ready");
    expect(play.wait).toBeUndefined();
  });
});

describe("a clock that was ahead when the wait was planned", () => {
  test("a wait longer than any gw plans is over; a week's usage limit isn't", () => {
    t = tempFactory();
    const ref = newPlay();
    const goes = (over: Partial<PlayWait>) => goesOnByItself(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), wait: waiting(over) }));
    const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
    expect(goes({ until: inMs(YEAR) })).toBe(true);
    expect(goes({ until: inMs(5 * HOUR) })).toBe(true);
    expect(goes({ until: inMs(3 * HOUR) })).toBe(false);
    expect(goes({ kind: "usage_limit", source: "model", until: inMs(6 * 24 * HOUR) })).toBe(false);
    expect(goes({ kind: "usage_limit", source: "model", until: inMs(YEAR) })).toBe(true);
    // Nor does another computer hold it until then.
    const by = { pid: 1, host: "elsewhere" };
    expect(waiterAlive(waiting({ until: inMs(YEAR), by }))).toBe(false);
    expect(waiterAlive(waiting({ until: inMs(4 * HOUR), by }))).toBe(true);
    expect(waiterAlive(waiting({ until: inMs(-10 * MIN), by }))).toBe(false);
  });

  test("the message names the year when it isn't this one", () => {
    const now = new Date(2026, 5, 1, 9).getTime();
    expect(clockTime(new Date(2027, 5, 1, 9, 30).getTime(), now)).toContain("2027");
    expect(clockTime(new Date(2026, 5, 2, 9, 30).getTime(), now)).not.toContain("2026");
  });

  /** A gw that sits the wait out while its clock is set back by `by` during the first sleep. */
  async function setBack(by: number): Promise<number> {
    t = tempFactory();
    const ref = newPlay();
    let now = Date.now();
    let sleeps = 0;
    let agents = 0;
    const clock: Clock = { now: () => now, sleep: async (to) => void (now = ++sleeps === 1 ? now - by : Math.max(now, to)) };
    const runner: Runner = { name: "headless", runStage: (ctx) => (++agents === 1 ? Promise.resolve(dropped) : scripted().runStage(ctx)) };
    await runHere(t.f, ref, { runner, clock, say: () => {} });
    expect(agents).toBeGreaterThan(1);
    return sleeps;
  }
  test("a gw that waits goes on at once when its clock goes back a year, and waits on when it goes back a minute", async () => {
    expect(await setBack(YEAR)).toBe(1);
    t.cleanup();
    expect(await setBack(MIN)).toBe(2);
  });

  test("the wait itself wakes when the clock goes back", async () => {
    const t0 = performance.now();
    setTimeout(() => shiftClock(-HOUR), 60);
    await wallClock(20).sleep(Date.now() + 3_000);
    expect(performance.now() - t0).toBeLessThan(1_500);
  });
});

test("one bad play folder leaves the other waiting plays their background process", async () => {
  t = tempFactory();
  for (const id of ["a", "b", "c", "d"]) savePlay(t.f, { ...loadPlay(t.f, newPlay(id)), wait: waiting() });
  const [bad, ...others] = listPlays(t.f);
  writeFileSync(join(playDir(t.f, bad!), "tsconfig.json"), "{}\n");
  const p = Bun.spawn([process.execPath, join(SRC, "cli", "main.ts"), "run", "--json"], { env: { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  for (const x of others) {
    const by = loadPlay(t.f, x).wait?.by;
    if (by) pids.push(by.pid);
    expect(by).toBeDefined();
  }
  expect(code).not.toBe(0);
  expect(err).toContain(`gw: acme/${bad!.id}: `);
  expect(err).toContain("tsconfig.json");
  expect((JSON.parse(out) as { results: object[] }).results).toContainEqual(expect.objectContaining({ ref: `acme/${bad!.id}`, ok: false }));
});

for (const copied of [false, true]) test(`gw killed after Clay held the publish${copied ? ", and only the play's own copy has that answer: still" : " and before that was on record:"} no second request, and a person's answer lets it go on`, async () => {
  await atBuild();
  expect((await advance(t.f, P, { runner: scripted() })).stage).toBe("gate_b");
  decideShown(t.f, P, { gate: "B", decision: "approved", ackNoStandards: true });
  const wf = (JSON.parse(readFileSync(join(playDir(t.f, P), "build.json"), "utf8")) as { workflowId: string }).workflowId;
  savePlay(t.f, { ...loadPlay(t.f, P), stage: "publish", status: "ready" });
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
clayx(["workflows", "publish", "${wf}", "--no-launch-sequences", "--name", "greenware p-01"], { factory: f, client: loadClient(f, "acme"), play: ref, mode: "twin", stage: "publish" });
process.kill(process.pid, "SIGKILL");
`);
  Bun.spawnSync([process.execPath, killed, t.f.root], { env: { ...process.env, GW_HOME: t.f.root, GW_TWIN_PUBLISH_APPROVAL: "1" } });
  // The kill came a moment earlier: Clay's answer never reached the ledger, or the ledger has lost it since.
  const path = ledgerPath(t.f, "acme");
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ code: "approval_required" });
  writeFileSync(path, `${lines.slice(0, -1).join("\n")}\n`);
  if (!copied) rmSync(spentRecordPath(t.f, P));
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  const requests = () => Object.values(loadTwinConfig(t.f.root).requests).length;
  const before = requests();
  const sent = () => readFileSync(path, "utf8").split("\n").filter((l) => l.includes('"phase":"started"') && (JSON.parse(l) as { args: string[] }).args.slice(0, 2).join(" ") === "workflows publish").length;
  expect(sent()).toBe(1);

  const play = await advance(t.f, P, { runner: scripted(), mayGoOn: stillGoesOn(t.f) });
  expect(sent()).toBe(1);
  expect(requests()).toBe(before);
  expect(play).toMatchObject({ stage: "publish", status: "blocked" });
  if (copied) return expect(play.statusMessage).toContain("Clay holds the publish for approval, so nothing is sent again by itself");
  const callId = readLedger(t.f, "acme").interrupted[0]!.callId;
  expect(play.statusMessage).toContain(`gw client resolve-call acme ${callId}`);
  // The person looked, declined it in Clay and said so.
  resolveInterruptedCall(t.f, "acme", callId, "did-not-happen", { by: "Brandon" });
  resetForRetry(t.f, P);
  expect(await advance(t.f, P, { runner: scripted() })).toMatchObject({ status: "done" });
  expect(sent()).toBe(2);
});

test("asking whether Claude is signed in ends at its time limit, and runs in Greenware's own folder", async () => {
  t = tempFactory();
  const bin = join(t.f.root, "stubborn-claude");
  writeFileSync(bin, `#!/usr/bin/env bash\ntrap '' TERM\npwd > "${t.f.root}/asked-in"\nsleep 6\n`);
  chmodSync(bin, 0o755);
  const here = process.cwd();
  process.chdir(playDir(t.f, newPlay())); // where gw may have been started
  try {
    const t0 = performance.now();
    expect(await new HeadlessRunner(bin, 1_000).stillAway("login")).toBe(false);
    expect(performance.now() - t0).toBeLessThan(4_000);
  } finally {
    process.chdir(here);
  }
  expect(readFileSync(join(t.f.root, "asked-in"), "utf8").trim()).toBe(PACKAGE_ROOT);
});
