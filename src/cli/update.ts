import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { markUpdating } from "../core/engine-version.ts";
import { findFactoryRoot, PACKAGE_ROOT } from "../core/factory.ts";
import { liveRuns } from "../core/lease.ts";
import { dim, green, nextLine, yellow } from "./format.ts";

export const RELEASE_REPO = process.env.GREENWARE_REPO ?? "orchidautomation/greenware";

/** One step of an update: a command run with an argument list, never through a shell built from input. */
export interface UpdateStep {
  argv: string[];
  cwd?: string;
  /** What the step does, for the error when it fails ("couldn't <label>"). Never the argv: one step is a script. */
  label: string;
}

/** `reinstall`: the one step is the release installer, which replaces the whole app folder before its Clay setup. */
export type UpdatePlan = { ok: true; how: string; steps: UpdateStep[]; reinstall?: true } | { ok: false; reason: string; next?: string };

function git(dir: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * The git repository `dir` is in, or null. `own`: `dir` is that repository's top folder, so it is a checkout of
 * Greenware. Otherwise the repository is someone else's (a home folder kept in git, around ~/.greenware/app), and
 * nothing about it says anything about this gw.
 */
export function repositoryAround(dir: string): { top: string; own: boolean } | null {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  try {
    return { top, own: realpathSync(top) === realpathSync(dir) };
  } catch {
    return { top, own: false };
  }
}

/** The installer command that updates the copy in `dir`, as a person pastes it. */
function installerCommand(dir: string, tag?: string): string {
  const env = [
    ...(process.env.GREENWARE_REPO ? [`GREENWARE_REPO=${shellQuote(RELEASE_REPO)}`] : []),
    ...(dir === join(process.env.HOME ?? "~", ".greenware", "app") ? [] : [`GREENWARE_HOME=${shellQuote(dir)}`]),
  ];
  return `curl -fsSL greenware.sh | ${[...env, "sh"].join(" ")}${tag ? ` -s -- ${tag}` : ""}`;
}

const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * How to update the copy of Greenware this `gw` runs from.
 * - A folder inside somebody else's git repository: change nothing, and give the installer command.
 * - An installed release (scripts/install.sh, ~/.greenware/app): run the newest release's installer again.
 * - A clean git checkout of main (or detached on it, like ~/.greenware/live): move it to origin/main.
 * - A development checkout (another branch, or uncommitted edits): refuse; that's the developer's to move.
 */
export function updatePlan(dir: string = PACKAGE_ROOT, tag?: string): UpdatePlan {
  if (tag !== undefined && !/^v\d[\w.-]*$/.test(tag)) return { ok: false, reason: `"${tag}" isn't a release tag (like v0.4.0)` };
  const repo = repositoryAround(dir);
  if (repo && !repo.own) {
    return { ok: false, reason: `${dir} is inside another git repository (${repo.top}), not a checkout of its own, so nothing was changed. The installer updates this copy and leaves that repository alone`, next: installerCommand(dir, tag) };
  }
  const head = git(dir, ["rev-parse", "HEAD"]);
  if (!head) {
    // The release's own installer, reinstalled in place (it also refreshes the Claude Code and Herdr plugins).
    // A private fork's asset needs the user's gh login, so gh is the fallback.
    const url = `https://github.com/${RELEASE_REPO}/releases/${tag ? `download/${tag}` : "latest/download"}/install.sh`;
    // A failed download changes nothing, and says so: offline, rate-limited, or a tag with no release.
    const script = `set -eu; f="$(mktemp)"; trap 'rm -f "$f"' EXIT; curl -fsSL "$2" -o "$f" 2>/dev/null || { command -v gh >/dev/null 2>&1 && gh release download ${tag ?? ""} --repo "$1" --pattern install.sh --clobber -O "$f" 2>/dev/null; } || { echo "gw update: couldn't download $2 (offline, rate-limited, or no such release?). Nothing changed; gw is as it was." >&2; exit 1; }; GREENWARE_HOME="$3" GREENWARE_NO_START=1 sh "$f" ${tag ?? ""}`;
    return {
      ok: true,
      how: `reinstall ${tag ?? "the newest release"} from ${RELEASE_REPO}`,
      reinstall: true,
      steps: [{ argv: ["sh", "-c", script, "gw-update", RELEASE_REPO, url, dir], label: `reinstall ${tag ?? "the newest release"} (the message above says why)` }],
    };
  }
  if (tag) return { ok: false, reason: `${dir} is a git checkout; pick a version with git (git -C ${dir} checkout --detach ${tag})` };
  const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const dirty = (git(dir, ["status", "--porcelain", "--untracked-files=no"]) ?? "").split("\n").filter(Boolean).length;
  if (dirty) return { ok: false, reason: `${dir} has ${dirty} uncommitted change${dirty === 1 ? "" : "s"}; it's a development checkout, so update it by hand` };
  const refresh: UpdateStep[] = [
    { argv: ["bun", "install", "--frozen-lockfile"], cwd: dir, label: `install the new code's dependencies; run bun install --frozen-lockfile in ${dir} before using gw` },
    { argv: [process.execPath, `--config=${join(dir, "src", "runtime.bunfig.toml")}`, "--no-env-file", join(dir, "src", "cli", "clay-maintenance.ts")], cwd: dir, label: "refresh the Clay CLI, catalog and official skills; gw doctor --fix retries it" },
  ];
  if (branch === "main") return { ok: true, how: `pull main in ${dir}`, steps: [{ argv: ["git", "-C", dir, "pull", "--ff-only"], label: `pull main in ${dir}` }, ...refresh] };
  if (branch !== "HEAD") return { ok: false, reason: `${dir} is on branch ${branch}; it's a development checkout, so update it by hand` };
  return {
    ok: true,
    how: `move ${dir} to origin/main`,
    steps: [
      { argv: ["git", "-C", dir, "fetch", "origin"], label: `fetch origin in ${dir}` },
      { argv: ["git", "-C", dir, "checkout", "--detach", "origin/main"], label: `move ${dir} to origin/main` },
      ...refresh,
    ],
  };
}

/** Which file the app folder holds right now: the installer swaps the whole folder in, so a new release is a new file. */
function appIdentity(dir: string): string | null {
  try {
    const st = statSync(join(dir, "src", "version.ts"));
    return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
  } catch {
    return null;
  }
}

/** The version a failed reinstall left installed, when it did replace the app folder; null when nothing changed. */
function installedVersion(dir: string, before: string | null): string | null {
  const now = appIdentity(dir);
  if (now === null || now === before) return null;
  const m = /VERSION = "([^"]+)"/.exec(readFileSync(join(dir, "src", "version.ts"), "utf8"));
  return m?.[1] ?? "(unknown version)";
}

