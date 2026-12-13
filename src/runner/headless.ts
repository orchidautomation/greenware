import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CLAY_SKILLS } from "../clay/official.ts";
import { privateClayLauncher } from "../clay/bin.ts";
import { staleMaestroSettings } from "../herdr/maestro-settings.ts";
import { writeAtomic } from "../core/fsutil.ts";
import type { Factory } from "../core/factory.ts";
import { KILL_GRACE_MS, liveRuns, signalGroup } from "../core/lease.ts";
import type { Runner, StageContext, StageRunResult } from "./types.ts";
import { stderrTail } from "./stderr.ts";

/** Tools a stage agent may use. Clay is reachable only through `gw clay`, which enforces stage permissions. */
export const STAGE_ALLOWED_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "Bash(gw clay *)", "Bash(gw clay:*)"];
export const STAGE_DISALLOWED_TOOLS = ["Bash(clay *)", "Bash(curl *)", "Bash(gw action *)", "Bash(gw retire *)", "Bash(gw todo *)", "Bash(gw accept *)", "WebFetch", "WebSearch"];

/**
 * Files in a play folder only the engine writes: its signed records (state, approvals, setup, snapshot and the signed
 * size and count evidence) and its logs and the person's words. The Claude Code plugin's PreToolUse hook
 * (claude-plugin/hooks/signed-files.ts) guards the same list for a person's own sessions; a test keeps them in step.
 */
export const ENGINE_OWNED_PLAY_FILES = [
  "state.json", "approvals/**", "snapshot.json", "setup.json", "events.jsonl", "published.json", "function-contracts.json", "feedback/**", ".clay-recheck.json",
  "search-size.json", "segment-count.json", "segment-saved.json",
] as const;

/** Files that change what Bun runs when they sit in its working directory (or a folder above an import). */
export const BUN_PLANT_FILES = ["bunfig.toml", ".env", ".env.*", "package.json", "node_modules/**"] as const;

/**
 * Deny rules for one stage: besides the static list, stage agents may never read or write the factory's
 * client folders (holdouts, Clay logins, ledgers), its private .greenware folder (the signing secret, the
 * gw shim) or factory.yaml, nor overwrite the engine-owned records in their own play folder.
 * Paths use Claude Code's `//` absolute-path form. An `Edit(path)` rule covers every built-in tool that
 * changes files (Write included); Claude Code warns that a path-scoped `Write(...)` rule never matches.
 */
