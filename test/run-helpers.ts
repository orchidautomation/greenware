import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A separate `gw`-like process that advances one play, so tests can kill it the way a Bash tool timeout
 * does. Mode "hang": the stage never finishes. Mode "claude:<bin>": a headless run of that fake claude.
 * `survivesSigterm`: a handler of its own keeps the driver alive through SIGTERM, as a CLI that handles the
 * signal itself would, so it can still record what happens to its agent.
 */
export function spawnDriver(root: string, id: string, mode: string, opts: { survivesSigterm?: boolean } = {}) {
  const driver = join(root, "driver.ts");
  const src = join(import.meta.dir, "..", "src");
  writeFileSync(
    driver,
    `import { advance } from "${src}/core/engine.ts";
import { loadFactory } from "${src}/core/factory.ts";
import { HeadlessRunner } from "${src}/runner/headless.ts";
const [root, id, mode, survives] = process.argv.slice(2);
if (survives) process.on("SIGTERM", () => {});
const f = loadFactory(root);
const hang = { name: "hang", runStage: () => new Promise(() => setInterval(() => {}, 1000)) };
const runner = mode === "hang" ? hang : new HeadlessRunner(mode.slice("claude:".length));
await advance(f, { client: "acme", id }, { runner, maxSteps: 1 });
`,
  );
  return Bun.spawn([process.execPath, driver, root, id, mode, ...(opts.survivesSigterm ? ["survives"] : [])], { env: { ...process.env, GW_HOME: root }, stdout: "pipe", stderr: "pipe" });
}

export async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

/** Every file in `dir` (recursively) whose name matches `name`, as paths; `dir` may not exist. A leftover-key-file search. */
export function findFiles(dir: string, name: RegExp, depth = 8): string[] {
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  if (depth < 0) return [];
  const found: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) found.push(...findFiles(path, name, depth - 1));
    else if (e.isFile() && name.test(e.name)) found.push(path); // regular files only: reading a fifo or socket would block
  }
  return found;
}

/** The per-stage Claude Code settings files (and half-written copies) under a factory: they may hold an API key. */
export const stageSettingsFiles = (factoryRoot: string): string[] => findFiles(join(factoryRoot, ".greenware", "stages"), /\.settings\.json/);

/** Every file under `dir` whose text contains `needle` (a planted fake key), skipping files over 1 MB and unreadable ones. */
export function filesContaining(dir: string, needle: string, depth = 6): string[] {
  const { readFileSync, statSync } = require("node:fs") as typeof import("node:fs");
  return findFiles(dir, /./, depth).filter((p) => {
    try {
      return statSync(p).size < 1_000_000 && readFileSync(p, "utf8").includes(needle);
    } catch {
      return false;
    }
  });
}

/**
 * A live process on this host that has nothing to do with any play, leading a process group of its own, so a
 * group signal sent to it by mistake lands on it. `detached` makes node call `setsid()` before exec, which is
 * how the headless runner isolates a stage agent too, and it works on macOS, which has no `setsid` command.
 * Throws rather than hand back a pid that might share a group with the test runner.
 */
export function stranger(): { pid: number; stop: () => void } {
  const p = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const pid = p.pid;
  if (pid === undefined) throw new Error("stranger: spawn gave no pid");
  const pgid = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  if (pgid !== String(pid)) {
    p.kill();
    throw new Error(`stranger ${pid} leads no process group of its own (pgid ${pgid || "unknown"})`);
  }
  p.unref();
  return { pid, stop: () => void p.kill() };
}
