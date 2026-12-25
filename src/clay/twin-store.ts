import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { pidAlive } from "../core/lease.ts";

/**
 * The twin's cross-process lock. Every twin call is one read-modify-write of `.greenware/twin/state.json`,
 * and Herdr runs several plays (several `gw` processes) against one factory, so the whole call runs under
 * an exclusive lock file. A lock whose owner died is taken over; a live owner is waited for.
 */

/** Longer than any twin call holds the lock: its code may take CODE_WALL_MS (twin-code.ts) by the clock. */
const WAIT_MS = 50_000;
/** Even a live pid is treated as gone when its lock is older than this: no twin call runs this long. */
const LOCK_STALE_MS = 60_000;
/** A lock file that exists but is still empty belongs to a process between open and write. */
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

/** Whether the owner named in the lock text ("pid:token") is still working on it. */
function held(path: string, text: string): boolean {
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    const pid = Number(text.split(":")[0]);
    if (!pid) return age < EMPTY_GRACE_MS;
    return age <= LOCK_STALE_MS && pidAlive(pid);
  } catch {
    return true;
  }
}

export function withTwinLock<T>(lockPath: string, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, `${process.pid}:${Math.random().toString(36).slice(2)}`);
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const seen = readText(lockPath);
      if (seen === null) continue;
      if (held(lockPath, seen)) {
        if (Date.now() > deadline) throw new Error(`The twin store is locked by another process (${lockPath})`);
        sleepSync(5);
        continue;
      }
      if (readText(lockPath) === seen) rmSync(lockPath, { force: true });
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}
