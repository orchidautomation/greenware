import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import catalog from "../clay/commands.json" with { type: "json" };
import { readClayVersion, withoutBuildMetadata } from "../clay/catalog.ts";
import { stateDir } from "../core/factory.ts";
import { writeAtomic } from "../core/fsutil.ts";

/** The official Clay CLI package. It runs under Bun, so users don't need Node. */
export const CLAY_PACKAGE = "@clay-run/cli";
export const CLAY_VERSION: string = catalog.version;

export function clayBin(): string {
  return process.env.GW_CLAY_BIN ?? "clay";
}

/** The Clay CLI's version, or null when it isn't installed. */
export function clayVersion(bin = clayBin()): string | null {
  return readClayVersion(bin);
}

/** Where `gw` puts launchers; the installer's choice (GREENWARE_BIN), else ~/.local/bin. */
export function launcherDir(): string {
  return process.env.GREENWARE_BIN ?? join(process.env.HOME ?? "~", ".local", "bin");
}

/**
 * Install the Clay CLI for this user: `bun add` into ~/.greenware/clay-cli and a `clay` launcher next to
 * `gw`. No sudo, no Node. Returns the launcher path.
 */
export function installClayCli(log: (line: string) => void = () => {}, bun = process.execPath): string {
  const dir = join(stateDir(), "clay-cli");
  const launcher = join(launcherDir(), "clay");
  const entry = join(dir, "node_modules", CLAY_PACKAGE, "dist", "index.js");
  const legacyEntry = join(process.env.HOME ?? "~", ".greenware", "clay-cli", "node_modules", CLAY_PACKAGE, "dist", "index.js");
  const shellQuote = (p: string) => `'${p.replaceAll("'", "'\\''")}'`;
  const stat = lstatSync(launcher, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || !readFileSync(launcher, "utf8").split("\n").some((line) =>
    line.startsWith("exec ") && [shellQuote(entry), `"${entry}"`, `"${legacyEntry}"`].some((p) => line.endsWith(` --bun ${p} "$@"`))))) {
    throw new Error(`Not replacing the unmanaged Clay launcher at ${launcher}; move it or install ${CLAY_PACKAGE}@${CLAY_VERSION} yourself`);
  }
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(join(dir, "package.json"), { throwIfNoEntry: false })) writeFileSync(join(dir, "package.json"), '{ "private": true }\n');
  const pin = `${CLAY_PACKAGE}@${CLAY_VERSION}`;
  log(`Installing the Clay CLI (${pin})…`);
  const r = spawnSync(bun, ["add", "--exact", pin], { cwd: dir, encoding: "utf8", timeout: 300_000 });
  if (r.status !== 0) throw new Error(`bun add ${pin} failed: ${(r.stderr || r.stdout || "").trim().split("\n").pop() || r.error?.message || r.status}`);
  const probe = spawnSync(bun, ["--bun", entry, "--version"], { encoding: "utf8", timeout: 20_000 });
  if (probe.status !== 0 || withoutBuildMetadata(probe.stdout.trim()) !== CLAY_VERSION) throw new Error(`Installed ${pin} did not report version ${CLAY_VERSION}`);
  writeAtomic(launcher, `#!/bin/sh\nexec ${shellQuote(bun)} --bun ${shellQuote(entry)} "$@"\n`);
  chmodSync(launcher, 0o755);
  return launcher;
}

/** Select exactly the reviewed CLI, without silently replacing an explicit override or external binary. */
export function ensureClayCli(log: (line: string) => void): string {
  const bin = clayBin();
  if (clayVersion(bin) === CLAY_VERSION) return bin;
  if (process.env.GW_CLAY_BIN !== undefined) {
    throw new Error(`GW_CLAY_BIN points to ${bin}; set it to Clay ${CLAY_VERSION} or unset it so Greenware can install the pinned CLI`);
  }
  const launcher = installClayCli(log);
  log(`✓ Clay ${CLAY_VERSION} installed → ${launcher}`);
  if ((process.env.PATH ?? "").split(":")[0] !== launcherDir()) {
    log(`Put ${launcherDir()} first on PATH so subsequent commands select this launcher.`);
    process.env.PATH = `${launcherDir()}:${process.env.PATH ?? ""}`;
  }
  return launcher;
}
