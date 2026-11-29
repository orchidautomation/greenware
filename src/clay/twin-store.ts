import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { pidAlive } from "../core/lease.ts";

/**
 * The twin's cross-process lock. Every twin call is one read-modify-write of `.greenware/twin/state.json`,
 * and Herdr runs several plays (several `gw` processes) against one factory, so the whole call runs under
 * an exclusive lock file. A lock whose owner died is taken over; a live owner is waited for.
 */

const WAIT_MS = 20_000;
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

/** Whether the lock's owner is still working on it. */
function held(path: string): boolean {
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    const pid = Number((readText(path) ?? "").trim());
    if (!pid) return age < EMPTY_GRACE_MS;
    return age <= LOCK_STALE_MS && Number.isInteger(pid) && pidAlive(pid);
  } catch {
    return false;
  }
}

export function withTwinLock<T>(lockPath: string, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const seen = readText(lockPath);
      if (seen === null) continue;
      if (held(lockPath)) {
        if (Date.now() > deadline) throw new Error(`The twin store is locked by another process (${lockPath})`);
        sleepSync(5);
        continue;
      }
      if (seen === readText(lockPath)) rmSync(lockPath, { force: true });
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}