/** Which copy of Greenware a directory is, in the terms `gw update` acts on. */
export interface InstallKind {
  kind: "release" | "main" | "detached" | "development";
  label: string;
  path: string;
}

export function installKind(dir: string = PACKAGE_ROOT): InstallKind {
  const head = repositoryAround(dir)?.own ? git(dir, ["rev-parse", "--short", "HEAD"]) : null;
  if (!head) return { kind: "release", label: "installed release", path: dir };
  const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const dirty = (git(dir, ["status", "--porcelain", "--untracked-files=no"]) ?? "").split("\n").filter(Boolean).length;
  if (dirty) return { kind: "development", label: `development checkout @ ${head} (${dirty} uncommitted change${dirty === 1 ? "" : "s"})`, path: dir };
  if (branch === "main") return { kind: "main", label: `checkout of main @ ${head}`, path: dir };
  if (branch === "HEAD") return { kind: "detached", label: `detached checkout @ ${head}`, path: dir };
  return { kind: "development", label: `development checkout on ${branch} @ ${head}`, path: dir };
}

/**
 * The plays a run is advancing right now, in the factory this `gw` would use. An update swaps the code in place,
 * and a running engine and its stage agents read prompts and call `gw` from that folder, so it waits for them.
 */
export function updateBlockers(): string[] {
  const root = findFactoryRoot();
  return root ? liveRuns({ root }).map((r) => r.ref + " (pid " + r.lease.pid + " on " + r.lease.host + ", since " + r.lease.startedAt + ")") : [];
}

