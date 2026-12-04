#!/usr/bin/env bun
/**
 * The local affected-only check (`bun run check:changed`, agent.yaml quality.fast/verify): the typecheck, then the
 * tests scripts/ci/select-tests.ts picks for what this branch changed against origin/main, including uncommitted and
 * untracked files. CI's `scope` job runs the same selector on the pull request's file list.
 *
 * An engine change selects most of the suite; a CLI-only change selects the tests that spawn the CLI or import it.
 * Test-, docs-, skill- and script-only changes run in seconds. `bun run check` still runs everything.
 *
 * Usage: bun scripts/ci/check-changed.ts [--base <ref>] [--list]   (--list prints the selection and runs nothing)
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileAt, selectTests, trackedFiles } from "./select-tests.ts";

const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

export function changedFiles(base: string): string[] {
  const mergeBase = git(["merge-base", base, "HEAD"]).trim();
  return [
    ...new Set([
      ...lines(git(["diff", "--name-only", `${mergeBase}...HEAD`])),
      ...lines(git(["diff", "--name-only", "HEAD"])),
      ...lines(git(["ls-files", "--others", "--exclude-standard"])),
    ]),
  ];
}

function run(cmd: string[]): number {
  console.log(`$ ${cmd.join(" ")}`);
  return spawnSync(cmd[0]!, cmd.slice(1), { stdio: "inherit" }).status ?? 1;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--base");
  const base = at >= 0 ? args[at + 1]! : "origin/main";
  let changed: string[];
  try {
    changed = changedFiles(base);
  } catch (error) {
    // No base to compare with (a shallow clone, no origin/main): check everything rather than nothing.
    console.error(`check:changed: can't diff against ${base} (${(error as Error).message.split("\n")[0]}); running everything.`);
    changed = ["package.json"];
  }
  const files = [...new Set([...trackedFiles(), ...lines(git(["ls-files", "--others", "--exclude-standard"]))])];
  // The package.json version-only check compares with the branch's merge base.
  let previousRev: string | undefined;
  try {
    previousRev = git(["merge-base", base, "HEAD"]).trim();
  } catch {
    previousRev = undefined;
  }
  const selection = selectTests({ changed, files, read: (f) => readFileSync(f, "utf8"), previous: previousRev ? fileAt(previousRev) : undefined });
  console.log(`check:changed: ${changed.length} changed file(s). ${selection.reason}.`);
  if (args.includes("--list")) {
    console.log(JSON.stringify(selection, null, 2));
    process.exit(0);
  }
  let status = run(["bun", "run", "typecheck"]);
  if (selection.tests === "all") status ||= run(["bun", "test"]);
  else if (selection.tests.length) status ||= run(["bun", "test", ...selection.tests]);
  process.exit(status);
}
