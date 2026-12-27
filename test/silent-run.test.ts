/**
 * A process that holds a play and no longer answers is found, said and listed; one that only slept, or is in a long Clay
 * call, never is (ORCHID-761). And what gw says when it can't tell who has a play, or who sits a wait out.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listInbox } from "../src/core/inbox.ts";
import { acquireLease, HEARTBEAT_MS, hostName, inspectRun, leaseExpiry, leasePath, type LeaseInfo, looksSilent, readLease, refreshHeld, silentPath, STALE_MS } from "../src/core/lease.ts";
import { createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import type { PlayWait } from "../src/core/schemas.ts";
import { watchSilent } from "../src/core/silent.ts";
import { waiterAlive } from "../src/core/wait-out.ts";
import { spawnDriver, until } from "./run-helpers.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const MIN = 60_000;
const P: PlayRef = { client: "acme", id: "p1" };
let t: TempFactory;
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  delete process.env.GW_SILENT_LOOK_MS;
  t?.cleanup();
});

const iso = (ms: number) => new Date(ms).toISOString();
const newPlay = (id = "p1") => createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id });
function gw(...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", GW_SILENT_LOOK_MS: "400" };
  for (const k of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) delete env[k];
  const r = Bun.spawnSync([process.execPath, MAIN, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
/** The lease file with other times in it, as its process would have left them. */
function setLease(over: Partial<LeaseInfo>): void {
  writeFileSync(leasePath(t.f, P), JSON.stringify({ ...JSON.parse(readFileSync(leasePath(t.f, P), "utf8")), ...over }));
}
/** A process that runs the play and then stands still, as Ctrl-Z leaves it. */
async function suspended(): Promise<number> {
  newPlay();
  const driver = spawnDriver(t.f.root, "p1", "hang");
  stops.push(() => driver.kill("SIGKILL"));
  await until(() => loadPlay(t.f, P).status === "running" && inspectRun(t.f, loadPlay(t.f, P)).state === "live");
  process.kill(driver.pid, "SIGSTOP");
  return driver.pid;
}

test("what a lease's times say", () => {
  const now = Date.parse("2026-12-27T12:00:00.000Z");
  const silent = (beat: number, quiet?: number) => looksSilent({ pid: 1, host: "h", runId: "r", startedAt: iso(now), heartbeatAt: iso(now + beat), ...(quiet === undefined ? {} : { quietUntil: iso(now + beat + quiet) }) }, now);
  expect(silent(-HEARTBEAT_MS, 0)).toBe(false);
  expect(silent(-STALE_MS - 1000, 0)).toBe(true);
  // One Clay call of ten minutes, and what is left when it should be over.
  expect(silent(-10 * MIN, 10.5 * MIN)).toBe(false);
  expect(silent(-11 * MIN, 10.5 * MIN)).toBe(true);
  // An older gw doesn't say.
  expect(silent(-10 * MIN)).toBe(false);
  expect(silent(-12 * MIN)).toBe(true);
  // The clock was set back.
  expect(silent(2000, 0)).toBe(false);
  expect(silent(5 * MIN, 0)).toBe(true);
  expect(silent(5 * MIN, 10.5 * MIN)).toBe(false);
});

test("a process says beforehand that a long Clay call keeps it from refreshing its lease, and the next heartbeat takes that back", () => {
  t = tempFactory();
  newPlay();
  const lease = acquireLease(t.f, P, "r1");
  if ("busy" in lease) throw new Error("busy");
  refreshHeld(10 * MIN);
  const during = readLease(t.f, P)!;
  expect(Date.parse(during.quietUntil!) - Date.parse(during.heartbeatAt)).toBe(10 * MIN + HEARTBEAT_MS);
  expect(looksSilent(during, Date.now() + 10 * MIN)).toBe(false);
  lease.heartbeat();
  expect(looksSilent(readLease(t.f, P)!, Date.now() + 3 * MIN)).toBe(true);
  lease.release();
});

test("a computer that was asleep: the old heartbeat moves while it is watched, and nothing is said or listed", async () => {
  t = tempFactory();
  newPlay();
  const lease = acquireLease(t.f, P, "r1", { heartbeatMs: 150 });
  if ("busy" in lease) throw new Error("busy");
  setLease({ heartbeatAt: iso(Date.now() - 60 * MIN), quietUntil: iso(Date.now() - 60 * MIN) });
  process.env.GW_SILENT_LOOK_MS = "5000";
  let watched = 0;
  const began = Date.now();
  expect(await watchSilent(t.f, [P], () => void watched++)).toEqual([]);
  expect(watched).toBe(1);
  expect(Date.now() - began).toBeLessThan(4000); // it stops as soon as it knows
  expect(existsSync(silentPath(leasePath(t.f, P)))).toBe(false);
  expect(listInbox(t.f)).toEqual([]);
  // A healthy one isn't watched at all.
  expect(await watchSilent(t.f, [P], () => void watched++)).toEqual([]);
  expect(watched).toBe(1);
  lease.release();
});

