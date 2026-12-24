import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import catalog from "../clay/commands.json" with { type: "json" };
import { withoutBuildMetadata } from "../clay/catalog.ts";
import { PACKAGE_ROOT, stateDir } from "../core/factory.ts";
import { writeAtomic } from "../core/fsutil.ts";
import { clayBin, privateClayLauncher } from "../clay/bin.ts";

/** The official Clay CLI package. It runs under Bun, so users don't need Node. */
export const CLAY_PACKAGE = "@clay-run/cli";
export const CLAY_VERSION: string = catalog.version;

export { clayBin } from "../clay/bin.ts";

/**
 * Run the Clay CLI for something that uses no folder: a login, a workspace switch, a whoami, its version. The CLI runs
 * on Bun, which reads a tsconfig.json from its working folder, and the current one may be a play's, so it starts in
 * Greenware's own (ORCHID-720). A command that reads or writes files goes through clayx. A GW_CLAY_BIN given as a
 * relative path still counts from the current folder.
 */
export function runClay(args: string[], o: { env?: NodeJS.ProcessEnv; stdio?: "inherit"; timeout?: number } = {}, bin = clayBin()): SpawnSyncReturns<string> {
  return spawnSync(bin.includes("/") ? resolve(bin) : bin, args, { env: process.env, ...o, encoding: "utf8", cwd: PACKAGE_ROOT });
}

/** The Clay CLI's version, or null when it isn't installed. */
export function clayVersion(bin = clayBin()): string | null {
  const r = runClay(["--version"], { timeout: 20_000 }, bin);
  return r.status === 0 ? withoutBuildMetadata((r.stdout || r.stderr).trim()) || null : null;
}

/** Where the installer puts `gw` (GREENWARE_BIN, else ~/.local/bin). Greenware's Clay launcher no longer lives here. */
export function launcherDir(): string {
  return process.env.GREENWARE_BIN ?? join(process.env.HOME ?? "~", ".local", "bin");
}

const shellQuote = (p: string) => `'${p.replaceAll("'", "'\\''")}'`;

/** Everything the launcher depends on lives in the Clay install folder, beside the entry it runs. */
function clayPaths() {
  const dir = join(stateDir(), "clay-cli");
  return {
    dir,
    entry: join(dir, "node_modules", CLAY_PACKAGE, "dist", "index.js"),
    legacyEntry: join(process.env.HOME ?? "~", ".greenware", "clay-cli", "node_modules", CLAY_PACKAGE, "dist", "index.js"),
    config: join(dir, "runtime.bunfig.toml"),
    launcher: privateClayLauncher(),
    /** Where releases before ORCHID 591 wrote the launcher, on the person's PATH. */
    legacyLauncher: join(launcherDir(), "clay"),
  };
}
type ClayPaths = ReturnType<typeof clayPaths>;

/**
 * `gw clay` runs `clay` from the play folder, where a stage agent can write a bunfig.toml (a preload that runs
 * code) and a .env (variables Bun loads). The launcher therefore points Bun at an empty config that lives in
 * the Clay install, beside the entry the launcher needs anyway, and skips .env files (ORCHID-448; the same
 * hole ORCHID-332 closed for `gw`). A `--config` file that is missing is fatal to Bun, so it is written
 * whenever the launcher is. Flags go before `--bun` so isManagedLauncher's suffix rule still matches.
 */
function launcherArgv(bun: string, p: ClayPaths): string[] {
  return [bun, `--config=${p.config}`, "--no-env-file", "--bun", p.entry];
}

function launcherBody(bun: string, p: ClayPaths): string {
  const [exe, config, noEnv, bunFlag, entry] = launcherArgv(bun, p);
  // Avoid baking an ephemeral process.execPath (like Homebrew Cellar or mise versioned paths) as the primary binary:
  // resolve `bun` from PATH first, then ~/.bun/bin/bun, falling back to the install-time path only if neither is found.
  if (basename(exe!) === "bun") {
    return [
      "#!/bin/sh",
      'BUN="$(command -v bun 2>/dev/null || true)"',
      '[ -n "$BUN" ] || [ ! -x "$HOME/.bun/bin/bun" ] || BUN="$HOME/.bun/bin/bun"',
      `[ -n "$BUN" ] || BUN=${shellQuote(exe!)}`,
      `exec "$BUN" ${shellQuote(config!)} ${noEnv} ${bunFlag} ${shellQuote(entry!)} "$@"`,
      "",
    ].join("\n");
  }
  return `#!/bin/sh\nexec ${shellQuote(exe!)} ${shellQuote(config!)} ${noEnv} ${bunFlag} ${shellQuote(entry!)} "$@"\n`;
}

