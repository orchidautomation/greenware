import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Claude Code plugin's SessionStart hook runs in every session, in whatever folder the user opened.
// It must only ever run Greenware's own gw, and only hand Claude hook JSON.
const hook = join(import.meta.dir, "..", "claude-plugin", "hooks", "update-notice.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A folder with a plugin root that has no ../src (a copied plugin), a bin/ for the fake gw, and an empty HOME. */
function sandbox(gw: string | null): { dir: string; run: () => { stdout: string; exitCode: number } } {
  const dir = mkdtempSync(join(tmpdir(), "gw-hook-"));
  dirs.push(dir);
  for (const d of ["plugin/claude-plugin", "bin", "home"]) mkdirSync(join(dir, d), { recursive: true });
  if (gw !== null) {
    writeFileSync(join(dir, "bin", "gw"), gw);
    chmodSync(join(dir, "bin", "gw"), 0o755);
  }
  const run = () => {
    const r = Bun.spawnSync(["sh", hook], {
      cwd: dir,
      env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: join(dir, "home"), CLAUDE_PLUGIN_ROOT: join(dir, "plugin", "claude-plugin") },
    });
    return { stdout: r.stdout.toString(), exitCode: r.exitCode };
  };
  return { dir, run };
}

const NOTICE = '{"systemMessage":"Greenware v9.9.9 is out","hookSpecificOutput":{"hookEventName":"SessionStart"}}';

test("another tool named gw on PATH is never run, and the hook prints nothing", () => {
  const { dir, run } = sandbox(`#!/bin/sh\n# gdub: runs ./gradlew\ntouch "${"$"}(dirname "${"$"}0")/ran"\necho "BUILD FAILED"\n`);
  const r = run();
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toBe("");
  expect(existsSync(join(dir, "bin", "ran"))).toBe(false);
});

test("Greenware's launcher on PATH runs, and its hook JSON reaches Claude", () => {
  const { run } = sandbox(`#!/bin/sh\nexport GREENWARE_BIN="/x"\necho '${NOTICE}'\n`);
  expect(run()).toEqual({ stdout: `${NOTICE}\n`, exitCode: 0 });
});

test("output from gw that isn't hook JSON never reaches the session", () => {
  const { run } = sandbox(`#!/bin/sh\nexport GREENWARE_BIN="/x"\necho "gw: something broke"\nexit 7\n`);
  expect(run()).toEqual({ stdout: "", exitCode: 0 });
});

test("no gw at all: silent, exit 0", () => {
  expect(sandbox(null).run()).toEqual({ stdout: "", exitCode: 0 });
});

test("inside a stage agent the hook doesn't run gw", () => {
  const { dir } = sandbox(`#!/bin/sh\nexport GREENWARE_BIN="/x"\ntouch "${"$"}(dirname "${"$"}0")/ran"\necho '${NOTICE}'\n`);
  const r = Bun.spawnSync(["sh", hook], {
    cwd: dir,
    env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: join(dir, "home"), CLAUDE_PLUGIN_ROOT: join(dir, "plugin", "claude-plugin"), GW_STAGE: "build" },
  });
  expect(r.stdout.toString()).toBe("");
  expect(existsSync(join(dir, "bin", "ran"))).toBe(false);
});

test("finds Greenware's gw in $HOME/.local/bin even when ~/.local/bin is not on PATH", () => {
  const { dir } = sandbox(null);
  const localBin = join(dir, "home", ".local", "bin");
  mkdirSync(localBin, { recursive: true });
  const gw = join(localBin, "gw");
  writeFileSync(gw, `#!/bin/sh\nexport GREENWARE_BIN="/x"\necho '${NOTICE}'\n`);
  chmodSync(gw, 0o755);
  const r = Bun.spawnSync(["sh", hook], {
    cwd: dir,
    env: { PATH: "/usr/bin:/bin", HOME: join(dir, "home"), CLAUDE_PLUGIN_ROOT: join(dir, "plugin", "claude-plugin") },
  });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toBe(`${NOTICE}\n`);
});
