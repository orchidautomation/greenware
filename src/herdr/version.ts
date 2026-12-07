import { spawnSync } from "node:child_process";

/**
 * The oldest Herdr Greenware supports, and the one minimum every check uses: `gw doctor`, `gw herdr setup` and
 * the installer (which reads the same value from herdr-plugin/herdr-plugin.toml's `min_herdr_version`, which
 * Herdr itself enforces on `herdr plugin link`; a test keeps the two equal). Older Herdr can cut a stage's
 * launch line silently instead of refusing it, and the stage then hangs (herdr#4950).
 */
export const MIN_HERDR_VERSION = "0.9.4";

/** Why the minimum is what it is, in the words every message uses. */
export const MIN_HERDR_REASON = "older Herdr can cut a stage's launch command silently, and the stage then hangs";

/** The first x.y.z in a `herdr --version` line ("herdr 0.9.5" → [0, 9, 5]); null when there's none. */
export function parseHerdrVersion(line: string | null | undefined): [number, number, number] | null {
  const m = line?.match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** The version a `herdr --version` line names when it's older than the minimum ("0.8.0"); null when it isn't, or can't be read. */
export function herdrTooOld(line: string | null | undefined): string | null {
  const v = parseHerdrVersion(line);
  if (!v) return null;
  const min = parseHerdrVersion(MIN_HERDR_VERSION)!;
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== min[i]!) return v[i]! < min[i]! ? v.join(".") : null;
  }
  return null;
}

/** How to get past it: the same hint everywhere. */
export const HERDR_UPDATE_FIX = "update Herdr (https://herdr.dev), then run gw herdr setup";

/** The one sentence an old Herdr gets, wherever it's found. */
export function herdrTooOldMessage(found: string): string {
  return `Herdr ${found} is older than ${MIN_HERDR_VERSION}, the oldest Greenware supports: ${MIN_HERDR_REASON}`;
}

/** The version a running Herdr server reports on the `version:` line of `herdr status server` ("0.9.1"); null when there's none. */
export function herdrServerVersion(statusOutput: string | null | undefined): string | null {
  const m = statusOutput?.match(/^version:\s*(\d+\.\d+\.\d+)/m);
  return m ? m[1]! : null;
}

/**
 * A running server older than the minimum while the `herdr` command is new enough: Herdr updated its binary but the
 * server still runs the build it started with, and it's the server that refuses the plugin.
 */
export function herdrServerTooOldMessage(server: string, cli: string | null): string {
  return `The running Herdr server is ${server}, older than ${MIN_HERDR_VERSION}, the oldest Greenware supports${cli ? `, though the herdr command here is ${cli}` : ""}: the server still runs the build it started with`;
}

/** How to get past a stale server: restart it so it runs the installed binary. */
export const HERDR_RESTART_FIX = "restart Herdr (herdr server stop closes every pane, then start herdr), then run gw herdr setup";

/** `herdr --version`'s first line, or null when the binary is missing or fails. */
export function herdrVersionLine(bin: string): string | null {
  try {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000 });
    return r.status === 0 ? ((r.stdout || r.stderr).trim().split("\n")[0] ?? null) || null : null;
  } catch {
    return null;
  }
}
