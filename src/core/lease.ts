import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { dirname, join } from "node:path";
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
  /** The boot this lease was taken in. A lease from an earlier boot is dead whatever pid exists now. Absent on older files. */
  bootId?: string;
  /** The owner process's start time, so a reused pid is never mistaken for the run. Absent on older files. */
  pidStart?: string | null;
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

let boot: string | null = null;

/**
 * This host boot's identity. A lease or attempt recorded in an earlier boot is dead, whatever pid it names now:
 * after a reboot a pid can belong to a completely unrelated process. Stable across processes on this boot.
 */
export function bootId(): string {
  if (boot !== null) return boot;
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (id) return (boot = id);
  } catch {
    /* not Linux */
  }
  // Elsewhere: the boot instant from uptime, floored to the second so each process on this boot agrees.
  boot = `boot-${Math.floor((Date.now() - uptime() * 1000) / 1000)}`;
  return boot;
}

/** A record with no boot id that predates this boot, with slack for uptime's one-second granularity. */
function recordedBeforeBoot(iso: string, now = Date.now()): boolean {
  const at = Date.parse(iso);
  return Number.isFinite(at) && at < now - uptime() * 1000 - 10_000;
}

/**
 * A process's start time, stable for the process's whole life and never equal for a later process that reuses the
 * pid: Linux's `starttime` ticks since boot, else `ps`'s start stamp. Null where neither is readable, which makes
 * the process unidentifiable, so nothing recorded with it is ever signalled.
 */
export function procStartTime(pid: number, ps = true): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // rest: state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
    return rest[19] ?? null;
  } catch {
    /* no /proc: try ps */
  }
  if (!ps) return null;
  try {
    const r = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 5_000 });
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

/** A recorded process: who it claims to be, and how to tell it from whatever holds its pid now. */
export interface ProcessRef {
  pid: number;
  host: string;
  /** The boot it ran in; absent on records written before this was kept. */
  bootId?: string;
  /** Its start time; a reused pid never matches it. */
  start?: string | null;
}

/**
 * Whether a recorded process is still the very process recorded: on this host, in this boot, with the same start
 * time. A record without a start time can't be identified, so it is never treated as that process.
 */
export function sameProcess(rec: ProcessRef | undefined): boolean {
  if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 0) return false;
  if (rec.host !== hostName()) return false;
  if (rec.bootId && rec.bootId !== bootId()) return false;
  if (!rec.start) return false;
  return pidAlive(rec.pid) && procStartTime(rec.pid) === rec.start;
}

/**
 * The stage agent's process group, while the open attempt still names the process it started. Null when the record
 * can't be identified (an older attempt, another boot, a reused pid), so recovery never signals a stranger.
 */
export function attemptChild(attempt: StageAttempt | undefined): number | null {
  if (!attempt?.childPid || !attempt.childStart || !attempt.owner) return null;
  const rec: ProcessRef = { pid: attempt.childPid, host: attempt.owner.host, bootId: attempt.owner.bootId, start: attempt.childStart };
  return sameProcess(rec) ? attempt.childPid : null;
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
      return {
        pid: v.pid,
        host: v.host,
        runId: v.runId,
        startedAt: v.startedAt ?? v.heartbeatAt,
        heartbeatAt: v.heartbeatAt,
        ...(typeof v.bootId === "string" ? { bootId: v.bootId } : {}),
        ...(typeof v.pidStart === "string" ? { pidStart: v.pidStart } : {}),
      };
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
export function leaseExpiry(lease: LeaseInfo, now = Date.now(), ps = true): string | null {
  // On this host the pid is the truth, but only once we know the pid is the same process: a lease from an earlier
  // boot, or one whose pid now belongs to another process, protects nothing.
  if (lease.host === hostName()) {
    if (lease.bootId ? lease.bootId !== bootId() : recordedBeforeBoot(lease.startedAt, now)) return `it was recorded before this host booted (pid ${lease.pid} on ${lease.host})`;
    if (!pidAlive(lease.pid)) return `pid ${lease.pid} on ${lease.host} is gone`;
    const start = lease.pidStart ? procStartTime(lease.pid, ps) : null;
    if (lease.pidStart && start !== lease.pidStart && (ps || start !== null)) return `pid ${lease.pid} on ${lease.host} now belongs to another process`;
    return null;
  }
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
  /** Another file than the play's run lease. */
  path?: string;
  /** What else frees the lease of a live process. */
  dead?: (holder: LeaseInfo) => boolean;
}

/**
 * Take the play's run lease for `runId`. A lease left by a dead process on this host, or one whose
 * heartbeat is older than STALE_MS, is reclaimed; a live one returns `{ busy }`. Not reentrant: a second
 * acquire in the same process is busy too.
 */
export function acquireLease(f: Factory, ref: PlayRef, runId: string, opts: AcquireOptions = {}): Lease | { busy: LeaseInfo } {
  const path = opts.path ?? leasePath(f, ref);
  mkdirSync(dirname(path), { recursive: true });
  const ts = nowIso();
  const info: LeaseInfo = { pid: process.pid, host: hostName(), runId, startedAt: ts, heartbeatAt: ts, bootId: bootId(), pidStart: procStartTime(process.pid) };
  const body = `${JSON.stringify(info)}\n`;
  if (createExclusive(path, body)) return makeLease(ref, path, info, opts);
  const cur = readLeaseFile(path);
  const holds = (x: LeaseInfo) => !leaseExpiry(x) && !opts.dead?.(x);
  if (cur && holds(cur)) return { busy: cur };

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
    if (again && holds(again)) return { busy: again };
    rmSync(path, { force: true });
    if (!createExclusive(path, body)) return { busy: readLeaseFile(path) ?? info };
    return makeLease(ref, path, info, opts);
  } finally {
    rmSync(mutex, { force: true });
  }
}

