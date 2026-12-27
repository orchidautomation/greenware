/** What git itself says about a factory's files: `gw doctor` asks it instead of reading .gitignore. */
import { spawnSync } from "node:child_process";

/** git in `cwd`, without the person's own ignore file: a teammate's clone doesn't have it. Null when git can't answer. */
export function git(cwd: string, args: string[], opts: { input?: string; gitDir?: string } = {}): string | null {
  const { GIT_DIR: _, GIT_WORK_TREE: __, GIT_INDEX_FILE: ___, ...own } = process.env;
  const env = { ...own, GIT_NO_REPLACE_OBJECTS: "1" };
  const r = spawnSync("git", ["-c", "core.excludesFile=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    input: opts.input,
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 1 << 28,
    env: opts.gitDir ? { ...env, GIT_DIR: opts.gitDir, GIT_WORK_TREE: cwd } : env,
  });
  return !r.error && (r.status === 0 || (r.status === 1 && args[0] === "check-ignore")) ? r.stdout : null;
}

/** For each path, the line that decides it ("clients/acme/.gitignore", 2, "!.clay/"), or null when none does. */
export function decided(cwd: string, paths: string[], gitDir?: string): Map<string, { file: string; line: number; pattern: string } | null> | null {
  const out = git(cwd, ["check-ignore", "-v", "-n", "--no-index", "-z", "--stdin"], { input: `${paths.join("\0")}\0`, gitDir });
  if (out === null) return null;
  const cells = out.split("\0");
  const found = new Map<string, { file: string; line: number; pattern: string } | null>();
  for (let i = 0; i + 3 < cells.length; i += 4) found.set(cells[i + 3]!, cells[i] ? { file: cells[i]!, line: Number(cells[i + 1]), pattern: cells[i + 2]! } : null);
  return found;
}

/** Whether the line that decides this path keeps it out. */
export const ignoredBy = (rules: ReturnType<typeof decided>, path: string): boolean => Boolean(rules?.get(path) && !rules.get(path)!.pattern.startsWith("!"));