/** The launcher text Greenware wrote: an `exec` line that ends in `--bun <the Clay entry> "$@"`. */
export function isManagedLauncher(text: string, p: ClayPaths = clayPaths()): boolean {
  return text.split("\n").some((line) => line.startsWith("exec ") &&
    [shellQuote(p.entry), `"${p.entry}"`, `"${p.legacyEntry}"`].some((e) => line.endsWith(` --bun ${e} "$@"`)));
}

function isPinnedLauncher(text: string, p: ClayPaths): boolean {
  return text.split("\n").some((line) => line.startsWith("exec ") && line.includes(` ${shellQuote(`--config=${p.config}`)} --no-env-file --bun `));
}

function isDynamicLauncher(text: string): boolean {
  return text.split("\n").some((line) => line.startsWith('exec "$BUN" '));
}

/** Refuse to execute or overwrite a launcher that is a symlink or was not written by Greenware. */
function assertManagedOrAbsent(p: ClayPaths): void {
  const stat = lstatSync(p.launcher, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || !isManagedLauncher(readFileSync(p.launcher, "utf8"), p))) {
    throw new Error(unmanagedLauncherMessage(p.launcher, stat.isFile() ? clayVersion(p.launcher) : null));
  }
}

/** Write the empty config, check the entry reports the reviewed version through the pinned argv, then write the launcher. */
function writePinnedLauncher(bun: string, p: ClayPaths): void {
  mkdirSync(p.dir, { recursive: true });
  writeAtomic(p.config, "# Greenware pins this empty Bun config for the Clay launcher so a bunfig.toml in the\n# folder `clay` runs from never loads (ORCHID-448). Keep it empty; `.env` files are skipped by flag.\n");
  const [exe, ...args] = launcherArgv(bun, p);
  // From the install's own folder: this starts Bun directly, and the current folder may be a play's (ORCHID-720).
  const probe = spawnSync(exe!, [...args, "--version"], { cwd: p.dir, encoding: "utf8", timeout: 20_000 });
  if (probe.status !== 0 || withoutBuildMetadata(probe.stdout.trim()) !== CLAY_VERSION) {
    throw new Error(`Installed ${CLAY_PACKAGE}@${CLAY_VERSION} did not report version ${CLAY_VERSION}`);
  }
  mkdirSync(dirname(p.launcher), { recursive: true });
  writeAtomic(p.launcher, launcherBody(bun, p));
  chmodSync(p.launcher, 0o755);
}

/**
 * Why Greenware won't replace a `clay` it didn't write (a Clay CLI installed some other way, say Clay's own
 * standalone binary), and the one move that lets it: rename that binary aside, then install the pinned CLI.
 * The version it reports is only for the message and the backup's name; nothing runs it otherwise.
 */
export function unmanagedLauncherMessage(launcher: string, found: string | null): string {
  const version = found ? withoutBuildMetadata(found) : null;
  const backup = `${launcher}${version && /^[\w.-]+$/.test(version) ? `-${version}` : ""}.bak`;
  return `Not replacing the unmanaged Clay launcher at ${launcher}: Greenware didn't install it, and it reports ${version ? `Clay CLI ${version}` : "an unknown version"}; Greenware needs ${CLAY_PACKAGE}@${CLAY_VERSION}. Move it aside and install the pinned CLI: mv ${shellQuote(launcher)} ${shellQuote(backup)} && gw doctor --fix`;
}

/**
 * Install the Clay CLI for this user: `bun add` into ~/.greenware/clay-cli and a `clay` launcher next to
 * `gw`. No sudo, no Node. Returns the launcher path.
 */
