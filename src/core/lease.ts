import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { dirname, join } from "node:path";
import { FactoryError, nowIso } from "./fsutil.ts";
import type { Factory } from "./factory.ts";
import { loadPlay, type PlayRef, refString } from "./play.ts";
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
  /** Until when its process may be unable to refresh it, because it waits for one long Clay call. Absent on older files. */
  quietUntil?: string;
  /** The boot this lease was taken in. A lease from an earlier boot is dead whatever pid exists now. Absent on older files. */
  bootId?: string;
  /** The owner process's start time, so a reused pid is never mistaken for the run. Absent on older files. */
  pidStart?: string | null;
  /** Set where a taker is told who is in its way: this process runs nothing, it stopped part way through clearing an earlier lock. Never written. */
  clearing?: true;
  /** Set where a taker is told who is in its way and the lock file can't be read: which file. Never written. */
  unread?: string;
}

export interface Lease {
  readonly ref: PlayRef;
  readonly path: string;
  readonly info: LeaseInfo;
  /** True while the lease file still names this run. */
  held(): boolean;
  /** Refresh the heartbeat, saying for how long the next one may be late. False (and the onLost callback) once another process has taken the lease. */
  heartbeat(quietMs?: number): boolean;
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
    const stuck = clearingHint(lease);
    super(
      stuck
        ? `${refString(ref)} can't be taken yet: ${holderName(lease)} began to clear an earlier run's lock at ${lease.startedAt} and hasn't finished${unsure(lease)}. ${stuck}`
        : `${refString(ref)} is being run by ${holderName(lease)} since ${lease.startedAt} (heartbeat ${lease.heartbeatAt})${unsure(lease)}; ${hint}`,
    );
  }
}

/** Who has a lock, for a message. A process whose claim or lease was cut short, or is still being written, is not known. */
export const holderName = (lease: LeaseInfo): string => (lease.pid ? `pid ${lease.pid} on ${lease.host}` : lease.unread ? `a process gw can't name (${lease.unread} can't be read)` : "another gw process");

/** A process id for --json: null when it isn't known, never 0, which `kill` takes for the caller's own process group. */
export const knownPid = (pid: number | null | undefined): number | null => pid || null;

/** What a person does about a process that stopped part way through clearing a lock, or null when it is not that. */
export function clearingHint(lease: LeaseInfo): string | null {
  if (!lease.clearing) return null;
  if (!lease.pid) return `Wait ${RECLAIM_MS / 1000} seconds, then run this again`;
  if (!onThisHost(lease)) return `It is on another computer: wait ${STALE_MS / 60_000} minutes, then run this again`;
  const look = leaseDoubt(lease) ? `See whether it is gw first: ps -p ${lease.pid} -o command=. If it is, a` : "A";
  return `${look} person lets it go on with: kill -CONT ${lease.pid} (it may be suspended). If that doesn't help, end it with: kill -9 ${lease.pid}. Then run this again`;
}

export function hostName(): string {
  return machine.hostname();
}