export function stageDisallowedTools(ctx: StageContext): string[] {
  const root = ctx.factory.root;
  const abs = (p: string) => `/${p}`; // "/abs/path" -> "//abs/path"
  const protectedPaths = [`${root}/clients/**`, `${root}/.greenware/**`, `${root}/factory.yaml`];
  // feedback/ holds the person's words (gate comments, rulings, acceptances) that later stages obey; only the engine writes it.
  // .clay-recheck.json lets the next attempt skip its agent; the engine signs it too, so a planted one is ignored.
  const engineOwned = ENGINE_OWNED_PLAY_FILES.map((x) => `${ctx.dir}/${x}`);
  return [
    ...STAGE_DISALLOWED_TOOLS,
    ...protectedPaths.flatMap((p) => [`Read(${abs(p)})`, `Edit(${abs(p)})`]),
    ...engineOwned.map((p) => `Edit(${abs(p)})`),
    // Claude Code reads its config and memory from the session's folder: an agent that wrote them would steer later stages.
    ...[".claude/**", "CLAUDE.md", "CLAUDE.local.md"].map((p) => `Edit(${abs(`${ctx.dir}/${p}`)})`),
    // Bun reads bunfig.toml (preload scripts) and .env from its working directory, and gw clay runs from here: the gw
    // shim pins its own config and skips .env files (ORCHID-332), and stages may not plant them, or a package.json
    // or node_modules a later tool could resolve, anywhere in the folder.
    ...BUN_PLANT_FILES.flatMap((p) => [p, `**/${p}`]).map((p) => `Edit(${abs(`${ctx.dir}/${p}`)})`),
    // The person's answers: Clarify writes the questions, every later stage only reads them.
    `Edit(${abs(`${ctx.dir}/questions-round-*.json`)})`,
    ...(ctx.stage === "clarify" ? [] : [`Edit(${abs(`${ctx.dir}/questions.json`)})`]),
    // Holdouts: only Verify reads them, and only its own play's copy is ever in its folder. No other stage may read any
    // play's copy (a Verify of another play of the same client may be running next to this one).
    ...(ctx.stage === "verify" ? [] : [`Read(${abs(`${root}/plays/**/.greenware/context/client/gold/**`)})`]),
    // The context snapshot is what this stage is validated against (standards, workspace facts, decisions);
    // only the engine writes it. Other plays' snapshots are outside the working directory and already blocked.
    `Edit(${abs(`${ctx.dir}/.greenware/context/**`)})`,
    `Edit(${abs(`${CLAY_SKILLS}/**`)})`,
    // Greenware's own Clay CLI (ORCHID 591): its launcher runs every Clay call, so no stage may rewrite it.
    `Edit(${abs(`${dirname(dirname(privateClayLauncher()))}/**`)})`,
  ];
}

/**
 * How a stage agent and the maestro load Claude Code settings: `--restricted`, the documented flag that loads only
 * managed settings and the launch's own `--settings` file. Project and local settings come from the session's working
 * directory — the play folder the agent writes — and the user's own settings.json merges its `permissions.allow` into
 * the session, so a user rule such as `Bash(python3:*)` would hand a dontAsk stage a shell outside `gw clay`; loading
 * neither closes that (ORCHID-234). Login (OAuth, the keychain) is not a settings file and still works; the auth keys
 * that do live in settings are carried over explicitly by userAuthSettings. `--restricted` also strips the built-in
 * tools, so a launch re-enables the ones its rules name with `--tools`. Managed (policy) settings still load;
 * managedSettingsWidening refuses the ones that would widen a stage.
 */
export const RESTRICTED_SETTINGS = ["--restricted"] as const;

/** The built-in tools `--restricted` strips that a stage re-enables with `--tools`; the rules scope Bash to `gw clay`. */
export const STAGE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "Bash"];

/**
 * Stage agents and the maestro never run the user's hooks: a hook's injected instructions (another plugin's "report
 * your progress with …", a session-start brief) would steer the agent off its stage, and in dontAsk mode the commands
 * they ask for are denied, which agents then read as "the shell is denied" and stop trying their allowed tools
 * (ORCHID-277). Managed hooks still run, as Claude Code intends.
 */
export const NO_USER_HOOKS = { disableAllHooks: true } as const;

/** The oldest Claude Code that understands both working-directory blocks; older versions ignore them silently. */
export const MIN_CLAUDE_CODE_VERSION = "2.1.314";

/** The first line of `claude --version`, or null when the binary is missing or fails. */
export function claudeVersionLine(bin: string): string | null {
  try {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 3_000 });
    return r.status === 0 ? ((r.stdout || r.stderr).trim().split("\n")[0] ?? null) || null : null;
  } catch {
    return null;
  }
}

/**
 * The version a `claude --version` line names when it is a Claude Code line older than the minimum; null when
 * it is new enough, unreadable, or not a Claude Code line (GW_CLAUDE_BIN may point at a wrapper).
 */
export function claudeVersionBelowMinimum(versionLine: string | null): string | null {
  const m = versionLine?.match(/(\d+)\.(\d+)\.(\d+)\s*\(Claude Code\)/);
  if (!m) return null;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  const min = MIN_CLAUDE_CODE_VERSION.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i]! < min[i]! ? v.join(".") : null;
  return null;
}

function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
}

function readSettings(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null; // an unreadable settings file is Claude Code's to report, not a widening this check can prove
  }
}

/**
 * The managed (policy) settings files Claude Code applies to every session whatever the settings-source control says:
 * the system file, its `managed-settings.d` drop-ins, and the cached server-managed settings in the user's config
 * folder. The user's own settings.json is not here: stages don't load it (`--restricted`).
 */
export function wideningSettingsPaths(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const system =
    platform === "darwin"
      ? "/Library/Application Support/ClaudeCode/managed-settings.json"
      : platform === "win32"
        ? join(env.ProgramData || "C:\\ProgramData", "ClaudeCode", "managed-settings.json")
        : "/etc/claude-code/managed-settings.json";
  const dropIns = join(dirname(system), "managed-settings.d");
  let extra: string[] = [];
  try {
    extra = readdirSync(dropIns).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort().map((n) => join(dropIns, n));
  } catch {
    /* no drop-in folder */
  }
  return [system, ...extra, join(claudeConfigDir(env), "remote-settings.json")];
}