for (const [when, at] of [["over 2 minutes old", -5 * MIN], ["in the future", 60 * MIN]] as const) {
  test(`a holder that stands still, its last heartbeat ${when}: gw run says so and exits 3, the inbox lists it, and gw stop --force ends it`, async () => {
    t = tempFactory();
    const pid = await suspended();
    const heartbeatAt = iso(Date.now() + at);
    setLease({ heartbeatAt, quietUntil: heartbeatAt });
    expect(listInbox(t.f)).toEqual([]); // nobody has watched it yet
    const run = gw("run");
    expect([run.code, run.out]).toEqual([3, ""]);
    expect(run.err).toContain(`Checking whether pid ${pid} on ${hostName()} still answers`);
    expect(run.err).toContain(`gw: acme/p1: pid ${pid} on ${hostName()} has it and no longer answers`);
    expect(run.err).toContain(`It may still be working: a computer that slept during a Clay call looks the same. Look first: ps -o stat,etime,args -p ${pid}`);
    expect(run.err).toContain('If it does nothing, end it: gw stop acme/p1 --force --comment "<why>"');
    // Known now, for as long as that heartbeat stands: no second wait.
    const again = gw("run", "--json");
    expect(again.code).toBe(3);
    expect(again.err).not.toContain("Checking whether");
    expect(JSON.parse(again.out)).toMatchObject({ results: [], notAnswering: [{ ref: "acme/p1", lease: { pid }, next: 'gw stop acme/p1 --force --comment "<why>"' }] });
    expect(JSON.parse(again.out).alreadyRunning).toBeUndefined();
    expect(JSON.parse(gw("inbox", "--json").out)).toMatchObject([{ kind: "stopped", play: "acme/p1", title: expect.stringContaining("no longer answers"), next: 'gw stop acme/p1 --force --comment "<why>"' }]);
    expect(gw("stop", "acme/p1", "--force", "--comment", "Its terminal was suspended").code).toBe(0);
    expect(loadPlay(t.f, P).status).toBe("stopped");
    expect(existsSync(silentPath(leasePath(t.f, P)))).toBe(false);
  });
}

test("gw inbox finds one by itself, and it leaves the list with the next heartbeat", async () => {
  t = tempFactory();
  await suspended();
  setLease({ heartbeatAt: iso(Date.now() - 5 * MIN), quietUntil: iso(Date.now() - 5 * MIN) });
  expect(JSON.parse(gw("inbox", "--json").out)).toMatchObject([{ key: "stopped:acme/p1:silent" }]);
  expect(listInbox(t.f)).toHaveLength(1);
  setLease({ heartbeatAt: iso(Date.now()), quietUntil: iso(Date.now()) });
  expect(listInbox(t.f)).toEqual([]);
});

test("a holder in a long Clay call is left alone without a wait, and gw run exits 0", async () => {
  t = tempFactory();
  await suspended();
  setLease({ heartbeatAt: iso(Date.now() - 5 * MIN), quietUntil: iso(Date.now() + 5 * MIN) });
  const run = gw("run");
  expect([run.code, run.err]).toEqual([0, ""]);
  expect(run.out).toContain("so this gw run leaves it alone");
});

test("a lock file that can't be read: gw says the holder isn't known, never its own pid, and says what to do once nobody writes it", () => {
  t = tempFactory();
  newPlay();
  mkdirSync(leasePath(t.f, P), { recursive: true }); // can't be read as a file, whoever runs this
  const run = gw("run", "--json");
  expect(run.code).toBe(0);
  expect(JSON.parse(run.out).alreadyRunning).toMatchObject([{ ref: "acme/p1", lease: { pid: null } }]);
  expect(gw("run").out).toContain(`acme/p1 is already being run by a process gw can't name (${leasePath(t.f, P)} can't be read)`);
  const named = gw("run", "acme/p1");
  expect([named.code, named.err]).toEqual([4, expect.stringContaining("a process gw can't name")]);
  expect(named.err).not.toContain("being run by pid");
  const old = new Date(Date.now() - 20 * MIN);
  utimesSync(leasePath(t.f, P), old, old);
  const later = gw("run");
  expect([later.code, later.err]).toEqual([3, expect.stringContaining("Make that file readable")]);
  expect(later.err).not.toContain("gw stop");
  expect(listInbox(t.f)).toMatchObject([{ key: "stopped:acme/p1:silent", title: expect.stringContaining("can't be read) has it and no longer answers") }]);
});