export function newRunId(): string {
  return `run-${Date.now().toString(36)}-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function leasePath(f: Factory, ref: PlayRef): string {
  return join(f.root, ".greenware", "locks", `${ref.client}--${ref.id}.lock`);
}

/** What this machine can say about its boot and its processes. Linux has /proc; a Mac has sysctl and ps. Tests replace it to stand in for a Mac. */
export const machine = {
  proc: "/proc",
  hostname,
  uptime,
  /** macOS's id for this boot, new on every boot and untouched by a clock change. */
  bootSession(): string | null {
    if (process.platform !== "darwin") return null;
    return answer(() => spawnSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { ...ASK, cwd: "/" }));
  },
  /** `ps`'s state and start stamp for a pid, in the caller's locale and time zone, or in fixed ones. */
  ps(pid: number, fixed: boolean): string | null {
    const env = fixed ? { ...process.env, LC_ALL: "C", TZ: "UTC" } : process.env;
    return answer(() => spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat=", "-o", "lstart="], { ...ASK, cwd: "/", env }));
  },
};

/**
 * How the two system programs above are asked. Each is named by its full path and starts in `/`, so neither a PATH nor
 * a file in a play's folder decides what runs, and one that hangs is killed.
 */
const ASK = { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" } as const;

/** What a program printed, or null when it is missing, was refused, failed or took too long: then it has said nothing. */
function answer(ask: () => { status: number | null; stdout: string }): string | null {
  try {
    const r = ask();
    return (r.status === 0 && r.stdout.trim()) || null;
  } catch {
    return null;
  }
}

/** Linux keeps a dead child as a zombie until its parent reaps it; a zombie is not a live process. */
function procState(pid: number): string | null {
  try {
    const stat = readFileSync(`${machine.proc}/${pid}/stat`, "utf8");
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

/** Ids read from a clock (`boot-<second>`), as earlier versions of gw wrote on a Mac. Two on one boot can differ, so they never prove a reboot. */
const ESTIMATED = "boot-";
/** Ids macOS gives the boot itself. */
const MAC_SESSION = "session-";
const UUID = /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i;

/**
 * This host boot's identity. A lease or attempt recorded in an earlier boot is dead, whatever pid it names now:
 * after a reboot a pid can belong to a completely unrelated process. Stable across processes on this boot.
 */
export function bootId(): string {
  if (boot !== null) return boot;
  try {
    const id = readFileSync(join(machine.proc, "sys/kernel/random/boot_id"), "utf8").trim();
    if (id) return (boot = id);
  } catch {
    /* not Linux */
  }
  // Anything but a UUID isn't the boot's id: taken for one, it would prove a reboot that never happened.
  const session = machine.bootSession();
  // Neither: the boot instant from uptime. The clock moves under it, so it is kept for people to read and proves nothing.
  boot = session && UUID.test(session) ? `${MAC_SESSION}${session}` : `${ESTIMATED}${Math.floor((Date.now() - machine.uptime() * 1000) / 1000)}`;
  return boot;
}

/** Forgets the boot id already read. For tests that change `machine`. */
export function rereadBoot(): void {
  boot = null;
}

/** Whether two boot ids can be compared: both read from the system, the same way. */
function comparable(a: string, b: string): boolean {
  const kind = (id: string) => [ESTIMATED, MAC_SESSION].find((k) => id.startsWith(k)) ?? "linux";
  return kind(a) === kind(b) && kind(a) !== ESTIMATED;
}

/**
 * Whether a record was made on this machine. A Mac's name changes with the network it is on, so the same boot session
 * counts too; a Linux boot id doesn't, because containers with their own pids share it.
 */
export function onThisHost(rec: { host: string; bootId?: string }): boolean {
  return rec.host === hostName() || (rec.bootId?.startsWith(MAC_SESSION) === true && rec.bootId === bootId());
}

/** Whether a record from a Mac could be this one's under another name, because macOS didn't say which boot this is. */
function mayBeThisHost(rec: { bootId?: string }): boolean {
  return rec.bootId?.startsWith(MAC_SESSION) === true && bootId().startsWith(ESTIMATED);
}

/** A record with no usable boot id or start time that predates this boot, with slack for uptime's one-second granularity. */
function recordedBeforeBoot(iso: string, now = Date.now()): boolean {
  const at = Date.parse(iso);
  return Number.isFinite(at) && at < now - machine.uptime() * 1000 - 10_000;
}

/** Marks a start stamp `ps` gave in fixed locale and time zone; earlier gw wrote it in whatever the shell or cron had. */
const FIXED = "utc ";

/**
 * A process's start time, stable for the process's whole life and never equal for a later process that reuses the
 * pid: Linux's `starttime` ticks since boot, else `ps`'s start stamp. Null where neither is readable, which makes
 * the process unidentifiable, so nothing recorded with it is ever signalled.
 */
export function procStartTime(pid: number, ps = true): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`${machine.proc}/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // rest: state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
    return rest[19] ?? null;
  } catch {
    /* no /proc: try ps */
  }
  if (!ps) return null;
  const start = PS_FIXED.exec(machine.ps(pid, true) ?? "")?.[1];
  return start ? `${FIXED}${start}` : null;
}

/**
 * What `ps` prints for one live process: its state, then when it started. An answer in any other shape says nothing
 * about the process, so it never makes a live one look like another or like a dead one.
 */
const PS_FIXED = /^\S+\s+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d\d:\d\d:\d\d \d{4})$/;
/** The same in the caller's own locale, where only the time of day has a known shape. */
const PS_LOCAL = /^\S+\s+(\S.*\d\d?[:.]\d\d[:.]\d\d.*)$/;
/** A dead child its parent hasn't reaped: state Z with ps's flags, and a start time or nothing after it. */
const PS_ZOMBIE = /^Z[+<>AELNSsVWX]*(\s+(-|\S.*\d\d:\d\d:\d\d \d{4}))?$/;