/**
 * Every `permissions.additionalDirectories` entry a stage agent would inherit, with the file that sets it.
 * Claude Code merges list keys across settings sources, so `additionalDirectories: []` in a stage's own
 * settings cannot clear these; the play folder is only the whole boundary when this is empty.
 */
export function inheritedAdditionalDirectories(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Array<{ file: string; entries: string[] }> {
  const out: Array<{ file: string; entries: string[] }> = [];
  for (const file of wideningSettingsPaths(env, platform)) {
    const list = (readSettings(file)?.permissions as { additionalDirectories?: unknown } | undefined)?.additionalDirectories;
    const entries = Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
    if (entries.length) out.push({ file, entries });
  }
  return out;
}

/** Permission modes that approve more than a stage's own rules: a managed default of either would widen it. */
const WIDENING_MODES = ["bypassPermissions", "acceptEdits"];

/**
 * Managed settings that would widen what a stage may do, with the file that sets each. Claude Code merges managed
 * `permissions.allow` into every session's rules, so in dontAsk mode a managed `Bash(python3:*)` gives a stage a shell
 * outside `gw clay` (ORCHID-234); stages can't opt out of managed settings, so the engine refuses to run them instead.
 */
export function managedSettingsWidening(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Array<{ file: string; entries: string[] }> {
  const out: Array<{ file: string; entries: string[] }> = [];
  for (const file of wideningSettingsPaths(env, platform)) {
    const perms = readSettings(file)?.permissions as { allow?: unknown; defaultMode?: unknown } | undefined;
    const allow = Array.isArray(perms?.allow) ? perms.allow.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
    const entries = [...allow.map((r) => `allow ${r}`), ...(typeof perms?.defaultMode === "string" && WIDENING_MODES.includes(perms.defaultMode) ? [`defaultMode ${perms.defaultMode}`] : [])];
    if (entries.length) out.push({ file, entries });
  }
  return out;
}

/** The settings keys that sign Claude Code in when they live in the user's settings.json instead of a login. */
export const AUTH_SETTING_KEYS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh", "forceLoginMethod", "forceLoginOrgUUID"] as const;

/** `env` entries in the user's settings that choose or reach the model provider (API keys, Bedrock, Vertex, Foundry, proxies). */
const AUTH_ENV =
  /^(ANTHROPIC_[A-Z0-9_]+|AWS_[A-Z0-9_]+|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)|CLAUDE_CODE_SKIP_(BEDROCK|VERTEX|FOUNDRY)_AUTH|CLAUDE_CODE_CLIENT_(CERT|KEY|KEY_PASSPHRASE)|CLOUD_ML_REGION|VERTEX_REGION_[A-Z0-9_]+|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_PROJECT|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS)$/;

/**
 * The sign-in part of the user's own Claude Code settings, which a stage needs now that it loads no settings files:
 * the auth keys and the provider `env` entries, nothing else (no permissions, hooks, plugins or MCP servers).
 */
export function userAuthSettings(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const user = readSettings(join(claudeConfigDir(env), "settings.json"));
  if (!user) return {};
  const out: Record<string, unknown> = {};
  for (const k of AUTH_SETTING_KEYS) if (typeof user[k] === "string" && user[k]) out[k] = user[k];
  const e = user.env;
  if (e && typeof e === "object" && !Array.isArray(e)) {
    const kept = Object.fromEntries(Object.entries(e).filter(([k, v]) => AUTH_ENV.test(k) && typeof v === "string"));
    if (Object.keys(kept).length) out.env = kept;
  }
  return out;
}

/**
 * A stage's working directory is its play folder. Claude Code 2.1.314 or newer refuses the file tools outside
 * it, and the read block also covers shell commands; the only shell a stage gets is `gw clay`. `additionalDirectories`
 * is empty here, but Claude Code merges list settings, so a directory managed settings add is still in bounds
 * (see docs/reference/security.mdx). A stage keeps reading and writing its own play.
 */
export const STAGE_FILESYSTEM_SETTINGS = {
  blockReadsOutsideWorkingDirectories: true,
  blockWritesOutsideWorkingDirectories: true,
  additionalDirectories: [] as string[],
} as const;

/**
 * Where a stage's Claude Code settings go: the factory's private .greenware folder, which stage agents can
 * neither read nor edit, so no agent can loosen its own rules or read the sign-in settings carried into it.
 */
export function stageSettingsPath(ctx: StageContext): string {
  return join(ctx.factory.root, ".greenware", "stages", `${ctx.play.client}--${ctx.play.id}`, `${ctx.stage}-${ctx.attempt}.settings.json`);
}

/**
 * Delete one stage's settings file (and any half-written copy of it). The file may hold the user's API key, so it
 * lives only while the stage's agent runs: both runners call this when the stage ends, however it ended.
 */
export function removeStageSettings(ctx: StageContext): void {
  const path = stageSettingsPath(ctx);
  rmSync(path, { force: true });
  try {
    for (const name of readdirSync(dirname(path))) if (name.startsWith(`${basename(path)}.`) && name.endsWith(".tmp")) rmSync(join(dirname(path), name), { force: true });
  } catch {
    /* no stage folder yet */
  }
}

const EXIT_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Remove a stage's settings file if gw exits or is signalled before the runner's own `finally` runs (a runner that
 * runs in gw's own process, like Herdr's, can't rely on it). A `process.exit` (the CLI's signal handlers end in one)
 * fires 'exit'; a signal nothing else handles would kill gw with no 'exit' at all, so this file goes first and gw
 * then dies of the signal as it would have. Returns the uninstall function.
 */
export function removeStageSettingsOnExit(ctx: StageContext): () => void {
  const drop = () => removeStageSettings(ctx);
  const handlers = EXIT_SIGNALS.map((sig) => {
    const h = () => {
      drop();
      if (process.listenerCount(sig) === 1) {
        uninstall();
        process.kill(process.pid, sig);
      }
    };
    process.on(sig, h);
    return [sig, h] as const;
  });
  process.on("exit", drop);
  const uninstall = () => {
    for (const [sig, h] of handlers) process.off(sig, h);
    process.off("exit", drop);
  };
  return uninstall;
}

const STAGE_SETTINGS_FILE = /\.settings\.json(?:\.[^/]*\.tmp)?$/;

/**
 * Stage settings files nothing is using: the leftovers of a run that was killed hard (SIGKILL, a power loss) before
 * it could clean up. A file belongs to a live run when its folder, `<client>--<play>`, has a live run lease. The files
 * are listed first and the leases read second, so a run that starts in between (it takes its lease before it writes)
 * is never mistaken for a stale one: a file in the listing either has a live lease or is stale.
 */
export function staleStageSettings(f: Pick<Factory, "root">): string[] {
  const root = join(f.root, ".greenware", "stages");
  const listed: Array<{ folder: string; path: string }> = [];
  try {
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const name of readdirSync(join(root, dir.name))) if (STAGE_SETTINGS_FILE.test(name)) listed.push({ folder: dir.name, path: join(root, dir.name, name) });
    }
  } catch {
    return [];
  }
  if (!listed.length) return [];
  const live = new Set(liveRuns(f).map((r) => r.ref.replace("/", "--")));
  return listed.filter((x) => !live.has(x.folder)).map((x) => x.path);
}

