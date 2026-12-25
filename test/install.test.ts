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
const TOOLS = ["awk", "basename", "cat", "chmod", "cp", "curl", "dirname", "grep", "gzip", "head", "hostname", "mkdir", "mktemp", "mv", "rm", "sed", "sh", "tar"];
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
    home, skills, command, release,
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
