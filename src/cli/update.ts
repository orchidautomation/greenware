import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { findFactoryRoot, PACKAGE_ROOT } from "../core/factory.ts";
import { liveRuns } from "../core/lease.ts";

export const RELEASE_REPO = process.env.GREENWARE_REPO ?? "orchidautomation/greenware";

/** One step of an update: a command run with an argument list, never through a shell built from input. */
export interface UpdateStep {
  argv: string[];
  cwd?: string;
}

export type UpdatePlan = { ok: true; how: string; steps: UpdateStep[] } | { ok: false; reason: string };

function git(dir: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * How to update the copy of Greenware this `gw` runs from.
 * - An installed release (scripts/install.sh, ~/.greenware/app): run the newest release's installer again.
 * - A clean git checkout of main (or detached on it, like ~/.greenware/live): move it to origin/main.
 * - A development checkout (another branch, or uncommitted edits): refuse; that's the developer's to move.
 */
export function updatePlan(dir: string = PACKAGE_ROOT, tag?: string): UpdatePlan {
  if (tag !== undefined && !/^v\d[\w.-]*$/.test(tag)) return { ok: false, reason: `"${tag}" isn't a release tag (like v0.4.0)` };
  const head = git(dir, ["rev-parse", "HEAD"]);
  if (!head) {
    // The release's own installer, reinstalled in place (it also refreshes the Claude Code and Herdr plugins).
    // A private fork's asset needs the user's gh login, so gh is the fallback.
    const url = `https://github.com/${RELEASE_REPO}/releases/${tag ? `download/${tag}` : "latest/download"}/install.sh`;
    const script = `set -eu; f="$(mktemp)"; trap 'rm -f "$f"' EXIT; curl -fsSL "$2" -o "$f" 2>/dev/null || gh release download ${tag ?? ""} --repo "$1" --pattern install.sh --clobber -O "$f"; GREENWARE_HOME="$3" GREENWARE_NO_START=1 sh "$f" ${tag ?? ""}`;
    return { ok: true, how: `reinstall ${tag ?? "the newest release"} from ${RELEASE_REPO}`, steps: [{ argv: ["sh", "-c", script, "gw-update", RELEASE_REPO, url, dir] }] };
  }
  if (tag) return { ok: false, reason: `${dir} is a git checkout; pick a version with git (git -C ${dir} checkout --detach ${tag})` };
  const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const dirty = (git(dir, ["status", "--porcelain", "--untracked-files=no"]) ?? "").split("\n").filter(Boolean).length;
  if (dirty) return { ok: false, reason: `${dir} has ${dirty} uncommitted change${dirty === 1 ? "" : "s"}; it's a development checkout, so update it by hand` };
  const refresh: UpdateStep[] = [
    { argv: ["bun", "install", "--frozen-lockfile"], cwd: dir },
    { argv: [process.execPath, join(dir, "src", "cli", "clay-maintenance.ts")], cwd: dir },
  ];
  if (branch === "main") return { ok: true, how: `pull main in ${dir}`, steps: [{ argv: ["git", "-C", dir, "pull", "--ff-only"] }, ...refresh] };
  if (branch !== "HEAD") return { ok: false, reason: `${dir} is on branch ${branch}; it's a development checkout, so update it by hand` };
  return {
    ok: true,
    how: `move ${dir} to origin/main`,
    steps: [{ argv: ["git", "-C", dir, "fetch", "origin"] }, { argv: ["git", "-C", dir, "checkout", "--detach", "origin/main"] }, ...refresh],
  };
}

/** Which copy of Greenware a directory is, in the terms `gw update` acts on. */
export interface InstallKind {
  kind: "release" | "main" | "detached" | "development";
  label: string;
  path: string;
}

export function installKind(dir: string = PACKAGE_ROOT): InstallKind {
  const head = git(dir, ["rev-parse", "--short", "HEAD"]);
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

export function runUpdate(tag?: string): number {
  const running = updateBlockers();
  if (running.length) {
    console.error(
      `gw update: not while plays are running; the new code would replace what they run on:\n${running.map((r) => `  ${r}`).join("\n")}\nLet them finish (gw wait <client>/<play>) or stop them (gw stop <client>/<play> --force --comment "<why>"), then update again.`,
    );
    return 1;
  }
  const plan = updatePlan(PACKAGE_ROOT, tag);
  if (!plan.ok) {
    console.error(`gw update: ${plan.reason}`);
    return 1;
  }
  console.log(`Updating Greenware: ${plan.how}`);
  for (const s of plan.steps) {
    const r = spawnSync(s.argv[0]!, s.argv.slice(1), { cwd: s.cwd, stdio: "inherit" });
    if (r.status !== 0) {
      console.error(`gw update: ${s.argv.slice(0, 3).join(" ")} failed`);
      return 1;
    }
  }
  console.log("Done. `gw version` shows the new one. Plays that were stopped or waiting at a gate use it from their next command; the release notes say what changes for plays in flight.");
  return 0;
}
