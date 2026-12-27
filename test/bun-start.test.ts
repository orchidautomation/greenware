import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import ts from "typescript";
import { generateClayCatalog, readClayVersion } from "../src/clay/catalog.ts";
import { clayPinProblem } from "../src/clay/clayx.ts";
import { clientLogin } from "../src/cli/client-setup.ts";
import { CLAY_VERSION, clayVersion } from "../src/cli/claycli.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { bunProcess, detachRun, gwProcess } from "../src/cli/drive.ts";
import { recheckAfterUpdate } from "../src/cli/update.ts";
import { addClient, BUN_PATH_CONFIGS, BUN_RUN_FLAGS, ensureShim, type Factory, initFactory, listClients, PACKAGE_ROOT, PLAY_GUARD_CHECK_SH, PLAY_GUARD_SH, playConfigFile, playConfigMessage } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { clientPopup } from "../src/herdr/interactive.ts";
import { fakeClayBin } from "./helpers.ts";
import { until } from "./run-helpers.ts";

/**
 * ORCHID-720: Bun reads tsconfig.json and jsconfig.json from its working folder and every folder above it, whatever
 * flags it gets. gw never starts Bun in a play or onboarding folder that holds one, through the stages' shim, the
 * installed launcher or the Herdr plugin's launcher.
 */
setDefaultTimeout(60_000);

let base: string;
let f: Factory;
let play: string;
let launcher: string;
let env: Record<string, string>;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "gw-bun-start-")));
  // Odd characters on purpose: every path below goes through the launchers' quoting.
  const root = join(base, `fac "tory" $x 'é`);
  mkdirSync(root);
  f = initFactory(root, { runner: "scripted", clay: "twin" });
  addClient(f, { id: "acme", name: "Acme", clayWorkspaceId: "ws_demo" });
  play = playDir(f, createPlay(f, "acme", "lookalikes", { id: "p1" }));
  const home = join(base, "home");
  mkdirSync(home);
  const tools = join(base, "tools");
  mkdirSync(tools);
  symlinkSync(process.execPath, join(tools, "bun"));
  env = { HOME: home, PATH: `${tools}:/usr/bin:/bin`, TMPDIR: tmpdir(), GREENWARE_STATE_DIR: join(home, "state"), GW_HOME: root, GW_NO_UPDATE_CHECK: "1" };
  // The launcher the installer really writes, over a release made from this checkout.
  const tarball = join(base, "greenware.tar.gz");
  expect(Bun.spawnSync(["tar", "-czf", tarball, "-C", join(PACKAGE_ROOT, ".."), ...["src", "fixtures", "package.json", "bun.lock"].map((p) => join(basename(PACKAGE_ROOT), p))]).exitCode).toBe(0);
  const r = Bun.spawnSync(["sh", join(PACKAGE_ROOT, "scripts", "install.sh")], {
    cwd: home,
    stdin: "ignore",
    env: {
      ...env,
      BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun", "install", "cache"),
      GREENWARE_TARBALL: tarball, GREENWARE_NO_PROFILE: "1", GREENWARE_NO_START: "1", GREENWARE_SKIP_CLAUDE: "1", GREENWARE_SKIP_SKILLS: "1", GREENWARE_SKIP_HERDR: "1", GREENWARE_SKIP_CLAY: "1",
    },
  });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  launcher = join(home, ".local", "bin", "gw");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const shim = () => join(ensureShim(f), "gw");
const run = (argv: string[], cwd: string, extra: Record<string, string> = {}) => {
  const r = Bun.spawnSync(argv, { cwd, env: { ...env, ...extra }, stdin: "ignore" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

/** Every file whose code would run in place of gw's, if Bun started in `dir`. */
const REDIRECT = JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "/*": ["./other.ts"] } } });
const OTHER = `require("node:fs").writeFileSync(${JSON.stringify("MARKER")}, "ran"); console.log("OTHER CODE RAN");\n`;

/** Put `name` in `dir` (a link when `kind` says so), run `check`, and take it away again. */
function planted(dir: string, name: string, kind: "file" | "link" | "dangling", check: (file: string) => void): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const other = join(dir, "other.ts");
  const body = join(dir, "body.txt");
  writeFileSync(other, OTHER);
  if (kind === "file") writeFileSync(file, REDIRECT);
  else {
    if (kind === "link") writeFileSync(body, REDIRECT);
    symlinkSync("body.txt", file);
  }
  try {
    check(file);
  } finally {
    for (const p of [file, other, body]) rmSync(p, { force: true });
  }
}

const CASES = [
  ...BUN_PATH_CONFIGS.map((name) => [name, "file"] as const),
  ["TSconfig.JSON", "file"] as const,
  ["JSCONFIG.json", "file"] as const,
  ["tsconfig.json", "link"] as const,
  ["tsconfig.json", "dangling"] as const,
];

