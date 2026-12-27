import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { createPlay, loadPlay, savePlay } from "../src/core/play.ts";
import { acquireLease, bootId, hostName, inspectRun, type Lease, leaseExpiry, leasePath, pidAlive, procStartTime, readLease, STALE_MS } from "../src/core/lease.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { stranger } from "./run-helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
const held: Lease[] = [];
afterEach(() => {
  for (const l of held.splice(0)) l.release();
  t?.cleanup();
});

function take(ref: { client: string; id: string }, runId: string): Lease {
  const got = acquireLease(t.f, ref, runId);
  if ("busy" in got) throw new Error(`busy: ${JSON.stringify(got.busy)}`);
  held.push(got);
  return got;
}

/** A pid that just exited (so nothing runs under it). */
function deadPid(): number {
  const p = Bun.spawnSync(["true"]);
  return p.pid;
}

function writeLease(ref: { client: string; id: string }, info: Record<string, unknown>): void {
  writeFileSync(leasePath(t.f, ref), JSON.stringify(info));
}

test("one lease per play: a second acquire is busy until the first is released", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const a = take(ref, "run-a");
  expect(leasePath(t.f, ref)).toBe(`${t.f.root}/.greenware/locks/acme--${ref.id}.lock`);
  const b = acquireLease(t.f, ref, "run-b");
  expect("busy" in b && b.busy.runId).toBe("run-a");
  expect("busy" in b && b.busy.pid).toBe(process.pid);
  a.release();
  expect(readLease(t.f, ref)).toBeNull();
  const c = take(ref, "run-c");
  expect(c.held()).toBe(true);
});

test("a lease left by a dead process on this host is reclaimed", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const ts = new Date().toISOString();
  take(ref, "tmp").release(); // creates the locks folder
  writeLease(ref, { pid: deadPid(), host: hostName(), runId: "old", startedAt: ts, heartbeatAt: ts });
  const l = take(ref, "new");
  expect(readLease(t.f, ref)!.runId).toBe("new");
  expect(l.held()).toBe(true);
});

test("another host's lease with a fresh heartbeat is live, never stale; an old heartbeat makes it reclaimable", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  take(ref, "tmp").release();
  const fresh = new Date().toISOString();
  // pid 1 on another host: this machine can't see it, so only the heartbeat counts.
  writeLease(ref, { pid: deadPid(), host: "elsewhere.example", runId: "r1", startedAt: fresh, heartbeatAt: fresh });
  const play = savePlay(t.f, {
    ...loadPlay(t.f, ref),
    status: "running",
    attempts: [{ stage: "decompose", attempt: 1, startedAt: fresh, errors: [], runner: "headless", runId: "r1", owner: { pid: 4242, host: "elsewhere.example" } }],
  });
  expect(inspectRun(t.f, play).state).toBe("live");
  expect("busy" in acquireLease(t.f, ref, "mine")).toBe(true);

  const old = new Date(Date.now() - STALE_MS - 5_000).toISOString();
  writeLease(ref, { pid: 1, host: "elsewhere.example", runId: "r1", startedAt: old, heartbeatAt: old });
  const r = inspectRun(t.f, play);
  expect(r.state).toBe("stale");
  expect(r.reason).toContain("no heartbeat");
  take(ref, "mine");
});

test("on this host a live owner keeps its run even when its heartbeat is old (a long synchronous step)", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  take(ref, "tmp").release();
  const old = new Date(Date.now() - STALE_MS - 60_000).toISOString();
  writeLease(ref, { pid: process.pid, host: hostName(), runId: "r1", startedAt: old, heartbeatAt: old, bootId: bootId(), pidStart: procStartTime(process.pid) });
  const play = savePlay(t.f, {
    ...loadPlay(t.f, ref),
    status: "running",
    attempts: [{ stage: "publish", attempt: 1, startedAt: old, errors: [], runner: "headless", runId: "r1", owner: { pid: process.pid, host: hostName() } }],
  });
  expect(inspectRun(t.f, play).state).toBe("live");
  expect("busy" in acquireLease(t.f, ref, "mine")).toBe(true);
});

