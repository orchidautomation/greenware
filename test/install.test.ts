import { spawn } from "node:child_process";
import { expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { addClient, initFactory } from "../src/core/factory.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

const root = join(import.meta.dir, "..");

/** Every entry under `dir` with its bytes (directories as "<dir>"), for byte-identical comparisons. */
function tree(dir: string): Array<[string, string]> {
  return (readdirSync(dir, { recursive: true }) as string[])
    .sort()
    .map((p): [string, string] => [p, statSync(join(dir, p)).isDirectory() ? "<dir>" : readFileSync(join(dir, p)).toString("base64")]);
}

test("shell scripts never put a non-ASCII character right after a bare $VAR (macOS /bin/sh reads it as part of the name)", () => {
  for (const f of ["scripts/install.sh", "scripts/release.sh", "herdr-plugin/bin/gw-plugin"]) {
    const bad = readFileSync(join(root, f), "utf8")
      .split("\n")
      .map((line, i) => [i + 1, line] as const)
      .filter(([, line]) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line));
    expect(bad.map(([n, l]) => `${f}:${n}: ${l.trim()}`)).toEqual([]);
  }
});

test("install.sh parses as POSIX sh", () => {
  const r = Bun.spawnSync(["sh", "-n", join(root, "scripts", "install.sh")]);
  expect(r.exitCode).toBe(0);
});

const install = join(root, "scripts", "install.sh");
const offer = "set up here in the terminal now (gw start)?";

