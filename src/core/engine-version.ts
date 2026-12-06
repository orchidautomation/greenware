import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { VERSION } from "../version.ts";
import { PACKAGE_ROOT, stateDir } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { bootId, hostName, procStartTime, type ProcessRef, sameProcess } from "./lease.ts";

let installedForTest: string | null | undefined;

/** Test seam: pretend the installed package reports this version. */
export function setInstalledEngineVersionForTest(version: string | null | undefined): void {
  installedForTest = version;
}

/**
 * The version in the installed package.json. `gw update` replaces the files of a process that already loaded the
 * old code, so the running version and the installed one can disagree until that process restarts (GitHub #194).
 */
export function installedEngineVersion(dir: string = PACKAGE_ROOT): string | null {
  if (installedForTest !== undefined) return installedForTest;
  try {
    const raw = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: unknown };
    return typeof raw.version === "string" ? raw.version : null;
  } catch {
    return null;
  }
}

/** The running code is a different release from the install; null when they agree or the install can't be read. */
export function engineSkew(): { running: string; installed: string } | null {
  const installed = installedEngineVersion();
  return installed && installed !== VERSION ? { running: VERSION, installed } : null;
}

/**
 * What to do about it, given the command that hit the skew: `gw retry` is refused while the play waits at a gate, so
 * a gate decision says to repeat that decision instead.
 */
export function staleEngineMessage(skew: { running: string; installed: string }, recovery = "then gw retry"): string {
  return `This process runs gw ${skew.running}, but ${skew.installed} is installed: restart this pane (or run the command in a new shell) so it loads the new code, ${recovery}`;
}

const read = (p: string): string | null => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/**
 * The commit a git checkout is on, read from its .git files (no subprocess: a driver asks every idle tick).
 * Handles a worktree's gitfile, a detached HEAD, loose and packed refs. Null for a release install (no .git).
 */
export function gitHead(dir: string): string | null {
  let git = join(dir, ".git");
  try {
    if (statSync(git).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(read(git) ?? "");
      if (!m) return null;
      git = isAbsolute(m[1]!.trim()) ? m[1]!.trim() : resolve(dir, m[1]!.trim());
    }
  } catch {
    return null;
  }
  const head = read(join(git, "HEAD"))?.trim();
  if (!head) return null;
  if (/^[0-9a-f]{40,64}$/.test(head)) return head;
  const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
  if (!ref || ref.split("/").includes("..")) return null;
  // A linked worktree keeps HEAD in its own folder and refs in the common one.
  const common = read(join(git, "commondir"))?.trim();
  const dirs = [git, ...(common ? [isAbsolute(common) ? common : resolve(git, common)] : [])];
  for (const d of dirs) {
    const loose = read(join(d, ref))?.trim();
    if (loose && /^[0-9a-f]{40,64}$/.test(loose)) return loose;
  }
  for (const d of dirs) {
    for (const line of (read(join(d, "packed-refs")) ?? "").split("\n")) {
      const [sha, name] = line.split(" ");
      if (name === ref && sha && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
    }
  }
  return null;
}

/** Which code is installed at `dir`: its release version and, for a git checkout, its commit. Null when unreadable. */
export interface CodeStamp {
  version: string;
  commit: string | null;
}

let stampForTest: CodeStamp | null | undefined;

/** Test seam: pretend the installed copy is this one (undefined goes back to reading the disk). */
export function setInstalledStampForTest(stamp: CodeStamp | null | undefined): void {
  stampForTest = stamp;
}

export function codeStamp(dir: string = PACKAGE_ROOT): CodeStamp | null {
  if (stampForTest !== undefined) return stampForTest;
  const version = installedEngineVersion(dir);
  return version ? { version, commit: gitHead(dir) } : null;
}

export function sameStamp(a: CodeStamp, b: CodeStamp): boolean {
  return a.version === b.version && a.commit === b.commit;
}

/** "0.16.0" for a release, "0.16.0 @ 1a2b3c4" for a checkout. */
export function stampLabel(s: CodeStamp): string {
  return s.commit ? `${s.version} @ ${s.commit.slice(0, 7)}` : s.version;
}

/**
 * The copy this process loaded, read once at startup. A long-running process (the Herdr play driver) compares it
 * with codeStamp() to notice that `gw update` replaced the code under it (ORCHID-289).
 */
export const LOADED_CODE: CodeStamp | null = codeStamp();

/** `gw update` marks itself running here, so a driver never reloads half-updated code (a pull before bun install). */
export function updateMarker(): string {
  return join(stateDir(), "updating");
}

export function markUpdating(): () => void {
  const path = updateMarker();
  // Who is updating, identified like a lease holder: a killed update's pid, reused later, never counts as it.
  const rec: ProcessRef & { startedAt: string } = { pid: process.pid, host: hostName(), bootId: bootId(), start: procStartTime(process.pid), startedAt: new Date().toISOString() };
  writeAtomic(path, `${JSON.stringify(rec)}\n`);
  return () => {
    try {
      const rec = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
      if (rec.pid === process.pid) rmSync(path, { force: true });
    } catch {
      /* already gone */
    }
  };
}

/** An update is running now: the marker names that very process, still alive (a killed update's marker, or its reused pid, doesn't count). */
export function updateInProgress(): boolean {
  const path = updateMarker();
  if (!existsSync(path)) return false;
  try {
    return sameProcess(JSON.parse(readFileSync(path, "utf8")) as ProcessRef);
  } catch {
    return false;
  }
}