test("inspectRun: idle when not running, stale without a lease or for another run, live for the attempt's own run", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const ts = new Date().toISOString();
  expect(inspectRun(t.f, loadPlay(t.f, ref)).state).toBe("idle");
  const running = savePlay(t.f, {
    ...loadPlay(t.f, ref),
    status: "running",
    attempts: [{ stage: "decompose", attempt: 1, startedAt: ts, errors: [], runner: "headless", runId: "r1", owner: { pid: process.pid, host: hostName() } }],
  });
  expect(inspectRun(t.f, running)).toMatchObject({ state: "stale", reason: "no process holds its run lease" });
  const l = take(ref, "r2");
  expect(inspectRun(t.f, running).state).toBe("stale"); // the lease is for another run
  l.release();
  take(ref, "r1");
  expect(inspectRun(t.f, running).state).toBe("live");
});

test("a heartbeat refreshes the lease; once another process has taken it, heartbeat reports the loss", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  let lostWhy = "";
  const got = acquireLease(t.f, ref, "r1", { onLost: (why) => (lostWhy = why) });
  if ("busy" in got) throw new Error("busy");
  held.push(got);
  const before = readLease(t.f, ref)!.heartbeatAt;
  Bun.sleepSync(5);
  expect(got.heartbeat()).toBe(true);
  expect(readLease(t.f, ref)!.heartbeatAt > before).toBe(true);
  const raw = JSON.parse(readFileSync(leasePath(t.f, ref), "utf8"));
  writeFileSync(leasePath(t.f, ref), JSON.stringify({ ...raw, runId: "someone-else" }));
  expect(got.heartbeat()).toBe(false);
  expect(lostWhy).toContain("took over");
  got.release(); // not ours any more: left in place
  expect(readLease(t.f, ref)!.runId).toBe("someone-else");
});

test("a taken lease records this boot and the owner's process start time", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  take(ref, "r1");
  const info = readLease(t.f, ref)!;
  expect(info.bootId).toBe(bootId());
  expect(info.pidStart).toBe(procStartTime(process.pid));
});

test("a lease from a previous boot is gone even while its pid is live", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  take(ref, "tmp").release();
  const ts = new Date().toISOString();
  writeLease(ref, { pid: process.pid, host: hostName(), runId: "old", startedAt: ts, heartbeatAt: ts, bootId: "a-previous-boot", pidStart: procStartTime(process.pid) });
  expect(leaseExpiry(readLease(t.f, ref)!)).toContain("before this host booted");
  const l = take(ref, "new");
  expect(l.held()).toBe(true);
  expect(readLease(t.f, ref)!.runId).toBe("new");
});

test("a lease written before boot ids were kept, older than this boot, is gone", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  take(ref, "tmp").release();
  const beforeBoot = new Date(Date.now() - (uptime() + 600) * 1000).toISOString();
  writeLease(ref, { pid: process.pid, host: hostName(), runId: "old", startedAt: beforeBoot, heartbeatAt: new Date().toISOString() });
  expect(leaseExpiry(readLease(t.f, ref)!)).toContain("before this host booted");
  expect(readLease(t.f, ref)!.runId).toBe("old"); // the record alone says so
  expect(take(ref, "new").held()).toBe(true);
});

test("a lease naming this host's live but unrelated pid is taken over, and the pid is left alone", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const s = stranger();
  try {
    take(ref, "tmp").release();
    const ts = new Date().toISOString();
    // A run whose pid was reused: the pid is alive, but its start time is not the one the lease recorded.
    writeLease(ref, { pid: s.pid, host: hostName(), runId: "old", startedAt: ts, heartbeatAt: ts, bootId: bootId(), pidStart: "0" });
    const play = savePlay(t.f, {
      ...loadPlay(t.f, ref),
      status: "running",
      attempts: [
        { stage: "decompose", attempt: 1, startedAt: ts, errors: [], runner: "headless", runId: "old", owner: { pid: s.pid, host: hostName(), bootId: bootId(), start: "0" }, childPid: s.pid, childStart: "0" },
      ],
    });
    expect(inspectRun(t.f, play)).toMatchObject({ state: "stale", reason: expect.stringContaining("another process") });
    expect(take(ref, "new").held()).toBe(true);
    expect(readLease(t.f, ref)!.runId).toBe("new");
    expect(pidAlive(s.pid)).toBe(true);
  } finally {
    s.stop();
  }
});

test("a run that ends between reading the play and its lease isn't called cut short", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const lease = take(ref, "run-a");
  const read = savePlay(t.f, { ...loadPlay(t.f, ref), status: "running" });
  savePlay(t.f, { ...read, status: "ready" });
  lease.release();
  expect(inspectRun(t.f, read).state).toBe("idle");
  // One that is still running by its own account, with nobody behind it, was.
  savePlay(t.f, read);
  expect(inspectRun(t.f, read).state).toBe("stale");
});
