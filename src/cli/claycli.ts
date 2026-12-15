import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import catalog from "../clay/commands.json" with { type: "json" };
import { readClayVersion, withoutBuildMetadata } from "../clay/catalog.ts";
import { BUN_RUN_FLAGS, stateDir } from "../core/factory.ts";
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

const shellQuote = (p: string) => `'${p.replaceAll("'", "'\\''")}'`;

/**
 * The launcher's one `exec` line. Bun gets Greenware's empty config and no .env file: `gw clay` runs from the play
 * folder, and a plain `bun` would load a bunfig.toml (whose `preload` runs code first) or .env a stage agent wrote
 * there (ORCHID-332, ORCHID-448).
 */
function launcherLine(bun: string, entry: string): string {
  return `exec ${shellQuote(bun)} ${BUN_RUN_FLAGS.map(shellQuote).join(" ")} --bun ${shellQuote(entry)} "$@"`;
}

/** Whether a launcher file is one Greenware wrote: an `exec … --bun <entry> "$@"` line, pinned or from before the pin; `current` when it pins this checkout's flags. */
function managedLauncher(path: string, entries: string[]): { current: boolean; line: string; pinnedLine: string } | null {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null;
  const flags = BUN_RUN_FLAGS.map(shellQuote).join(" ");
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.startsWith("exec ")) continue;
    for (const entry of entries) {
      for (const p of [shellQuote(entry), `"${entry}"`]) {
        const tail = ` --bun ${p} "$@"`;
        if (!line.endsWith(tail)) continue;
        // `exec <bun> [our flags] --bun <entry> "$@"`: re-derive it with the current flags, wherever Greenware now lives.
        const head = line.slice(0, line.length - tail.length);
        const at = head.indexOf(" '--config=");
        const pinnedLine = `${at >= 0 ? head.slice(0, at) : head} ${flags}${tail}`;
        return { current: line === pinnedLine, line, pinnedLine };
      }
    }
  }
  return null;
}

function clayEntries(): string[] {
  const entry = (root: string) => join(root, "node_modules", CLAY_PACKAGE, "dist", "index.js");
  return [entry(join(stateDir(), "clay-cli")), entry(join(process.env.HOME ?? "~", ".greenware", "clay-cli"))];
}

/**
 * Install the Clay CLI for this user: `bun add` into ~/.greenware/clay-cli and a `clay` launcher next to
 * `gw`. No sudo, no Node. Returns the launcher path.
 */
export function installClayCli(log: (line: string) => void = () => {}, bun = process.execPath): string {
  const dir = join(stateDir(), "clay-cli");
  const launcher = join(launcherDir(), "clay");
  const entry = clayEntries()[0]!;
  if (lstatSync(launcher, { throwIfNoEntry: false }) && !managedLauncher(launcher, clayEntries())) {
    throw new Error(`Not replacing the unmanaged Clay launcher at ${launcher}; move it or install ${CLAY_PACKAGE}@${CLAY_VERSION} yourself`);
  }
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(join(dir, "package.json"), { throwIfNoEntry: false })) writeFileSync(join(dir, "package.json"), '{ "private": true }\n');
  const pin = `${CLAY_PACKAGE}@${CLAY_VERSION}`;
  log(`Installing the Clay CLI (${pin})…`);
  const r = spawnSync(bun, ["add", "--exact", pin], { cwd: dir, encoding: "utf8", timeout: 300_000 });
  if (r.status !== 0) throw new Error(`bun add ${pin} failed: ${(r.stderr || r.stdout || "").trim().split("\n").pop() || r.error?.message || r.status}`);
  const probe = spawnSync(bun, [...BUN_RUN_FLAGS, "--bun", entry, "--version"], { encoding: "utf8", timeout: 20_000 });
  if (probe.status !== 0 || withoutBuildMetadata(probe.stdout.trim()) !== CLAY_VERSION) throw new Error(`Installed ${pin} did not report version ${CLAY_VERSION}`);
  writeAtomic(launcher, `#!/bin/sh\n${launcherLine(bun, entry)}\n`);
  chmodSync(launcher, 0o755);
  return launcher;
}

/** A Clay launcher from before the pin (or from another Greenware checkout) gets this one's Bun flags, with no reinstall. */
function pinLauncher(log: (line: string) => void): void {
  const launcher = join(launcherDir(), "clay");
  const m = managedLauncher(launcher, clayEntries());
  if (!m || m.current) return;
  writeAtomic(launcher, readFileSync(launcher, "utf8").replace(m.line, () => m.pinnedLine));
  chmodSync(launcher, 0o755);
  log(`✓ Pinned Bun's config on the Clay launcher → ${launcher}`);
}

/** Select exactly the reviewed CLI, without silently replacing an explicit override or external binary. */
export function ensureClayCli(log: (line: string) => void): string {
  const bin = clayBin();
  if (process.env.GW_CLAY_BIN === undefined) pinLauncher(log);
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