export function installClayCli(log: (line: string) => void = () => {}, bun = process.execPath): string {
  const p = clayPaths();
  assertManagedOrAbsent(p);
  mkdirSync(p.dir, { recursive: true });
  if (!lstatSync(join(p.dir, "package.json"), { throwIfNoEntry: false })) writeFileSync(join(p.dir, "package.json"), '{ "private": true }\n');
  const pin = `${CLAY_PACKAGE}@${CLAY_VERSION}`;
  log(`Installing the Clay CLI (${pin})…`);
  const r = spawnSync(bun, ["add", "--exact", "--ignore-scripts", pin], { cwd: p.dir, encoding: "utf8", timeout: 300_000, env: process.env });
  if (r.status !== 0) throw new Error(`bun add ${pin} failed: ${(r.stderr || r.stdout || "").trim().split("\n").pop() || r.error?.message || r.status}`);
  writePinnedLauncher(bun, p);
  return p.launcher;
}

/**
 * A launcher Greenware wrote before ORCHID-448 runs Bun unpinned, and one from before ORCHID-602 hardcodes
 * `process.execPath`. Re-pin it in place, without `bun add`, when the installed entry still reports the reviewed
 * version. "failed" means the entry is unusable, so the caller reinstalls; the old launcher is left untouched.
 * A pinned launcher whose config file went missing is re-pinned too (Bun exits 1 without it). Unmanaged launchers,
 * intact pinned ones and ones that point at the legacy entry are left alone.
 */
function repinLauncher(log: (line: string) => void, bun = process.execPath): "none" | "repinned" | "failed" {
  const p = clayPaths();
  const stat = lstatSync(p.launcher, { throwIfNoEntry: false });
  if (!stat?.isFile()) return "none";
  const text = readFileSync(p.launcher, "utf8");
  const entryStat = lstatSync(p.entry, { throwIfNoEntry: false });
  const needsDynamic = basename(bun) === "bun" && !isDynamicLauncher(text);
  if (!isManagedLauncher(text, p) || (isPinnedLauncher(text, p) && existsSync(p.config) && !needsDynamic) || !entryStat?.isFile()) return "none";
  try {
    writePinnedLauncher(bun, p);
  } catch {
    return "failed";
  }
  log(`✓ Clay launcher pinned to Greenware's Bun config → ${p.launcher}`);
  return "repinned";
}

/**
 * Releases before ORCHID 591 wrote Greenware's launcher to the person's PATH as `clay`. Remove that one, the one
 * Greenware wrote (it runs Greenware's own install), so the person's PATH holds only a `clay` they chose. A `clay`
 * Greenware didn't write is theirs: never touched, never mentioned.
 */
function retireLegacyLauncher(log: (line: string) => void): void {
  const p = clayPaths();
  const stat = lstatSync(p.legacyLauncher, { throwIfNoEntry: false });
  if (!stat?.isFile() || !isManagedLauncher(readFileSync(p.legacyLauncher, "utf8"), p)) return;
  rmSync(p.legacyLauncher, { force: true });
  log(`✓ Removed Greenware's old clay launcher from ${p.legacyLauncher}: Greenware now runs its own Clay CLI from ${p.launcher}, and any \`clay\` on your PATH is yours`);
}

/** Select exactly the reviewed CLI, without silently replacing an explicit override or external binary. */
export function ensureClayCli(log: (line: string) => void): string {
  const bin = clayBin();
  if (process.env.GW_CLAY_BIN !== undefined) {
    if (clayVersion(bin) === CLAY_VERSION) return bin;
    throw new Error(`GW_CLAY_BIN points to ${bin}; set it to Clay ${CLAY_VERSION} or unset it so Greenware can install the pinned CLI`);
  }
  retireLegacyLauncher(log);
  const p = clayPaths();
  // Never execute or overwrite a symlink or an unmanaged file sitting at Greenware's private launcher path.
  assertManagedOrAbsent(p);
  // Re-pin before the version check: that check runs the launcher itself, so it must already be pinned.
  if (repinLauncher(log) !== "failed" && clayVersion(bin) === CLAY_VERSION) return bin;
  // An earlier release installed the pinned CLI here but wrote its launcher on PATH: write the private launcher,
  // without the network, when that install is a real file (not a symlink) and still reports the pinned version.
  const entryStat = lstatSync(p.entry, { throwIfNoEntry: false });
  if (entryStat?.isFile()) {
    try {
      writePinnedLauncher(process.execPath, p);
      log(`✓ Clay ${CLAY_VERSION} → ${p.launcher}`);
      return p.launcher;
    } catch {
      // Not the pinned version, or unusable: install it below.
    }
  }
  const launcher = installClayCli(log);
  log(`✓ Clay ${CLAY_VERSION} installed → ${launcher}`);
  return launcher;
}