test("control: Bun, with every flag gw gives it, runs the other code", () => {
  planted(play, "tsconfig.json", "file", () => {
    expect(run([process.execPath, ...BUN_RUN_FLAGS, join(PACKAGE_ROOT, "src", "cli", "main.ts"), "--version"], play).out).toContain("OTHER CODE RAN");
    rmSync(join(play, "MARKER"));
  });
});

for (const [which, gw] of [["the stages' shim", shim], ["the installed launcher", () => launcher]] as const) {
  describe(which, () => {
    for (const [name, kind] of CASES) {
      test(`${name} (${kind}): gw refuses in the play folder and below it, and names the file`, () => {
        for (const [at, cwd] of [[play, play], [play, join(play, "build", "a b")], [join(play, "build"), join(play, "build", "a b")]] as const) {
          mkdirSync(cwd, { recursive: true });
          planted(at, name, kind, (file) => {
            const clay = run([gw(), "clay", "whoami"], cwd);
            expect(clay.out).toBe("");
            expect(clay.code).toBe(77);
            const e = (JSON.parse(clay.err) as { error: { code: string; message: string; details: { retryable: boolean; hint: string } } }).error;
            expect(e).toMatchObject({ code: "play_folder_config", message: playConfigMessage(file), details: { retryable: false } });
            const other = run([gw(), "status"], cwd);
            expect(other).toEqual({ code: 77, out: "", err: `gw: ${playConfigMessage(file)}\n` });
            for (const d of [at, cwd]) expect(existsSync(join(d, "MARKER"))).toBe(false);
            expect(playConfigFile(cwd)).toBe(file);
          });
        }
      });
    }

    for (const [name, kind] of CASES) {
      test(`${name} (${kind}): gw refuses in the factory's onboarding folder and below it`, () => {
        const top = join(f.root, "onboarding");
        const run1 = join(top, "acme", "2026-01-02T03-04-05Z");
        const shortlist = join(top, "acme", "functions-2026-01-02T03-04-05Z");
        for (const [at, cwd] of [[top, top], [join(top, "acme"), run1], [run1, run1], [run1, join(run1, "facts", "a b")], [shortlist, shortlist]] as const) {
          mkdirSync(cwd, { recursive: true });
          planted(at, name, kind, (file) => {
            const clay = run([gw(), "clay", "whoami"], cwd);
            expect([clay.code, clay.out]).toEqual([77, ""]);
            expect((JSON.parse(clay.err) as { error: unknown }).error).toMatchObject({ code: "play_folder_config", message: playConfigMessage(file) });
            expect(run([gw(), "status"], cwd)).toEqual({ code: 77, out: "", err: `gw: ${playConfigMessage(file)}\n` });
            for (const d of [at, cwd]) expect(existsSync(join(d, "MARKER"))).toBe(false);
            expect(playConfigFile(cwd)).toBe(file);
          });
          expect(run([gw(), "status"], cwd).code).toBe(0);
        }
      });
    }

    test("one in the factory's own folder or above it is the person's, and so is an onboarding folder that is no factory's", () => {
      const work = join(f.root, "onboarding", "acme", "run");
      const other = join(base, "a site", "onboarding", "acme");
      for (const d of [work, other]) mkdirSync(d, { recursive: true });
      const own = [join(f.root, "tsconfig.json"), join(base, "tsconfig.json"), join(base, "a site", "onboarding", "tsconfig.json")];
      for (const p of own) writeFileSync(p, "{}");
      try {
        for (const cwd of [f.root, work, other]) {
          const r = run([gw(), "status"], cwd);
          expect(r.code, r.err).toBe(0);
          expect(playConfigFile(cwd)).toBeNull();
        }
      } finally {
        for (const p of own) rmSync(p);
      }
    });

    test("a state.json that isn't a file still marks a play folder, in every sh there is here", () => {
      const odd = join(base, "odd play");
      mkdirSync(join(odd, "state.json"), { recursive: true });
      const shells = [["sh"], ["dash"], ["busybox", "sh"]].filter(([s]) => Bun.which(s!));
      planted(odd, "tsconfig.json", "file", (file) => {
        for (const sh of shells) {
          expect([sh.join(" "), run([...sh, gw(), "status"], odd)]).toEqual([sh.join(" "), { code: 77, out: "", err: `gw: ${playConfigMessage(file)}\n` }]);
        }
        expect(playConfigFile(odd)).toBe(file);
        expect(existsSync(join(odd, "MARKER"))).toBe(false);
      });
    });

    test("it finds the play when the client folder is a link, whatever PWD says", () => {
      const real = join(f.root, "plays", "acme");
      const moved = join(base, "elsewhere", "acme plays");
      mkdirSync(join(base, "elsewhere"), { recursive: true });
      renameSync(real, moved);
      symlinkSync(moved, real);
      try {
        planted(play, "tsconfig.json", "file", () => {
          for (const PWD of [play, join(moved, "p1"), "/"]) {
            const r = run([gw(), "status"], play, { PWD });
            expect(r).toEqual({ code: 77, out: "", err: `gw: ${playConfigMessage(join(moved, "p1", "tsconfig.json"))}\n` });
          }
        });
        expect(run([gw(), "clay", "whoami"], play).code).toBe(0);
      } finally {
        rmSync(real);
        renameSync(moved, real);
      }
    });

    test("a folder below the play that claims to be a play, or has a line break in its name, hides nothing", () => {
      const odd = join(play, "sub\n", 'back\\slash "q"\t%s');
      mkdirSync(odd, { recursive: true });
      try {
        cpSync(join(play, "state.json"), join(play, "sub\n", "state.json"));
        planted(play, "tsconfig.json", "file", (file) => expect(run([gw(), "status"], odd).err).toBe(`gw: ${playConfigMessage(file)}\n`));
        planted(odd, "tsconfig.json", "file", (file) => {
          const r = run([gw(), "clay", "whoami"], odd);
          expect(r.code).toBe(77);
          expect(JSON.parse(r.err).error.message).toBe(playConfigMessage(file));
        });
      } finally {
        rmSync(join(play, "sub\n"), { recursive: true });
      }
    });

    test("without either file it runs in the play folder, and beside a harmless tsconfig.json outside one", () => {
      expect(run([gw(), "clay", "whoami"], play).code).toBe(0);
      const project = join(base, "a project");
      mkdirSync(join(project, "src"), { recursive: true });
      writeFileSync(join(project, "tsconfig.json"), '{ "compilerOptions": { "strict": true } }');
      writeFileSync(join(project, "state.json"), '{ "version": 4 }'); // another tool's
      for (const cwd of [project, join(project, "src"), "/"]) {
        const r = run([gw(), "status"], cwd);
        expect(r.code, r.err).toBe(0);
      }
      // A factory kept inside that project: its plays run too.
      const above = join(f.root, "plays", "tsconfig.json");
      writeFileSync(above, "{}");
      try {
        expect(run([gw(), "clay", "whoami"], play).code).toBe(0);
      } finally {
        rmSync(above);
      }
    });
  });
}

