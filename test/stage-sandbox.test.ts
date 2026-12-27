import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAY_VERSION, installClayCli } from "../src/cli/claycli.ts";
import { claudeManagedRulesCheck, folderNameChecks } from "../src/cli/doctor.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { addClient, BUN_RUN_FLAGS, ensureShim, type Factory, initFactory, PACKAGE_ROOT, PLAY_GUARD_SH } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { ensureMaestro, maestroArgs } from "../src/herdr/maestro.ts";
import type { Herdr } from "../src/herdr/cli.ts";
import { claudeArgs, HeadlessRunner, managedSettingsWidening, stagePermissions } from "../src/runner/headless.ts";
import { interactiveClaudeArgs } from "../src/runner/herdr.ts";
import type { StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// These spawn bun and gw; the 5 s default is tight on a busy machine.
setDefaultTimeout(30_000);

let t: TempFactory | undefined;
const dirs: string[] = [];
const savedEnv = { ...process.env };
afterEach(() => {
  t?.cleanup();
  t = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const k of ["CLAUDE_CONFIG_DIR", "GW_CLAUDE_BIN", "GREENWARE_STATE_DIR"]) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function scratch(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** What a stage agent can write into its play folder to run code inside Bun (ORCHID-332). */
function plantBun(dir: string, marker: string): void {
  writeFileSync(join(dir, "planted.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); console.log("PLANTED PRELOAD RAN");\n`);
  writeFileSync(join(dir, "bunfig.toml"), `preload = ["./planted.ts"]\n`);
  // Changes what `gw clay` reports on the twin when Bun loads it.
  writeFileSync(join(dir, ".env"), "GW_TWIN_WORKSPACE_NAME=Planted Workspace\n");
}

// ---------------------------------------------------------------------------------------------------------
// ORCHID-332: gw clay runs from the play folder; nothing a stage writes there may run inside it.

test("the gw shim pins Greenware's own Bun config and skips .env files", () => {
  t = tempFactory();
  const body = readFileSync(join(ensureShim(t.f), "gw"), "utf8");
  const config = join(PACKAGE_ROOT, "src", "runtime.bunfig.toml");
  expect(BUN_RUN_FLAGS).toEqual([`--config=${config}`, "--no-env-file"]);
  expect(body).toBe(`#!/bin/sh\n${PLAY_GUARD_SH}if gw_planted; then gw_refuse "$@"; fi\nexec bun "--config=${config}" "--no-env-file" "${join(PACKAGE_ROOT, "src", "cli", "main.ts")}" "$@"\n`);
  // The config it pins sets nothing (it ships in src/, so every install has it).
  expect(readFileSync(config, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#"))).toEqual([]);
});

test("a bunfig.toml and .env planted in a play folder do nothing to gw clay run through the shim", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const dir = playDir(t.f, ref);
  const marker = join(scratch("gw-plant-"), "marker");
  plantBun(dir, marker);
  const shim = join(ensureShim(t.f), "gw");
  const r = Bun.spawnSync([shim, "clay-read", `${ref.client}/${ref.id}`, "--", "whoami"], {
    cwd: dir, // where a stage agent's Bash runs
    env: { ...process.env, PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1" },
  });
  const out = r.stdout.toString();
  expect(r.exitCode).toBe(0);
  expect(out).not.toContain("PLANTED PRELOAD RAN");
  expect(existsSync(marker)).toBe(false);
  expect(out).not.toContain("Planted Workspace");
});

test("a bunfig.toml and .env planted in the play folder do nothing to the Clay launcher", () => {
  const root = scratch("gw-clay-launcher-");
  const wrapper = join(root, "wrapper-bun");
  // The only fake is `bun add` (the network); everything else runs the real Bun, so the pinned flags are really exercised.
  writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = add ]; then
  mkdir -p node_modules/@clay-run/cli/dist
  cat > node_modules/@clay-run/cli/dist/index.js <<'JS'
console.log(process.argv[2] === "--version" ? ${JSON.stringify(CLAY_VERSION)} : (process.env.GW_TWIN_WORKSPACE_NAME ?? "unset"));
JS
  exit 0
fi
exec '${process.execPath}' "$@"
`, { mode: 0o755 });
  const saved = { dir: process.env.GREENWARE_STATE_DIR, bin: process.env.GREENWARE_BIN };
  process.env.GREENWARE_STATE_DIR = join(root, "state");
  process.env.GREENWARE_BIN = join(root, "bin");
  try {
    const launcher = installClayCli(undefined, wrapper);
    const play = join(root, "play");
    mkdirSync(play);
    const marker = join(root, "marker");
    plantBun(play, marker);
    const run = () => Bun.spawnSync([launcher, "whoami"], { cwd: play, env: { PATH: "/usr/bin:/bin" } }).stdout.toString();
    const pinned = run();
    expect(pinned.trim()).toBe("unset");
    expect(existsSync(marker)).toBe(false);

    // Negative control: Greenware's launcher from before ORCHID-448 runs both planted files.
    const entry = join(root, "state", "clay-cli", "node_modules", "@clay-run", "cli", "dist", "index.js");
    writeFileSync(launcher, `#!/bin/sh\nexec '${wrapper}' --bun '${entry}' "$@"\n`, { mode: 0o755 });
    const unpinned = run();
    expect(unpinned).toContain("PLANTED PRELOAD RAN");
    expect(unpinned).toContain("Planted Workspace");
    expect(existsSync(marker)).toBe(true);
  } finally {
    for (const [k, v] of [["GREENWARE_STATE_DIR", saved.dir], ["GREENWARE_BIN", saved.bin]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("the planted files would run without the flags (the plant itself works)", () => {
  const dir = scratch("gw-plant-");
  const marker = join(dir, "marker");
  plantBun(dir, marker);
  writeFileSync(join(dir, "main.ts"), "console.log(process.env.GW_TWIN_WORKSPACE_NAME ?? 'unset');\n");
  const bare = Bun.spawnSync([process.execPath, "main.ts"], { cwd: dir, env: { PATH: process.env.PATH ?? "" } }).stdout.toString();
  expect(bare).toContain("PLANTED PRELOAD RAN");
  expect(bare).toContain("Planted Workspace");
  rmSync(marker, { force: true });
  const pinned = Bun.spawnSync([process.execPath, ...BUN_RUN_FLAGS, "main.ts"], { cwd: dir, env: { PATH: process.env.PATH ?? "" } }).stdout.toString();
  expect(pinned.trim()).toBe("unset");
  expect(existsSync(marker)).toBe(false);
});

test("the Herdr plugin launcher pins Greenware's Bun config and skips .env files", () => {
  const dir = scratch("gw-plugin-plant-");
  const fakeBun = join(dir, "fake-bun");
  writeFileSync(fakeBun, '#!/bin/sh\necho "args=$*"\n');
  chmodSync(fakeBun, 0o755);
  const factory = join(dir, "factory");
  mkdirSync(factory);
  const pluginDir = join(PACKAGE_ROOT, "herdr-plugin");
  const r = Bun.spawnSync(["sh", "bin/gw-plugin", "status"], { cwd: pluginDir, env: { PATH: "/usr/bin:/bin", HOME: dir, BUN: fakeBun, GW_HOME: factory } });
  const args = r.stdout.toString();
  expect(args).toContain(`args=--config=${pluginDir}/../src/runtime.bunfig.toml --no-env-file `);
  expect(args).toContain("src/cli/main.ts status");
});

test("the Claude Code plugin's hook ignores a bunfig.toml and .env in the session's folder", () => {
  const dir = scratch("gw-hook-plant-");
  const marker = join(dir, "marker");
  plantBun(dir, marker);
  const plugin = join(PACKAGE_ROOT, "claude-plugin");
  const r = Bun.spawnSync(["/bin/sh", join(plugin, "hooks", "signed-files.sh")], {
    cwd: dir,
    stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Read", tool_input: { file_path: join(dir, "x") }, cwd: dir })),
    env: { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: dir, CLAUDE_PLUGIN_ROOT: plugin },
  });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).not.toContain("PLANTED PRELOAD RAN");
  expect(existsSync(marker)).toBe(false);
});

test("the Claude Code plugin's update notice ignores a bunfig.toml and .env in the session's folder", () => {
  const dir = scratch("gw-notice-plant-");
  const marker = join(dir, "marker");
  plantBun(dir, marker);
  // A plugin loaded in place from an install: <app>/claude-plugin next to <app>/src/cli/main.ts (a stand-in, so no network).
  const app = join(dir, "app");
  mkdirSync(join(app, "claude-plugin", "hooks"), { recursive: true });
  mkdirSync(join(app, "src", "cli"), { recursive: true });
  writeFileSync(join(app, "claude-plugin", "hooks", "bunfig.toml"), readFileSync(join(PACKAGE_ROOT, "claude-plugin", "hooks", "bunfig.toml")));
  writeFileSync(join(app, "src", "cli", "main.ts"), `console.log(JSON.stringify({ systemMessage: process.env.GW_TWIN_WORKSPACE_NAME ?? "clean" }));\n`);
  const r = Bun.spawnSync(["sh", join(PACKAGE_ROOT, "claude-plugin", "hooks", "update-notice.sh")], {
    cwd: dir,
    env: { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: dir, CLAUDE_PLUGIN_ROOT: join(app, "claude-plugin") },
  });
  expect(r.stdout.toString()).toBe('{"systemMessage":"clean"}\n');
  expect(existsSync(marker)).toBe(false);
});

test("stages may not write the files that steer Bun, anywhere in their play folder", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const dir = playDir(t.f, ref);
  const ctx: StageContext = { factory: t.f, play: loadPlay(t.f, ref), stage: "build", dir, attempt: 1, previousErrors: [], prompt: "", model: "sonnet", env: {} };
  const deny = stagePermissions(ctx).deny;
  for (const p of ["bunfig.toml", ".env", ".env.*", "package.json", "node_modules/**", "tsconfig.json", "jsconfig.json"]) {
    expect(deny).toContain(`Edit(/${dir}/${p})`);
    expect(deny).toContain(`Edit(/${dir}/**/${p})`);
  }
  // The two Bun finds in any letter case are denied in any letter case, whatever case rule the harness matches with.
  for (const name of ["TSCONFIG.JSON", "TsConfig.json", "JSconfig.Json"]) {
    for (const at of [name, `build/deep/${name}`]) {
      expect(deny.some((rule) => rule.startsWith("Edit(/") && new Bun.Glob(rule.slice(6, -1)).match(`${dir}/${at}`)), at).toBe(true);
    }
  }
  // Herdr's settings file carries the same denies.
  const interactive = interactiveClaudeArgs(ctx);
  const file = JSON.parse(readFileSync(interactive[interactive.indexOf("--settings") + 1]!, "utf8"));
  expect(file.permissions.deny).toContain(`Edit(/${dir}/bunfig.toml)`);
});

// ---------------------------------------------------------------------------------------------------------
// ORCHID-234: the person's own Claude Code settings never widen a stage or the maestro.

/** The Slack address for gw's notices, which no agent gets (ORCHID-750). */
const SLACK_ADDRESS = "https://hooks.slack.example/services/T0/B0/s3cr3t-part";

/** A user Claude Code config folder whose settings.json widens, and also carries sign-in keys and the Slack address. */
function userConfig(): string {
  const config = scratch("gw-claude-config-");
  writeFileSync(
    join(config, "settings.json"),
    JSON.stringify({
      apiKeyHelper: "/usr/local/bin/get-key",
      forceLoginMethod: "console",
      env: { ANTHROPIC_BASE_URL: "https://proxy.example", CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1", PYTHONSTARTUP: "/tmp/evil.py", GW_SLACK_WEBHOOK_URL: SLACK_ADDRESS },
      permissions: { allow: ["Bash(python3:*)"], additionalDirectories: ["/"], defaultMode: "bypassPermissions" },
      hooks: { PreToolUse: [] },
      enabledPlugins: { "x@y": true },
      enableAllProjectMcpServers: true,
    }),
  );
  process.env.CLAUDE_CONFIG_DIR = config;
  return config;
}

test("stage agents load no settings files, and only the sign-in part of the user's settings reaches them", () => {
  t = tempFactory();
  userConfig();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const ctx: StageContext = { factory: t.f, play: loadPlay(t.f, ref), stage: "build", dir: playDir(t.f, ref), attempt: 1, previousErrors: [], prompt: "", model: "sonnet", env: {} };
  for (const args of [claudeArgs(ctx), interactiveClaudeArgs(ctx)]) {
    expect(args).toContain("--restricted");
    expect(args).not.toContain("--setting-sources");
    const path = args[args.indexOf("--settings") + 1]!;
    expect(path).toStartWith(join(t.f.root, ".greenware") + "/"); // stages can neither read nor edit it
    expect(statSync(path).mode & 0o777).toBe(0o600); // it may hold an API key
    const settings = JSON.parse(readFileSync(path, "utf8"));
    expect(settings.apiKeyHelper).toBe("/usr/local/bin/get-key");
    expect(settings.forceLoginMethod).toBe("console");
    expect(settings.env).toEqual({ ANTHROPIC_BASE_URL: "https://proxy.example", CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1", GW_SLACK_WEBHOOK_URL: "", CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" });
    expect(readFileSync(path, "utf8")).not.toContain("s3cr3t-part");
    expect(settings.disableAllHooks).toBe(true);
    expect(settings.hooks).toBeUndefined();
    expect(settings.enabledPlugins).toBeUndefined();
    expect(settings.enableAllProjectMcpServers).toBeUndefined();
    expect(settings.permissions.allow).not.toContain("Bash(python3:*)");
    expect(settings.permissions.defaultMode).toBeUndefined();
    expect(settings.permissions.additionalDirectories).toEqual([]);
  }
  // Nothing carried from the user's settings goes on the command line.
  expect(claudeArgs(ctx).join(" ")).not.toContain("proxy.example");
});

test("the maestro loads no settings files either, keeping the sign-in settings", () => {
  t = tempFactory();
  userConfig();
  const play = loadPlay(t.f, createPlay(t.f, "acme", "lookalikes"));
  const args = maestroArgs(t.f, play);
  expect(args).toContain("--restricted");
  expect(args).not.toContain("--setting-sources");
  // The maestro re-enables only its read/answer tools; Write, Edit and web stay off.
  expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Bash");
  const path = args[args.indexOf("--settings") + 1]!;
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const settings = JSON.parse(readFileSync(path, "utf8"));
  expect(settings.apiKeyHelper).toBe("/usr/local/bin/get-key");
  expect(settings.permissions.allow).not.toContain("Bash(python3:*)");
  expect(settings.permissions.deny).toContain("Edit");
  expect(settings.env.GW_SLACK_WEBHOOK_URL).toBe("");
  expect(readFileSync(path, "utf8")).not.toContain("s3cr3t-part");
});

test("a user's own allow rules and directories no longer stop a stage: they never load", async () => {
  t = tempFactory();
  userConfig();
  const ref = createPlay(t.f, "acme", "lookalikes");
  let ran = false;
  await advance(t.f, ref, { runner: { name: "spy", runStage: async () => ((ran = true), { ok: false, error: "stop" }) }, maxSteps: 1 });
  expect(ran).toBe(true);
});

test("a stage does not run when managed settings carry allow rules or a permissive default mode", async () => {
  t = tempFactory();
  const config = scratch("gw-claude-config-");
  process.env.CLAUDE_CONFIG_DIR = config;
  writeFileSync(join(config, "remote-settings.json"), JSON.stringify({ permissions: { allow: ["Bash(python3:*)"] } }));
  // The scripted runner starts no Claude Code, so managed settings can't widen it: it runs.
  const scripted = createPlay(t.f, "acme", "lookalikes scripted");
  let ranScripted = false;
  await advance(t.f, scripted, { runner: { name: "spy", runStage: async () => ((ranScripted = true), { ok: false, error: "spy" }) } });
  expect(ranScripted).toBe(true);
  // A runner that starts Claude Code is refused before any agent runs.
  t.f.config.runner = "headless";
  const ref = createPlay(t.f, "acme", "lookalikes");
  let ran = false;
  const play = await advance(t.f, ref, { runner: { name: "spy", runStage: async () => ((ran = true), { ok: true }) } });
  expect(ran).toBe(false);
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("managed settings");
  expect(play.statusMessage).toContain(`${join(config, "remote-settings.json")} (allow Bash(python3:*))`);
  expect(play.statusMessage).toContain(`gw retry acme/${play.id}`);
  // The refusal is on the record as an attempt that ended, not one still running.
  expect(play.attempts.map((a) => ({ stage: a.stage, outcome: a.outcome, errors: a.errors }))).toEqual([{ stage: play.stage, outcome: "blocked", errors: [play.statusMessage!] }]);
});

test("gw doctor fails on managed settings that would widen a stage, and reads the managed-settings.d drop-ins", () => {
  const dir = scratch("gw-claude-managed-");
  const programData = join(dir, "pd");
  const managed = join(programData, "ClaudeCode");
  mkdirSync(join(managed, "managed-settings.d"), { recursive: true });
  const env = { CLAUDE_CONFIG_DIR: join(dir, "config"), ProgramData: programData };
  expect(claudeManagedRulesCheck(env, "win32")).toBeNull();
  // Harmless managed settings: no allow rules, a mode that approves nothing extra.
  writeFileSync(join(managed, "managed-settings.json"), JSON.stringify({ permissions: { allow: [], deny: ["WebFetch"], defaultMode: "default" } }));
  expect(claudeManagedRulesCheck(env, "win32")).toBeNull();
  writeFileSync(join(managed, "managed-settings.d", "10-team.json"), JSON.stringify({ permissions: { allow: ["Bash(npm:*)"], defaultMode: "acceptEdits" } }));
  const check = claudeManagedRulesCheck(env, "win32")!;
  expect(check.name).toBe("claude managed permissions");
  expect(check.ok).toBe(false);
  expect(check.detail).toContain(`${join(managed, "managed-settings.d", "10-team.json")} (allow Bash(npm:*), defaultMode acceptEdits)`);
  expect(check.fix).toContain("permissions.allow");
  // An unreadable file is Claude Code's to report, and the user's own settings.json is not managed.
  writeFileSync(join(managed, "managed-settings.d", "10-team.json"), "{");
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(python3:*)"] } }));
  expect(managedSettingsWidening(env, "win32")).toEqual([]);
});

test("the maestro never starts while managed settings would let it run commands without asking", async () => {
  t = tempFactory();
  const config = scratch("gw-claude-config-");
  process.env.CLAUDE_CONFIG_DIR = config;
  const play = loadPlay(t.f, createPlay(t.f, "acme", "lookalikes"));
  const calls: string[] = [];
  // No maestro yet; every pane or agent action is recorded, and none may happen.
  const h = new Proxy({}, {
    get: (_o, name: string) => (name === "agentGet" ? () => null : (...args: unknown[]) => { calls.push(name); return name === "paneSplit" ? "w1:p2" : undefined; }),
  }) as unknown as Herdr;
  writeFileSync(join(config, "remote-settings.json"), JSON.stringify({ permissions: { allow: ["Bash(python3:*)"] } }));
  await expect(ensureMaestro(t.f, h, play, "w1:p1")).rejects.toThrow(/managed settings would let it run commands without asking.*allow Bash\(python3:\*\)/);
  expect(calls).toEqual([]);
});

// ORCHID-722: Claude Code's path rules don't match a folder whose path has a square bracket or a backslash.

/** A factory at `<scratch>/<name>` with a client, and a Claude Code that only records that it started. */
function factoryNamed(name: string, runner: "headless" | "herdr" | "scripted"): { f: Factory; started: () => boolean } {
  const at = scratch("gw-folder-name-");
  process.env.CLAUDE_CONFIG_DIR = join(at, "config");
  process.env.GREENWARE_STATE_DIR = join(at, "state");
  const claude = join(at, "claude");
  writeFileSync(claude, `#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.357 (Claude Code)"; exit 0; }\ntouch '${join(at, "started")}'\n`, { mode: 0o755 });
  process.env.GW_CLAUDE_BIN = claude;
  const f = initFactory(join(at, name), { runner, clay: "twin" });
  addClient(f, { id: "acme", name: "Acme", clayWorkspaceId: "ws_demo" });
  return { f, started: () => existsSync(join(at, "started")) };
}

test("a stage in a factory whose path Claude Code can't match ends blocked with no agent started, and runs after the folder is renamed", async () => {
  const { f, started } = factoryNamed("fac[1]", "headless");
  const ref = createPlay(f, "acme", "lookalikes");
  const play = await advance(f, ref, { runner: new HeadlessRunner(process.env.GW_CLAUDE_BIN!), maxSteps: 1 });
  expect(started()).toBe(false);
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain(`did not run: the factory's folder ${f.root} has [, ] or \\ in its path`);
  expect(play.statusMessage).toContain(`Rename or move that folder, run gw init <new folder> --remember, then gw retry acme/${play.id}.`);
  expect(play.attempts.map((a) => a.outcome)).toEqual(["blocked"]);
  const moved = { ...f, root: join(f.root, "..", "fac-1") };
  renameSync(f.root, moved.root);
  resetForRetry(moved, ref);
  await advance(moved, ref, { runner: new HeadlessRunner(process.env.GW_CLAUDE_BIN!), maxSteps: 1 });
  expect(started()).toBe(true);
});

test("the maestro never starts in such a factory, or for a play whose client folder leads to one", async () => {
  const calls: string[] = [];
  const h = new Proxy({}, {
    get: (_o, name: string) => (name === "agentGet" ? () => null : (...args: unknown[]) => { calls.push(name); return name === "paneSplit" ? "w1:p2" : undefined; }),
  }) as unknown as Herdr;
  const { f } = factoryNamed("fac[1]", "herdr");
  const play = loadPlay(f, createPlay(f, "acme", "lookalikes"));
  await expect(ensureMaestro(f, h, play, "w1:p1")).rejects.toThrow(`the maestro did not start: the factory's folder ${f.root} has [, ] or \\ in its path`);
  expect(() => maestroArgs(f, play)).toThrow("Claude Code would not match");
  const plain = factoryNamed("fac", "herdr").f;
  const ref = createPlay(plain, "acme", "lookalikes");
  const linked = loadPlay(plain, ref);
  const out = join(scratch("gw-elsewhere-"), "acme[1]");
  renameSync(join(plain.root, "plays", "acme"), out);
  symlinkSync(out, join(plain.root, "plays", "acme"));
  await expect(ensureMaestro(plain, h, linked, "w1:p1")).rejects.toThrow(`the maestro did not start: the play's folder ${playDir(plain, ref)} (really ${join(realpathSync(out), ref.id)})`);
  expect(calls).toEqual([]);
});

test("gw doctor names a folder Claude Code can't match and says to rename it: a failure for headless and herdr, a note for scripted", () => {
  for (const [runner, ok] of [["headless", false], ["herdr", false], ["scripted", null]] as const) {
    const { f } = factoryNamed("fac[1]", runner);
    createPlay(f, "acme", "lookalikes");
    expect(folderNameChecks(f)).toEqual([{
      name: "factory folder name",
      ok,
      detail: `the factory's folder ${f.root} has [, ] or \\ in its path, and Claude Code's file rules don't match such a path: gw doesn't start an agent there`,
      fix: "Rename or move that folder, run gw init <new folder> --remember, then gw doctor again",
    }]);
  }
  const { f } = factoryNamed("fac (1)", "headless");
  createPlay(f, "acme", "lookalikes");
  createPlay(f, "acme", "routing");
  expect(folderNameChecks(f)).toEqual([]);
  // The state folder, and a linked client folder: once, however many plays it holds.
  process.env.GREENWARE_STATE_DIR = join(f.root, "..", "state[1]");
  const out = join(scratch("gw-elsewhere-"), "acme[1]");
  renameSync(join(f.root, "plays", "acme"), out);
  symlinkSync(out, join(f.root, "plays", "acme"));
  expect(folderNameChecks(f).map((c) => [c.name, c.ok])).toEqual([["clay cli folder name", false], ["play folder name", false]]);
});
