import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT, stateDir } from "../core/factory.ts";
import { writeJson } from "../core/fsutil.ts";
import { VERSION } from "../version.ts";
import { dim, green, nextLine, yellow } from "./format.ts";
import { type InstallKind, installKind, RELEASE_REPO } from "./update.ts";

/**
 * Is there a newer Greenware release? One unauthenticated GET of GitHub's releases/latest, at most once a day,
 * cached in the state dir. It sends nothing about the user, never fails a command, and stays silent wherever
 * output is read by a machine: stage agents (GW_STAGE / GW_PLAY), pipes, --json, CI.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
/** The command to suggest. `gw upgrade` is `gw update`. */
export const UPGRADE = "gw upgrade";

export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

export interface CheckDeps {
  fetch?: Fetch;
  now?: () => number;
  env?: Record<string, string | undefined>;
}

interface Cache {
  url: string;
  checkedAt: string;
  latest: string | null;
  error?: string;
}

export interface Latest {
  /** The newest release's version (no leading v), or null when it isn't known. */
  latest: string | null;
  checkedAt: string;
  fromCache: boolean;
  error?: string;
}

export function releaseUrl(env: Record<string, string | undefined> = process.env): string {
  return env.GW_UPDATE_URL ?? `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
}

function cachePath(): string {
  return join(stateDir(), "update-check.json");
}

function readCache(url: string): Cache | null {
  try {
    const c = JSON.parse(readFileSync(cachePath(), "utf8")) as Cache;
    return c.url === url && typeof c.checkedAt === "string" ? c : null;
  } catch {
    return null;
  }
}

function writeCache(c: Cache): void {
  try {
    writeJson(cachePath(), c);
  } catch {
    /* a read-only state dir only costs the cache */
  }
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** a < b → negative, equal → 0, a > b → positive. A prerelease sorts before its release. Unparseable → 0. */
export function compareVersions(a: string, b: string): number {
  const x = a.trim().match(SEMVER);
  const y = b.trim().match(SEMVER);
  if (!x || !y) return 0;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d) return d;
  }
  if (x[4] === y[4]) return 0;
  if (!x[4]) return 1;
  if (!y[4]) return -1;
  return x[4] < y[4] ? -1 : 1;
}

/**
 * The newest release, from the cache when it's younger than `maxAgeMs`, otherwise from GitHub.
 * The attempt is recorded before the request, so an offline machine (or a command that exits before the
 * answer arrives) tries once a day, not on every command. `force` skips the cache (an explicit `--check`).
 */
export async function latestRelease(opts: CheckDeps & { force?: boolean; maxAgeMs?: number; timeoutMs?: number } = {}): Promise<Latest> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const url = releaseUrl(env);
  const cached = readCache(url);
  const maxAge = opts.maxAgeMs ?? DAY_MS;
  if (!opts.force && cached && now() - Date.parse(cached.checkedAt) < maxAge && now() >= Date.parse(cached.checkedAt)) {
    return { latest: cached.latest, checkedAt: cached.checkedAt, fromCache: true, error: cached.error };
  }
  const checkedAt = new Date(now()).toISOString();
  writeCache({ url, checkedAt, latest: cached?.latest ?? null, error: "check did not finish" });
  const doFetch: Fetch = opts.fetch ?? ((u, init) => fetch(u, init));
  try {
    const res = await doFetch(url, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "greenware-cli" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 3000),
    });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const tag = String(((await res.json()) as { tag_name?: unknown }).tag_name ?? "");
    if (!SEMVER.test(tag)) throw new Error(`the latest release's tag "${tag}" isn't a version`);
    const latest = tag.replace(/^v/, "");
    writeCache({ url, checkedAt, latest });
    return { latest, checkedAt, fromCache: false };
  } catch (e) {
    const error = e instanceof Error ? (e.name === "TimeoutError" ? "timed out" : e.message) : String(e);
    writeCache({ url, checkedAt, latest: cached?.latest ?? null, error });
    return { latest: cached?.latest ?? null, checkedAt, fromCache: false, error };
  }
}

/** The one-line notice, or null when `latest` isn't newer than this copy. */
export function noticeText(latest: string | null, current = VERSION): string | null {
  return latest && compareVersions(latest, current) > 0 ? `Greenware ${latest} is available (you have ${current}): ${UPGRADE}` : null;
}

/** Commands whose output is a TUI, a pass-through, or already about versions (doctor has its own line). */
const QUIET = new Set(["clay", "doctor", "update", "upgrade", "version", "--version", "-V", "help", "--help", "-h", "watch", "board", "herdr"]);

/** May this invocation print the passive notice? Never for agents, pipes, machine output or the opt-out. */
export function noticeAllowed(argv: string[], env: Record<string, string | undefined>, tty: { stdout: boolean; stderr: boolean }): boolean {
  if (env.GW_NO_UPDATE_CHECK || env.CI || env.GW_STAGE || env.GW_PLAY) return false;
  if (!tty.stdout || !tty.stderr) return false;
  const cmd = argv[0];
  if (!cmd || QUIET.has(cmd)) return false;
  if (cmd === "start" && argv.includes("--check")) return false;
  return !argv.includes("--json");
}

export interface PendingNotice {
  result: Promise<string | null>;
}

/** Start the check alongside the command, so the network never sits in front of it. Null when not allowed. */
export function startUpdateNotice(argv: string[], deps: CheckDeps & { tty?: { stdout: boolean; stderr: boolean }; kind?: () => InstallKind } = {}): PendingNotice | null {
  const env = deps.env ?? process.env;
  const tty = deps.tty ?? { stdout: Boolean(process.stdout.isTTY), stderr: Boolean(process.stderr.isTTY) };
  if (!noticeAllowed(argv, env, tty)) return null;
  const result = latestRelease({ ...deps, env, timeoutMs: 3000 }).then((r) => {
    const text = noticeText(r.latest);
    // A development checkout is moved by its developer; the notice would only nag.
    if (!text || (deps.kind ?? (() => installKind(PACKAGE_ROOT)))().kind === "development") return null;
    return text;
  });
  return { result: result.catch(() => null) };
}

/** After the command: wait briefly for the check, then print the notice (dim, stderr) if there is one. */
export async function finishUpdateNotice(pending: PendingNotice | null, waitMs = 1000, write: (s: string) => void = (s) => process.stderr.write(s)): Promise<void> {
  if (!pending) return;
  const text = await Promise.race([pending.result, new Promise<null>((r) => setTimeout(() => r(null), waitMs))]);
  if (!text) return;
  write(`${dim(text)}\n`);
}

export interface VersionReport {
  version: string;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: string;
  install: InstallKind;
  upgrade: string;
  error?: string;
}

export async function versionReport(opts: CheckDeps & { force?: boolean; install?: InstallKind } = {}): Promise<VersionReport> {
  const env = opts.env ?? process.env;
  const install = opts.install ?? installKind(PACKAGE_ROOT);
  if (env.GW_NO_UPDATE_CHECK && !opts.force) {
    return { version: VERSION, latest: null, updateAvailable: false, checkedAt: new Date((opts.now ?? Date.now)()).toISOString(), install, upgrade: UPGRADE, error: "update check is off (GW_NO_UPDATE_CHECK)" };
  }
  const r = await latestRelease({ ...opts, env });
  return { version: VERSION, latest: r.latest, updateAvailable: noticeText(r.latest) !== null, checkedAt: r.checkedAt, install, upgrade: UPGRADE, ...(r.error ? { error: r.error } : {}) };
}

/** `gw version`: the version, and which copy this is (an installed release, a checkout of main, a dev checkout). */
export function versionLine(install: InstallKind = installKind(PACKAGE_ROOT)): string {
  return `gw ${VERSION}${dim(` · ${install.label} · ${install.path}`)}`;
}

/** `gw version --check` / `gw update --check`. Exit 1 only when GitHub couldn't be asked. */
export async function runVersionCheck(json: boolean, deps: CheckDeps = {}): Promise<number> {
  const r = await versionReport({ ...deps, force: true });
  if (json) {
    console.log(JSON.stringify(r, null, 2));
    return r.error ? 1 : 0;
  }
  if (r.error) {
    console.log(`Couldn't check for a newer release: ${r.error}${r.latest ? ` (the last one seen was ${r.latest})` : ""}`);
    console.log(dim(versionLine(r.install)));
    console.log(nextLine("gw version --check", "try again once GitHub is reachable"));
    return 1;
  }
  if (r.updateAvailable) {
    console.log(yellow(`Greenware ${r.latest} is available (you have ${r.version}).`));
    console.log(dim(versionLine(r.install)));
    console.log(nextLine(UPGRADE));
  } else {
    console.log(`${green("✓")} Up to date (the newest release is ${r.latest}).`);
    console.log(dim(versionLine(r.install)));
  }
  return 0;
}