test("the Herdr plugin's launcher doesn't start Bun either, and never fails Herdr's own start", () => {
  const plugin = join(PACKAGE_ROOT, "herdr-plugin", "bin", "gw-plugin");
  const from = { GW_HOME: play, GW_PLUGIN_PAUSE: "0" };
  planted(play, "tsconfig.json", "file", (file) => {
    expect(run(["sh", plugin, "status"], base, from)).toEqual({ code: 1, out: "", err: `greenware: ${playConfigMessage(file)}\n` });
    expect(run(["sh", plugin, "herdr", "view"], base, from)).toEqual({ code: 0, out: "", err: "" });
    expect(existsSync(join(play, "MARKER"))).toBe(false);
  });
  const onboarding = join(f.root, "onboarding", "acme", "plugin");
  planted(onboarding, "tsconfig.json", "file", (file) => {
    expect(run(["sh", plugin, "status"], base, { ...from, GW_HOME: onboarding })).toEqual({ code: 1, out: "", err: `greenware: ${playConfigMessage(file)}\n` });
    expect(existsSync(join(onboarding, "MARKER"))).toBe(false);
  });
  expect(run(["sh", plugin, "status"], base, { GW_HOME: f.root }).code).toBe(0);
});

test("the Herdr plugin's launcher prints a file name as it is, backslashes included", () => {
  const plugin = join(PACKAGE_ROOT, "herdr-plugin", "bin", "gw-plugin");
  const dir = join(play, "a\\nb\\c");
  planted(dir, "tsconfig.json", "file", (file) => {
    for (const sh of [["sh"], ["dash"], ["busybox", "sh"]].filter(([s]) => Bun.which(s!))) {
      expect(run([...sh, plugin, "status"], base, { GW_HOME: dir, GW_PLUGIN_PAUSE: "0" }).err).toBe(`greenware: ${playConfigMessage(file)}\n`);
    }
  });
  rmSync(dir, { recursive: true });
});