const wait = (over: Partial<PlayWait>): PlayWait => ({ kind: "network", source: "clay", stage: "decompose", since: iso(Date.now()), until: iso(Date.now() + 30 * MIN), tries: 1, waitedMs: MIN, runs: 1, checks: 0, paid: 0, ...over });

test("gw resume: a play whose background process is gone gets another one, and where none can start it says what to run", () => {
  t = tempFactory();
  const gone = Bun.spawnSync(["true"]).pid;
  for (const id of ["p1", "p2"]) {
    newPlay(id);
    savePlay(t.f, { ...loadPlay(t.f, { client: "acme", id }), statusMessage: "Waiting until 14:05: Clay didn't answer.", wait: wait({ by: { pid: gone, host: hostName() } }) });
  }
  writeFileSync(join(playDir(t.f, { client: "acme", id: "p2" }), "tsconfig.json"), "{}");
  const r = gw("resume");
  const w = loadPlay(t.f, P).wait!;
  if (w.by && w.by.pid !== gone) stops.push(() => process.kill(w.by!.pid, "SIGKILL"));
  expect(r.code).toBe(0);
  expect(waiterAlive(w)).toBe(true);
  expect(r.out).toContain("left acme/p1 (Decompose): goes on by itself: Waiting until 14:05: Clay didn't answer. The process that sat the wait out was gone, so another one does now");
  expect(r.out).toMatch(/left acme\/p2 \(Decompose\): Waiting until 14:05: Clay didn't answer\. No process sits that wait out, and none could be started \(.*tsconfig\.json.*\)\. Once it is over: gw run acme\/p2/);
  // The one that waits now is left as it is.
  const second = gw("resume");
  expect(second.out).toContain("left acme/p1 (Decompose): goes on by itself: Waiting until 14:05");
  expect(loadPlay(t.f, P).wait!.by).toEqual(w.by);
});

test("a play on another computer: gw says the stop has to run there, and offers none for here", async () => {
  t = tempFactory();
  newPlay();
  const lease = acquireLease(t.f, P, "r1");
  if ("busy" in lease) throw new Error("busy");
  savePlay(t.f, { ...loadPlay(t.f, P), status: "running" });
  const at = iso(Date.now() + 60 * MIN); // its clock was changed: an old heartbeat would be taken over instead
  setLease({ host: "studio", heartbeatAt: at, quietUntil: at });
  const run = gw("run", "--json");
  expect(run.code).toBe(3);
  expect(run.err).toContain("can only be stopped on studio");
  expect(run.err).toContain(`Look first, on studio: ps -o stat,etime,args -p ${process.pid}`);
  expect(run.err).toContain(`end it there: this can't be done from ${hostName()}. On studio: gw stop acme/p1 --force`);
  expect(JSON.parse(run.out).notAnswering).toMatchObject([{ next: null }]);
  const [item] = listInbox(t.f);
  expect(item!.title).toContain("can only be stopped on studio");
  expect(item!.next).toBeUndefined();
});

test("another computer in one long Clay call keeps its play for as long as it said, and no longer", () => {
  const now = Date.now();
  const lease = (beat: number, quiet?: number): LeaseInfo => ({ pid: 1, host: "studio", runId: "r", startedAt: iso(now - 60 * MIN), heartbeatAt: iso(now + beat), ...(quiet === undefined ? {} : { quietUntil: iso(now + beat + quiet) }) });
  expect(leaseExpiry(lease(-9 * MIN, 10.5 * MIN), now)).toBeNull();
  expect(leaseExpiry(lease(-10.6 * MIN, 10.5 * MIN), now)).toContain("no heartbeat");
  expect(leaseExpiry(lease(-3 * MIN, 0), now)).toContain("no heartbeat");
  expect(leaseExpiry(lease(-3 * MIN), now)).toContain("no heartbeat"); // an older gw doesn't say
  expect(leaseExpiry(lease(-12 * MIN, 600 * MIN), now)).toContain("no heartbeat"); // never longer than a call can take
});

test("a note that can't be written doesn't fail the command: gw run and gw inbox still name the play", async () => {
  t = tempFactory();
  await suspended();
  setLease({ heartbeatAt: iso(Date.now() - 5 * MIN), quietUntil: iso(Date.now() - 5 * MIN) });
  mkdirSync(silentPath(leasePath(t.f, P))); // a folder where the note goes
  const run = gw("run", "--json");
  expect(run.code).toBe(3);
  expect(JSON.parse(run.out)).toMatchObject({ results: [], notAnswering: [{ ref: "acme/p1" }] });
  const inbox = gw("inbox", "--json");
  expect(inbox.code).toBe(0);
  expect(JSON.parse(inbox.out)).toMatchObject([{ key: "stopped:acme/p1:silent" }]);
});
