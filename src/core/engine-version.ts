import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../version.ts";
import { PACKAGE_ROOT } from "./factory.ts";

let installedForTest: string | null | undefined;

/** Test seam: pretend the installed package reports this version. */
export function setInstalledEngineVersionForTest(version: string | null | undefined): void {
  installedForTest = version;
}

/**
 * The version in the installed package.json. `gw update` replaces the files of a process that already loaded the
 * old code, so the running version and the installed one can disagree until that process restarts (GitHub #194).
 */
export function installedEngineVersion(): string | null {
  if (installedForTest !== undefined) return installedForTest;
  try {
    const raw = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { version?: unknown };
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