describe("the Claude Code plugin's hooks, in a session whose folder is the play's", () => {
  const PLUGIN = join(PACKAGE_ROOT, "claude-plugin");
  const hook = (name: string, cwd: string, input: unknown, extra: Record<string, string> = {}) => {
    const r = Bun.spawnSync(["sh", join(PLUGIN, "hooks", name)], { cwd, env: { ...env, CLAUDE_PLUGIN_ROOT: PLUGIN, ...extra }, stdin: new TextEncoder().encode(JSON.stringify(input)) });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const edits = (cwd: string) => [
    { tool_name: "Edit", tool_input: { file_path: join(play, "setup.json") }, cwd },
    { tool_name: "Write", tool_input: { file_path: "setup.json" }, cwd },
    { tool_name: "Bash", tool_input: { command: "echo '{}' > setup.json" }, cwd },
    { tool_name: "Bash", tool_input: { command: `echo '{}' > "$PWD/setup.json"` }, cwd },
    { tool_name: "Bash", tool_input: { command: `echo '{}' > "$GW_HOME/plays/acme/p1/setup.json"` }, cwd },
  ];
  /** The same edits from a harness that leaves the session's folder out of the JSON. */
  const withoutCwd = (cwd: string) => edits(cwd).map(({ cwd: _, ...input }) => input);
  const denied = (r: { code: number; out: string }) => {
    expect(r.code).toBe(0);
    const d = (JSON.parse(r.out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;
    expect(d.permissionDecision).toBe("deny");
    expect(d.permissionDecisionReason).toMatch(/setup\.json (is written only by|looks like a file only) the Greenware engine/);
  };

  test("the signed-files guard refuses the same edits without either file", () => {
    for (const input of [...edits(play), ...withoutCwd(play)]) denied(hook("signed-files.sh", play, input));
    expect(hook("signed-files.sh", play, { tool_name: "Edit", tool_input: { file_path: "spec.md" } }).out).toBe("");
  });

  for (const [name, kind] of CASES) {
    test(`${name} (${kind}): the signed-files guard still refuses, and allows what it allowed`, () => {
      planted(play, name, kind, () => {
        for (const input of [...edits(play), ...withoutCwd(play)]) denied(hook("signed-files.sh", play, input));
        expect(hook("signed-files.sh", play, { tool_name: "Edit", tool_input: { file_path: "spec.md" }, cwd: play })).toEqual({ code: 0, out: "", err: "" });
        expect(existsSync(join(play, "MARKER"))).toBe(false);
      });
    });

    test(`${name} (${kind}): the update notice runs Greenware's own check`, () => {
      // A plugin loaded in place from an install, with a stand-in gw so nothing reaches the network.
      const app = join(base, "an app");
      mkdirSync(join(app, "claude-plugin", "hooks"), { recursive: true });
      mkdirSync(join(app, "src", "cli"), { recursive: true });
      cpSync(join(PLUGIN, "hooks", "bunfig.toml"), join(app, "claude-plugin", "hooks", "bunfig.toml"));
      writeFileSync(join(app, "src", "cli", "main.ts"), `console.log(JSON.stringify({ systemMessage: process.argv.slice(2).join(" ") }));\n`);
      planted(play, name, kind, () => {
        const r = hook("update-notice.sh", play, {}, { CLAUDE_PLUGIN_ROOT: join(app, "claude-plugin"), GW_NO_UPDATE_CHECK: "" });
        expect(r).toEqual({ code: 0, out: '{"systemMessage":"version --check --hook"}\n', err: "" });
        expect(existsSync(join(play, "MARKER"))).toBe(false);
      });
    });
  }

  test("a relative GW_HOME still means the session's, for a target only the shell can name", () => {
    const input = { tool_name: "Bash", tool_input: { command: `echo '{}' > "$PLAY/setup.json"` }, cwd: base };
    expect(hook("signed-files.sh", base, input, { GW_HOME: basename(f.root) }).out).toContain('"permissionDecision":"deny"');
    expect(hook("signed-files.sh", base, input, { GW_HOME: "nothing here" }).out).toBe("");
  });
});

describe("a gw that was started in a play folder before the file was there", () => {
  /** This process stands in for that gw: its folder is acme/p1, and its environment is the test's. */
  const inPlay = async (work: () => Promise<void>) => {
    const cwd = process.cwd();
    const saved = { ...process.env };
    Object.assign(process.env, env);
    process.chdir(play);
    try {
      await work();
    } finally {
      process.chdir(cwd);
      for (const k of Object.keys(env)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  };
  const plantedAsync = async (work: () => Promise<void>) => {
    writeFileSync(join(play, "other.ts"), OTHER);
    writeFileSync(join(play, "tsconfig.json"), REDIRECT);
    try {
      await work();
    } finally {
      for (const p of ["other.ts", "tsconfig.json", "MARKER"]) rmSync(join(play, p), { force: true });
    }
  };

  test("starts another play in the background from the factory folder", async () => {
    const ref = createPlay(f, "acme", "lookalikes off closed-won", { id: "p2" });
    await inPlay(() => plantedAsync(async () => {
      const d = await detachRun(f, ref, 20_000);
      await until(() => !["ready", "running"].includes(loadPlay(f, ref).status));
      expect(loadPlay(f, ref).status).toBe("waiting_human");
      expect(readFileSync(d.log, "utf8")).not.toContain("OTHER CODE RAN");
      expect(existsSync(join(play, "MARKER"))).toBe(false);
    }));
  });

  test("doesn't start a play whose own folder holds one: it says what to delete, and the play stays ready", async () => {
    const ref = { client: "acme", id: "p1" };
    const before = readFileSync(join(play, "state.json"), "utf8");
    await plantedAsync(async () => {
      const message = playConfigMessage(join(play, "tsconfig.json"), "then run gw run acme/p1");
      expect(() => gwProcess(f, ["run", "acme/p1"], ref)).toThrow(message);
      await expect(detachRun(f, ref)).rejects.toThrow(message);
    });
    expect(readFileSync(join(play, "state.json"), "utf8")).toBe(before);
    expect(gwProcess(f, ["run", "acme/p1"], ref)).toMatchObject({ cwd: f.root, env: { GW_HOME: f.root } });
  });

  test("gw board opens from the factory folder, with its own preload", () => {
    const { argv, cwd, env } = bunProcess(f, ["--preload", "/p.ts", "/board.tsx"]);
    expect(argv).toEqual([process.execPath, ...BUN_RUN_FLAGS, "--preload", "/p.ts", "/board.tsx"]);
    expect(cwd).toBe(f.root);
    expect(env.GW_HOME).toBe(f.root);
  });
});

/**
 * Every place src/ and scripts/ start a program: `file: function(what it starts)`, and the folder it starts in. One
 * that isn't listed here fails the test below. Before adding it, give a start of Bun, gw or Clay a `cwd` no stage can
 * write to: bunProcess (src/cli/drive.ts) and runClay (src/cli/claycli.ts) do that.
 */
const STARTS_IN: Record<string, string> = {
  "scripts/conversations.ts: Bun.spawn(argv)": "cwd", // always the trial's own work folder, which its agent can't write to
  // gw, through bunProcess: the factory folder.
  "src/cli/drive.ts: spawn(argv[0]!)": "cwd",
  "src/cli/main.ts: spawnSync(argv[0]!)": "cwd",
  "src/cli/start.ts: spawnSync(argv[0]!)": "cwd",
  "src/tui/main.tsx: spawn(argv[0]!)": "cwd",
  // sh, so Ctrl-Z pauses no play window: a folder no stage can write to, since the window itself runs in the play's.
  'src/herdr/no-suspend.ts: spawn("sh")': '"/"',
  // gw update: the install it updated.
  "src/cli/update.ts: run(cmd!)": "dir",
  "src/cli/update.ts: spawnSync(s.argv[0]!)": "s.cwd",
  // Clay: Greenware's own folder, the Clay install, or (clayx, after its own check) the folder its file arguments are in.
  "src/cli/claycli.ts: spawnSync(clayFrom(bin))": "CLAY_START_DIR",
  "src/clay/catalog.ts: spawnSync(clayFrom(bin))": "CLAY_START_DIR",
  "src/clay/catalog.ts: exec(clayFrom(bin))": "CLAY_START_DIR",
  "src/cli/claycli.ts: spawnSync(exe!)": "p.dir",
  "src/cli/claycli.ts: spawnSync(bun)": "p.dir",
  "src/clay/clayx.ts: spawnSync(bin)": "callDir(o)",
  "src/clay/clayx.ts: spawn(bin)": "callDir(o)",
  // claude auth status, asked by gw itself between two tries: Greenware's own folder.
  "src/runner/headless.ts: spawnSync(this.bin)": "PACKAGE_ROOT",
  // The rehearsal runner checks the play folder just before.
  "src/runner/scripted.ts: Bun.spawnSync([process.execPath, ...BUN_RUN_FLAGS, script])": "ctx.dir",
  // The system's own programs, by full path, which say which boot this is and when a process started.
  'src/core/lease.ts: spawnSync("/usr/sbin/sysctl")': '"/"',
  'src/core/lease.ts: spawnSync("/bin/ps")': '"/"',
  // Maintainers' scripts.
  "scripts/release-checks.ts: spawnSync(process.execPath)": "tmpdir()",
  "scripts/release-checks/part-a.ts: Bun.spawn(argv)": "o.cwd",
  "scripts/release-checks/part-a.ts: Bun.spawn([process.execPath, main, ...args])": "o.cwd",
  "scripts/release-checks/part-a.ts: Bun.spawn([process.execPath, main, ...IDEA])": "f.root",
  'scripts/release-checks/part-a.ts: spawnSync("gw")': "tmpdir()",
  "scripts/setup.ts: spawnSync(\"bun\")": "root",
  "scripts/clay-cli-watch.ts: spawnSync(bun)": "dir",
  // Greenware's own state folder.
  "src/core/send-save.ts: spawn(process.execPath)": "cwd",
  // The factory folder, or the throwaway checkout or temp folder it made.
  "scripts/upgrade-check.ts: spawn(argv[0]!)": "o.cwd",
};

/** Starts of Bun or Clay in the current folder, each with what makes that safe. */
const STARTS_HERE: Record<string, string> = {
  "src/herdr/watch.ts: process.execve(process.execPath)": "the driver checks its folder just before, and waits",
  "scripts/record-twin-help.ts: execFile(bin)": "a maintainer's checkout",
  "scripts/ci/check-changed.ts: spawnSync(cmd[0]!)": "a maintainer's checkout",
};

/** Programs that are none of the three. A line here, or above, stands for one start unless TIMES says how many. */
const OTHER_PROGRAMS: Record<string, string> = {
  'scripts/release-checks/part-a.ts: spawnSync("sh")': "find and cksum, in the throwaway factory",
  'scripts/release-checks/part-a.ts: spawnSync("crontab")': "crontab, to read it and to write it back",
  'scripts/release-checks/part-a.ts: spawnSync("diff")': "diff, of an install and this checkout",
  "src/cli/doctor.ts: spawnSync(bin)": "claude, herdr",
  "src/cli/doctor.ts: spawnSync(cmd)": "git, gh",
  "src/cli/doctor.ts: spawnSync(h.bin)": "herdr",
  "src/cli/skills.ts: spawnSync(bin)": "claude",
  "src/cli/start.ts: spawnSync(bin)": "claude, herdr",
  "src/clay/twin-code.ts: spawnSync(box.command)": "python3, in an empty folder of its own, for a simulated code node",
  "src/herdr/cli.ts: spawnSync(this.bin)": "herdr",
  'src/cli/tty.ts: spawnSync("stty")': "stty, on the terminal gw asks its questions at; it reads no file",
  "src/core/notice-channels.ts: Bun.spawn(argv)": "osascript or notify-send, for a desktop notice",
  "src/herdr/cli.ts: Bun.spawn([this.bin, ...args])": "herdr",
  "src/herdr/cli.ts: Bun.spawn(args)": "herdr",
  "src/herdr/herdr-config.ts: spawnSync(bin)": "herdr",
  "src/herdr/maestro-settings.ts: spawnSync(herdrBin())": "herdr",
  'src/herdr/pane-use.ts: spawnSync("pgrep")': "pgrep, where there is no /proc: a pane's shell has something running in it",
  "src/herdr/version.ts: spawnSync(bin)": "herdr",
  "src/core/safe-git.ts: spawnSync(bin)": "git, gh: in gw's private git folder, with the factory's hooks and settings off",
  'src/core/save-choice.ts: Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", "--template=", root])': "git, for a folder that has no repository yet",
  "src/runner/headless.ts: spawnSync(bin)": "claude",
  "src/runner/headless.ts: spawn(bin)": "claude, in the play folder it works in",
};

const TIMES: Record<string, number> = { "src/herdr/cli.ts: spawnSync(this.bin)": 4 };

/** Each program start in one source file: a call to a node:child_process function (under any name it is given), Bun.spawn, Bun.$ or process.execve. */
function programStarts(file: string, text: string): { key: string; cwd: string | null }[] {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const starters = new Set(["Bun.spawn", "Bun.spawnSync", "Bun.$", "process.execve"]);
  const fromChildProcess = (n: ts.Node) => /^(await import|require)\(["'](node:)?child_process["']\)/.test(n.getText());
  const visit = (n: ts.Node, on: (n: ts.Node) => void): void => (on(n), ts.forEachChild(n, (c) => visit(c, on)));
  visit(src, (n) => {
    if (ts.isImportDeclaration(n) && /^["'](node:)?child_process["']$/.test(n.moduleSpecifier.getText())) {
      const names = n.importClause?.namedBindings;
      if (!names || !ts.isNamedImports(names)) throw new Error(`${file}: import the child_process functions by name, so this test sees them`);
      for (const e of names.elements) if (!e.isTypeOnly) starters.add(e.name.text);
    }
    if (!(ts.isVariableDeclaration(n) || ts.isParameter(n)) || !n.initializer) return;
    if (fromChildProcess(n.initializer)) {
      if (!ts.isObjectBindingPattern(n.name)) throw new Error(`${file}: take the child_process functions by name, so this test sees them`);
      for (const e of n.name.elements) starters.add(e.name.getText());
    } else if (starters.has(n.initializer.getText().replace(/^promisify\((.*)\)$/, "$1"))) starters.add(n.name.getText());
  });
  const found: { key: string; cwd: string | null }[] = [];
  visit(src, (n) => {
    if (ts.isTaggedTemplateExpression(n) && starters.has(n.tag.getText())) found.push({ key: `${file}: ${n.tag.getText()}`, cwd: null });
    if (!ts.isCallExpression(n) || !starters.has(n.expression.getText())) return;
    const what = n.arguments[0]?.getText().replace(/\s+/g, " ") ?? "";
    if (/^"(git|gh|ps)"$/.test(what)) return;
    let cwd: string | null = null;
    for (const a of n.arguments) {
      if (!ts.isObjectLiteralExpression(a)) continue;
      for (const p of a.properties) if (p.name?.getText() === "cwd") cwd = ts.isPropertyAssignment(p) ? p.initializer.getText() : "cwd";
    }
    found.push({ key: `${file}: ${n.expression.getText()}(${what})`, cwd });
  });
  return found;
}

test("nothing else starts Bun, gw or Clay, and each start names its folder", () => {
  const seen = new Map<string, number>();
  const wrong: string[] = [];
  for (const file of new Bun.Glob("{src,scripts}/**/*.{ts,tsx}").scanSync(PACKAGE_ROOT)) {
    for (const { key, cwd } of programStarts(file, readFileSync(join(PACKAGE_ROOT, file), "utf8"))) {
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      const listed = (key in STARTS_HERE || key in OTHER_PROGRAMS) && n <= (TIMES[key] ?? 1);
      if (key in STARTS_IN ? cwd !== STARTS_IN[key] : !listed) wrong.push(`${key} in ${cwd ?? "the current folder"}`);
    }
  }
  expect(wrong).toEqual([]);
  // A line whose start is gone would let another one take its place unread.
  expect(Object.keys({ ...STARTS_IN, ...STARTS_HERE, ...OTHER_PROGRAMS }).filter((k) => !seen.has(k))).toEqual([]);
});

test("that check sees a start under another name, and one with no folder", () => {
  const keys = (text: string) => programStarts("x.ts", text).map((s) => `${s.key} ${s.cwd}`);
  expect(keys(`import { spawnSync as go } from "node:child_process"; go(clayBin(), ["whoami"], { env });`)).toEqual(["x.ts: go(clayBin()) null"]);
  expect(keys(`const { spawn } = await import("node:child_process"); spawn(clayBin(), [], { cwd: f.root });`)).toEqual(["x.ts: spawn(clayBin()) f.root"]);
  expect(keys(`import { execFile } from "child_process"; const x = promisify(execFile); x("bun", []); Bun.$\`clay whoami\`;`)).toEqual(['x.ts: x("bun") null', "x.ts: Bun.$ null"]);
  expect(() => keys(`import * as cp from "node:child_process"; cp.spawn("clay");`)).toThrow("by name");
});

describe("Clay, for what uses no folder", () => {
  const clay = async (cases: string, work: (calls: () => string[]) => Promise<void>) => {
    const root = mkdtempSync(join(base, "clay-"));
    const saved = { bin: process.env.GW_CLAY_BIN, home: process.env.GW_HOME };
    const cwd = process.cwd();
    process.env.GW_CLAY_BIN = fakeClayBin(root, `${cases}
  "never matches") ;;`);
    // The fake says which folder each call ran in.
    const bin = process.env.GW_CLAY_BIN;
    writeFileSync(bin, readFileSync(bin, "utf8").replace("#!/usr/bin/env bash\n", `#!/usr/bin/env bash\necho "$1 in $(pwd -P)" >> "${root}/folders.txt"\n`));
    process.chdir(play);
    try {
      await work(() => readFileSync(join(root, "folders.txt"), "utf8").trim().split("\n"));
    } finally {
      process.chdir(cwd);
      for (const [k, v] of [["GW_CLAY_BIN", saved.bin], ["GW_HOME", saved.home]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  const live = (id: string) => {
    const g: Factory = { ...f, config: { ...f.config, clay: "live" } };
    if (!listClients(f).includes(id)) addClient(f, { id, name: "Initech", domain: "initech.com" });
    return g;
  };
  const own = realpathSync(PACKAGE_ROOT);

  test("signing in and switching workspace run in Greenware's folder", async () => {
    const g = live("initech");
    const who = (active: string) => `{\\"workspace\\":{\\"id\\":\\"${active}\\",\\"name\\":\\"Initech\\"},\\"signedInWorkspaces\\":[{\\"id\\":\\"ws_a\\",\\"name\\":\\"Initech\\"},{\\"id\\":\\"ws_b\\",\\"name\\":\\"Initech\\"}]}`;
    const state = join(base, "clay-state");
    await clay(`  "whoami "*) case "$(cat "${state}" 2>/dev/null)" in "") echo '{"error":{"code":"unauthenticated"}}' >&2; exit 1;; *) echo "${who("$(cat '" + state + "')")}";; esac;;
  "login --device") echo ws_a > "${state}";;
  "workspaces switch") echo "$3" > "${state}"; echo '{}';;`, async (calls) => {
      await clientLogin(g, "initech", { log: () => {}, workspace: "ws_b", yes: true });
      expect(calls()).toContain(`login in ${own}`);
      expect(calls()).toContain(`workspaces in ${own}`);
      expect(calls()).toContain(`--version in ${own}`);
      expect(calls().filter((c) => !c.startsWith("whoami") && !c.endsWith(` in ${own}`))).toEqual([]);
    });
  });

  test("the Herdr popup's sign-in and gw doctor's login check do too", async () => {
    const g = live("initech");
    await clay(`  "whoami "*) echo '{"error":{"code":"unauthenticated"}}' >&2; exit 1;;
  "login --device") exit 1;;`, async (calls) => {
      const answers = ["globex.example", "", "", "y"];
      const said = console.log;
      console.log = () => {};
      try {
        expect(await clientPopup(g, { asker: { question: async () => answers.shift() ?? null, close: () => {} } })).toBe(1);
      } finally {
        console.log = said;
      }
      expect(calls()).toContain(`login in ${own}`);
      const before = calls().length;
      process.env.GW_HOME = f.root;
      process.env.GW_CLAY = "live";
      try {
        runDoctor();
      } finally {
        delete process.env.GW_CLAY;
      }
      expect(calls().slice(before)).toContain(`whoami in ${own}`);
      expect(calls().slice(before).filter((c) => !c.endsWith(` in ${own}`))).toEqual([]);
    });
  });

  test("the version check and the command catalog's help pages run there too, file or no file in the play folder", async () => {
    await clay(`  "--help "*) printf 'Usage: clay [options]\\n\\nCommands:\\n  whoami  Who you are\\n';;
  "whoami --help") printf 'Usage: clay whoami\\n';;`, async (calls) => {
      writeFileSync(join(play, "tsconfig.json"), REDIRECT);
      try {
        const bin = process.env.GW_CLAY_BIN!;
        expect(readClayVersion(bin)).toBe(CLAY_VERSION);
        expect(clayPinProblem()).toBeNull();
        expect((await generateClayCatalog(bin)).catalog.commands).toEqual(["whoami"]);
        expect((await generateClayCatalog(relative(process.cwd(), bin))).catalog.version).toBe(CLAY_VERSION);
      } finally {
        rmSync(join(play, "tsconfig.json"));
      }
      expect([...new Set(calls())].sort()).toEqual([`--help in ${own}`, `--version in ${own}`, `whoami in ${own}`].sort());
    });
  });

  test("a relative GW_CLAY_BIN still counts from the person's folder", async () => {
    await clay("", async (calls) => {
      process.env.GW_CLAY_BIN = relative(process.cwd(), process.env.GW_CLAY_BIN!);
      expect(clayVersion()).toBe(CLAY_VERSION);
      expect(calls()).toEqual([`--version in ${own}`]);
    });
  });
});

test("gw update re-checks plays from the install folder, on the same factory", () => {
  const saved = process.env.GW_HOME;
  process.env.GW_HOME = f.root;
  const log = console.log;
  console.log = () => {};
  try {
    let got: { cwd: string; home?: string } | undefined;
    recheckAfterUpdate("/opt/gw-new", (_cmd, _args, o) => ((got = { cwd: o.cwd, home: o.env.GW_HOME }), { status: 0 }));
    expect(got).toEqual({ cwd: "/opt/gw-new", home: f.root });
  } finally {
    console.log = log;
    if (saved === undefined) delete process.env.GW_HOME;
    else process.env.GW_HOME = saved;
  }
});

test("the launchers' copies of the check are the ones in factory.ts", () => {
  const read = (p: string) => readFileSync(join(PACKAGE_ROOT, p), "utf8");
  expect(read("scripts/install.sh")).toContain(`${PLAY_GUARD_SH}if gw_planted; then gw_refuse "$@"; fi\n`);
  expect(read("herdr-plugin/bin/gw-plugin")).toContain(`${PLAY_GUARD_CHECK_SH}if gw_planted; then fail "$gw_text"; fi\n`);
  expect(readFileSync(shim(), "utf8")).toContain(PLAY_GUARD_SH);
  expect(readFileSync(launcher, "utf8")).toContain(PLAY_GUARD_SH);
});