async function terminal(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<string> {
  let output = "";
  let answered = false;
  const child = Bun.spawn(argv, {
    cwd, env, timeout: 25_000,
    terminal: {
      data(tty, chunk) {
        output += Buffer.from(chunk).toString();
        if (!answered && output.includes(offer)) {
          answered = true;
          tty.write("n\n");
        }
      },
    },
  });
  try {
    expect(await child.exited, output).toBe(0);
    return output;
  } finally {
    child.terminal?.close();
  }
}

test("the release installer and gw upgrade don't offer onboarding for an existing factory", async () => {
  const home = mkdtempSync(join(tmpdir(), "gw-installed-"));
  try {
    const bin = join(home, "bin");
    const state = join(home, "state");
    const factory = join(home, "factory");
    const tarball = join(home, "greenware.tar.gz");
    const marker = join(factory, ".greenware", "onboarded");
    const clayCalls = join(home, "clay-calls");
    mkdirSync(bin);
    mkdirSync(state);
    const archive = Bun.spawnSync(["tar", "-czf", tarball, "-C", join(root, ".."), ...["src", "package.json", "bun.lock"].map((file) => join(basename(root), file))]);
    expect(archive.exitCode).toBe(0);
    writeFileSync(join(bin, "curl"), '#!/bin/sh\ncase "$2" in */install.sh) cp "$INSTALL_SCRIPT" "$4";; *) exit 1;; esac\n', { mode: 0o755 });
    writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(bin, "clay"), `#!/bin/sh
printf '%s:%s\n' "$CLAY_CONFIG_HOME" "$*" >> "$CLAY_CALLS"
[ "$*" = whoami ] || exit 9
case "$CLAY_CONFIG_HOME" in
  */clients/acme/.clay) printf '%s\n' '{"workspace":{"id":"ws-acme"},"onboarded":false}';;
  */clients/globex/.clay)
    [ -z "$CLAY_EXPIRED" ] || exit 3
    printf '{"workspace":{"id":"%s"}}\n' "\${CLAY_GLOBEX_WS:-ws-globex}";;
  *) exit 3;;
esac
`, { mode: 0o755 });
    const env = {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun", "install", "cache"),
      GREENWARE_STATE_DIR: state,
      GREENWARE_TARBALL: tarball,
      GREENWARE_HOME: join(home, "app"),
      GREENWARE_BIN: bin,
      GREENWARE_NO_PROFILE: "1",
      GREENWARE_NO_START: "",
      GREENWARE_SKIP_CLAUDE: "1",
      GREENWARE_SKIP_HERDR: "1",
      GREENWARE_SKIP_CLAY: "1",
      GW_HOME: "",
      GW_CLAY: "live",
      GW_RUNNER: "scripted",
      GW_NO_UPDATE_CHECK: "1",
      GW_CLAY_BIN: join(bin, "clay"),
      INSTALL_SCRIPT: install,
      CLAY_CALLS: clayCalls,
    };
    const reinstall = (opts: NodeJS.ProcessEnv = {}) => terminal(["sh", install], { ...env, ...opts }, home);
    const fresh = await reinstall();
    expect(fresh).toContain(offer);
    expect(fresh).toContain("set up Greenware");
    const f = initFactory(factory, { runner: "scripted", clay: "live" });
    writeFileSync(join(state, "factory"), `${f.root}\n`);
    expect(await reinstall()).toContain(offer);
    addClient(f, { id: "acme", clayWorkspaceId: "ws-acme" });
    addClient(f, { id: "globex", clayWorkspaceId: "ws-globex" });
    // The factory's own blueprints (one overriding a shipped id): gw upgrade replaces the package only.
    for (const [id, body] of [["renewal-risk", "# Blueprint: renewal risk (`renewal-risk`)\n"], ["lookalikes", "# Blueprint: our lookalikes (`lookalikes`)\n"]] as const) {
      mkdirSync(join(factory, "blueprints", id), { recursive: true });
      writeFileSync(join(factory, "blueprints", id, "blueprint.md"), body);
    }
    const blueprintsBefore = tree(join(factory, "blueprints"));

    const upgraded = await terminal([join(bin, "gw"), "upgrade"], env, home);
    // gw upgrade runs in a terminal here, so its output is colored: compare the plain text.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are what we strip
    const plain = upgraded.replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain).toContain("✓ Updated Greenware");
    expect(plain).toContain("next: gw version   # shows the new one");
    expect(upgraded).not.toContain("gw start");
    expect(upgraded).not.toContain("set up Greenware");
    expect(readFileSync(join(state, "factory"), "utf8").trim()).toBe(factory);
    expect(existsSync(clayCalls)).toBe(false);
    expect(existsSync(marker)).toBe(false);

    const check = (opts: NodeJS.ProcessEnv = {}) =>
      Bun.spawnSync([join(bin, "gw"), "start", "--check"], { cwd: home, env: { ...env, ...opts } });
    addClient(f, { id: "initech" });
    expect(check({ CLAY_EXPIRED: "1", CLAY_GLOBEX_WS: "wrong-workspace" }).exitCode).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(clayCalls)).toBe(false);
    rmSync(marker);

    const reinstalled = await reinstall();
    expect(reinstalled).toContain("Update later with: gw update");
    expect(reinstalled).not.toContain("gw start");
    expect(reinstalled).not.toContain("set up Greenware");
    expect(existsSync(clayCalls)).toBe(false);
    expect(existsSync(marker)).toBe(true);
    const recorded = readFileSync(marker, "utf8");
    expect(await terminal([join(bin, "gw"), "upgrade"], env, home)).not.toContain("gw start");
    expect(readFileSync(marker, "utf8")).toBe(recorded);
    expect(tree(join(factory, "blueprints"))).toEqual(blueprintsBefore); // two upgrades and a reinstall later
    expect(check({ CLAY_EXPIRED: "1" }).exitCode).toBe(0);
    expect(existsSync(clayCalls)).toBe(false);

    const twin = initFactory(join(home, "second"), { runner: "scripted", clay: "twin" });
    addClient(twin, { id: "example" });
    expect(check({ GW_HOME: twin.root }).exitCode).toBe(1);
    const unpinned = initFactory(join(home, "third"), { runner: "scripted", clay: "live" });
    addClient(unpinned, { id: "initech" });
    expect(check({ GW_HOME: unpinned.root }).exitCode).toBe(1);
    const simulated = check({ GW_HOME: twin.root, GW_CLAY: "twin" });
    expect(simulated.exitCode).toBe(0);
    expect(simulated.stdout.toString()).toBe("");
    expect(existsSync(clayCalls)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a read-only Herdr config.toml is left alone: the installer says so, doesn't claim keys, and finishes (twice)", () => {
  const home = mkdtempSync(join(tmpdir(), "gw-install-ro-"));
  try {
    const bin = join(home, "bin");
    const cfgDir = join(home, "xdg", "herdr");
    const cfg = join(cfgDir, "config.toml");
    const tarball = join(home, "greenware.tar.gz");
    mkdirSync(bin);
    mkdirSync(cfgDir, { recursive: true });
    expect(Bun.spawnSync(["tar", "-czf", tarball, "-C", join(root, ".."), ...["src", "package.json", "bun.lock"].map((file) => join(basename(root), file))]).exitCode).toBe(0);
    writeFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 }); // installed; plugin link "succeeds"
    writeFileSync(cfg, '[ui]\ntheme = "mine"\n', { mode: 0o444 });
    const env = {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      XDG_CONFIG_HOME: join(home, "xdg"),
      BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun", "install", "cache"),
      GREENWARE_STATE_DIR: join(home, "state"),
      GREENWARE_TARBALL: tarball,
      GREENWARE_HOME: join(home, "app"),
      GREENWARE_BIN: bin,
      GREENWARE_NO_PROFILE: "1",
      GREENWARE_NO_START: "1",
      GREENWARE_SKIP_CLAUDE: "1",
      GREENWARE_SKIP_CLAY: "1",
      GW_NO_UPDATE_CHECK: "1",
    };
    for (const run of ["first", "again"]) {
      const r = Bun.spawnSync(["sh", install], { cwd: home, env, stdin: "ignore" });
      const out = r.stdout.toString() + r.stderr.toString();
      expect(r.exitCode, `${run}: ${out}`).toBe(0);
      expect(out).toContain(`Can't edit ${cfg}`);
      expect(out).not.toContain("✓ Herdr keys");
      expect(out).not.toContain("Permission denied");
      expect(out).toContain("Update later with: gw update"); // got past the Herdr step to the end
    }
    expect(readFileSync(cfg, "utf8")).toBe('[ui]\ntheme = "mine"\n');
    expect(existsSync(`${cfg}.bak-greenware`)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("an old Herdr: the installer (what gw update runs) names the version mismatch and doesn't try to link (GitHub #55)", () => {
  const home = mkdtempSync(join(tmpdir(), "gw-install-old-herdr-"));
  try {
    const bin = join(home, "bin");
    const tarball = join(home, "greenware.tar.gz");
    const calls = join(home, "herdr.calls");
    mkdirSync(bin);
    expect(Bun.spawnSync(["tar", "-czf", tarball, "-C", join(root, ".."), ...["src", "herdr-plugin", "package.json", "bun.lock"].map((file) => join(basename(root), file))]).exitCode).toBe(0);
    const env = {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      XDG_CONFIG_HOME: join(home, "xdg"),
      BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun", "install", "cache"),
      GREENWARE_STATE_DIR: join(home, "state"),
      GREENWARE_TARBALL: tarball,
      GREENWARE_HOME: join(home, "app"),
      GREENWARE_BIN: bin,
      GREENWARE_NO_PROFILE: "1",
      GREENWARE_NO_START: "1",
      GREENWARE_SKIP_CLAUDE: "1",
      GREENWARE_SKIP_CLAY: "1",
      GW_NO_UPDATE_CHECK: "1",
    };
    const fakeHerdr = (version: string, link: string) =>
      writeFileSync(join(bin, "herdr"), `#!/bin/sh
echo "$*" >> "${calls}"
case "$*" in
  --version) echo "herdr ${version}";;
  "status server") echo "status: running";;
  "plugin link"*) ${link};;
esac
exit 0
`, { mode: 0o755 });
    const run = () => {
      const r = Bun.spawnSync(["sh", install], { cwd: home, env, stdin: "ignore" });
      const out = r.stdout.toString() + r.stderr.toString();
      expect(r.exitCode, out).toBe(0);
      return out;
    };

    // Herdr 0.8.0, running: the real cause is the version, so that's what it says.
    fakeHerdr("0.8.0", "exit 0");
    const old = run();
    expect(old).toContain("Herdr 0.8.0 is older than 0.9.4, the oldest Greenware supports");
    expect(old).toContain("update Herdr (https://herdr.dev), then run gw herdr setup");
    expect(old).not.toContain("is Herdr running?");
    expect(old).not.toContain("✓ Herdr plugin linked");
    expect(readFileSync(calls, "utf8")).not.toContain("plugin link");
    expect(old).toContain("Update later with: gw update");

    // A new enough Herdr that refuses the link anyway: quote Herdr, don't guess it isn't running.
    rmSync(calls, { force: true });
    fakeHerdr("0.9.5", `echo '{"id":"x","error":{"code":"plugin_invalid","message":"plugin manifest is invalid"}}' >&2; exit 1`);
    const refused = run();
    expect(refused).toContain('Couldn\'t link the Herdr plugin: Herdr says "plugin manifest is invalid"');
    expect(refused).not.toContain("is Herdr running?");
    expect(refused).not.toContain("older than");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);

test("install.sh passes --config/--no-env-file to clay-maintenance.ts and uses marketplace/plugin update when already installed", () => {
  const src = readFileSync(install, "utf8");
  expect(src).toContain('bun --config="$DEST/src/runtime.bunfig.toml" --no-env-file "$DEST/src/cli/clay-maintenance.ts"');

  const home = mkdtempSync(join(tmpdir(), "gw-install-claude-update-"));
  try {
    const bin = join(home, "bin");
    const dest = join(home, "app");
    const tarball = join(home, "greenware.tar.gz");
    const claudeCalls = join(home, "claude.calls");
    mkdirSync(bin);
    expect(Bun.spawnSync(["tar", "-czf", tarball, "-C", join(root, ".."), ...["src", "package.json", "bun.lock"].map((file) => join(basename(root), file))]).exitCode).toBe(0);
    // Fake claude reporting that the `greenware` marketplace is already registered at $DEST.
    writeFileSync(join(bin, "claude"), `#!/bin/sh
echo "$*" >> "${claudeCalls}"
if [ "$*" = "plugin marketplace list --json" ]; then
  printf '[{"name":"greenware","path":"%s"}]\n' "${dest}"
  exit 0
fi
exit 0
`, { mode: 0o755 });
    const env = {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun", "install", "cache"),
      GREENWARE_STATE_DIR: join(home, "state"),
      GREENWARE_TARBALL: tarball,
      GREENWARE_HOME: dest,
      GREENWARE_BIN: bin,
      GREENWARE_NO_PROFILE: "1",
      GREENWARE_NO_START: "1",
      GREENWARE_SKIP_HERDR: "1",
      GREENWARE_SKIP_CLAY: "1",
      GW_NO_UPDATE_CHECK: "1",
    };
    const r = Bun.spawnSync(["sh", install], { cwd: home, env, stdin: "ignore" });
    const out = r.stdout.toString() + r.stderr.toString();
    expect(r.exitCode, out).toBe(0);
    const logged = readFileSync(claudeCalls, "utf8");
    expect(logged).toContain("plugin marketplace update greenware");
    expect(logged).toContain("plugin update greenware@greenware");
    expect(logged).not.toContain("plugin marketplace add");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

// The skills for Codex and OpenCode (ORCHID-710). The PATH here holds only what the installer itself needs, so an
// agent the developer has installed never counts, and every link goes into the temporary HOME.
const TOOLS = ["awk", "basename", "cat", "chmod", "cp", "curl", "dirname", "grep", "gzip", "head", "hostname", "ln", "mkdir", "mktemp", "mv", "rm", "sed", "sh", "tar"];
const SHIPPED = readdirSync(join(root, "claude-plugin", "skills")).filter((n) => existsSync(join(root, "claude-plugin", "skills", n, "SKILL.md"))).sort();
const LINKED = `✓ Linked ${SHIPPED.length} Greenware skills into ~/.agents/skills.`;
const DONE = "Update later with: gw update";

/** A temporary machine with these fake agent commands. `install()` pipes the installer into sh, as curl does. */
function machine(...agents: string[]) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "gw-install-skills-")));
  const tools = join(home, "tools");
  const skills = join(home, ".agents", "skills");
  mkdirSync(tools);
  for (const t of TOOLS) symlinkSync(Bun.which(t, { PATH: `/usr/bin:/bin:${process.env.PATH}` })!, join(tools, t));
  symlinkSync(process.execPath, join(tools, "bun"));
  const command = (name: string, body = "exit 0") => writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const a of agents) command(a);
  /** A release tarball of this checkout, after `edit` has changed the copy it is made from. */
  const release = (name = "greenware", edit: (dir: string) => void = () => {}) => {
    const dir = join(home, "releases", name);
    for (const f of ["src", "claude-plugin", "package.json", "bun.lock"]) cpSync(join(root, f), join(dir, f), { recursive: true });
    edit(dir);
    expect(Bun.spawnSync(["tar", "-czf", `${dir}.tar.gz`, "-C", join(home, "releases"), name]).exitCode).toBe(0);
    return `${dir}.tar.gz`;
  };
  const env = {
    HOME: home,
    PATH: tools,
    TMPDIR: tmpdir(),
    BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun", "install", "cache"),
    GREENWARE_NO_PROFILE: "1",
    GREENWARE_NO_START: "1",
    GREENWARE_SKIP_HERDR: "1",
    GREENWARE_SKIP_CLAY: "1",
    GW_NO_UPDATE_CHECK: "1",
  };
  return {
    home, skills, command, release, env,
    app: join(home, ".greenware", "app"),
    /** Every run must finish: whatever happens to the skills, the install goes on to its last line and exits 0. */
    install(tarball: string, opts: Record<string, string> = {}): string {
      const r = Bun.spawnSync(["sh"], { cwd: home, env: { ...env, GREENWARE_TARBALL: tarball, ...opts }, stdin: Bun.file(install) });
      const out = r.stdout.toString() + r.stderr.toString();
      expect(r.exitCode, out).toBe(0);
      expect(out).toContain(DONE);
      return out;
    },
    gw: (...args: string[]) => Bun.spawnSync([join(home, ".local", "bin", "gw"), ...args], { cwd: home, env, stdin: "ignore" }).exitCode,
    links: () => Object.fromEntries(readdirSync(skills).sort().map((n) => [n, lstatSync(join(skills, n)).isSymbolicLink() ? readlinkSync(join(skills, n)) : "not a link"])),
    [Symbol.dispose]: () => rmSync(home, { recursive: true, force: true }),
  };
}
const linksInto = (app: string, names = SHIPPED) => Object.fromEntries(names.map((n) => [n, join(app, "claude-plugin", "skills", n)]));

for (const agent of ["codex", "opencode"]) {
  test(`with only ${agent}, the installer links every shipped skill into the new app folder`, () => {
    using m = machine(agent);
    const out = m.install(m.release());
    expect(out).toContain(LINKED);
    expect(m.links()).toEqual(linksInto(m.app));
    // Claude Code is still needed for the stages, but these skills don't wait for it.
    expect(out).toContain("Claude Code not found: Greenware's stage agents run on it.");
    expect(out).not.toContain("for the skills");
  }, 60_000);
}

test("without Codex or OpenCode the installer doesn't create or mention ~/.agents, and adding one later links on the next run", () => {
  using m = machine();
  const tarball = m.release();
  const out = m.install(tarball);
  expect(out).not.toContain(".agents");
  expect(out).not.toMatch(/codex|opencode/i);
  expect(existsSync(join(m.home, ".agents"))).toBe(false);
  m.command("codex");
  expect(m.install(tarball)).toContain(LINKED);
}, 60_000);

test("a greenware-idea of the person's own is untouched: the others are linked, the fix is shown and the install finishes", () => {
  using m = machine("codex");
  const own = join(m.skills, "greenware-idea");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "SKILL.md"), "mine\n");
  const out = m.install(m.release());
  expect(out).toContain("· Couldn't link every Greenware skill for Codex and OpenCode.");
  expect(out).toContain("~/.agents/skills/greenware-idea  not Greenware's; left as it is");
  expect(out).toContain("next: gw skills link   # after you move or rename what is there");
  expect(m.links()).toEqual({ ...linksInto(m.app), "greenware-idea": "not a link" });
  expect(tree(own)).toEqual([["SKILL.md", Buffer.from("mine\n").toString("base64")]]);
}, 60_000);

