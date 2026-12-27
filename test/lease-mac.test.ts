import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { stopPlay } from "../src/core/engine.ts";
import { type Factory } from "../src/core/factory.ts";
import { acquireLease, bootId, inspectRun, leaseDoubt, type LeaseInfo, leaseExpiry, leasePath, machine, mayStillRun, onThisHost, pidAlive, procStartTime, readLease, rereadBoot, sameProcess, STALE_MS } from "../src/core/lease.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay } from "../src/core/play.ts";
import { tempFactory } from "./helpers.ts";

/**
 * Who a recorded run is on a Mac, which has no /proc (ORCHID-759): the boot comes from sysctl and a process's start
 * from ps. `machine` stands in for one here; the commands themselves can only be tried on a Mac.
 */
const real = { ...machine };
const HOST = "studio.local";
/** Long before every lease here was written. The machine the tests run on may have booted a minute ago. */
const UP = 5 * 3600;
const SESSION = "7C1D0C4E-1111-2222-3333-444455556666";
/** What ps answers for this test's own live process. */
let ps: { utc: string | null; local: string | null; state: string };

beforeEach(() => {
  ps = { utc: "Fri Dec 25 17:00:00 2026", local: "Fri 25 Dec 12:00:00 2026", state: "S+" };
  Object.assign(machine, {
    proc: "/nonexistent/proc",
    hostname: () => HOST,
    uptime: () => UP,
    bootSession: () => SESSION,
    ps: (_pid: number, fixed: boolean) => (fixed ? ps.utc : ps.local) && `${ps.state}   ${fixed ? ps.utc : ps.local}`,
  });
  rereadBoot();
});
afterEach(() => {
  Object.assign(machine, real);
  rereadBoot();
});

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
/** This live process's lease, as gw writes it now. */
const lease = (over: Partial<LeaseInfo> = {}): LeaseInfo => ({ pid: process.pid, host: HOST, runId: "r1", startedAt: ago(60_000), heartbeatAt: ago(1_000), bootId: bootId(), pidStart: procStartTime(process.pid), ...over });
const asRef = (l: LeaseInfo) => ({ pid: l.pid, host: l.host, bootId: l.bootId, start: l.pidStart });

describe("a live run is never called dead", () => {
  test("when the clock is set while it runs: the boot id is the system's, not worked out from the clock", () => {
    const l = lease();
    expect(l.bootId).toBe(`session-${SESSION}`);
    machine.uptime = () => UP + 3600;
    rereadBoot();
    expect(leaseExpiry(l)).toBeNull();
    expect(sameProcess(asRef(l))).toBe(true);
  });

  test("when sysctl can't be read: two estimates of one boot differ, and the start time decides", () => {
    machine.bootSession = () => null;
    rereadBoot();
    const l = lease();
    expect(l.bootId).toStartWith("boot-");
    machine.uptime = () => UP + 1.5;
    rereadBoot();
    expect(bootId()).not.toBe(l.bootId!);
    expect(leaseExpiry(l)).toBeNull();
    expect(sameProcess(asRef(l))).toBe(true);
  });

  test("when an older gw recorded it, with its own boot id and a local start stamp", () => {
    const l = lease({ bootId: "boot-1766650000", pidStart: ps.local });
    expect(leaseExpiry(l)).toBeNull();
    expect(sameProcess(asRef(l))).toBe(true);
    // Read from cron, whose locale and time zone differ from that shell's: it can't be matched, so its heartbeat decides.
    ps.local = "Fri Dec 25 17:00:00 2026";
    expect(leaseExpiry(l)).toBeNull();
    expect(leaseExpiry({ ...l, heartbeatAt: ago(STALE_MS + 60_000) })).toContain("no heartbeat");
    // A process nobody could identify is never signalled.
    expect(sameProcess(asRef(l))).toBe(false);
  });

  test("when the reader's locale and time zone aren't the writer's", () => {
    const l = lease();
    ps.local = "ven. 25 déc. 18:00:00 2026";
    expect(leaseExpiry(l)).toBeNull();
    expect(sameProcess(asRef(l))).toBe(true);
  });

  test("when ps is refused, as in a sandboxed agent", () => {
    const l = lease({ heartbeatAt: ago(STALE_MS + 60_000) });
    ps.utc = ps.local = null;
    expect(leaseExpiry(l)).toBeNull();
    expect(mayStillRun(asRef(l))).toBe(true);
    expect(sameProcess(asRef(l))).toBe(false);
  });

  test("when the Mac's name changed with its network, and it slept past the heartbeat limit", () => {
    const l = lease({ heartbeatAt: ago(STALE_MS + 60_000) });
    machine.hostname = () => "studio.lan";
    expect(onThisHost(l)).toBe(true);
    expect(leaseExpiry(l)).toBeNull();
  });
});