/**
 * Delete the stage settings files nothing is using (see staleStageSettings) and the settings of maestros that are
 * gone (see staleMaestroSettings); returns how many stage settings files went.
 */
export function sweepStageSettings(f: Pick<Factory, "root">): number {
  const drop = (path: string) => {
    try {
      rmSync(path);
      return 1;
    } catch {
      return 0; // gone already, or not ours to remove
    }
  };
  let n = 0;
  for (const path of staleStageSettings(f)) n += drop(path);
  for (const path of staleMaestroSettings(f.root, () => new Set(liveRuns(f).map((r) => r.ref.replace("/", "--"))))) drop(path);
  return n;
}

/**
 * Write the `--settings` file one agent loads: the user's sign-in settings, no user hooks, then `rest`. Owner-only,
 * since it may hold an API key; a file, never inline JSON, so no key shows on a command line.
 */
export function writeAgentSettings(path: string, rest: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): string {
  writeAtomic(path, `${JSON.stringify({ ...userAuthSettings(env), ...NO_USER_HOOKS, ...rest }, null, 2)}\n`, 0o600);
  return path;
}

/** One stage's permission rules: what its agent may use without asking, and what it may never touch. */
export function stagePermissions(ctx: StageContext): { allow: string[]; deny: string[] } {
  return { allow: STAGE_ALLOWED_TOOLS, deny: stageDisallowedTools(ctx) };
}

