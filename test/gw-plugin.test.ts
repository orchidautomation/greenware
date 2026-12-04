import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** bin/gw-plugin is what every Herdr action, pane and the startup hook run (herdr-plugin.toml). */
const pluginDir = join(import.meta.dir, "..", "herdr-plugin");

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
}

/** A popup's failure pause in these tests (GW_PLUGIN_PAUSE; 3 s by default): long enough to measure, short enough not to wait. */
const PAUSE_MS = 400;

/** Run gw-plugin the way Herdr does: `sh bin/gw-plugin …` from the plugin folder, with a clean HOME. */
async function plugin(args: string[], env: Record<string, string>): Promise<Run> {
  const t = Date.now();
  const p = Bun.spawn(["sh", "bin/gw-plugin", ...args], { cwd: pluginDir, env: { PATH: "/usr/bin:/bin", GW_PLUGIN_PAUSE: String(PAUSE_MS / 1000), ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr, ms: Date.now() - t };
}

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "gw-plugin-"));
  const home = join(dir, "home with space");
  const cfg = join(dir, "plugin config");
  mkdirSync(home, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  // A stand-in for bun: prints where it ran and what it was asked to run.
  const fakeBun = join(dir, "fake-bun");
  writeFileSync(fakeBun, '#!/bin/sh\necho "cwd=$(pwd)"\necho "args=$*"\n');
  chmodSync(fakeBun, 0o755);
  return { dir, home, cfg, fakeBun };
}

describe("bin/gw-plugin failures stay readable and never break Herdr startup", () => {
  test("a recorded factory that is gone: popups say so and name gw herdr setup; the startup hook exits 0 at once", async () => {
    const s = sandbox();
    writeFileSync(join(s.cfg, "factory-root"), join(s.dir, "moved factory"));
    const env = { HOME: s.home, HERDR_PLUGIN_CONFIG_DIR: s.cfg, BUN: s.fakeBun };
    const [popup, startup] = await Promise.all([plugin(["herdr", "inbox"], env), plugin(["herdr", "view"], env)]);
    expect(popup.code).toBe(1);
    expect(popup.stderr).toContain("moved factory");
    expect(popup.stderr).toContain("gw herdr setup");
    expect(popup.stderr).not.toContain("cd:");
    expect(popup.stdout).not.toContain("args="); // never ran gw
    expect(popup.ms).toBeGreaterThanOrEqual(PAUSE_MS); // the reason stays up a moment
    expect(startup.code).toBe(0);
    expect(startup.stdout + startup.stderr).toBe("");
    expect(startup.ms).toBeLessThan(PAUSE_MS);
  }, 15_000);

  test("no bun anywhere: popups say bun is missing instead of closing on an exec error", async () => {
    const s = sandbox();
    mkdirSync(join(s.dir, "factory"));
    const r = await plugin(["herdr", "gates"], { HOME: s.home, GW_HOME: join(s.dir, "factory"), BUN: "no-such-bun" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("bun isn't installed");
  }, 15_000);

  test("no factory at all: the startup hook exits 0 without the popup's pause; a popup still explains", async () => {
    const s = sandbox();
    const env = { HOME: s.home, BUN: s.fakeBun };
    const [popup, startup] = await Promise.all([plugin(["herdr", "idea"], env), plugin(["herdr", "view"], env)]);
    expect(popup.code).toBe(1);
    expect(popup.stderr).toContain("no factory yet");
    expect(popup.ms).toBeGreaterThanOrEqual(PAUSE_MS);
    expect(startup.code).toBe(0);
    expect(startup.ms).toBeLessThan(PAUSE_MS);
  }, 15_000);

  test("a factory path with spaces, recorded by gw herdr setup, runs gw there with the arguments intact", async () => {
    const s = sandbox();
    const factory = join(s.dir, "my factory's root");
    mkdirSync(factory);
    writeFileSync(join(s.cfg, "factory-root"), `${factory}\n`);
    const r = await plugin(["herdr", "open-pane", "inbox"], { HOME: s.home, HERDR_PLUGIN_CONFIG_DIR: s.cfg, BUN: s.fakeBun });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`cwd=${factory}`);
    expect(r.stdout).toMatch(/args=.*\/src\/cli\/main\.ts herdr open-pane inbox/);
  });
});
