import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { FactoryError, nowIso, writeAtomic } from "./fsutil.ts";
import type { Factory } from "./factory.ts";
import { type PlayRef, refString } from "./play.ts";
import type { PlayState, StageAttempt } from "./schemas.ts";

/**
 * Run ownership. One process at a time runs a play: `advance()` holds an atomic lease file at
 * `<factory>/.greenware/locks/<client>--<id>.lock` for its whole run and refreshes its heartbeat every
 * 30 s. A play left `running` by a process that died (a Bash tool timeout, a closed terminal, a crash) is
 * *stale* and can be recovered; a live run is never touched except by an explicit `gw stop --force`.
 *
 * API for views (the CLI wires these; see also engine.ts `recoverInterrupted`, `interruptCurrentRun`):
 * - `acquireLease(f, ref, runId)` → `Lease` or `{ busy: LeaseInfo }`
 * - `inspectRun(f, play)` → `{ state: "idle" | "live" | "stale", lease?, reason }`
 * - `PlayBusyError` (a FactoryError with `.code = "play_busy"`, `.ref`, `.lease`): exit 4 in the CLI.
 */

/** How often a held lease refreshes its heartbeat. */
export const HEARTBEAT_MS = 30_000;
/** Another host's lease whose heartbeat is older than this is stale (on this host the pid decides). */
export const STALE_MS = 2 * 60_000;
/** How long a killed stage agent gets between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 5_000;

export interface LeaseInfo {
  pid: number;
  host: string;
  runId: string;
  startedAt: string;
  heartbeatAt: string;
}

export interface Lease {
  readonly ref: PlayRef;
  readonly path: string;
  readonly info: LeaseInfo;
  /** True while the lease file still names this run. */
  held(): boolean;
  /** Refresh the heartbeat. False (and the onLost callback) once another process has taken the lease. */
  heartbeat(): boolean;
  /** Stop the heartbeat and remove the lease file if it is still this run's. Idempotent. */
  release(): void;
}

/** Another live process runs this play. The CLI exits 4 on it. */
export class PlayBusyError extends FactoryError {
  readonly code = "play_busy";
  constructor(
    readonly ref: PlayRef,
    readonly lease: LeaseInfo,
    hint = `wait for it: gw wait ${refString(ref)}; or stop it: gw stop ${refString(ref)} --force --comment "<why>"`,
  ) {
    super(`${refString(ref)} is being run by pid ${lease.pid} on ${lease.host} since ${lease.startedAt} (heartbeat ${lease.heartbeatAt}); ${hint}`);
  }
}

export function hostName(): string {
  return hostname();
}

