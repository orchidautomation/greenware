import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A separate `gw`-like process that advances one play, so tests can kill it the way a Bash tool timeout
 * does. Mode "hang": the stage never finishes. Mode "claude:<bin>": a headless run of that fake claude.
 */
export function spawnDriver(root: string, id: string, mode: string) {
  const driver = join(root, "driver.ts");
  const src = join(import.meta.dir, "..", "src");
  writeFileSync(
    driver,
    `import { advance } from "${src}/core/engine.ts";
import { loadFactory } from "${src}/core/factory.ts";
import { HeadlessRunner } from "${src}/runner/headless.ts";
const [root, id, mode] = process.argv.slice(2);
const f = loadFactory(root);
const hang = { name: "hang", runStage: () => new Promise(() => setInterval(() => {}, 1000)) };
const runner = mode === "hang" ? hang : new HeadlessRunner(mode.slice("claude:".length));
await advance(f, { client: "acme", id }, { runner, maxSteps: 1 });
`,
  );
  return Bun.spawn([process.execPath, driver, root, id, mode], { env: { ...process.env, GW_HOME: root }, stdout: "pipe", stderr: "pipe" });
}

export async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}