test("~/.agents being a file is a note, the file is kept and the install finishes", () => {
  using m = machine("codex");
  writeFileSync(join(m.home, ".agents"), "mine\n");
  const out = m.install(m.release());
  expect(out).toContain("· Couldn't link every Greenware skill for Codex and OpenCode. Fix what it says here, then run gw skills link:");
  expect(out).toContain(`${join(m.home, ".agents")} is a file, not a folder`);
  expect(readFileSync(join(m.home, ".agents"), "utf8")).toBe("mine\n");
}, 60_000);

test("a release without skills, or from before gw skills, is a note and the install finishes", () => {
  using m = machine("codex");
  const none = m.install(m.release("none", (dir) => rmSync(join(dir, "claude-plugin"), { recursive: true })));
  expect(none).toContain("· Couldn't link every Greenware skill for Codex and OpenCode.");
  expect(none).toContain("This gw has no skills in");
  const before = m.install(m.release("before", (dir) => rmSync(join(dir, "src", "cli", "skills.ts"))));
  expect(before).toMatch(/· gw \S+ can't link its skills for Codex and OpenCode; newer releases can \(gw update\)\./);
  expect(before).not.toContain("Unknown command");
  expect(existsSync(join(m.home, ".agents"))).toBe(false);
}, 60_000);

/** A release with one skill this checkout doesn't have, and without one it does. */
const older = (dir: string) => {
  const skills = join(dir, "claude-plugin", "skills");
  cpSync(join(skills, "greenware-idea"), join(skills, "greenware-retired"), { recursive: true });
  rmSync(join(skills, "greenware-guide"), { recursive: true });
};
const OLDER = [...SHIPPED.filter((n) => n !== "greenware-guide"), "greenware-retired"];

test("an update links the skill a release added, and removes and names the one it dropped", () => {
  using m = machine("opencode");
  m.install(m.release("older", older));
  expect(m.links()).toEqual(linksInto(m.app, OLDER));
  const out = m.install(m.release());
  expect(out).toContain("✓ Linked 1 Greenware skill into ~/.agents/skills.");
  expect(out).toContain("  greenware-retired: removed (this gw has no such skill)");
  expect(m.links()).toEqual(linksInto(m.app));
}, 60_000);

test("links to another Greenware copy move to this one and are named; a working link this release has no skill for stays", () => {
  using m = machine("opencode");
  const other = join(m.home, "other-app");
  m.install(m.release("older", older), { GREENWARE_HOME: other });
  expect(m.links()).toEqual(linksInto(other, OLDER));
  const out = m.install(m.release());
  expect(out).toContain(LINKED);
  expect(out).toContain("  greenware-idea: repointed (it was another install's)");
  expect(out).not.toContain("greenware-retired");
  expect(m.links()).toEqual({ ...linksInto(m.app), ...linksInto(other, ["greenware-retired"]) });
}, 60_000);

test("after gw skills unlink, GREENWARE_SKIP_SKILLS=1 keeps the links off and the next run without it links them again", () => {
  using m = machine("codex");
  const tarball = m.release();
  m.install(tarball);
  expect(m.gw("skills", "unlink")).toBe(0);
  const skipped = m.install(tarball, { GREENWARE_SKIP_SKILLS: "1" });
  expect(skipped).not.toContain(".agents");
  expect(m.links()).toEqual({});
  expect(m.install(tarball)).toContain(LINKED);
  expect(m.links()).toEqual(linksInto(m.app));
}, 60_000);

test("the installer links with the gw it just installed, not another gw earlier on PATH", () => {
  using m = machine("codex");
  m.command("gw", `echo "$*" >> "${join(m.home, "other-gw.calls")}"`);
  expect(m.install(m.release())).toContain(LINKED);
  expect(existsSync(join(m.home, "other-gw.calls"))).toBe(false);
  expect(m.links()).toEqual(linksInto(m.app));
}, 60_000);

test("a greenware marketplace from somewhere else is left as is, and the note says how to check its skills", () => {
  using m = machine();
  m.command("claude", `echo "$*" >> "${join(m.home, "claude.calls")}"
if [ "$*" = "plugin marketplace list --json" ]; then echo '[{"name":"greenware","repo":"someone/greenware"}]'; fi`);
  const out = m.install(m.release());
  expect(out).toContain("marketplace from someone/greenware; left as is. Its skills may not match this gw: gw skills status checks.");
  expect(readFileSync(join(m.home, "claude.calls"), "utf8")).toBe("plugin marketplace list --json\n");
}, 60_000);

// A failed or interrupted install leaves the old gw working, and running it again finishes (ORCHID-759). These run the
// installer to its first refusal or cut it off part way, so none of them can use `install()`, which expects the end.
const script = () => readFileSync(install, "utf8");
type Machine = ReturnType<typeof machine>;
/** Pipes the installer into sh, as curl does, and returns whatever happened. GREENWARE_TARBALL "" downloads. */
const attempt = (m: Machine, opts: Record<string, string> = {}, text = script(), shell = "sh") => {
  const r = Bun.spawnSync([shell], { cwd: m.home, env: { ...m.env, ...opts }, stdin: Buffer.from(text) });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};
/** A release whose version says which one it is. */
const versioned = (m: Machine, version: string, edit: (dir: string) => void = () => {}) =>
  m.release(version, (dir) => {
    const file = join(dir, "src", "version.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace(/VERSION = "[^"]*"/, `VERSION = "${version}"`));
    edit(dir);
  });
const version = (m: Machine) => Bun.spawnSync([join(m.home, ".local", "bin", "gw"), "version"], { cwd: m.home, env: m.env, stdin: "ignore" }).stdout.toString();
/** Nothing half-done is left: no staging folder, no old copy, no unfinished launcher. */
const clean = (m: Machine) => {
  expect(readdirSync(join(m.home, ".greenware")).filter((n) => n.startsWith("app"))).toEqual(["app"]);
  expect(readdirSync(join(m.home, ".local", "bin"))).toEqual(["gw"]);
};

test("a download of the installer cut off anywhere runs nothing", () => {
  using m = machine();
  // A part that ran anyway would get a release from this curl, not from the network.
  using from = machine();
  const tarball = from.release();
  rmSync(join(m.home, "tools", "curl"));
  m.command("curl", `[ "$3" = -o ] && cp "${tarball}" "$4"`);
  const text = script();
  const lines = text.split("\n");
  for (const part of [0.2, 0.5, 0.8, 0.99]) attempt(m, {}, lines.slice(0, Math.floor(lines.length * part)).join("\n"));
  attempt(m, {}, text.slice(0, text.lastIndexOf("main")));
  expect(readdirSync(m.home).sort()).toEqual(["tools"]);
});

test("a step that fails before the swap says why, leaves the old gw working, and the next run finishes", () => {
  using m = machine();
  m.install(versioned(m, "0.0.1"));
  expect(version(m)).toContain("0.0.1");
  const damaged = join(m.home, "damaged.tar.gz");
  writeFileSync(damaged, readFileSync(versioned(m, "0.0.2")).subarray(0, 100_000));
  const cases: Array<[string, string, string]> = [
    ["a damaged download", damaged, "couldn't unpack the release"],
    ["dependencies that don't install", versioned(m, "0.0.3", (dir) => writeFileSync(join(dir, "bun.lock"), "not a lockfile")), "couldn't install the release's dependencies"],
    ["a version that doesn't start", versioned(m, "0.0.4", (dir) => writeFileSync(join(dir, "src", "cli", "main.ts"), "throw new Error('broken build')\n")), "the new version doesn't start here"],
  ];
  for (const [what, tarball, says] of cases) {
    const r = attempt(m, { GREENWARE_TARBALL: tarball });
    expect(r.code, what).toBe(1);
    expect(r.out, what).toContain(says);
    expect(r.out, what).toContain("The gw you had is unchanged and still works.");
    expect(version(m), what).toContain("0.0.1");
    clean(m);
  }
  m.install(versioned(m, "0.0.5"));
  expect(version(m)).toContain("0.0.5");
  clean(m);
}, 120_000);

for (const [signal, code] of [["INT", 130], ["TERM", 143], ["HUP", 129]] as const) {
  test(`an install stopped by SIG${signal} while it works leaves the old gw, and the next run finishes`, async () => {
    using m = machine();
    m.install(versioned(m, "0.0.1"));
    // The signal goes to the installer and everything it started, as Ctrl-C or a closed terminal sends it, while Bun
    // installs the new release's dependencies.
    const cut = join(m.home, "cut");
    rmSync(join(m.home, "tools", "bun"));
    m.command("bun", `if [ "$1" = install ] && [ ! -e "${cut}" ]; then : > "${cut}"; kill -${signal} 0; fi\nexec "${process.execPath}" "$@"`);
    const tarball = versioned(m, "0.0.2");
    const child = spawn("sh", [], { cwd: m.home, env: { ...m.env, GREENWARE_TARBALL: tarball }, detached: true, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(script());
    expect(await new Promise((done) => child.once("exit", done))).toBe(code);
    expect(existsSync(cut)).toBe(true);
    expect(version(m)).toContain("0.0.1");
    clean(m);
    m.install(tarball);
    expect(version(m)).toContain("0.0.2");
    clean(m);
  }, 60_000);
}

test("an install killed between the swap's two moves: gw still runs the old version, and the next run puts things right", () => {
  using m = machine();
  m.install(versioned(m, "0.0.1"));
  // What a power cut there leaves: the old version moved aside, the new one not in place yet.
  Bun.spawnSync(["mv", m.app, `${m.app}.old`]);
  mkdirSync(`${m.app}.new`);
  expect(version(m)).toContain("0.0.1");
  const offline = attempt(m, { GREENWARE_TARBALL: join(m.home, "nothing.tar.gz") });
  expect(offline.out).toContain("Put back the version an interrupted install had moved aside.");
  expect(version(m)).toContain("0.0.1");
  // gw update from the moved-aside copy names that copy's folder.
  Bun.spawnSync(["mv", m.app, `${m.app}.old`]);
  m.install(versioned(m, "0.0.2"), { GREENWARE_HOME: `${m.app}.old` });
  expect(version(m)).toContain("0.0.2");
  clean(m);
}, 60_000);

/** The launcher releases up to v0.20.1 wrote: no way back to a version moved aside. */
const oldLauncher = (m: Machine) =>
  writeFileSync(join(m.home, ".local", "bin", "gw"), `#!/bin/sh\nexport PATH="${join(m.home, ".local", "bin")}:$PATH"\nexec bun --config="${m.app}/src/runtime.bunfig.toml" --no-env-file "${m.app}/src/cli/main.ts" "$@"\n`, { mode: 0o755 });

test("an update killed outright at any step leaves a gw that works, old or new, over v0.20.1's launcher too", async () => {
  using m = machine();
  const [first, next] = [versioned(m, "0.0.1"), versioned(m, "0.0.2")];
  const count = join(m.home, "count");
  // Every tool that changes a file kills the whole install, with SIGKILL, just before the n-th such step.
  for (const tool of ["chmod", "ln", "mkdir", "mv", "rm"]) {
    const real = realpathSync(join(m.home, "tools", tool));
    rmSync(join(m.home, "tools", tool));
    m.command(tool, `if [ -n "\${KILL_AT:-}" ]; then echo x >> "${count}"; [ "$(wc -l < "${count}")" -lt "$KILL_AT" ] || kill -9 0; fi\nexec ${real} "$@"`);
  }
  symlinkSync(Bun.which("wc", { PATH: "/usr/bin:/bin" })!, join(m.home, "tools", "wc"));
  m.install(first);
  const seen = new Set<string>();
  let finished = false;
  for (let at = 1; !finished && at < 60; at++) {
    if (!version(m).includes("0.0.1")) m.install(first);
    oldLauncher(m);
    rmSync(count, { force: true });
    const child = spawn("sh", [], { cwd: m.home, env: { ...m.env, GREENWARE_TARBALL: next, KILL_AT: String(at) }, detached: true, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.on("error", () => {});
    child.stdin.end(script());
    finished = (await new Promise((done) => child.once("exit", done))) === 0;
    const works = /0\.0\.[12]/.exec(version(m))?.[0];
    expect(works, `killed at step ${at}`).toBeDefined();
    seen.add(works!);
  }
  expect(finished).toBe(true);
  expect([...seen].sort()).toEqual(["0.0.1", "0.0.2"]);
  // Whatever the last kill left, a lock included, the next run finishes.
  m.install(next);
  clean(m);
}, 240_000);

test("two installs at once: one finishes, the other says so and changes nothing, whenever it starts", async () => {
  using m = machine();
  m.install(versioned(m, "0.0.1"));
  const next = versioned(m, "0.0.2");
  const run = () => {
    const child = Bun.spawn(["sh"], { cwd: m.home, env: { ...m.env, GREENWARE_TARBALL: next }, stdin: new Blob([script()]), stdout: "pipe", stderr: "pipe" });
    return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).then(([code, out, err]) => ({ code, out: out + err }));
  };
  for (const gap of [0, 100, 250, 400, 600, 900]) {
    const a = run();
    await Bun.sleep(gap);
    const both = await Promise.all([a, run()]);
    for (const r of both.filter((x) => x.code !== 0)) {
      expect(r.out, `gap ${gap}`).toMatch(/another install or gw update is running \(pid \d+\)\. Let it finish, then run this again\. This run changed nothing\./);
    }
    expect(both.some((r) => r.code === 0), `gap ${gap}`).toBe(true);
    expect(version(m), `gap ${gap}`).toContain("0.0.2");
    clean(m);
  }
}, 180_000);

test("a lock whose install is gone never blocks the next one, even when its pid is in use again; a live one does", async () => {
  using m = machine();
  const tarball = versioned(m, "0.0.1");
  mkdirSync(join(m.home, ".greenware"), { recursive: true });
  const lock = `${m.app}.lock`;
  for (const held of ["999999999 12345", `${process.pid} 1`, "", "not a lock"]) {
    writeFileSync(lock, `${held}\n`);
    m.install(tarball);
    clean(m);
  }
  const holder = Bun.spawn(["sleep", "60"]);
  try {
    const stat = existsSync("/proc/self/stat") ? readFileSync(`/proc/${holder.pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[19]! : Bun.spawnSync(["ps", "-p", String(holder.pid), "-o", "lstart="], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).stdout.toString().replace(/\n$/, "");
    writeFileSync(lock, `${holder.pid} ${stat}\n`);
    const r = attempt(m, { GREENWARE_TARBALL: tarball });
    expect(r).toMatchObject({ code: 1, out: expect.stringContaining(`another install or gw update is running (pid ${holder.pid})`) });
    expect(existsSync(lock)).toBe(true);
  } finally {
    holder.kill();
    await holder.exited;
  }
  m.install(tarball);
  clean(m);
}, 90_000);

test("a refusal only says the old gw still works when it does", () => {
  using m = machine();
  m.install(versioned(m, "0.0.1"));
  const bad = { GREENWARE_TARBALL: join(m.home, "nothing.tar.gz") };
  expect(attempt(m, bad).out).toContain("The gw you had is unchanged and still works.");
  writeFileSync(join(m.app, "src", "cli", "main.ts"), "throw new Error('broken')\n");
  const r = attempt(m, bad).out;
  expect(r).toContain("The gw you had doesn't start; running this again once that is fixed puts a new one in its place.");
  expect(r).not.toContain("still works");
}, 60_000);

test("no network: one line says so and gw is as it was; an address GitHub refuses says that instead", () => {
  using m = machine();
  const fake = (exit: number) => {
    rmSync(join(m.home, "tools", "curl"), { force: true });
    m.command("curl", `exit ${exit}`);
  };
  fake(6);
  const fresh = attempt(m);
  expect(fresh.code).toBe(1);
  expect(fresh.out).toContain("couldn't reach github.com to download the release (curl exit 6). Check your network, VPN or proxy, then run this again. Nothing was installed.");
  expect(existsSync(m.app)).toBe(false);
  m.install(versioned(m, "0.0.1"));
  for (const exit of [7, 18, 28, 35]) {
    fake(exit);
    expect(attempt(m).out).toContain(`(curl exit ${exit}). Check your network, VPN or proxy, then run this again. The gw you had is unchanged and still works.`);
  }
  fake(22);
  expect(attempt(m).out).toContain("couldn't download https://github.com/");
  expect(version(m)).toContain("0.0.1");
  clean(m);
}, 60_000);

test("missing tools are all named at once, with how to install them; unzip and bash only count when Bun has to be installed", () => {
  using m = machine();
  const tarball = m.release();
  rmSync(join(m.home, "tools", "bun"));
  rmSync(join(m.home, "tools", "gzip"));
  rmSync(join(m.home, "tools", "curl"));
  m.command("curl", "exit 6");
  const r = attempt(m, { GREENWARE_TARBALL: tarball });
  expect(r.code).toBe(1);
  expect(r.out).toContain("this needs tools that aren't here: gzip bash unzip.");
  expect(r.out).toContain("sudo apt-get install gzip bash unzip");
  expect(r.out).toContain("brew install gzip bash unzip");
  expect(r.out).toContain("Nothing was installed.");
  expect(existsSync(join(m.home, ".greenware"))).toBe(false);
});

test("Bun's own installer failing half way is reported, not taken for Bun", () => {
  using m = machine();
  const tarball = m.release();
  rmSync(join(m.home, "tools", "bun"));
  rmSync(join(m.home, "tools", "curl"));
  for (const t of ["bash", "tail"]) if (!existsSync(join(m.home, "tools", t))) symlinkSync(Bun.which(t, { PATH: "/usr/bin:/bin" })!, join(m.home, "tools", t));
  m.command("unzip");
  // curl -fsSL https://bun.sh/install -o <file>
  m.command("curl", `printf 'echo "error: Failed to extract bun"; exit 1\\n' > "$4"`);
  const r = attempt(m, { GREENWARE_TARBALL: tarball });
  expect(r.code).toBe(1);
  expect(r.out).toContain("error: Failed to extract bun");
  expect(r.out).toContain("Bun didn't install (its last lines are above).");
  expect(existsSync(m.app)).toBe(false);
});

test("a Bun that is too old is refused by version, needed and found, before anything is replaced", () => {
  using m = machine();
  m.install(versioned(m, "0.0.1"));
  rmSync(join(m.home, "tools", "bun"));
  const bun = (v: string) => m.command("bun", `[ "$1" != --version ] || { echo ${v}; exit 0; }\nexec "${process.execPath}" "$@"`);
  const next = versioned(m, "0.0.2");
  bun("1.2.23");
  const r = attempt(m, { GREENWARE_TARBALL: next });
  expect(r.code).toBe(1);
  expect(r.out).toContain(`Bun is too old: this Greenware needs 1.3.0 or newer, and ${join(m.home, "tools", "bun")} is 1.2.23. Update it (bun upgrade`);
  expect(version(m)).toContain("0.0.1");
  clean(m);
  bun("1.10.0-canary.3");
  m.install(next);
  expect(version(m)).toContain("0.0.2");
}, 60_000);

test.skipIf(process.getuid?.() === 0)("a folder it can't write in is refused before the download, naming the folder and the setting", () => {
  using m = machine();
  const tarball = m.release();
  const locked = join(m.home, "locked");
  mkdirSync(locked, { mode: 0o555 });
  for (const [setting, dir] of [["GREENWARE_HOME", join(locked, "deep", "app")], ["GREENWARE_BIN", join(locked, "bin")]] as const) {
    const r = attempt(m, { GREENWARE_TARBALL: tarball, [setting]: dir });
    expect(r.code).toBe(1);
    expect(r.out).toContain(`can't write in ${locked}. Make it a folder your user can write in (don't run this with sudo), or choose another one with ${setting}=<folder>, then run this again. Nothing was installed.`);
    expect(existsSync(m.app)).toBe(false);
  }
  expect(readdirSync(locked)).toEqual([]);
});

test("a PATH without the install folder: the line to add is added, or printed when the startup file can't take it", () => {
  using m = machine();
  const tarball = m.release();
  const bin = join(m.home, ".local", "bin");
  const line = `export PATH="${bin}:$PATH"`;
  const zsh = { GREENWARE_NO_PROFILE: "", SHELL: "/bin/zsh" };
  expect(m.install(tarball, zsh)).toContain(`✓ Added ${bin} to your PATH in ${m.home}/.zshrc`);
  expect(m.install(tarball, zsh)).toContain(`✓ ${bin} is on your PATH in ${m.home}/.zshrc`);
  expect(readFileSync(join(m.home, ".zshrc"), "utf8").split(line).length - 1).toBe(1);
  // A Mac's bash never reads .bashrc in a new terminal.
  m.command("uname", "echo Darwin");
  writeFileSync(join(m.home, ".profile"), "# mine\n");
  expect(m.install(tarball, { ...zsh, SHELL: "/bin/bash" })).toContain(`in ${m.home}/.profile`);
  expect(existsSync(join(m.home, ".bashrc"))).toBe(false);
  expect(m.install(tarball, { ...zsh, SHELL: "/usr/bin/fish" })).toContain(`Add this line to your shell's startup file: fish_add_path "${bin}"`);
  rmSync(join(m.home, ".zshrc"));
  mkdirSync(join(m.home, ".zshrc"));
  expect(m.install(tarball, zsh)).toContain(`${m.home}/.zshrc can't be written. Add this line to your shell's startup file: ${line}`);
}, 90_000);