/** Every way the two programs can fail to say something true, as gw's reader hands it on. */
const NONSENSE = ["", "Z", "Zsh: command not found", "ps: warning: something", "S+", "S+   not a date", "S+   Fri Dec 25 17:00:00 2026\nS   Fri Dec 25 18:00:00 2026", "0"];

describe("a program that is missing, slow or prints something else never makes a live run look dead", () => {
  const silent = () => lease({ heartbeatAt: ago(STALE_MS + 60_000) });

  for (const said of [null, ...NONSENSE.filter((s) => s !== "Z")]) {
    test(`ps says ${JSON.stringify(said)}`, () => {
      const now = silent();
      const older = { ...silent(), bootId: "boot-1766650000", pidStart: ps.local };
      machine.ps = () => said;
      for (const l of [now, older]) {
        expect(leaseExpiry(l)).toBeNull();
        expect(mayStillRun(asRef(l))).toBe(true);
        expect(sameProcess(asRef(l))).toBe(false);
      }
    });
  }

  test("ps answers in the fixed locale only", () => {
    const older = { ...silent(), bootId: "boot-1766650000", pidStart: ps.local };
    ps.local = null;
    expect(leaseExpiry(older)).toBeNull();
  });

  for (const said of [null, ...NONSENSE, "sysctl: unknown oid 'kern.bootsessionuuid'"]) {
    test(`sysctl says ${JSON.stringify(said)}`, () => {
      const l = silent();
      machine.bootSession = () => said;
      rereadBoot();
      expect(bootId()).toStartWith("boot-");
      expect(leaseExpiry(l)).toBeNull();
      expect(sameProcess(asRef(l))).toBe(true);
      // The Mac's name changed as well, so nothing says whose lease it is: the process with that pid does.
      machine.hostname = () => "studio.lan";
      expect(leaseExpiry(l)).toBeNull();
      expect(leaseExpiry({ ...l, pidStart: "utc Thu Dec 24 09:00:00 2026" })).toContain("no heartbeat");
    });
  }

  test("neither answered when the lease was taken, and neither does now", () => {
    machine.bootSession = () => null;
    machine.ps = () => null;
    rereadBoot();
    const l = silent();
    expect(l.pidStart).toBeNull();
    expect(leaseExpiry(l)).toBeNull();
  });
});

describe("a dead run is still found", () => {
  test("after a reboot, even when its pid is live again and under the same name", () => {
    const l = lease({ bootId: "session-0000" });
    expect(leaseExpiry(l)).toContain("before this host booted");
    expect(sameProcess(asRef(l))).toBe(false);
    expect(mayStillRun(asRef(l))).toBe(false);
  });

  test("when its pid belongs to a process started at another time, or to a dead child nobody reaped", () => {
    const l = lease();
    ps.utc = "Fri Dec 25 18:30:00 2026";
    expect(leaseExpiry(l)).toContain("now belongs to another process");
    ps.utc = "Fri Dec 25 17:00:00 2026";
    ps.state = "Z";
    expect(leaseExpiry(l)).not.toBeNull();
  });

  test("when only the time it was recorded says it predates the boot", () => {
    machine.bootSession = () => null;
    rereadBoot();
    const old = ago(UP * 1000 + 60_000);
    expect(leaseExpiry(lease({ bootId: "boot-1", pidStart: null, startedAt: old, heartbeatAt: old }))).toContain("before this host booted");
    // A run still refreshing it since the boot is alive, even if the clock was moved past its start.
    expect(leaseExpiry(lease({ bootId: "boot-1", pidStart: null, startedAt: old }))).toBeNull();
  });
});