/**
 * Who drives a play in Herdr (`gw watch --drive`), from the moment that process is up until it ends (ORCHID-781): the only
 * proof that a play whose window was opened is run by somebody, and what keeps a window that wakes up late from driving it
 * too. Not in the locks folder: a driver between stages holds nothing an update has to wait for.
 */
const driverPath = (f: Pick<Factory, "root">, ref: PlayRef): string => join(f.root, ".greenware", "drivers", `${ref.client}--${ref.id}.json`);

/** Whether a process of this host is paused (Ctrl-Z in a window of another kind, `kill -STOP`): alive, and doing nothing until somebody lets it go on. */
function paused({ pid, host }: LeaseInfo, ps: boolean): boolean {
  if (host !== hostName()) return false;
  const state = procState(pid) ?? (ps && !existsSync("/proc/self/stat") ? spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", timeout: 5_000 }).stdout?.trim()[0] : null);
  return state === "T";
}

const liveDriver = (f: Pick<Factory, "root">, ref: PlayRef, ps: boolean): LeaseInfo | null => {
  const d = readLeaseFile(driverPath(f, ref));
  return d && !leaseExpiry(d, Date.now(), ps) ? d : null;
};

/** The live process that drives a play, or null; a paused one drives nothing. `ps: false`, as in inspectRun, is for a look every second. */
export function driverOf(f: Pick<Factory, "root">, ref: PlayRef, { ps = true }: { ps?: boolean } = {}): LeaseInfo | null {
  const d = liveDriver(f, ref, ps);
  return d && !paused(d, ps) ? d : null;
}

/** The process that drives a play when it is there and paused, or null. */
export function pausedDriver(f: Pick<Factory, "root">, ref: PlayRef, { ps = true }: { ps?: boolean } = {}): LeaseInfo | null {
  const d = liveDriver(f, ref, ps);
  return d && paused(d, ps) ? d : null;
}

/** Report in as the play's driver, or null while another process is. A paused one loses the play: once it goes on, it sees that its claim is gone (Lease.held). */
export function claimDriver(f: Factory, ref: PlayRef): Lease | null {
  const lease = acquireLease(f, ref, newRunId(), { path: driverPath(f, ref), dead: (cur) => paused(cur, true) });
  return "busy" in lease ? null : lease;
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
 * Whether a play's run is live, stale or idle. Stale = the play is `running` and there is no lease, or the lease's
 * process is gone, belongs to an earlier boot, or has had its pid reused (same host), or (another host) its
 * heartbeat is older than STALE_MS, or it belongs to a different run than the open attempt. A fresh lease on another
 * host is always live: this never guesses about a process it can't see. `ps: false` is for a look every second: where
 * there is no /proc (macOS) it starts no `ps`, so it sees that a process is gone, but not that its pid was reused.
 */
export function inspectRun(f: Factory, play: PlayState, { ps = true }: { ps?: boolean } = {}): RunInspection {
  const lease = readLease(f, play) ?? undefined;
  const expiry = lease ? leaseExpiry(lease, Date.now(), ps) : null;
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
 * A `ready` play whose run was cut short, with nothing running it: it says so, or it still has the lease of a process
 * that is gone (killed between two stages). A play that is only waiting its turn has neither.
 */
export function cutShort(f: Factory, play: PlayState): boolean {
  if (play.status !== "ready") return false;
  const run = inspectRun(f, play);
  return run.state === "idle" && (Boolean(run.lease) || Boolean(play.statusMessage?.startsWith("Interrupted: ")));
}

/** A `ready` play may stand this long before gw says that nobody runs it: its window needs a moment to come up. */
export const UNRUN_AFTER_MS = 60_000;

/**
 * A `ready` play in a factory that runs on Herdr, where a window drives every play, with no process driving it: nothing
 * will start it. Elsewhere `ready` is a queue (`gw idea --no-run`, then `gw run` from cron), so only cutShort tells there.
 */
export function unrun(f: Factory, play: PlayState, now = Date.now()): boolean {
  return play.status === "ready" && f.config.runner === "herdr" && now - Date.parse(play.updatedAt) > UNRUN_AFTER_MS && inspectRun(f, play, { ps: false }).state === "idle" && !driverOf(f, play, { ps: false });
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
    if (!m || name.startsWith("--")) continue; // no client: a lock on Herdr's windows (herdr/layout.ts), not a run
    const lease = readLeaseFile(join(dir, name));
    if (lease && !leaseExpiry(lease)) runs.set(m[1] + "/" + m[2], lease);
  }
  return [...runs].map(([ref, lease]) => ({ ref, lease })).sort((a, b) => a.ref.localeCompare(b.ref));
}

/** Remove a lease file whatever it holds (after its owner was killed by `gw stop --force`). */
export function breakLease(f: Factory, ref: PlayRef): void {
  rmSync(leasePath(f, ref), { force: true });
}