/**
 * Write one stage's `--settings` file and return its path: the sign-in settings, no user hooks, the play-folder
 * boundary and the stage's rules. Both runners load the same file; headless also puts the rules on its command line.
 */
export function writeStageSettings(ctx: StageContext): string {
  const { allow, deny } = stagePermissions(ctx);
  return writeAgentSettings(stageSettingsPath(ctx), { permissions: { ...STAGE_FILESYSTEM_SETTINGS, allow, deny } });
}

export function claudeArgs(ctx: StageContext): string[] {
  const rules = stagePermissions(ctx);
  const settings = writeStageSettings(ctx);
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    ctx.model,
    ...(ctx.effort ? ["--effort", ctx.effort] : []),
    "--permission-mode",
    "dontAsk",
    ...RESTRICTED_SETTINGS,
    "--tools",
    STAGE_TOOLS.join(","),
    "--settings",
    settings,
    // No skills or slash commands: the user's skills are noise to a stage agent, and it can't run them anyway.
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--allowedTools",
    rules.allow.join(","),
    "--disallowedTools",
    rules.deny.join(","),
  ];
  return args;
}

interface StreamLine {
  type?: string;
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  total_cost_usd?: number;
  result?: string;
  message?: { content?: Array<{ type: string; text?: string; name?: string; input?: unknown }> };
}

export interface ClaudeRun {
  bin?: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  prompt: string;
  onEvent?: StageContext["onEvent"];
  /** Abort to kill the agent's process group (SIGTERM, then SIGKILL after 5 s); resolves `interrupted`. */
  signal?: AbortSignal;
  /** The agent's pid, which is also its process group id. */
  onPid?: (pid: number) => void;
  /** Kill the agent and fail after this long (ms). */
  timeoutMs?: number;
  /** Files only this run needs (a settings file with a key in it): removed when it ends, and if gw exits or is signalled first. */
  transientFiles?: string[];
}

/**
 * While an agent runs in its own process group, a signal to gw no longer reaches it through the terminal,
 * so gw passes it on: SIGTERM to the group. When nothing else handles the signal (the CLI may install its
 * own handlers), gw then dies of it as it would have. Returns the uninstall function.
 */
function forwardExitSignals(pgid: number, dropFiles: () => void): () => void {
  const handlers = EXIT_SIGNALS.map((sig) => {
    const h = () => {
      signalGroup(pgid, "SIGTERM");
      if (process.listenerCount(sig) === 1) {
        // gw dies of the signal with no 'exit' event and no `finally`: the files go now.
        dropFiles();
        uninstall();
        process.kill(process.pid, sig);
      }
    };
    process.on(sig, h);
    return [sig, h] as const;
  });
  const onExit = () => {
    signalGroup(pgid, "SIGTERM");
    dropFiles();
  };
  process.on("exit", onExit);
  const uninstall = () => {
    for (const [sig, h] of handlers) process.off(sig, h);
    process.off("exit", onExit);
  };
  return uninstall;
}

