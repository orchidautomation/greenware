import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { detachRun, gwProcess } from "../src/cli/drive.ts";
import { recheckAfterUpdate } from "../src/cli/update.ts";
import { addClient, BUN_PATH_CONFIGS, BUN_RUN_FLAGS, ensureShim, type Factory, initFactory, PACKAGE_ROOT, PLAY_GUARD_CHECK_SH, PLAY_GUARD_SH, playConfigFile, playConfigMessage } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { until } from "./run-helpers.ts";

/**
 * ORCHID-720: Bun reads tsconfig.json and jsconfig.json from its working folder and every folder above it, whatever
 * flags it gets. gw never starts Bun in a play folder that holds one, through the stages' shim, the installed
 * launcher or the Herdr plugin's launcher.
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
  expect(run(["sh", plugin, "status"], base, { GW_HOME: f.root }).code).toBe(0);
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
  const denied = (r: { code: number; out: string }) => {
    expect(r.code).toBe(0);
    const d = (JSON.parse(r.out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;
    expect(d.permissionDecision).toBe("deny");
    expect(d.permissionDecisionReason).toMatch(/setup\.json (is written only by|looks like a file only) the Greenware engine/);
  };

  test("the signed-files guard refuses the same edits without either file", () => {
    for (const input of edits(play)) denied(hook("signed-files.sh", play, input));
  });

  for (const [name, kind] of CASES) {
    test(`${name} (${kind}): the signed-files guard still refuses, and allows what it allowed`, () => {
      planted(play, name, kind, () => {
        for (const input of edits(play)) denied(hook("signed-files.sh", play, input));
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

  test("the board, gw start and a background run all start gw through that one function", () => {
    const direct = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(PACKAGE_ROOT)].filter((p) => /\bspawn(Sync)?\(process\.execPath/.test(readFileSync(join(PACKAGE_ROOT, p), "utf8")));
    // The runner checks the play folder itself; `gw board` opens the board as soon as its launcher has checked.
    expect(direct.sort()).toEqual(["src/cli/main.ts"]);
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
