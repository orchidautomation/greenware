#!/usr/bin/env bun
/**
 * Brings a pull request up to date with its base (`gh pr update-branch`), the fix a red `main-current` status names,
 * but never while Pullfrog autofix is working on it: updating mid-run races the fix Pullfrog is about to push and
 * spends one of the pull request's autofix runs. The workflow removes the label when its run ends, so run this again
 * afterwards. Ported from felspar's scripts/update-branch.mjs.
 *
 * Usage: bun scripts/ci/update-branch.ts <number>   (reads GITHUB_REPOSITORY, default orchidautomation/greenware)
 */
import { execFileSync } from "node:child_process";
import { DEFAULT_REPOSITORY } from "./main-current.ts";
import { labels } from "./pullfrog-autofix.ts";

type Run = (cmd: string, args: string[], options: { encoding: "utf8" }) => string;

/** Whether to update a pull request, from `gh pr view --json state,labels`. */
export function updateDecision(pull: { state: string; labels?: { name: string }[] }): { update: boolean; reason: string } {
  if (pull.state !== "OPEN") return { update: false, reason: `the pull request is ${String(pull.state).toLowerCase()}` };
  if ((pull.labels ?? []).some((l) => l.name === labels.running)) {
    return { update: false, reason: `Pullfrog autofix is running (label ${labels.running}); run this again once the label is gone` };
  }
  return { update: true, reason: "no autofix run holds the pull request" };
}

/** Reads the pull request, then updates it only when updateDecision allows. A read that fails refuses. */
export function updateBranch({ number, repository, run = execFileSync as unknown as Run }: { number: number; repository: string; run?: Run }) {
  let pull;
  try {
    pull = JSON.parse(run("gh", ["pr", "view", String(number), "--repo", repository, "--json", "state,labels"], { encoding: "utf8" }));
  } catch (error) {
    return { updated: false, reason: `could not read #${number}: ${(error as Error).message}` };
  }
  const decision = updateDecision(pull);
  if (!decision.update) return { updated: false, reason: decision.reason };
  try {
    run("gh", ["pr", "update-branch", String(number), "--repo", repository], { encoding: "utf8" });
  } catch (error) {
    // gh before 2.46 has no `pr update-branch` subcommand; the REST endpoint does the same thing, and
    // the status this fixes names this script, so a host on an older gh must still be able to run it.
    if (!/unknown command "update-branch"/i.test((error as Error).message)) {
      // A conflict, missing permission or closed race: report it, do not retry.
      return { updated: false, reason: `GitHub refused the update: ${(error as Error).message}` };
    }
    try {
      run("gh", ["api", "-X", "PUT", `repos/${repository}/pulls/${number}/update-branch`], { encoding: "utf8" });
    } catch (second) {
      return { updated: false, reason: `GitHub refused the update: ${(second as Error).message}` };
    }
  }
  return { updated: true, reason: decision.reason };
}

if (import.meta.main) {
  const number = Number(process.argv[2]);
  if (!Number.isSafeInteger(number) || number <= 0) {
    console.error("Usage: bun scripts/ci/update-branch.ts <pull request number>");
    process.exit(2);
  }
  const result = updateBranch({ number, repository: process.env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY });
  console.log(`#${number}: ${result.updated ? "updated" : "not updated"}, ${result.reason}.`);
  process.exit(result.updated ? 0 : 1);
}