/** Run `claude -p` once (stream-json on stdout) and resolve with its result. Shared by stages and onboarding. */
export function runClaude(run: ClaudeRun): Promise<StageRunResult> {
  const bin = run.bin ?? process.env.GW_CLAUDE_BIN ?? "claude";
  if (run.signal?.aborted) return Promise.resolve({ ok: false, interrupted: true, error: "interrupted before the agent started" });
  return new Promise((resolvePromise) => {
    // Its own process group (detached), so the agent and everything it starts can be killed together.
    const child = spawn(bin, run.args, { cwd: run.cwd, env: { ...process.env, ...run.env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const pgid = child.pid;
    let stopped: { interrupted: boolean; error: string } | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const kill = (why: { interrupted: boolean; error: string }) => {
      if (stopped || !pgid) return;
      stopped = why;
      signalGroup(pgid, "SIGTERM");
      killTimer = setTimeout(() => signalGroup(pgid, "SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    };
    const onAbort = () => {
      const r = run.signal?.reason;
      kill({ interrupted: true, error: `interrupted: ${r instanceof Error ? r.message : typeof r === "string" ? r : "the run was stopped"}` });
    };
    run.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = run.timeoutMs
      ? setTimeout(() => kill({ interrupted: false, error: `the agent ran past agents.stageTimeoutMs (${Math.round(run.timeoutMs! / 60_000)} min) and was stopped; gw retry runs it again` }), run.timeoutMs)
      : null;
    const dropFiles = () => {
      for (const path of run.transientFiles ?? []) rmSync(path, { force: true });
    };
    const unforward = pgid ? forwardExitSignals(pgid, dropFiles) : () => {};
    if (pgid) run.onPid?.(pgid);
    const settle = (r: StageRunResult) => {
      run.signal?.removeEventListener("abort", onAbort);
      if (timeout) clearTimeout(timeout);
      unforward();
      dropFiles();
      resolvePromise(r);
    };
    let buf = "";
    let stderr = "";
    let result: StageRunResult = { ok: false, error: "claude exited without a result" };
    const handle = (line: string) => {
      if (!line.trim()) return;
      let ev: StreamLine;
      try {
        ev = JSON.parse(line) as StreamLine;
      } catch {
        return;
      }
      if (ev.type === "system" && ev.session_id) result.sessionId = ev.session_id;
      if (ev.type === "assistant") {
        for (const c of ev.message?.content ?? []) {
          if (c.type === "text" && c.text) run.onEvent?.("agent.text", { text: c.text.slice(0, 2000) });
          if (c.type === "tool_use") run.onEvent?.("agent.tool", { name: c.name, input: c.input });
        }
      }
      if (ev.type === "result") {
        result = {
          ok: !ev.is_error && ev.subtype === "success",
          error: ev.is_error ? (ev.result ?? ev.subtype ?? "error") : undefined,
          sessionId: ev.session_id ?? result.sessionId,
          costUsd: ev.total_cost_usd,
        };
        run.onEvent?.("agent.result", { ok: result.ok, costUsd: ev.total_cost_usd, subtype: ev.subtype });
      }
    };
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (e) => settle({ ok: false, error: `could not start ${bin}: ${e.message}` }));
    child.on("close", (code) => {
      if (killTimer) clearTimeout(killTimer);
      // Whatever the agent left in its group (a tool's subprocess) goes with it.
      if (pgid) signalGroup(pgid, "SIGKILL", true);
      handle(buf);
      if (stopped) {
        settle({ ok: false, interrupted: stopped.interrupted, error: stopped.error, sessionId: result.sessionId });
        return;
      }
      if (code !== 0 && result.ok) result = { ...result, ok: false, error: `claude exited ${code}` };
      if (!result.ok && stderr.trim()) result.error = `${result.error ?? "failed"}: ${stderrTail(stderr, 500)}`;
      settle(result);
    });
    child.stdin.on("error", () => {
      /* the agent exited before reading its prompt; close reports why */
    });
    child.stdin.end(run.prompt);
  });
}

/** Runs one stage as a `claude -p` subprocess using the user's own Claude Code login. */
export class HeadlessRunner implements Runner {
  readonly name = "headless";
  constructor(private readonly bin = process.env.GW_CLAUDE_BIN ?? "claude") {}

  async runStage(ctx: StageContext): Promise<StageRunResult> {
    try {
      return await runClaude({
        bin: this.bin,
        args: claudeArgs(ctx),
        cwd: ctx.dir,
        env: ctx.env,
        prompt: ctx.prompt,
        onEvent: ctx.onEvent,
        signal: ctx.signal,
        onPid: ctx.onChildPid,
        timeoutMs: ctx.timeoutMs,
        // Also removed if gw exits or is signalled mid-run, which skips the `finally` below.
        transientFiles: [stageSettingsPath(ctx)],
      });
    } finally {
      removeStageSettings(ctx);
    }
  }
}