/**
 * `gw version --check --hook`: the Claude Code plugin's SessionStart hook. Prints hook JSON only when a newer
 * release exists, so Claude can tell the user; prints nothing otherwise, and nothing inside a stage agent.
 */
export async function claudeHookOutput(deps: CheckDeps & { kind?: () => InstallKind } = {}): Promise<string> {
  const env = deps.env ?? process.env;
  if (env.GW_NO_UPDATE_CHECK || env.GW_STAGE || env.GW_PLAY) return "";
  const r = await latestRelease({ ...deps, env, timeoutMs: 3000 });
  const text = noticeText(r.latest);
  if (!text || (deps.kind ?? (() => installKind(PACKAGE_ROOT)))().kind === "development") return "";
  return JSON.stringify({
    systemMessage: text,
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: `Greenware ${r.latest} is available; this machine runs gw ${VERSION}. When the user next works with Greenware, tell them once, in one line, and offer to run \`${UPGRADE}\` for them (it refuses while a play is running, and names the plays).`,
    },
  });
}

/** For `gw doctor`: a note, never a failure. */
export function versionCheckLine(r: VersionReport): { name: string; ok: boolean | null; detail: string; fix?: string } {
  const name = "greenware version";
  if (r.updateAvailable) return { name, ok: null, detail: `${r.version} · ${r.latest} is available`, fix: r.upgrade };
  if (r.error) return { name, ok: null, detail: `${r.version} · couldn't check for a newer release (${r.error})${r.latest ? `; the last one seen was ${r.latest}` : ""}` };
  return { name, ok: true, detail: `${r.version} · up to date` };
}