/** `plan` is for tests: a fake installer step, never the network. */
export function runUpdate(tag?: string, dir: string = PACKAGE_ROOT, plan: UpdatePlan = updatePlan(dir, tag)): number {
  const running = updateBlockers();
  if (running.length) {
    const first = running[0]!.split(" (")[0]!;
    console.error(`gw update: not while plays are running (the update replaces the code they run on)`);
    for (const r of running) console.error(dim(`  ${r}`));
    console.error(nextLine(`gw wait ${first}`, "then update again"));
    console.error(dim(`  or gw stop ${first} --force --comment "<why>"`));
    return 1;
  }
  if (!plan.ok) {
    console.error(`gw update: ${plan.reason}`);
    if (plan.next) console.error(nextLine(plan.next));
    if (tag !== undefined && !/^v\d/.test(tag)) console.error(nextLine("gw update", "the newest release"));
    return 1;
  }
  console.log(`Updating Greenware: ${plan.how}`);
  let partial = false;
  // Herdr play drivers wait while this runs, so none reloads half-updated code (ORCHID-289).
  const done = markUpdating();
  const before = appIdentity(dir);
  try {
    for (const s of plan.steps) {
      // env explicitly: Bun's spawnSync otherwise hands the child the environment gw started with, not process.env now.
      const r = spawnSync(s.argv[0]!, s.argv.slice(1), { cwd: s.cwd, stdio: "inherit", env: process.env });
      if (r.status !== 0) {
        const landed = plan.reinstall ? installedVersion(dir, before) : null;
        if (landed === null) {
          console.error(`gw update: couldn't ${s.label} (exit ${r.status ?? r.signal ?? r.error?.message})`);
          return 1;
        }
        // The installer swapped in the new release, then a later step of its own (Clay setup) failed: the update
        // landed, so say so and still re-check the plays in flight, but exit 1 because setup isn't finished.
        console.error(`gw update: Greenware ${landed} is installed, but its Clay setup didn't finish (the message above says why)`);
        console.error(nextLine("gw doctor --fix", "finishes the Clay setup"));
        partial = true;
        break;
      }
    }
  } finally {
    done();
  }
  if (partial) {
    recheckAfterUpdate(dir);
    return 1;
  }
  console.log(`${green("✓")} Updated Greenware (${plan.how})`);
  console.log(dim("  Stopped plays and plays at a gate use it from their next command;"));
  console.log(dim("  each play tab in Herdr reloads it on its own before its next stage."));
  console.log(dim("  The release notes say what changes for plays in flight."));
  recheckAfterUpdate(dir);
  console.log(nextLine("gw version", "shows the new one"));
  return 0;
}

/** The argv that runs `gw recheck` on the code installed in `dir` now (not the code this process loaded). */
export function recheckArgv(dir: string = PACKAGE_ROOT): string[] {
  // Like a Herdr driver's reload (ORCHID-332): Bun never reads a bunfig.toml or .env from the current folder.
  const config = join(dir, "src", "runtime.bunfig.toml");
  return [process.execPath, ...(existsSync(config) ? [`--config=${config}`] : []), "--no-env-file", join(dir, "src", "cli", "main.ts"), "recheck"];
}

type Run = (cmd: string, args: string[], opts: { stdio: "inherit"; cwd: string; env: NodeJS.ProcessEnv }) => { status: number | null; error?: Error };

/**
 * After an update, re-check every play in flight against the new rules (ORCHID-569). This process still runs the
 * old code, so the check runs in a new one on the files the update just installed. It only reports: a failure to
 * run it is a warning and never fails the update. Nothing to do outside a factory.
 */
export function recheckAfterUpdate(dir: string = PACKAGE_ROOT, run: Run = spawnSync): void {
  const root = findFactoryRoot();
  if (!root) return;
  console.log("");
  const [cmd, ...args] = recheckArgv(dir);
  // From the install, not the current folder, which may be a play's (ORCHID-720); GW_HOME keeps it on the same factory.
  const r = run(cmd!, args, { stdio: "inherit", cwd: dir, env: { ...process.env, GW_HOME: root } });
  if (r.status !== 0) console.error(yellow(`gw update: couldn't re-check the plays in flight (${r.error?.message ?? `exit ${r.status}`}); run gw recheck`));
}