/**
 * Whether the live process `pid` is the one a start time was recorded for. "unmatched" when an older gw wrote the
 * stamp and it isn't this shell's: another process, or the same one seen from another locale or time zone. "unknown"
 * when this machine can't say: `ps` is missing, refused (a sandbox) or slow, answers in a shape gw doesn't know, or
 * was not to be asked (`ps` false).
 */
function identity(pid: number, start: string, ps = true): "same" | "other" | "unmatched" | "unknown" {
  // Without /proc only ps can tell a dead child its parent hasn't reaped yet from a live process.
  if (ps && !existsSync(join(machine.proc, "self/stat")) && PS_ZOMBIE.test(machine.ps(pid, true) ?? "")) return "other";
  const now = procStartTime(pid, ps);
  if (now === null) return "unknown";
  if (now === start) return "same";
  if (!now.startsWith(FIXED) || start.startsWith(FIXED)) return "other";
  const local = PS_LOCAL.exec(machine.ps(pid, false) ?? "")?.[1]?.trim();
  return local === undefined ? "unknown" : local === start ? "same" : "unmatched";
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
  if (!onThisHost(rec)) return false;
  if (rec.bootId && comparable(rec.bootId, bootId()) && rec.bootId !== bootId()) return false;
  if (!rec.start) return false;
  return pidAlive(rec.pid) && identity(rec.pid, rec.start) === "same";
}