export function newRunId(): string {
  return `run-${Date.now().toString(36)}-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function leasePath(f: Factory, ref: PlayRef): string {
  return join(f.root, ".greenware", "locks", `${ref.client}--${ref.id}.lock`);
}

/** Linux keeps a dead child as a zombie until its parent reaps it; a zombie is not a live process. */
function procState(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
  } catch {
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return procState(pid) !== "Z";
}

/** Whether any live (non-zombie) process is left in process group `pgid`. */
export function groupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (!existsSync("/proc/self/stat")) return true;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // rest: state ppid pgrp …
      if (Number(rest[2]) === pgid && rest[0] !== "Z") return true;
    } catch {
      /* exited while scanning */
    }
  }
  return false;
}

/**
 * Send `signal` to process group `pgid`, falling back to the single process unless `groupOnly`. False if
 * nothing was there.
 */
export function signalGroup(pgid: number, signal: NodeJS.Signals, groupOnly = false): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    if (groupOnly) return false;
    try {
      process.kill(pgid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

/** SIGTERM a process group, wait up to `graceMs` for it to go, then SIGKILL it. Synchronous. */
export function killGroupSync(pgid: number, graceMs = KILL_GRACE_MS): boolean {
  if (!groupAlive(pgid)) return false;
  signalGroup(pgid, "SIGTERM");
  const until = Date.now() + graceMs;
  while (Date.now() < until && groupAlive(pgid)) Bun.sleepSync(50);
  if (groupAlive(pgid)) signalGroup(pgid, "SIGKILL");
  return true;
}

/** Wait (synchronously) up to `ms` for a process to exit. True if it is gone. */
export function waitForExitSync(pid: number, ms: number): boolean {
  const until = Date.now() + ms;
  while (Date.now() < until && pidAlive(pid)) Bun.sleepSync(50);
  return !pidAlive(pid);
}

export function readLease(f: Factory, ref: PlayRef): LeaseInfo | null {
  return readLeaseFile(leasePath(f, ref));
}

function readLeaseFile(path: string): LeaseInfo | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    const v = JSON.parse(text) as Partial<LeaseInfo>;
    if (typeof v.pid === "number" && typeof v.host === "string" && typeof v.runId === "string" && typeof v.heartbeatAt === "string") {
      return { pid: v.pid, host: v.host, runId: v.runId, startedAt: v.startedAt ?? v.heartbeatAt, heartbeatAt: v.heartbeatAt };
    }
  } catch {
    /* hand-edited or truncated: aged by its mtime below */
  }
  let mtime = nowIso();
  try {
    mtime = statSync(path).mtime.toISOString();
  } catch {
    /* gone */
  }
  return { pid: 0, host: "?", runId: "", startedAt: mtime, heartbeatAt: mtime };
}

/** Why a lease no longer protects a run (null while it does). Never says a fresh other-host lease is dead. */
export function leaseExpiry(lease: LeaseInfo, now = Date.now()): string | null {
  // On this host the pid is the truth: a live owner keeps its run even if a long synchronous step
  // (e.g. Publish) delayed its heartbeat. The heartbeat only decides for another host's lease.
  if (lease.host === hostName()) return pidAlive(lease.pid) ? null : `pid ${lease.pid} on ${lease.host} is gone`;
  const beat = Date.parse(lease.heartbeatAt);
  if (!Number.isFinite(beat) || now - beat > STALE_MS) return `no heartbeat from pid ${lease.pid} on ${lease.host} since ${lease.heartbeatAt}`;
  return null;
}

/** Create `path` with `content` only if it doesn't exist, atomically and never half-written. */
function createExclusive(path: string, content: string): boolean {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, content, { flag: "wx" });
  try {
    linkSync(tmp, path); // atomic: fails with EEXIST if another process created it first
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Leases this process holds, by lease path (for `interruptCurrentRun` in signal handlers). */
const HELD = new Map<string, Lease>();

/** The lease this process holds on a play, if any. */
export function heldLease(f: Factory, ref: PlayRef): Lease | null {
  const l = HELD.get(leasePath(f, ref));
  return l && l.held() ? l : null;
}

export interface AcquireOptions {
  /** Called once if a heartbeat finds another process has taken the lease. */
  onLost?: (reason: string) => void;
  heartbeatMs?: number;
}

/**
 * Take the play's run lease for `runId`. A lease left by a dead process on this host, or one whose
 * heartbeat is older than STALE_MS, is reclaimed; a live one returns `{ busy }`. Not reentrant: a second
 * acquire in the same process is busy too.
 */
export function acquireLease(f: Factory, ref: PlayRef, runId: string, opts: AcquireOptions = {}): Lease | { busy: LeaseInfo } {
  const path = leasePath(f, ref);
  mkdirSync(join(f.root, ".greenware", "locks"), { recursive: true });
  const ts = nowIso();
  const info: LeaseInfo = { pid: process.pid, host: hostName(), runId, startedAt: ts, heartbeatAt: ts };
  const body = `${JSON.stringify(info)}\n`;
  if (createExclusive(path, body)) return makeLease(ref, path, info, opts);
  const cur = readLeaseFile(path);
  if (cur && !leaseExpiry(cur)) return { busy: cur };

  // Reclaim a dead lease under a short mutex, so two reclaimers can't both win.
  const mutex = `${path}.reclaim`;
  if (!createExclusive(mutex, String(process.pid))) {
    let age = 0;
    try {
      age = Date.now() - statSync(mutex).mtimeMs;
    } catch {
      /* released meanwhile */
    }
    if (age < 10_000) return { busy: readLeaseFile(path) ?? cur ?? info };
    rmSync(mutex, { force: true }); // left by a process that died mid-reclaim
    if (!createExclusive(mutex, String(process.pid))) return { busy: readLeaseFile(path) ?? cur ?? info };
  }
  try {
    const again = readLeaseFile(path);
    if (again && !leaseExpiry(again)) return { busy: again };
    rmSync(path, { force: true });
    if (!createExclusive(path, body)) return { busy: readLeaseFile(path) ?? info };
    return makeLease(ref, path, info, opts);
  } finally {
    rmSync(mutex, { force: true });
  }
}

/**
 * Run `fn` as the only process changing this play. A process that already holds the play's lease (a run that
 * auto-approves its own gate) runs `fn` inside it; otherwise the lease is taken for the call and released after,
 * and a live holder makes it throw PlayBusyError. `fn` must read the play's state itself, so it sees what the
 * previous holder saved.
 */
export function withPlayLease<T>(f: Factory, ref: PlayRef, fn: () => T): T {
  if (heldLease(f, ref)) return fn();
  const lease = acquireLease(f, ref, newRunId());
  if ("busy" in lease) throw new PlayBusyError(ref, lease.busy);
  try {
    return fn();
  } finally {
    lease.release();
  }
}

function makeLease(ref: PlayRef, path: string, info: LeaseInfo, opts: AcquireOptions): Lease {
  let timer: ReturnType<typeof setInterval> | null = null;
  let lost = false;
  const lease: Lease = {
    ref: { client: ref.client, id: ref.id },
    path,
    info,
    held() {
      const cur = readLeaseFile(path);
      return Boolean(cur && cur.runId === info.runId && cur.pid === info.pid && cur.host === info.host);
    },
    heartbeat() {
      if (lost) return false;
      if (!lease.held()) {
        lost = true;
        if (timer) clearInterval(timer);
        HELD.delete(path);
        opts.onLost?.("another process took over this play's run lease");
        return false;
      }
      info.heartbeatAt = nowIso();
      writeAtomic(path, `${JSON.stringify(info)}\n`);
      return true;
    },
    release() {
      if (timer) clearInterval(timer);
      timer = null;
      if (HELD.get(path) === lease) HELD.delete(path);
      if (!lost && lease.held()) rmSync(path, { force: true });
      lost = true;
    },
  };
  timer = setInterval(() => lease.heartbeat(), opts.heartbeatMs ?? HEARTBEAT_MS);
  timer.unref?.();
  HELD.set(path, lease);
  return lease;
}

/** The attempt the play's current stage has open (started, not ended), if any. */
export function openAttempt(play: PlayState): StageAttempt | undefined {
  const last = [...play.attempts].reverse().find((a) => a.stage === play.stage);
  return last && !last.endedAt ? last : undefined;
}

export interface RunInspection {
  /** idle: no run in progress · live: a live process runs it · stale: `running`, but nobody is. */
  state: "idle" | "live" | "stale";
  lease?: LeaseInfo;
  reason: string;
}

/**
 * Whether a play's run is live, stale or idle. Stale = the play is `running` and there is no lease, or the
 * lease's process is gone (same host), or (another host) its heartbeat is older than STALE_MS, or it belongs to a
 * different run than the open attempt. A fresh lease on another host is always live: this never guesses
 * about a process it can't see.
 */
export function inspectRun(f: Factory, play: PlayState): RunInspection {
  const lease = readLease(f, play) ?? undefined;
  const expiry = lease ? leaseExpiry(lease) : null;
  if (play.status !== "running") {
    if (lease && !expiry) return { state: "live", lease, reason: `pid ${lease.pid} on ${lease.host} is advancing it` };
    return { state: "idle", lease, reason: `${play.status}; no run in progress` };
  }
  if (!lease) return { state: "stale", reason: "no process holds its run lease" };
  if (expiry) return { state: "stale", lease, reason: expiry };
  const open = openAttempt(play);
  if (open?.runId && open.runId !== lease.runId) {
    return { state: "stale", lease, reason: `its open attempt belongs to run ${open.runId}, but the lease is ${lease.runId}` };
  }
  return { state: "live", lease, reason: `pid ${lease.pid} on ${lease.host} is running it` };
}

/**
 * Every play with a live run lease in this factory (a run holds one for its whole length, and a Build test holds a
 * second, short one), by play ref. Stale leases are left out: nothing is running behind them.
 */
export function liveRuns(f: Pick<Factory, "root">): Array<{ ref: string; lease: LeaseInfo }> {
  const dir = join(f.root, ".greenware", "locks");
  if (!existsSync(dir)) return [];
  const runs = new Map<string, LeaseInfo>();
  for (const name of readdirSync(dir)) {
    const m = name.match(/^(.+?)--(.+?)(?:\.build-test)?\.lock$/);
    if (!m) continue;
    const lease = readLeaseFile(join(dir, name));
    if (lease && !leaseExpiry(lease)) runs.set(m[1] + "/" + m[2], lease);
  }
  return [...runs].map(([ref, lease]) => ({ ref, lease })).sort((a, b) => a.ref.localeCompare(b.ref));
}

/** Remove a lease file whatever it holds (after its owner was killed by `gw stop --force`). */
export function breakLease(f: Factory, ref: PlayRef): void {
  rmSync(leasePath(f, ref), { force: true });
}
