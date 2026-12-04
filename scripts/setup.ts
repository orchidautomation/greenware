#!/usr/bin/env bun
/**
 * Prepares a fresh checkout for development (agent.yaml quality.setup): checks Bun matches the pinned .bun-version,
 * then installs the locked dependencies. `--check` only reports, changing nothing, and exits non-zero when the
 * checkout isn't ready. It never needs a Clay login, a Herdr or the network beyond the package registry.
 *
 * Usage: bun scripts/setup.ts [--check]
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Readiness {
  ok: boolean;
  problems: string[];
}

/** Whether a checkout at `root`, run by Bun `bunVersion`, is ready for `bun test` and `bun run check`. */
export function readiness(root: string, bunVersion: string, lockfileInSync: () => boolean): Readiness {
  const problems: string[] = [];
  const pinned = readFileSync(join(root, ".bun-version"), "utf8").trim();
  if (bunVersion !== pinned) problems.push(`Bun is ${bunVersion}, but .bun-version pins ${pinned} (CI runs ${pinned}): install it with \`curl -fsSL https://bun.sh/install | bash -s bun-v${pinned}\`.`);
  if (!existsSync(join(root, "node_modules"))) problems.push("node_modules is missing: run `bun scripts/setup.ts`.");
  if (!lockfileInSync()) problems.push("bun.lock doesn't match package.json (`bun install --frozen-lockfile` refuses it): that is a change to review, not something setup fixes.");
  return { ok: problems.length === 0, problems };
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const check = process.argv.includes("--check");
  const install = (extra: string[]) => spawnSync("bun", ["install", "--frozen-lockfile", ...extra], { cwd: root, stdio: check ? "pipe" : "inherit" }).status === 0;
  if (!check && !install([])) {
    console.error("setup: `bun install --frozen-lockfile` failed. If bun.lock is out of date, that is a change to review, not something setup fixes.");
    process.exit(1);
  }
  const result = readiness(root, Bun.version, () => install(["--dry-run"]));
  for (const p of result.problems) console.error(`setup: ${p}`);
  console.log(result.ok ? "setup: ready (Bun matches .bun-version, dependencies installed from bun.lock)." : "setup: not ready.");
  process.exit(result.ok ? 0 : 1);
}
