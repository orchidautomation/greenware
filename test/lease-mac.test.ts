import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { hostname, uptime } from "node:os";
import { bootId, type LeaseInfo, leaseExpiry, machine, mayStillRun, onThisHost, procStartTime, rereadBoot, sameProcess, STALE_MS } from "../src/core/lease.ts";

/**
 * Who a recorded run is on a Mac, which has no /proc (ORCHID-759): the boot comes from sysctl and a process's start
 * from ps. `machine` stands in for one here; the commands themselves can only be tried on a Mac.
 */
const real = { ...machine };
const HOST = "studio.local";
const SESSION = "7C1D0C4E-1111-2222-3333-444455556666";
/** What ps answers for this test's own live process. */
let ps: { utc: string | null; local: string | null; state: string };

beforeEach(() => {
  ps = { utc: "Fri Dec 25 17:00:00 2026", local: "Fri 25 Dec 12:00:00 2026", state: "S+" };
  Object.assign(machine, {
    proc: "/nonexistent/proc",
    hostname: () => HOST,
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
    machine.uptime = () => real.uptime() + 3600;
    rereadBoot();
    expect(leaseExpiry(l)).toBeNull();
    expect(sameProcess(asRef(l))).toBe(true);
  });

  test("when sysctl can't be read: two estimates of one boot differ, and the start time decides", () => {
    machine.bootSession = () => null;
    rereadBoot();
    const l = lease();
    expect(l.bootId).toStartWith("boot-");
    machine.uptime = () => real.uptime() + 1.5;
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
    expect(leaseExpiry(lease({ bootId: "boot-1", pidStart: null, startedAt: ago(uptime() * 1000 + 60_000) }))).toContain("before this host booted");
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
