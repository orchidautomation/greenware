import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "../core/factory.ts";

/** The official Clay CLI package. It runs under Bun, so users don't need Node. */
export const CLAY_PACKAGE = "@clay-run/cli";

export function clayBin(): string {
  return process.env.GW_CLAY_BIN ?? "clay";
}

/** The Clay CLI's version, or null when it isn't installed. */
export function clayVersion(bin = clayBin()): string | null {
  try {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 20_000 });
    return r.status === 0 ? r.stdout.trim().split("\n")[0]! : null;
  } catch {
    return null;
  }
}

/** Where `gw` puts launchers; the installer's choice (GREENWARE_BIN), else ~/.local/bin. */
export function launcherDir(): string {
  return process.env.GREENWARE_BIN ?? join(process.env.HOME ?? "~", ".local", "bin");
}

/**
 * Install the Clay CLI for this user: `bun add` into ~/.greenware/clay-cli and a `clay` launcher next to
 * `gw`. No sudo, no Node. Returns the launcher path.
 */
export function installClayCli(log: (line: string) => void = () => {}): string {
  const dir = join(stateDir(), "clay-cli");
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, "package.json"))) writeFileSync(join(dir, "package.json"), '{ "private": true }\n');
  log(`Installing the Clay CLI (${CLAY_PACKAGE})…`);
  const r = spawnSync(process.execPath, ["add", CLAY_PACKAGE], { cwd: dir, encoding: "utf8", timeout: 300_000 });
  if (r.status !== 0) throw new Error(`bun add ${CLAY_PACKAGE} failed: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
  const bin = launcherDir();
  mkdirSync(bin, { recursive: true });
  const launcher = join(bin, "clay");
  writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" --bun "${join(dir, "node_modules", CLAY_PACKAGE, "dist", "index.js")}" "$@"\n`);
  chmodSync(launcher, 0o755);
  return launcher;
}
