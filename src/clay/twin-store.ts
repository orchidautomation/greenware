import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { clearerOf, clearingHint, createExclusive, hostName, mayStillRun, pidAlive, procStartTime, removeExactly } from "../core/lease.ts";

/**
 * The twin's cross-process lock. Every twin call is one read-modify-write of `.greenware/twin/state.json`,
 * and Herdr runs several plays (several `gw` processes) against one factory, so the whole call runs under
 * an exclusive lock file. A lock whose owner died is taken over; a live owner is waited for.
 */

/** Longer than any twin call holds the lock: its code may take CODE_WALL_MS (twin-code.ts) by the clock. */
const WAIT_MS = 50_000;
/** No twin call runs this long, so an older lock's pid is checked to be its owner's and not a later process's. */
const LOCK_STALE_MS = 60_000;
/** gw up to v0.20.1 creates its lock empty and then writes it: an empty one belongs to a process between the two. */
const EMPTY_GRACE_MS = 2_000;

const sleeper = new Int32Array(new SharedArrayBuffer(4));
export function sleepSync(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

let ownStart: string | null | undefined;

/** Whether the owner named in the lock text ("pid:token:start") is still working on it. */
function held(path: string, text: string): boolean {
  try {
    const [pid, , ...start] = text.split(":");
    if (!text) return Date.now() - statSync(path).mtimeMs < EMPTY_GRACE_MS;
    if (!pidAlive(Number(pid))) return false;
    if (Date.now() - statSync(path).mtimeMs <= LOCK_STALE_MS) return true;
    // A live owner keeps its lock however long it takes; only a pid that is another process's by now loses it. A lock
    // from gw up to v0.20.1 doesn't say when its owner started, so its age alone decides.
    return start.length > 0 && mayStillRun({ pid: Number(pid), host: hostName(), start: start.join(":") });
  } catch {
    return true;
  }
}

export function withTwinLock<T>(lockPath: string, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  ownStart ??= procStartTime(process.pid);
  const mine = `${process.pid}:${Math.random().toString(36).slice(2)}${ownStart ? `:${ownStart}` : ""}`;
  // Not synced to disk, unlike a play's: every simulated call takes this lock, and a claim a power cut empties expires.
  const remove = (text: string) => removeExactly(lockPath, text, () => readText(lockPath), false);
  for (;;) {
    const seen = readText(lockPath);
    if (seen === null && createExclusive(lockPath, mine)) break;
    if (seen !== null && !held(lockPath, seen) && remove(seen)) continue;
    if (Date.now() > deadline) {
      const stuck = seen === null ? null : clearerOf(lockPath, seen);
      throw new Error(stuck ? `The twin store can't be used yet: pid ${stuck.pid} on ${stuck.host} began to clear an earlier call's lock and hasn't finished. ${clearingHint(stuck)}.` : `The twin store is locked by another process (${lockPath})`);
    }
    sleepSync(5);
  }
  try {
    return fn();
  } finally {
    remove(mine);
  }
}
