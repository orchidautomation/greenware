import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinProblems } from "../scripts/bump-clay.ts";
import { classify } from "../src/clay/classes.ts";
import reviewed from "../src/clay/commands.json" with { type: "json" };
import { compareSemver, isCompatibleCliVersion, PLUGIN_CLI, PLUGIN_COMMIT, PLUGIN_SHA, PLUGIN_TAG, refreshOfficialClaySkills } from "../src/clay/official.ts";
import pin from "../src/clay/pin.json" with { type: "json" };
import { clayCatalogKey, refreshClayCatalog } from "../src/cli/clay-maintenance.ts";
import { clayVersion, ensureClayCli, installClayCli } from "../src/cli/claycli.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "gw-clay-maintenance-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("Clay install requests the exact catalog version and never replaces an unmanaged launcher", () => {
  const env = { dir: process.env.GREENWARE_STATE_DIR, bin: process.env.GREENWARE_BIN };
  process.env.GREENWARE_STATE_DIR = join(root, "state");
  process.env.GREENWARE_BIN = join(root, "bin");
  try {
    const bun = join(root, "fake-bun");
    writeFileSync(bun, `#!/bin/sh
case "$1" in
  add) printf '%s\n' "$@" > args;;
  --config=*) printf '%s\n' "$@" > '${root}/probe'; printf '%s\n' '${reviewed.version}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
    const launcher = installClayCli(undefined, bun);
    // ORCHID-448: Bun gets an empty config of Greenware's and no .env, ahead of --bun, and the probe uses the same flags.
    const config = join(root, "state/clay-cli/runtime.bunfig.toml");
    const entry = join(root, "state/clay-cli/node_modules/@clay-run/cli/dist/index.js");
    expect(readFileSync(launcher, "utf8")).toBe(`#!/bin/sh\nexec '${bun}' '--config=${config}' --no-env-file --bun '${entry}' "$@"\n`);
    expect(readFileSync(config, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#"))).toEqual([]);
    expect(readFileSync(join(root, "probe"), "utf8")).toBe(`--config=${config}\n--no-env-file\n--bun\n${entry}\n--version\n`);
    expect(readFileSync(join(root, "state/clay-cli/args"), "utf8")).toBe(`add\n--exact\n--ignore-scripts\n@clay-run/cli@${reviewed.version}\n`);
    expect(clayVersion(launcher)).toBe(reviewed.version);
    expect(installClayCli(undefined, bun)).toBe(launcher);
    const unmanaged = "#!/bin/sh\necho 1.20.0\n";
    writeFileSync(launcher, unmanaged);
    expect(() => installClayCli(undefined, bun)).toThrow("Not replacing the unmanaged Clay launcher");
    // It names what it found and the one move that fixes it (a standalone 1.23.0 binary on Brandon's machine).
    expect(() => installClayCli(undefined, bun)).toThrow(`it reports Clay CLI 1.20.0; Greenware needs @clay-run/cli@${reviewed.version}`);
    expect(() => installClayCli(undefined, bun)).toThrow(`mv '${launcher}' '${launcher}-1.20.0.bak' && gw doctor --fix`);
    expect(readFileSync(launcher, "utf8")).toBe(unmanaged);
    writeFileSync(launcher, "#!/bin/sh\nexit 3\n");
    expect(() => installClayCli(undefined, bun)).toThrow(`it reports an unknown version; Greenware needs @clay-run/cli@${reviewed.version}. Move it aside and install the pinned CLI: mv '${launcher}' '${launcher}.bak'`);
    expect(readFileSync(launcher, "utf8")).toBe("#!/bin/sh\nexit 3\n");
  } finally {
    if (env.dir === undefined) delete process.env.GREENWARE_STATE_DIR;
    else process.env.GREENWARE_STATE_DIR = env.dir;
    if (env.bin === undefined) delete process.env.GREENWARE_BIN;
    else process.env.GREENWARE_BIN = env.bin;
  }
});

/** A `bun` wrapper (the external process): fakes `add` by writing a Clay entry that reports `version`, runs real Bun for the rest. */
function wrapperBun(version: string, addLog: string, addFails = false): string {
  const bun = join(root, "wrapper-bun");
  writeFileSync(bun, `#!/bin/sh
if [ "$1" = add ]; then
  echo add >> '${addLog}'
  ${addFails ? "echo 'network down' >&2; exit 1" : `mkdir -p node_modules/@clay-run/cli/dist
  printf '%s\\n' 'console.log(process.argv[2] === "--version" ? "${version}" : "ran");' > node_modules/@clay-run/cli/dist/index.js
  exit 0`}
fi
exec '${process.execPath}' "$@"
`, { mode: 0o755 });
  return bun;
}

/**
 * Runs `ensureClayCli` in a child Bun with the launcher dir first on PATH: Bun resolves a bare `clay` against the
 * PATH it started with, so a test can't change that in-process. `bunPath` stands in for process.execPath.
 */
function runEnsure(bunPath?: string): { status: number | null; out: string; err: string; state: string; bin: string; launcher: string; entry: string } {
  const state = join(root, "state");
  const bin = join(root, "bin");
  const module = join(import.meta.dir, "..", "src", "cli", "claycli.ts");
  const script = `${bunPath ? `Object.defineProperty(process, "execPath", { value: ${JSON.stringify(bunPath)} });` : ""}
const { ensureClayCli } = await import(${JSON.stringify(module)});
console.log(ensureClayCli((l) => console.error(l)));`;
  const env = { ...process.env, GREENWARE_STATE_DIR: state, GREENWARE_BIN: bin, PATH: `${bin}:${process.env.PATH}` } as Record<string, string>;
  delete env.GW_CLAY_BIN;
  const r = Bun.spawnSync([process.execPath, "-e", script], { env, cwd: root });
  return { status: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString(), state, bin, launcher: join(state, "clay-cli/bin/clay"), entry: join(state, "clay-cli/node_modules/@clay-run/cli/dist/index.js") };
}

/** What Greenware wrote before ORCHID-448. */
function oldLauncher(bun: string, entry: string): string {
  return `#!/bin/sh\nexec '${bun}' --bun '${entry}' "$@"\n`;
}

function writeEntry(entry: string, version: string): void {
  mkdirSync(join(entry, ".."), { recursive: true });
  writeFileSync(entry, `console.log(process.argv[2] === "--version" ? "${version}" : "ran");\n`);
}

test("ensureClayCli re-pins an unpinned managed launcher without reinstalling", () => {
  const addLog = join(root, "add-log");
  const wrapper = wrapperBun(reviewed.version, addLog);
  const state = join(root, "state");
  const bin = join(root, "bin");
  const launcher = join(state, "clay-cli/bin/clay");
  const entry = join(state, "clay-cli/node_modules/@clay-run/cli/dist/index.js");
  mkdirSync(join(launcher, ".."), { recursive: true });
  writeEntry(entry, reviewed.version);
  writeFileSync(launcher, oldLauncher(wrapper, entry), { mode: 0o755 });
  const r = runEnsure();
  expect(r.err).toContain("Clay launcher pinned");
  expect(r.status).toBe(0);
  const config = join(state, "clay-cli/runtime.bunfig.toml");
  expect(readFileSync(launcher, "utf8")).toBe([
    "#!/bin/sh",
    'BUN="$(command -v bun 2>/dev/null || true)"',
    '[ -n "$BUN" ] || [ ! -x "$HOME/.bun/bin/bun" ] || BUN="$HOME/.bun/bin/bun"',
    `[ -n "$BUN" ] || BUN='${process.execPath}'`,
    `exec "$BUN" '--config=${config}' --no-env-file --bun '${entry}' "$@"`,
    "",
  ].join("\n"));
  expect(existsSync(config)).toBe(true);
  expect(existsSync(addLog)).toBe(false);
  expect(clayVersion(launcher)).toBe(reviewed.version);
  // Already pinned: a second run changes nothing and doesn't log a re-pin.
  const before = readFileSync(launcher, "utf8");
  const again = runEnsure();
  expect(readFileSync(launcher, "utf8")).toBe(before);
  expect(again.err).not.toContain("pinned");
});

test("ensureClayCli restores a pinned launcher's missing config without reinstalling", () => {
  const addLog = join(root, "add-log");
  const wrapper = wrapperBun(reviewed.version, addLog);
  const state = join(root, "state");
  const bin = join(root, "bin");
  const launcher = join(state, "clay-cli/bin/clay");
  const config = join(state, "clay-cli/runtime.bunfig.toml");
  const entry = join(state, "clay-cli/node_modules/@clay-run/cli/dist/index.js");
  writeEntry(entry, reviewed.version);
  const env = { dir: process.env.GREENWARE_STATE_DIR, bin: process.env.GREENWARE_BIN };
  process.env.GREENWARE_STATE_DIR = state;
  process.env.GREENWARE_BIN = bin;
  try {
    installClayCli(undefined, wrapper); // writes the pinned launcher and its config (the wrapper's `add` is the one call)
  } finally {
    if (env.dir === undefined) delete process.env.GREENWARE_STATE_DIR;
    else process.env.GREENWARE_STATE_DIR = env.dir;
    if (env.bin === undefined) delete process.env.GREENWARE_BIN;
    else process.env.GREENWARE_BIN = env.bin;
  }
  writeEntry(entry, reviewed.version); // the wrapper's fake add already wrote an equivalent entry; keep it explicit
  const pinned = readFileSync(launcher, "utf8");
  rmSync(config);
  expect(clayVersion(launcher)).toBeNull(); // Bun exits 1 on a missing --config: the user's `clay` is broken
  rmSync(addLog);
  const r = runEnsure(wrapper);
  expect(r.status).toBe(0);
  expect(existsSync(config)).toBe(true);
  expect(readFileSync(launcher, "utf8")).toBe(pinned);
  expect(existsSync(addLog)).toBe(false); // restored without `bun add`
  expect(clayVersion(launcher)).toBe(reviewed.version);
});

test("ensureClayCli leaves an unmanaged launcher alone", () => {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const unmanaged = `#!/bin/sh\necho ${reviewed.version}\n`;
  writeFileSync(join(bin, "clay"), unmanaged, { mode: 0o755 });
  const r = runEnsure();
  expect(r.status).toBe(0);
  expect(readFileSync(join(bin, "clay"), "utf8")).toBe(unmanaged);
});

test("ensureClayCli reinstalls when the installed entry is wrong, and keeps the old launcher when the install fails", () => {
  const addLog = join(root, "add-log");
  const state = join(root, "state");
  const bin = join(root, "bin");
  const launcher = join(state, "clay-cli/bin/clay");
  const entry = join(state, "clay-cli/node_modules/@clay-run/cli/dist/index.js");
  mkdirSync(join(launcher, ".."), { recursive: true });
  writeEntry(entry, "0.0.1");
  const failing = wrapperBun(reviewed.version, addLog, true);
  const old = oldLauncher(failing, entry);
  writeFileSync(launcher, old, { mode: 0o755 });
  const bad = runEnsure(failing);
  expect(bad.status).not.toBe(0);
  expect(bad.err).toContain("bun add");
  expect(readFileSync(addLog, "utf8")).toBe("add\n"); // it did reach the reinstall, and stopped there
  expect(readFileSync(launcher, "utf8")).toBe(old);

  // The same state with a working install: add runs and the launcher ends pinned.
  const working = wrapperBun(reviewed.version, addLog);
  const good = runEnsure(working);
  expect(good.err).toBe("Installing the Clay CLI (@clay-run/cli@" + reviewed.version + ")…\n✓ Clay " + reviewed.version + " installed → " + launcher + "\n");
  expect(readFileSync(addLog, "utf8")).toBe("add\nadd\n");
  expect(readFileSync(launcher, "utf8")).toContain(" --no-env-file --bun ");
  expect(clayVersion(launcher)).toBe(reviewed.version);
});

/** A fake Clay CLI whose help lists exactly the reviewed commands; every call is appended to `log`. */
function fakeClay(log: string) {
  const paths = ["", ...reviewed.commands];
  const cases = paths.map((path) => {
    const prefix = path ? `${path} ` : "";
    const children = reviewed.commands.filter((cmd) => cmd.startsWith(prefix) && !cmd.slice(prefix.length).includes(" "))
      .map((cmd) => `  ${cmd.slice(prefix.length)}     command description`);
    return `  '${prefix}--help') cat <<'HELP'
Usage: clay${path ? ` ${path}` : ""} [options]
${children.length ? `\nCommands:\n${children.join("\n")}` : ""}
HELP
  ;;`;
  }).join("\n");
  return (version: string) => `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  --version) echo '${version}';;
${cases}
  *) exit 2;;
esac
`;
}

test("checkout upgrades regenerate from installed help and refuse catalog drift", async () => {
  const bin = join(root, "clay");
  const output = join(root, "knowledge");
  const cache = join(root, "cache");
  const shell = fakeClay(join(root, "calls"));
  writeFileSync(bin, shell(reviewed.version), { mode: 0o755 });
  expect(await refreshClayCatalog(bin, output, cache)).toBe("checked");
  const old = readFileSync(join(output, "commands.json"), "utf8");
  expect(JSON.parse(old)).toEqual(reviewed);
  expect(readFileSync(join(output, "cli-reference.md"), "utf8")).toContain("## clay workflows estimate-credits");
  writeFileSync(bin, shell(reviewed.version).replace("  estimate-credits     command description\n", ""));
  await expect(refreshClayCatalog(bin, output, cache)).rejects.toThrow("differs from Greenware's reviewed");
  expect(readFileSync(join(output, "commands.json"), "utf8")).toBe(old);
  expect(classify(["workflows", "graph", "diagram", "wf_test"]).unknown).toBe(true);
  expect(classify(["workflows", "diagram", "wf_test"]).cls).toBe("read");
}, 30_000);

test("an update with the same Clay binary and reviewed catalog reuses the checked catalog without running clay per command", async () => {
  const bin = join(root, "clay");
  const calls = join(root, "calls");
  const cache = join(root, "cache");
  writeFileSync(bin, fakeClay(calls)(reviewed.version), { mode: 0o755 });
  expect(await refreshClayCatalog(bin, join(root, "first"), cache)).toBe("checked");
  const helpCalls = () => readFileSync(calls, "utf8").split("\n").filter((l) => l.endsWith("--help")).length;
  const checked = helpCalls();
  expect(checked).toBe(reviewed.commands.length + 1);

  // A fresh app folder, as after gw update: the catalog is reused, with no help calls.
  const second = join(root, "second");
  expect(await refreshClayCatalog(bin, second, cache)).toBe("reused");
  expect(helpCalls()).toBe(checked);
  expect(JSON.parse(readFileSync(join(second, "commands.json"), "utf8"))).toEqual(reviewed);
  expect(readFileSync(join(second, "cli-reference.md"), "utf8")).toContain("## clay workflows estimate-credits");

  // The installer passes a bare `clay` found on PATH: it resolves to the same binary and the same saved result.
  const path = process.env.PATH;
  process.env.PATH = `${root}:${path}`;
  try {
    expect(await refreshClayCatalog("clay", join(root, "bare"), cache)).toBe("reused");
  } finally {
    process.env.PATH = path;
  }
  expect(helpCalls()).toBe(checked);

  // The binary changed (a reinstall touches it): the help is checked again, and only the new key is kept.
  utimesSync(bin, new Date(), new Date(Date.now() + 60_000));
  expect(await refreshClayCatalog(bin, join(root, "third"), cache)).toBe("checked");
  expect(helpCalls()).toBe(checked * 2);
  expect(readdirSync(cache)).toHaveLength(1);
}, 30_000);

test("a saved catalog that differs from the reviewed one is refused and nothing is written", async () => {
  const bin = join(root, "clay");
  const cache = join(root, "cache");
  writeFileSync(bin, fakeClay(join(root, "calls"))(reviewed.version), { mode: 0o755 });
  await refreshClayCatalog(bin, join(root, "first"), cache);
  const [key] = readdirSync(cache);
  const saved = join(cache, key!, "commands.json");
  const tampered = { ...reviewed, commands: [...reviewed.commands, "workflows delete-everything"] };
  writeFileSync(saved, JSON.stringify(tampered));
  const out = join(root, "second");
  await expect(refreshClayCatalog(bin, out, cache)).rejects.toThrow("refusing to use it");
  expect(existsSync(join(out, "commands.json"))).toBe(false);
}, 30_000);

test("the pinned Clay plugin archive accepts the pinned Clay CLI, so setup doesn't refuse it", () => {
  // v0.19.0 moved commands.json to 1.32.0 and left the plugin at v2.41.0 (CLI 1.23.0): every install stopped at
  // "Pinned Clay plugin expects CLI 1.23.0, not 1.32.0". Setup's rule is cli-min-version <= the pinned CLI.
  expect(isCompatibleCliVersion(reviewed.version, PLUGIN_CLI)).toBe(true);
  // The plugin moves with the CLI: clay-cli-v1.39.0 declares 1.33.0 for CLI 1.39.0 (ORCHID-685).
  expect(compareSemver(PLUGIN_CLI, "1.33.0")).toBeGreaterThanOrEqual(0);
});

test("a word after a command group that isn't one of its subcommands is refused, whatever it looks like (ORCHID-706)", () => {
  const groups = reviewed.commands.filter((c) => reviewed.commands.some((o) => o.startsWith(`${c} `)));
  expect(groups.length).toBeGreaterThan(50);
  for (const group of groups) {
    for (const word of ["widget", "widget2", "2widget", "widget_list", "widgetList", "Widget", "wf_1"]) {
      const c = classify([...group.split(" "), word]);
      expect([group, word, c.cls === "never" || (c.cls === "gated" && c.unknown === true)]).toEqual([group, word, true]);
    }
  }
});

test("an argument after a command that takes one never changes the command's class (ORCHID-706)", () => {
  const leaves = reviewed.commands.filter((c) => !reviewed.commands.some((o) => o.startsWith(`${c} `)));
  for (const leaf of leaves) {
    const path = leaf.split(" ");
    const alone = classify(path);
    for (const arg of ["wf_1", "123", "abc123", "a1b2c3d4-0000-4000-8000-000000000000", "two words", "user@example.com"]) {
      expect(classify([...path, arg])).toEqual(alone);
    }
  }
});

test("the pin agrees with the command catalog, the twin recording and the Clay skills' minimum CLI (ORCHID-706)", () => {
  // Move them together with scripts/bump-clay.ts; test/bump-clay.test.ts holds each way this check fails.
  expect(pinProblems(PACKAGE_ROOT)).toEqual([]);
});

test("src/clay/pin.json is the only source file that holds the pinned versions and the skills checksum (ORCHID-706)", () => {
  expect([PLUGIN_TAG, PLUGIN_COMMIT, PLUGIN_SHA, PLUGIN_CLI]).toEqual([pin.skills.tag, pin.skills.commit, pin.skills.sha256, pin.skills.cliMinVersion]);
  // The versions count only as a whole quoted value: comments may say what a release added.
  const values = [pin.skills.tag, pin.skills.commit, pin.skills.sha256, ...[pin.cli, pin.skills.cliMinVersion].flatMap((v) => [`"${v}"`, `'${v}'`, `\`${v}\``])];
  const holders = ["src", "scripts"].flatMap((dir) =>
    (readdirSync(join(PACKAGE_ROOT, dir), { recursive: true }) as string[]).filter((f) => /\.(?:[cm]?[jt]sx?|json|sh)$/.test(f)).map((f) => join(dir, f)))
    .filter((f) => { const text = readFileSync(join(PACKAGE_ROOT, f), "utf8"); return values.some((v) => text.includes(v)); });
  expect(holders.sort()).toEqual(["src/clay/commands.json", "src/clay/pin.json"]); // the generated catalog names its own version
});

test("refresh downloads only a pinned official archive and rejects different bytes before writing", async () => {
  const cache = join(root, "agent-plugins");
  mkdirSync(cache);
  const old = join(cache, "existing.md");
  writeFileSync(old, "prior skills");
  let requested = "";
  const download: typeof fetch = Object.assign(async (url: string | URL | Request) => {
    requested = String(url);
    return new Response("different archive");
  }, { preconnect: fetch.preconnect });
  await expect(refreshOfficialClaySkills(reviewed.version, root, download, { cacheRoot: join(root, "skills-cache") })).rejects.toThrow("pinned checksum");
  expect(requested).toMatch(/^https:\/\/codeload\.github\.com\/clay-run\/agent-plugins\/tar\.gz\/[0-9a-f]{40}$/);
  expect(existsSync(old)).toBe(true);
});

test("ensureClayCli runs Greenware's own copy, removes only the clay launcher an older release put on PATH, and ignores the person's clay (ORCHID 591)", () => {
  const addLog = join(root, "add-log");
  const wrapper = wrapperBun(reviewed.version, addLog);
  const state = join(root, "state");
  const bin = join(root, "bin");
  const entry = join(state, "clay-cli/node_modules/@clay-run/cli/dist/index.js");
  const legacy = join(bin, "clay");
  const launcher = join(state, "clay-cli/bin/clay");
  mkdirSync(bin, { recursive: true });
  writeEntry(entry, reviewed.version);
  // An older release: the pinned install in the state folder, its launcher on PATH.
  writeFileSync(legacy, oldLauncher(wrapper, entry), { mode: 0o755 });
  const r = runEnsure(wrapper);
  expect(r.status).toBe(0);
  expect(r.out).toBe(launcher);
  expect(existsSync(legacy)).toBe(false);
  expect(r.err).toContain(`Removed Greenware's old clay launcher from ${legacy}`);
  expect(existsSync(addLog)).toBe(false); // the existing install is reused: no network
  expect(clayVersion(launcher)).toBe(reviewed.version);

  // The person's own Clay CLI, any version, first on PATH: never touched, never mentioned, never used.
  const theirs = "#!/bin/sh\necho 1.23.0+standalone\n";
  writeFileSync(legacy, theirs, { mode: 0o755 });
  const again = runEnsure(wrapper);
  expect(again.status).toBe(0);
  expect(again.out).toBe(launcher);
  expect(again.err).toBe("");
  expect(readFileSync(legacy, "utf8")).toBe(theirs);
});

test("every Greenware Clay call resolves to its own copy unless GW_CLAY_BIN is set (ORCHID 591)", async () => {
  const { clayBin, privateClayLauncher } = await import("../src/clay/bin.ts");
  const { clayPinProblem } = await import("../src/clay/clayx.ts");
  const env = { dir: process.env.GREENWARE_STATE_DIR, over: process.env.GW_CLAY_BIN, path: process.env.PATH };
  const state = join(root, "state");
  const own = join(state, "clay-cli/bin/clay");
  const onPath = join(root, "path");
  mkdirSync(join(own, ".."), { recursive: true });
  mkdirSync(onPath, { recursive: true });
  writeFileSync(own, `#!/bin/sh\necho ${reviewed.version}\n`, { mode: 0o755 });
  writeFileSync(join(onPath, "clay"), "#!/bin/sh\necho 1.23.0\n", { mode: 0o755 });
  process.env.GREENWARE_STATE_DIR = state;
  process.env.PATH = `${onPath}:${env.path}`;
  delete process.env.GW_CLAY_BIN;
  try {
    expect(privateClayLauncher()).toBe(own);
    expect(clayBin()).toBe(own);
    expect(clayVersion()).toBe(reviewed.version);
    expect(clayPinProblem()).toBeNull(); // the 1.23.0 on PATH doesn't count
    process.env.GW_CLAY_BIN = join(onPath, "clay");
    expect(clayBin()).toBe(join(onPath, "clay"));
    expect(clayPinProblem()).toContain("Clay CLI 1.23.0 is installed");
  } finally {
    for (const [k, v] of [["GREENWARE_STATE_DIR", env.dir], ["GW_CLAY_BIN", env.over], ["PATH", env.path]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

/** Build a real gzipped tarball from a directory tree and return its bytes and SHA-256 hex digest. */
function makeTarball(stagingDir: string, topDirName: string): { bytes: Uint8Array; sha: string } {
  const tarPath = join(root, `${topDirName}-${Date.now()}-${Math.random().toString(36).slice(2)}.tar.gz`);
  const r = Bun.spawnSync(["tar", "-czf", tarPath, "-C", stagingDir, topDirName]);
  expect(r.exitCode).toBe(0);
  const bytes = new Uint8Array(readFileSync(tarPath));
  const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return { bytes, sha };
}

test("refreshOfficialClaySkills caches tarballs locally, supports semver patch bumps, preserves non-.md files, and rejects symlinks", async () => {
  expect(compareSemver("1.32.1", "1.32.0")).toBe(1);
  expect(compareSemver("1.32.0", "1.32.0")).toBe(0);
  expect(compareSemver("1.31.9", "1.32.0")).toBe(-1);
  expect(isCompatibleCliVersion("1.32.1", "1.32.0")).toBe(true);
  expect(isCompatibleCliVersion("1.31.9", "1.32.0")).toBe(false);

  const commit = "0123456789abcdef0123456789abcdef01234567";
  const top = `agent-plugins-${commit}`;
  const staging = join(root, "stage-ok");
  mkdirSync(join(staging, top, "clay", "skills", "workflows"), { recursive: true });
  mkdirSync(join(staging, top, "clay", ".claude-plugin"), { recursive: true });
  writeFileSync(join(staging, top, "clay", "cli-min-version"), "1.32.0\n");
  writeFileSync(join(staging, top, "clay", ".claude-plugin", "plugin.json"), '{"name":"clay"}\n');
  writeFileSync(join(staging, top, "clay", "skills", "workflows", "SKILL.md"), "# Workflows\n");
  writeFileSync(join(staging, top, "clay", "skills", "workflows", "schema.json"), '{"v":1}\n');
  const { bytes, sha } = makeTarball(staging, top);

  const outDir = join(root, "knowledge-1");
  const cacheRoot = join(root, "skills-cache");
  let downloads = 0;
  const download: typeof fetch = Object.assign(async () => {
    downloads++;
    return new Response(Buffer.from(bytes));
  }, { preconnect: fetch.preconnect });

  // First call downloads and caches; accepts patch bump 1.32.1 >= 1.32.0 and preserves .json alongside .md.
  expect(await refreshOfficialClaySkills("1.32.1", outDir, download, { cacheRoot, pin: { commit, sha } })).toBe("downloaded");
  expect(downloads).toBe(1);
  expect(readFileSync(join(outDir, "agent-plugins/clay/skills/workflows/SKILL.md"), "utf8")).toBe("# Workflows\n");
  expect(readFileSync(join(outDir, "agent-plugins/clay/skills/workflows/schema.json"), "utf8")).toBe('{"v":1}\n');

  // Second call (e.g. gw update into a fresh dir) restores from cache without touching the network.
  const outDir2 = join(root, "knowledge-2");
  const offlineDownload: typeof fetch = Object.assign(async () => {
    throw new Error("should not hit network when cached");
  }, { preconnect: fetch.preconnect });
  expect(await refreshOfficialClaySkills("1.32.1", outDir2, offlineDownload, { cacheRoot, pin: { commit, sha } })).toBe("reused");
  expect(readFileSync(join(outDir2, "agent-plugins/clay/skills/workflows/schema.json"), "utf8")).toBe('{"v":1}\n');

  // Incompatible older CLI fails without wiping existing knowledge/clay-official/agent-plugins.
  await expect(refreshOfficialClaySkills("1.31.9", outDir2, offlineDownload, { cacheRoot, pin: { commit, sha } })).rejects.toThrow("requires CLI >= 1.32.0");
  expect(existsSync(join(outDir2, "agent-plugins/clay/skills/workflows/SKILL.md"))).toBe(true);

  // Symlink inside archive is rejected before extraction.
  const symStaging = join(root, "stage-sym");
  mkdirSync(join(symStaging, top, "clay", "skills"), { recursive: true });
  writeFileSync(join(symStaging, top, "clay", "cli-min-version"), "1.32.0\n");
  symlinkSync("/etc/passwd", join(symStaging, top, "clay", "skills", "escape.md"));
  const sym = makeTarball(symStaging, top);
  const symDownload: typeof fetch = Object.assign(async () => new Response(Buffer.from(sym.bytes)), { preconnect: fetch.preconnect });
  await expect(refreshOfficialClaySkills("1.32.0", join(root, "knowledge-sym"), symDownload, {
    cacheRoot: join(root, "sym-cache"),
    pin: { commit, sha: sym.sha },
  })).rejects.toThrow("disallowed link entry");
});

test("clayCatalogKey hashes node_modules/@clay-run/cli/dist/index.js and package.json instead of the 2-line wrapper", () => {
  const cliRoot = join(root, "clay-cli");
  const binDir = join(cliRoot, "bin");
  const pkgDir = join(cliRoot, "node_modules", "@clay-run", "cli");
  const distDir = join(pkgDir, "dist");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });
  const entry = join(distDir, "index.js");
  const pkg = join(pkgDir, "package.json");
  const launcher = join(binDir, "clay");
  writeFileSync(pkg, JSON.stringify({ name: "@clay-run/cli", version: reviewed.version }));
  writeFileSync(entry, `console.log("${reviewed.version}");\n`);
  writeFileSync(launcher, `#!/bin/sh\necho '${reviewed.version}'\n# --bun '${entry}'\n`, { mode: 0o755 });

  const key1 = clayCatalogKey(launcher);
  // Touching only the 2-line wrapper does not change the catalog key.
  utimesSync(launcher, new Date(), new Date(Date.now() + 60_000));
  expect(clayCatalogKey(launcher)).toBe(key1);

  // Changing dist/index.js invalidates the catalog key even when the wrapper is untouched.
  writeFileSync(entry, `console.log("${reviewed.version}"); // changed implementation\n`);
  const key2 = clayCatalogKey(launcher);
  expect(key2).not.toBe(key1);

  // Changing package.json version invalidates the catalog key as well.
  writeFileSync(pkg, JSON.stringify({ name: "@clay-run/cli", version: "1.32.1" }));
  expect(clayCatalogKey(launcher)).not.toBe(key2);
});

test("ensureClayCli enforces isManagedLauncher and symlink guards on the reuse path", () => {
  const state = join(root, "state");
  const launcher = join(state, "clay-cli/bin/clay");
  const entry = join(state, "clay-cli/node_modules/@clay-run/cli/dist/index.js");
  mkdirSync(join(launcher, ".."), { recursive: true });
  writeEntry(entry, reviewed.version);

  // Unmanaged file at the private launcher path must be refused, never overwritten by the reuse path.
  const unmanaged = "#!/bin/sh\necho 1.20.0\n";
  writeFileSync(launcher, unmanaged, { mode: 0o755 });
  const badUnmanaged = runEnsure();
  expect(badUnmanaged.status).not.toBe(0);
  expect(badUnmanaged.err).toContain("Not replacing the unmanaged Clay launcher");
  expect(readFileSync(launcher, "utf8")).toBe(unmanaged);

  // Symlink at the private launcher path must also be refused.
  rmSync(launcher);
  const target = join(root, "elsewhere");
  writeFileSync(target, unmanaged, { mode: 0o755 });
  symlinkSync(target, launcher);
  const badSymlink = runEnsure();
  expect(badSymlink.status).not.toBe(0);
  expect(badSymlink.err).toContain("Not replacing the unmanaged Clay launcher");
});