/** Whether a process recorded on this host may still be running: false only when its boot, pid or start time says it isn't. */
export function mayStillRun(rec: ProcessRef, ps = true): boolean {
  if (rec.bootId && comparable(rec.bootId, bootId()) && rec.bootId !== bootId()) return false;
  return pidAlive(rec.pid) && (!rec.start || identity(rec.pid, rec.start, ps) !== "other");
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
  if (!existsSync(join(machine.proc, "self/stat"))) return true;
  for (const name of readdirSync(machine.proc)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`${machine.proc}/${name}/stat`, "utf8");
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

/**
 * Who a record's process is, in the fields the record carries. Linux's boot id and start time go where every gw reads
 * them. A Mac's go in fields of their own: gw up to v0.20.1 compares `bootId` and `start` with its own clock, locale and
 * time zone, and one still in memory after an update would take a live run for a dead one. Without them it goes by the pid.
 */
export function identityFields(boot: string | undefined = bootId(), start: string | null | undefined = procStartTime(process.pid)): { bootId?: string; start?: string | null; macBoot?: string; macStart?: string } {
  if (boot && [ESTIMATED, MAC_SESSION].some((k) => boot.startsWith(k))) return { macBoot: boot, ...(start ? { macStart: start } : {}) };
  return { ...(boot ? { bootId: boot } : {}), start };
}

/** The same two back from a record, whichever fields hold them. */
export function readIdentity(rec: { bootId?: unknown; start?: unknown; macBoot?: unknown; macStart?: unknown }): { bootId?: string; start?: string } {
  const text = (...of: unknown[]) => of.find((x) => typeof x === "string") as string | undefined;
  const [boot, start] = [text(rec.macBoot, rec.bootId), text(rec.macStart, rec.start)];
  return { ...(boot ? { bootId: boot } : {}), ...(start ? { start } : {}) };
}

/** A lease as its file holds it: `pidStart` is the process's start. */
function leaseText({ bootId: boot, pidStart, ...rest }: LeaseInfo): string {
  const { start, ...who } = identityFields(boot ?? "", pidStart ?? null);
  return `${JSON.stringify({ ...rest, ...who, ...(who.macBoot ? {} : { pidStart: start }) })}\n`;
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
  const lease = parseLease(text);
  if (lease) return lease;
  let mtime = nowIso();
  try {
    mtime = statSync(path).mtime.toISOString();
  } catch {
    /* gone */
  }
  return { pid: 0, host: "?", runId: "", startedAt: mtime, heartbeatAt: mtime };
}

/** Null for a lease that was edited by hand or cut short, which is aged by its file's time. */
function parseLease(text: string): LeaseInfo | null {
  try {
    const v = JSON.parse(text) as Partial<LeaseInfo> & { macBoot?: unknown; macStart?: unknown };
    if (typeof v.pid === "number" && typeof v.host === "string" && typeof v.runId === "string" && typeof v.heartbeatAt === "string") {
      const who = readIdentity({ ...v, start: v.pidStart });
      return {
        pid: v.pid,
        host: v.host,
        runId: v.runId,
        startedAt: v.startedAt ?? v.heartbeatAt,
        heartbeatAt: v.heartbeatAt,
        ...(typeof v.quietUntil === "string" ? { quietUntil: v.quietUntil } : {}),
        ...(who.bootId ? { bootId: who.bootId } : {}),
        ...(who.start ? { pidStart: who.start } : {}),
      };
    }
  } catch {
    /* not JSON */
  }
  return null;
}

/** For how long after its last heartbeat a lease's process said it may be quiet, on its own clock; null when it didn't say (an older gw). */
function saidQuiet(lease: LeaseInfo): number | null {
  const ms = Date.parse(lease.quietUntil ?? "") - Date.parse(lease.heartbeatAt);
  return Number.isFinite(ms) ? Math.min(ms, LONGEST_QUIET_MS) : null;
}

/** Why a lease no longer protects a run (null while it does). Never says a fresh other-host lease is dead. */
export function leaseExpiry(lease: LeaseInfo, now = Date.now(), ps = true): string | null {
  const beat = Date.parse(lease.heartbeatAt);
  const silent = !Number.isFinite(beat) || now - beat > Math.max(STALE_MS, saidQuiet(lease) ?? 0);
  // On this host the pid is the truth, but only once we know the pid is the same process: a lease from an earlier
  // boot, or one whose pid now belongs to another process, protects nothing.
  if (onThisHost(lease)) {
    const id = lease.bootId && comparable(lease.bootId, bootId()) ? lease.bootId : null;
    // With neither a usable boot id nor a start time, the last sign of life decides; the oldest leases have only their start.
    const seen = lease.bootId ? lease.heartbeatAt : lease.startedAt;
    if (id ? id !== bootId() : !lease.pidStart && recordedBeforeBoot(seen, now)) return `it was recorded before this host booted (pid ${lease.pid} on ${lease.host})`;
    if (!pidAlive(lease.pid)) return `pid ${lease.pid} on ${lease.host} is gone`;
    if (!lease.pidStart) return null;
    const is = identity(lease.pid, lease.pidStart, ps);
    if (is === "other") return `pid ${lease.pid} on ${lease.host} now belongs to another process`;
    // Something has that pid and nothing says it isn't the run: only an older gw's lease nobody refreshes is given up,
    // and only when ps answered.
    if (is === "unmatched" && silent) return `no heartbeat from pid ${lease.pid} on ${lease.host} since ${lease.heartbeatAt}`;
    return null;
  }
  if (silent && !(mayBeThisHost(lease) && mayStillRun({ ...lease, start: lease.pidStart }, ps))) return `no heartbeat from pid ${lease.pid} on ${lease.host} since ${lease.heartbeatAt}`;
  return null;
}

/** A clock that is a little ahead or behind says nothing. */
const CLOCK_SLACK_MS = 5_000;
/** How long a process of a gw that doesn't write `quietUntil` can be busy with one Clay call: clayx ends each after 10 minutes. */
const LONGEST_QUIET_MS = 11 * 60_000;

/**
 * Whether a lease's last sign of life is too old, or dated in the future, for a process that works. Only a first look: a
 * computer that just woke up leaves the same (silent.ts watches it before anything is said). A process in one long Clay
 * call said until when it can't refresh its lease, so it isn't meant.
 */
export function looksSilent(lease: LeaseInfo, now = Date.now()): boolean {
  if (lease.clearing) return false;
  const beat = Date.parse(lease.heartbeatAt);
  if (!Number.isFinite(beat)) return true;
  const said = saidQuiet(lease);
  const quiet = said ?? LONGEST_QUIET_MS;
  // The clock was set back: how long ago that heartbeat was can't be told, so one before a long call says nothing.
  if (beat > now + CLOCK_SLACK_MS) return said === null || quiet <= STALE_MS;
  return now - beat > Math.max(STALE_MS, quiet);
}

/** Where silent.ts notes that a lease was watched and didn't move. */
export const silentPath = (path: string): string => `${path}.silent`;

/** Who is behind a lock file that is there and can't be read: nobody known, last heard of when the file was last written. Null when there is none. */
export function unreadLease(path: string): LeaseInfo | null {
  const at = statSync(path, { throwIfNoEntry: false })?.mtime.toISOString();
  return at ? { pid: 0, host: "?", runId: "", startedAt: at, heartbeatAt: at, unread: path } : null;
}

/**
 * For a lease that counts as live only because its pid is in use: what gw can't tell, and why. Null when the pid is
 * known to be the run, or the lease is another machine's or expired. A live run is never called dead on such a doubt, and
 * nothing is signalled on it.
 */
export function leaseDoubt(lease: LeaseInfo): string | null {
  if (lease.pid === process.pid || !onThisHost(lease) || leaseExpiry(lease)) return null;
  const is = lease.pidStart ? identity(lease.pid, lease.pidStart) : "unknown";
  if (is === "same") return null;
  const why = !lease.pidStart ? "its lease doesn't say when that process started" : is === "unmatched" ? "an older gw recorded its start in another locale or time zone" : "ps gave no usable answer";
  return `a process with that pid is running, but gw couldn't tell whether it is this run (${why})`;
}

/** After this, a `.reclaim` file, or a claim that names nobody, is what a process that died left. v0.20.1 uses the same limit for the first. */
const RECLAIM_MS = 10_000;

/** Create `path` with `content` only if it doesn't exist, atomically and never half-written. */
export function createExclusive(path: string, content: string, durable = false): boolean {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const fd = openSync(tmp, "wx");
  try {
    writeSync(fd, content);
    if (durable) fsyncSync(fd); // on disk before it has its name: a power cut can't leave the name on an empty file
  } finally {
    closeSync(fd);
  }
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

/** The file's text, or null when there is none. One that can't be read is an error, never taken for an absent one. */
function textAt(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** How long ago a file was written, whichever way the clock moved since; null when it is gone. */
function ageOf(path: string): number | null {
  const at = statSync(path, { throwIfNoEntry: false });
  return at ? Math.abs(Date.now() - at.mtimeMs) : null;
}

/** Who wrote a claim; null when the text doesn't say. */
function claimant(text: string): ProcessRef | null {
  try {
    const rec = JSON.parse(text) as { pid?: unknown; host?: unknown } & Parameters<typeof readIdentity>[0];
    return typeof rec.pid === "number" && typeof rec.host === "string" ? { pid: rec.pid, host: rec.host, ...readIdentity(rec) } : null;
  } catch {
    return null;
  }
}

/** Whether the process that wrote this claim may still act on it: only one known to be gone may not. */
function claimantMayAct(at: string, text: string): boolean {
  const who = claimant(text);
  if (who && onThisHost(who)) return mayStillRun(who);
  const age = ageOf(at);
  // Another machine's process can't be looked at; removing a file takes milliseconds, and leases give it this long too.
  // A claim that names nobody was cut short by a crash or edited: gw gives it its name only once it is whole.
  return age === null || age < (who ? STALE_MS : RECLAIM_MS);
}

/** The first claim on the lock `key` names, then the one that follows `after` as number `nth`. The number is there because two claims cut short hold the same text. */
const claimName = (path: string, key: string, nth = 0, after = "") => `${path}.${hash(key)}${nth ? `.${nth}.${hash(after)}` : ""}.gone`;

/** The process that is part way through removing the lock `key` names, as a lease for the message about it (pid 0 when its claim names nobody); null when none is. */
export function clearerOf(path: string, key: string): LeaseInfo | null {
  let at = claimName(path, key);
  for (let nth = 1; ; nth++) {
    const text = textAt(at);
    if (text === null) return null;
    if (claimantMayAct(at, text)) return clearing(at, claimant(text) ?? { pid: 0, host: hostName() });
    at = claimName(path, key, nth, text);
  }
}

function clearing(at: string, { start, ...who }: ProcessRef): LeaseInfo {
  const since = (statSync(at, { throwIfNoEntry: false })?.mtime ?? new Date()).toISOString();
  return { ...who, runId: "", startedAt: since, heartbeatAt: since, pidStart: start ?? null, clearing: true };
}

/**
 * Removes the lock file at `path` only while it is the lock `key` names, never one that took its place. `keyNow` reads the
 * key of what is there now. Keys never come back once their lock is gone. True when that lock is gone.
 *
 * Reading a file and then removing it by name can remove another file: the one a third process put there in between. So
 * whoever removes a lock first claims that very lock, with a file named after its key that only one process can create.
 * While the claim is held nobody else removes the lock, and nobody can create one over it, so what is checked is what is
 * removed. A claim made too late finds another key at `path` and lets go. A claimant that died hands on to one successor,
 * whose claim is named after the dead one's, so clearing up after it can't let two in. `durable`: see createExclusive.
 */
export function removeExactly(path: string, key: string, keyNow: () => string | null, durable = true): boolean {
  if (keyNow() !== key) return true;
  const mine = JSON.stringify({ pid: process.pid, host: hostName(), ...identityFields(), nonce: Math.random().toString(36).slice(2) });
  const claims = [claimName(path, key)];
  let before: string | null = null;
  while (!createExclusive(claims.at(-1)!, mine, durable)) {
    const theirs = textAt(claims.at(-1)!);
    if (theirs === null) continue; // let go this instant
    if (claimantMayAct(claims.at(-1)!, theirs)) return false;
    before = theirs;
    claims.push(claimName(path, key, claims.length, theirs));
  }
  let done = false;
  try {
    // The dead claim this one follows may have been let go, and that name claimed again, before this one was made.
    if (before !== null && textAt(claims.at(-2)!) !== before) return keyNow() !== key;
    if (keyNow() === key) rmSync(path, { force: true });
    done = true;
    return true;
  } finally {
    // The dead claims go only once the lock is gone: while it stands, they are what keeps a second successor out.
    for (const claim of done ? claims : claims.slice(-1)) rmSync(claim, { force: true });
  }
}

/** What makes a lease that one and no other. Its heartbeat is left out: it changes while the lease stays the same. */
const leaseKey = (l: LeaseInfo) => JSON.stringify([l.runId, l.pid, l.host, l.startedAt]);

function removeLease(path: string, lease: LeaseInfo): boolean {
  const gone = removeExactly(path, leaseKey(lease), () => {
    const now = readLeaseFile(path);
    return now && leaseKey(now);
  });
  if (gone) {
    try {
      rmSync(silentPath(path), { force: true });
    } catch {
      /* a note about a heartbeat that is gone says nothing */
    }
  }
  return gone;
}

/**
 * v0.20.1's mutex, for a driver of that version still in memory: under it, that version removes whatever lease is there,
 * so this one creates and removes leases only while holding it. Nothing between two processes of this version depends on
 * it. Null while another process has it; the function returned lets it go.
 */
function holdReclaim(path: string): (() => void) | null {
  const mutex = `${path}.reclaim`;
  const mine = `${process.pid}:${Math.random().toString(36).slice(2)}`;
  if (createExclusive(mutex, mine)) {
    return () => {
      if (textAt(mutex) === mine) rmSync(mutex, { force: true });
    };
  }
  const theirs = textAt(mutex);
  try {
    const left = Date.now() - statSync(mutex).mtimeMs >= RECLAIM_MS || !pidAlive(Number.parseInt(theirs ?? "", 10));
    if (left && theirs !== null && textAt(mutex) === theirs) rmSync(mutex, { force: true });
  } catch {
    /* let go meanwhile */
  }
  return null;
}

/** Leases this process holds, by lease path (for `interruptCurrentRun` in signal handlers). */
const HELD = new Map<string, Lease>();

/** The lease this process holds on a play, if any. */
export function heldLease(f: Factory, ref: PlayRef): Lease | null {
  const l = HELD.get(leasePath(f, ref));
  return l && l.held() ? l : null;
}

/**
 * Refresh what this process holds, where a heartbeat is due: called before each Clay call, since a timer can't run while a
 * stage works synchronously. A call that may take longer than a silent lease is given says so first, whether one is due or not.
 */
export function refreshHeld(callMs = 0): void {
  const quiet = callMs + HEARTBEAT_MS;
  for (const l of [...HELD.values()]) {
    if (quiet > STALE_MS) l.heartbeat(quiet);
    else if (Date.now() - Date.parse(l.info.heartbeatAt) >= HEARTBEAT_MS) l.heartbeat();
  }
}

export interface AcquireOptions {
  /** Never take over a lease of another machine, however old its heartbeat: this one can't see whether that process still works. */
  keepForeign?: boolean;
  /** Called once if a heartbeat finds another process has taken the lease. */
  onLost?: (reason: string) => void;
  heartbeatMs?: number;
  /** How long to try again while other processes are taking or clearing the same lease (default 1 s). */
  settleMs?: number;
  /** Another file than the play's run lease. */
  path?: string;
  /** What else frees the lease of a live process. */
  dead?: (holder: LeaseInfo) => boolean;
}

/** Who keeps this lease from being taken: its live holder, or the process part way through clearing a dead one. */
function inTheWay(path: string): LeaseInfo | null {
  const cur = readLeaseFile(path);
  if (cur && !leaseExpiry(cur)) return cur;
  const clearer = cur && clearerOf(path, leaseKey(cur));
  if (clearer) return clearer;
  const mutex = `${path}.reclaim`;
  const pid = Number.parseInt(textAt(mutex) ?? "", 10);
  return pid !== process.pid && pidAlive(pid) ? clearing(mutex, { pid, host: hostName() }) : cur;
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
  const info: LeaseInfo = { pid: process.pid, host: hostName(), runId, startedAt: ts, heartbeatAt: ts, quietUntil: ts, bootId: bootId(), pidStart: procStartTime(process.pid) };
  const body = leaseText(info);
  const free = (l: LeaseInfo) => (leaseExpiry(l) !== null && !(opts.keepForeign && l.host !== hostName())) || Boolean(opts.dead?.(l));
  const until = Date.now() + (opts.settleMs ?? 1_000);
  for (;;) {
    const cur = readLeaseFile(path);
    if (cur && !free(cur)) return { busy: cur };
    const letGo = holdReclaim(path);
    if (letGo) {
      try {
        const again = readLeaseFile(path);
        if (again && !free(again)) return { busy: again };
        // Where there is no lease there is nothing to remove: only to create, which fails if another process was first.
        if ((!again || removeLease(path, again)) && createExclusive(path, body)) return makeLease(ref, path, info, opts);
      } finally {
        letGo();
      }
    }
    if (Date.now() >= until) return { busy: inTheWay(path) ?? cur ?? unreadLease(path) ?? { pid: 0, host: "?", runId: "", startedAt: ts, heartbeatAt: ts } };
    Bun.sleepSync(1 + Math.random() * 4);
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

/**
 * Write `text` over the lease file if it is still this process's. It is opened once, checked and written through that one
 * opening: a lease another process put at the same path meanwhile is another file, so it can't be written over. The text
 * keeps its length (only the time changes), so a reader never sees half of one.
 */
function rewriteOwn(path: string, isMine: (l: LeaseInfo) => boolean, text: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r+");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  try {
    const cur = parseLease(readFileSync(fd, "utf8"));
    if (!cur || !isMine(cur)) return false;
    writeSync(fd, text, 0);
    return true;
  } finally {
    closeSync(fd);
  }
}

function makeLease(ref: PlayRef, path: string, info: LeaseInfo, opts: AcquireOptions): Lease {
  let timer: ReturnType<typeof setInterval> | null = null;
  let lost = false;
  const isMine = (cur: LeaseInfo) => cur.runId === info.runId && cur.pid === info.pid && cur.host === info.host;
  const lease: Lease = {
    ref: { client: ref.client, id: ref.id },
    path,
    info,
    held() {
      const cur = readLeaseFile(path);
      return cur !== null && isMine(cur);
    },
    heartbeat(quietMs = 0) {
      if (lost) return false;
      const heartbeatAt = nowIso();
      const quietUntil = new Date(Date.parse(heartbeatAt) + quietMs).toISOString();
      if (!rewriteOwn(path, isMine, leaseText({ ...info, heartbeatAt, quietUntil }))) {
        lost = true;
        if (timer) clearInterval(timer);
        HELD.delete(path);
        opts.onLost?.("another process took over this play's run lease");
        return false;
      }
      info.heartbeatAt = heartbeatAt;
      info.quietUntil = quietUntil;
      return true;
    },
    release() {
      if (timer) clearInterval(timer);
      timer = null;
      if (HELD.get(path) === lease) HELD.delete(path);
      if (!lost) removeLease(path, info);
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

/** A lease's doubt, to follow "pid N on host …", or nothing. */
export function unsure(lease: LeaseInfo, ps = true): string {
  const doubt = ps ? leaseDoubt(lease) : null;
  return doubt ? `, as far as gw can tell: ${doubt}` : "";
}

/**
 * Whether a play's run is live, stale or idle. Stale = the play is `running` and there is no lease, or the lease's
 * process is gone, belongs to an earlier boot, or has had its pid reused (same host), or (another host) its
 * heartbeat is older than STALE_MS, or it belongs to a different run than the open attempt. A fresh lease on another
 * host is always live: this never guesses about a process it can't see. `ps: false` is for a look every second: where
 * there is no /proc (macOS) it starts no `ps`, so it sees that a process is gone, but not that its pid was reused, nor what gw can't tell about it.
 */
export function inspectRun(f: Factory, play: PlayState, { ps = true }: { ps?: boolean } = {}): RunInspection {
  const seen = runAsRead(f, play, { ps });
  if (seen.state !== "stale") return seen;
  // `play` was read before the lease. A run that ended in between left no lease, and wasn't cut short: the play says so by now.
  try {
    return runAsRead(f, loadPlay(f, play), { ps });
  } catch {
    return seen;
  }
}

/** `inspectRun` for `play` as it was read, without a second read: for a view's look every second, which reads the play again as soon as its file moves. */
export function runAsRead(f: Factory, play: PlayState, { ps = true }: { ps?: boolean } = {}): RunInspection {
  const lease = readLease(f, play) ?? undefined;
  const expiry = lease ? leaseExpiry(lease, Date.now(), ps) : null;
  if (play.status !== "running") {
    if (lease && !expiry) return { state: "live", lease, reason: `${holderName(lease)} is advancing it${unsure(lease, ps)}` };
    // A play that waits by itself (wait-out.ts) has no run to miss: what a gw killed right after planning the wait left behind says nothing.
    const waits = play.status === "ready" && play.wait?.until;
    return { state: "idle", ...(waits ? {} : { lease }), reason: `${play.status}; no run in progress` };
  }
  if (!lease) return { state: "stale", reason: "no process holds its run lease" };
  if (expiry) return { state: "stale", lease, reason: expiry };
  const open = openAttempt(play);
  if (open?.runId && open.runId !== lease.runId) {
    return { state: "stale", lease, reason: `its open attempt belongs to run ${open.runId}, but the lease is ${lease.runId}` };
  }
  return { state: "live", lease, reason: `${holderName(lease)} is running it${unsure(lease, ps)}` };
}

/**
 * A `ready` play whose run was cut short, with nothing running it: it says so, or it still has the lease of a process
 * that is gone (killed between two stages). A play that is only waiting its turn has neither.
 */
export function cutShort(f: Factory, play: PlayState, run = play.status === "ready" ? inspectRun(f, play) : null): boolean {
  if (play.status !== "ready" || !run) return false;
  return run.state === "idle" && (Boolean(run.lease) || Boolean(play.statusMessage?.startsWith("Interrupted: ")));
}

/** A `ready` play may stand this long before gw says that nobody runs it: its window needs a moment to come up. */
export const UNRUN_AFTER_MS = 60_000;

/**
 * A `ready` play in a factory that runs on Herdr, where a window drives every play, with no process driving it: nothing
 * will start it. One that waits by itself (wait-out.ts) counts from when its wait is over. Elsewhere `ready` is a queue (`gw idea --no-run`, then `gw run` from cron), so only cutShort tells there.
 */
export function unrun(f: Factory, play: PlayState, now = Date.now()): boolean {
  const until = play.wait?.stage === play.stage ? Date.parse(play.wait.until ?? "") || 0 : 0;
  return play.status === "ready" && f.config.runner === "herdr" && now - Math.max(Date.parse(play.updatedAt), until) > UNRUN_AFTER_MS && inspectRun(f, play, { ps: false }).state === "idle" && !driverOf(f, play, { ps: false });
}

/**
 * Every play with a live run lease in this factory (a run holds one for its whole length, and a Build test holds a
 * second, short one, as does gw pause), by play ref. Stale leases are left out: nothing is running behind them.
 */
export function liveRuns(f: Pick<Factory, "root">): Array<{ ref: string; lease: LeaseInfo }> {
  const dir = join(f.root, ".greenware", "locks");
  if (!existsSync(dir)) return [];
  const runs = new Map<string, LeaseInfo>();
  for (const name of readdirSync(dir)) {
    const m = name.match(/^(.+?)--(.+?)(?:\.(?:build-test|pause))?\.lock$/);
    // A client's own lock (overlap.ts): the play that holds it has its own lease. No client: a lock on Herdr's windows (herdr/layout.ts), not a run.
    if (!m || m[2]!.startsWith(".") || name.startsWith("--")) continue;
    const lease = readLeaseFile(join(dir, name));
    if (lease && !leaseExpiry(lease)) runs.set(m[1] + "/" + m[2], lease);
  }
  return [...runs].map(([ref, lease]) => ({ ref, lease })).sort((a, b) => a.ref.localeCompare(b.ref));
}

/** Remove a lease without asking whether it is live (after its owner was killed by `gw stop --force`): the one given, or the one there now. */
export function breakLease(f: Factory, ref: PlayRef, lease = readLease(f, ref)): void {
  if (lease) removeLease(leasePath(f, ref), lease);
}