describe("when nothing says whether a live pid is the run", () => {
  /** A play whose lease names a live process that isn't the run: its pid was used again in the same boot, and ps is refused. */
  const reused = (f: Factory) => {
    const play = createPlay(f, "acme", "lookalikes off closed-won", { id: "p1" });
    const stranger = Bun.spawn(["sleep", "60"]);
    const l = lease({ pid: stranger.pid, heartbeatAt: ago(STALE_MS + 60_000) });
    mkdirSync(join(f.root, ".greenware", "locks"), { recursive: true });
    writeFileSync(leasePath(f, play), JSON.stringify({ pid: l.pid, host: l.host, runId: l.runId, startedAt: l.startedAt, heartbeatAt: l.heartbeatAt, macBoot: l.bootId, macStart: "utc Fri Dec 25 09:00:00 2026" }));
    return { play, stranger };
  };

  test("it counts as live, and every message says gw couldn't tell", () => {
    const t = tempFactory();
    const { play, stranger } = reused(t.f);
    try {
      ps.utc = ps.local = null;
      const doubt = "as far as gw can tell: a process with that pid is running, but gw couldn't tell whether it is this run (ps gave no usable answer)";
      expect(inspectRun(t.f, loadPlay(t.f, play))).toMatchObject({ state: "live", reason: expect.stringContaining(doubt) });
      expect(() => stopPlay(t.f, play, { comment: "practising a stop" })).toThrow(doubt);
      expect(nextStep(t.f, loadPlay(t.f, play)).reason).toContain(doubt);
      // Once ps answers, the pid is known to be another process's.
      ps.utc = "Fri Dec 25 17:00:00 2026";
      expect(leaseDoubt(readLease(t.f, play)!)).toBeNull();
      expect(inspectRun(t.f, loadPlay(t.f, play)).state).toBe("idle");
    } finally {
      stranger.kill();
      t.cleanup();
    }
  });

  test("gw stop --force frees the play, signals nothing, and says so", () => {
    const t = tempFactory();
    const { play, stranger } = reused(t.f);
    try {
      ps.utc = ps.local = null;
      let said = "";
      const stopped = stopPlay(t.f, play, { comment: "practising a forced stop", force: true, by: "sam", unsignalled: (why) => void (said = why) });
      expect(said).toBe(`pid ${stranger.pid} was not signalled: a process with that pid is running, but gw couldn't tell whether it is this run (ps gave no usable answer). If that is the run, it stops at its next heartbeat, within 30 s; look at it with: ps -p ${stranger.pid}`);
      expect(stopped).toMatchObject({ status: "stopped", statusMessage: `Stopped by sam: practising a forced stop (${said})` });
      expect(pidAlive(stranger.pid)).toBe(true);
      expect(readLease(t.f, play)).toBeNull();
    } finally {
      stranger.kill();
      t.cleanup();
    }
  });
});

test("another machine's lease goes by its heartbeat alone, whatever its boot id looks like", () => {
  const l = lease({ host: "other.local", bootId: "9f0c-linux-container" });
  expect(onThisHost(l)).toBe(false);
  expect(leaseExpiry(l)).toBeNull();
  expect(leaseExpiry({ ...l, heartbeatAt: ago(STALE_MS + 1_000) })).toContain("no heartbeat");
});

test("this machine's own ps gives the state and start gw reads, in one locale and time zone", () => {
  Object.assign(machine, { ...real, proc: "/nonexistent/proc" });
  const before = { LC_ALL: process.env.LC_ALL, TZ: process.env.TZ };
  const start = procStartTime(process.pid);
  expect(start).toMatch(/^utc \w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/);
  process.env.TZ = "Asia/Tokyo";
  expect(procStartTime(process.pid)).toBe(start);
  for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  expect(hostname()).toBe(machine.hostname());
});

test("the look every second (ps: false) starts no ps, and judges a run as a full one does except where only ps can say", () => {
  let asked = 0;
  const answer = machine.ps;
  machine.ps = (pid, fixed) => (asked++, answer(pid, fixed));
  const dead = Bun.spawnSync(["true"]).pid;
  const now = lease();
  const stale = ago(STALE_MS + 60_000);
  const alike: Record<string, LeaseInfo> = {
    "live": now,
    "live and silent": lease({ heartbeatAt: stale }),
    "live, from an older gw": lease({ bootId: "boot-1766650000", pidStart: ps.local }),
    "live, with no start recorded": lease({ pidStart: null }),
    "live, before the network changed the name": lease({ host: "studio.lan" }),
    "gone": lease({ pid: dead }),
    "from an earlier boot": lease({ bootId: "session-00000000-1111-2222-3333-444455556666" }),
    "another machine's": lease({ host: "other", bootId: undefined }),
    "another machine's, silent": lease({ host: "other", bootId: undefined, heartbeatAt: stale }),
  };
  for (const [what, l] of Object.entries(alike)) {
    const full = leaseExpiry(l);
    asked = 0;
    expect([what, leaseExpiry(l, Date.now(), false)]).toEqual([what, full]);
    expect([what, asked]).toEqual([what, 0]);
  }
  // Its pid is another process's by now: only a full look can see it, and the cheap one never calls it dead by guessing.
  const reused = lease({ pidStart: "utc Thu Dec 24 09:00:00 2026" });
  expect(leaseExpiry(reused)).toContain("another process");
  expect(leaseExpiry(reused, Date.now(), false)).toBeNull();

  const t = tempFactory();
  const play = { ...createPlay(t.f, "acme", "lookalikes off closed-won"), status: "ready" as const };
  const l = acquireLease(t.f, play, "run-1");
  if ("busy" in l) throw new Error("busy");
  asked = 0;
  expect(inspectRun(t.f, play, { ps: false })).toMatchObject({ state: "live" });
  expect(asked).toBe(0);
  l.release();
  t.cleanup();
});
