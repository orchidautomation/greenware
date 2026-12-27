import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { advance, PlayBusyError, recoverInterrupted, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { groupAlive, pidAlive } from "../src/core/lease.ts";
import { createPlay, loadPlay, readEvents } from "../src/core/play.ts";
import { filesContaining, spawnDriver, stageSettingsFiles, until } from "./run-helpers.ts";
import { claudeArgs, HeadlessRunner, runClaude, stagePermissions } from "../src/runner/headless.ts";
import { interactiveClaudeArgs, typedLaunchLine } from "../src/runner/herdr.ts";
import type { StageContext } from "../src/runner/types.ts";
import { FactoryConfig, STAGES } from "../src/core/schemas.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { LEDGER_START, type TempFactory, tempFactory } from "./helpers.ts";

// Every test here runs real subprocesses (claude stand-ins, a gw driver); bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
afterEach(() => {
  t?.cleanup();
  delete process.env.FAKE_KEY;
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
});

/** A stand-in for `claude -p`: records its argv and stdin, writes the decompose fixture, streams JSON. */
function fakeClaude(root: string, opts: { fail?: boolean; needsSettings?: boolean } = {}): string {
  const bin = join(root, "fake-claude");
  const fixture = join(SCRIPTED_DIR, "lookalikes", "decompose");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${root}/claude-args.txt"
cat > "${root}/claude-stdin.txt"
${opts.needsSettings ? `# The stage's settings file has to exist while the agent runs (the key helper loads it): record whether it held the key.
while [ $# -gt 0 ]; do [ "$1" = "--settings" ] && f="$2"; shift; done
[ -s "$f" ] || exit 1
grep -q "$FAKE_KEY" "$f" && echo yes > "${root}/seen-key.txt"` : ""}
echo '{"type":"system","subtype":"init","session_id":"sess-123"}'
${opts.fail ? "" : `cp "${fixture}"/* .`}
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Writing breakdown"},{"type":"tool_use","name":"Write","input":{"file_path":"breakdown.md"}}]}}'
${opts.fail ? `echo '{"type":"result","subtype":"error_max_turns","is_error":true,"result":"ran out of turns","session_id":"sess-123"}'` : `echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.42,"session_id":"sess-123"}'`}
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test("headless runner drives claude -p with stream-json, dontAsk and Clay locked to gw clay", async () => {
  t = tempFactory();
  const bin = fakeClaude(t.f.root);
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const play = await advance(t.f, ref, { runner: new HeadlessRunner(bin), maxSteps: 1 });

  expect(play.stage).toBe("clarify"); // decompose validated and moved on
  const args = readFileSync(join(t.f.root, "claude-args.txt"), "utf8").split("\n");
  expect(args).toContain("-p");
  expect(args).toContain("stream-json");
  expect(args).toContain("dontAsk");
  expect(args[args.indexOf("--effort") + 1]).toBe("medium"); // agents.effort default: faster turns
  expect(args).toContain("--strict-mcp-config");
  expect(args[args.indexOf("--allowedTools") + 1]).not.toContain("mcp__");
  expect(args.join(" ")).toContain("Bash(gw clay *)");
  expect(args.join(" ")).toContain("Bash(clay *)"); // in the disallowed list
  expect(readFileSync(join(t.f.root, "claude-stdin.txt"), "utf8")).toContain("Your job: Decompose");

  const events = readEvents(t.f, ref);
  expect(events.some((e) => e.type === "agent.tool" && e.data.name === "Write")).toBe(true);
  expect(events.find((e) => e.type === "agent.result")?.data.costUsd).toBe(0.42);
  expect(play.attempts[0]!.sessionId).toBe("sess-123");
});

test("an agent-reported error blocks the play with the agent's reason", async () => {
  t = tempFactory();
  const bin = fakeClaude(t.f.root, { fail: true });
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const play = await advance(t.f, ref, { runner: new HeadlessRunner(bin) });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("ran out of turns");
});

test("a missing claude binary is reported, not swallowed", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const play = await advance(t.f, ref, { runner: new HeadlessRunner(join(t.f.root, "no-such-claude")) });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("could not start");
});

test("neither play runner enables web or MCP, even with a legacy MCP stage configuration", () => {
  t = tempFactory();
  const config = FactoryConfig.parse({ schema: "greenware.factory/v1", agents: { mcpStages: ["research", "plan", "build"], mcpAllow: ["mcp__exa"] } });
  expect(config.agents.mcpAllow).toEqual(["mcp__exa"]);
  for (const stage of ["research", "plan", "build", "verify"] as const) {
    const play = loadPlay(t.f, createPlay(t.f, "acme", "lookalikes", { id: stage }));
    const ctx: StageContext = { factory: { ...t.f, config }, play, stage, attempt: 1, model: "sonnet", dir: join(t.f.root, "p"), prompt: "", env: {}, previousErrors: [] };
    const args = claudeArgs(ctx);
    const interactive = interactiveClaudeArgs(ctx);
    for (const launch of [args, interactive]) {
      // The play folder is the agent's cwd and it can write there: Claude Code must not load project or local settings from it.
      // Nor the user's own settings.json (ORCHID-234): `--restricted` loads only managed settings and the launch's own `--settings`.
      expect(launch).toContain("--restricted");
      expect(launch).not.toContain("--setting-sources");
      // Restricted strips the built-in tools; only the stage's own are re-enabled, and Bash is scoped by the rules.
      expect(launch[launch.indexOf("--tools") + 1]).toBe("Read,Write,Edit,Glob,Grep,Bash");
      expect(launch).toContain("--strict-mcp-config");
      expect(launch).not.toContain("--mcp-config");
      expect(launch).toContain("--disable-slash-commands");
    }
    const settings = JSON.parse(readFileSync(interactive[interactive.indexOf("--settings") + 1]!, "utf8")).permissions;
    expect(settings.allow.join(",")).not.toContain("mcp__");
    expect(settings.deny).toEqual(expect.arrayContaining(["WebFetch", "WebSearch", `Edit(/${ctx.dir}/.claude/**)`, `Edit(/${ctx.dir}/CLAUDE.md)`, `Edit(/${ctx.dir}/CLAUDE.local.md)`]));
    expect(args[args.indexOf("--allowedTools") + 1]).not.toContain("mcp__");
    expect(args[args.indexOf("--disallowedTools") + 1]).toContain("WebFetch,WebSearch");
  }
});

test("agents.effort: a stage key wins over its tier", async () => {
  t = tempFactory();
  t.f.config.agents.effort = { strong: "low", decompose: "high" };
  const bin = fakeClaude(t.f.root);
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  await advance(t.f, ref, { runner: new HeadlessRunner(bin), maxSteps: 1 });
  const args = readFileSync(join(t.f.root, "claude-args.txt"), "utf8").split("\n");
  expect(args[args.indexOf("--effort") + 1]).toBe("high");
});

test("models: a stage key wins over its tier", async () => {
  t = tempFactory();
  t.f.config.models = { strong: "opus", mid: "sonnet", decompose: "haiku" };
  const bin = fakeClaude(t.f.root);
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  await advance(t.f, ref, { runner: new HeadlessRunner(bin), maxSteps: 1 });
  const args = readFileSync(join(t.f.root, "claude-args.txt"), "utf8").split("\n");
  expect(args[args.indexOf("--model") + 1]).toBe("haiku");
});

test("Herdr stage launch lines stay short and carry the same rules as headless, in a settings file agents can't edit", () => {
  // A long factory path and a long play id: the rule lists grow with both, the typed line must not.
  t = tempFactory();
  const deep = join(t.f.root, "a-rather-long-folder-name-for-the-factory", "nested-one-more-level-to-be-safe");
  const f = { ...t.f, root: deep };
  for (const stage of STAGES) {
    const ctx = {
      factory: f,
      play: { client: "acme-holdings", id: "2026-11-28-lookalikes-off-closed-won-routed-to-aes" },
      stage,
      attempt: 2,
      model: "opus",
      effort: "high",
      dir: join(deep, "plays", "acme-holdings", "2026-11-28-lookalikes-off-closed-won-routed-to-aes"),
    } as unknown as StageContext;
    const args = interactiveClaudeArgs(ctx);
    const line = typedLaunchLine("claude", args);
    expect(Buffer.byteLength(line)).toBeLessThan(900);
    // Same policy as the headless flags, just moved.
    const headless = claudeArgs(ctx);
    const settings = args[args.indexOf("--settings") + 1]!;
    expect(settings).toStartWith(join(deep, ".greenware") + "/"); // Read and Edit denied to every stage
    const perms = (JSON.parse(readFileSync(settings, "utf8")) as { permissions: { allow: string[]; deny: string[]; additionalDirectories: string[]; blockReadsOutsideWorkingDirectories?: boolean; blockWritesOutsideWorkingDirectories?: boolean } }).permissions;
    expect(perms.allow.join(",")).toBe(headless[headless.indexOf("--allowedTools") + 1]!);
    expect(perms.deny.join(",")).toBe(headless[headless.indexOf("--disallowedTools") + 1]!);
    expect(perms.deny).toContain(`Read(/${deep}/.greenware/**)`);
    expect(perms.deny).toContain(`Edit(/${ctx.dir}/.clay-recheck.json)`); // the engine's marker that skips an agent
    expect(perms.additionalDirectories).toEqual([]);
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "dontAsk"]);
    // The user's hooks never reach a stage agent (ORCHID-277): headless says so on the line, Herdr in the file.
    expect(JSON.parse(readFileSync(settings, "utf8")).disableAllHooks).toBe(true);
    // Claude Code's working-directory blocks: the play folder is the whole boundary, with nothing granted back.
    expect(perms).toMatchObject({ blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, additionalDirectories: [] });
    // Headless loads the very same file (a file, so no carried sign-in key ever shows on a command line).
    expect(headless[headless.indexOf("--settings") + 1]).toBe(settings);
    // The old flags put the same rules on the line: well over a shell's 1024-byte limit.
    expect(Buffer.byteLength(typedLaunchLine("claude", headless))).toBeGreaterThan(1024);
  }
});

// ---------------------------------------------------------------------------------------------------------
// The play folder is the boundary, not a convention: Claude Code 2.1.334 refuses every path outside it and
// nothing is granted back, so another play's context and feedback are unreachable in both runners.

test("a stage reads and writes only its own play folder: cross-play paths are outside it, and its own snapshot is read-only", () => {
  t = tempFactory();
  const a = createPlay(t.f, "acme", "lookalikes", { id: "a1" });
  const b = createPlay(t.f, "acme", "lookalikes", { id: "b1" });
  const dirA = join(t.f.root, "plays", "acme", "a1");
  const dirB = join(t.f.root, "plays", "acme", "b1");
  const ctx: StageContext = { factory: t.f, play: loadPlay(t.f, a), stage: "plan", dir: dirA, attempt: 1, previousErrors: [], prompt: "", model: "sonnet", env: {} };
  const args = claudeArgs(ctx);
  const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
  expect(args).not.toContain("--add-dir");
  expect(settings.permissions).toMatchObject({ blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, additionalDirectories: [] });

  // Every cross-play path, and the factory's own client folders, lie outside the stage's working directory.
  const outside = [
    join(dirB, ".greenware", "context", "client", "CLAUDE.md"),
    join(dirB, "feedback", "gate-A-rulings-1.md"),
    join(dirB, "plan.md"),
    join(dirB, "contract.json"),
    join(t.f.root, "clients", "acme", "client.yaml"),
  ];
  for (const p of outside) expect(relative(dirA, p).startsWith("..")).toBe(true);

  // The context snapshot this stage is validated against is inside its folder, so it gets its own Edit deny.
  const deny = stagePermissions(ctx).deny;
  expect(deny).toContain(`Edit(/${join(dirA, ".greenware", "context", "**")})`);
  // Existing denies for what the engine owns are still there.
  expect(deny).toEqual(expect.arrayContaining([`Read(/${t.f.root}/clients/**)`, `Edit(/${t.f.root}/.greenware/**)`, `Edit(/${join(dirA, "feedback", "**")})`, `Edit(/${join(dirA, "state.json")})`]));
  // A normal Read of the stage's own snapshot is not denied, except the holdouts in it.
  expect(deny.filter((r) => r.startsWith("Read(") && r.includes(join(dirA, ".greenware", "context")))).toEqual([`Read(/${join(dirA, ".greenware", "context", "client", "gold", "**")})`]);

  // Herdr writes the same permissions to its settings file.
  const interactive = interactiveClaudeArgs(ctx);
  const file = JSON.parse(readFileSync(interactive[interactive.indexOf("--settings") + 1]!, "utf8"));
  expect(file.permissions).toMatchObject(settings.permissions);
  expect(file.permissions.deny.join(",")).toBe(deny.join(","));
});

test("a stage does not run when Claude Code's settings would give it working directories outside its play folder", async () => {
  t = tempFactory();
  const config = mkdtempSync(join(tmpdir(), "gw-claude-config-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  try {
    // Server-managed settings (cached in the config folder) apply to every session; the user's own settings.json no longer loads.
    writeFileSync(join(config, "remote-settings.json"), JSON.stringify({ permissions: { additionalDirectories: [join(t.f.root, "..")] } }));
    process.env.CLAUDE_CONFIG_DIR = config;
    const ref = createPlay(t.f, "acme", "lookalikes");
    let ran = false;
    const runner = { name: "spy", runStage: async () => ((ran = true), { ok: true }) };
    const play = await advance(t.f, ref, { runner });
    expect(ran).toBe(false);
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain("outside their play folder");
    expect(play.statusMessage).toContain(join(config, "remote-settings.json"));
    expect(play.statusMessage).toContain(`gw retry acme/${play.id}`);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(config, { recursive: true, force: true });
  }
});

test("a stage does not run on a Claude Code older than the play-folder blocks", async () => {
  t = tempFactory();
  t.f.config.runner = "headless";
  const bin = join(t.f.root, "old-claude");
  writeFileSync(bin, "#!/usr/bin/env bash\necho '2.1.300 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  const previous = process.env.GW_CLAUDE_BIN;
  process.env.GW_CLAUDE_BIN = bin;
  try {
    const ref = createPlay(t.f, "acme", "lookalikes");
    let ran = false;
    const runner = { name: "spy", runStage: async () => ((ran = true), { ok: true }) };
    const play = await advance(t.f, ref, { runner });
    expect(ran).toBe(false);
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain("older than 2.1.314");
    expect(play.statusMessage).toContain("claude update");
  } finally {
    if (previous === undefined) delete process.env.GW_CLAUDE_BIN;
    else process.env.GW_CLAUDE_BIN = previous;
  }
});

// ---------------------------------------------------------------------------------------------------------
// The agent runs in its own process group: stopping a run kills it and everything it started.

/** A `claude -p` stand-in that never finishes: it starts a child (`sleep`) and waits, recording both pids. */
function hangingClaude(root: string): string {
  const bin = join(root, "hanging-claude");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
echo '{"type":"system","subtype":"init","session_id":"sess-hang"}'
sleep 300 &
echo $! > "${root}/grandchild.pid"
echo $$ > "${root}/claude.pid"
wait
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

const pidFile = (root: string, name: string) => Number(readFileSync(join(root, name), "utf8").trim());

/** `gw stop --force`'s wait between SIGTERM and SIGKILL in these tests (KILL_GRACE_MS, 5 s, in the CLI). */
const KILL_GRACE_TEST_MS = 200;

test("aborting the run's signal kills the agent's whole process group and records the attempt as interrupted", async () => {
  t = tempFactory();
  const bin = hangingClaude(t.f.root);
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const ctl = new AbortController();
  const run = advance(t.f, ref, { runner: new HeadlessRunner(bin), signal: ctl.signal });
  await until(() => existsSync(join(t.f.root, "grandchild.pid")) && existsSync(join(t.f.root, "claude.pid")));
  const leader = pidFile(t.f.root, "claude.pid");
  const grandchild = pidFile(t.f.root, "grandchild.pid");
  await until(() => loadPlay(t.f, ref).attempts[0]?.childPid === leader);
  expect(groupAlive(leader)).toBe(true);

  ctl.abort(new Error("SIGINT to gw"));
  const play = await run;
  expect(play.status).toBe("ready");
  expect(play.statusMessage).toBe("Interrupted: SIGINT to gw; gw run resumes");
  expect(play.attempts[0]).toMatchObject({ outcome: "interrupted", childPid: leader, errors: ["SIGINT to gw"] });
  await until(() => !groupAlive(leader) && !pidAlive(grandchild));
});

test("SIGTERM to gw (a Bash tool timeout) takes the agent's group with it; gw retry then recovers the play", async () => {
  t = tempFactory();
  const bin = hangingClaude(t.f.root);
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const proc = spawnDriver(t.f.root, "p1", `claude:${bin}`);
  await until(() => existsSync(join(t.f.root, "grandchild.pid")) && existsSync(join(t.f.root, "claude.pid")));
  const leader = pidFile(t.f.root, "claude.pid");
  const grandchild = pidFile(t.f.root, "grandchild.pid");
  proc.kill("SIGTERM");
  await proc.exited;
  await until(() => !groupAlive(leader) && !pidAlive(grandchild));
  expect(loadPlay(t.f, ref).status).toBe("running");
  const p = resetForRetry(t.f, ref);
  expect(p.status).toBe("ready");
  expect(p.attempts[0]!.outcome).toBe("interrupted");
});

test("gw stop --force ends a live run on this host: its gw process, its agent's group, then stops the play", async () => {
  t = tempFactory();
  const bin = hangingClaude(t.f.root);
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const proc = spawnDriver(t.f.root, "p1", `claude:${bin}`);
  await until(() => existsSync(join(t.f.root, "claude.pid")));
  const leader = pidFile(t.f.root, "claude.pid");
  await until(() => loadPlay(t.f, ref).attempts[0]?.childPid === leader);
  expect(() => stopPlay(t.f, ref, { comment: "enough" })).toThrow(PlayBusyError);
  const play = stopPlay(t.f, ref, { comment: "enough", force: true, by: "sam", killGraceMs: KILL_GRACE_TEST_MS });
  expect(play.status).toBe("stopped");
  expect(play.attempts[0]!.outcome).toBe("interrupted");
  expect(play.attempts[0]!.errors[0]).toContain("stopped by sam (--force)");
  await proc.exited;
  expect(groupAlive(leader)).toBe(false);
});

test("gw stop --force records the attempt as interrupted even when the driver sees its agent die first", async () => {
  t = tempFactory();
  const bin = hangingClaude(t.f.root);
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const proc = spawnDriver(t.f.root, "p1", `claude:${bin}`, { survivesSigterm: true });
  await until(() => existsSync(join(t.f.root, "claude.pid")));
  const leader = pidFile(t.f.root, "claude.pid");
  await until(() => loadPlay(t.f, ref).attempts[0]?.childPid === leader);
  const play = stopPlay(t.f, ref, { comment: "enough", force: true, by: "sam", killGraceMs: KILL_GRACE_TEST_MS });
  await proc.exited;
  expect(loadPlay(t.f, ref)).toMatchObject({ status: "stopped" });
  expect(play.status).toBe("stopped");
  expect(play.attempts).toHaveLength(1);
  expect(play.attempts[0]!.outcome).toBe("interrupted");
  expect(play.attempts[0]!.errors).toEqual(["stopped by sam (--force)"]);
  const stage = readEvents(t.f, ref).filter((e) => e.type === "stage.ended");
  expect(stage.at(-1)!.data).toMatchObject({ outcome: "interrupted" });
  expect(groupAlive(leader)).toBe(false);
  expect(resetForRetry(t.f, ref).status).toBe("ready");
});

/**
 * A driver killed between its two writes: on SIGTERM it saves the attempt as ended (`outcome`), as it does when it sees
 * its agent die, and never gets to the play's status. It holds the play's lease and outlives SIGTERM.
 */
async function tornDriver(outcome: "blocked" | "success" | "needs_clarification" | "flawed, then a second attempt") {
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const src = join(import.meta.dir, "..", "src", "core");
  const script = join(t.f.root, "torn-driver.ts");
  writeFileSync(
    script,
    `import { loadFactory } from "${src}/factory.ts";
import { acquireLease } from "${src}/lease.ts";
import { loadPlay, savePlay } from "${src}/play.ts";
import { writeFileSync } from "node:fs";
const f = loadFactory(${JSON.stringify(t.f.root)});
const ref = { client: "acme", id: "p1" };
const lease = acquireLease(f, ref, "run-torn");
if ("busy" in lease) throw new Error("busy");
savePlay(f, { ...loadPlay(f, ref), status: "running", attemptSeq: 1, attempts: [{ stage: "decompose", attempt: 1, startedAt: new Date().toISOString(), ledger: ${JSON.stringify(LEDGER_START)}, errors: [], runner: "headless", runId: "run-torn" }] });
process.on("SIGTERM", () => {
  const play = loadPlay(f, ref);
  ${outcome === "flawed, then a second attempt"
    ? `savePlay(f, { ...play, attemptSeq: 2, attempts: [{ ...play.attempts[0], endedAt: new Date().toISOString(), outcome: "flawed", errors: ["breakdown.md is missing"] }, { ...play.attempts[0], attempt: 2, startedAt: new Date().toISOString() }] });`
    : `savePlay(f, { ...play, attempts: [{ ...play.attempts[0], endedAt: new Date().toISOString(), outcome: "${outcome}", errors: ${outcome === "blocked" ? `["claude exited with code 143"]` : "[]"} }] });`}
  writeFileSync("${join(t.f.root, "torn")}", "");
});
writeFileSync("${join(t.f.root, "ready")}", "");
setInterval(() => {}, 1000);
`,
  );
  const proc = Bun.spawn([process.execPath, script], { env: { ...process.env, GW_HOME: t.f.root }, stdout: "ignore", stderr: "inherit" });
  await until(() => existsSync(join(t.f.root, "ready")));
  expect(loadPlay(t.f, ref)).toMatchObject({ status: "running", attempts: [{ runId: "run-torn" }] });
  return { ref, proc };
}

test("gw stop --force corrects the attempt when its driver was killed after closing it and before saving the play's status", async () => {
  t = tempFactory();
  const { ref, proc } = await tornDriver("blocked");
  const play = stopPlay(t.f, ref, { comment: "enough", force: true, by: "sam", killGraceMs: 2_000 });
  await proc.exited;
  expect(existsSync(join(t.f.root, "torn"))).toBe(true); // the driver did reach the state in between
  expect(play).toMatchObject({ status: "stopped", attempts: [{ outcome: "interrupted", errors: ["stopped by sam (--force)"] }] });
  expect(play.attempts).toHaveLength(1);
  expect(readEvents(t.f, ref).filter((e) => e.type === "stage.ended").at(-1)!.data).toMatchObject({ outcome: "interrupted" });
  expect(resetForRetry(t.f, ref).status).toBe("ready");
});

test("gw stop --force leaves the attempt alone when its stage had finished before the driver was killed", async () => {
  for (const outcome of ["success", "needs_clarification"] as const) {
    t = tempFactory();
    const { ref, proc } = await tornDriver(outcome);
    const play = stopPlay(t.f, ref, { comment: "enough", force: true, by: "sam", killGraceMs: 2_000 });
    await proc.exited;
    expect(play).toMatchObject({ status: "stopped", attempts: [{ outcome, errors: [] }] });
    t.cleanup();
  }
});

test("gw stop --force keeps a real failure on record when the next attempt started just before the kill", async () => {
  t = tempFactory();
  const { ref, proc } = await tornDriver("flawed, then a second attempt");
  const play = stopPlay(t.f, ref, { comment: "enough", force: true, by: "sam", killGraceMs: 2_000 });
  await proc.exited;
  expect(play.status).toBe("stopped");
  expect(play.attempts).toMatchObject([{ attempt: 1, outcome: "flawed", errors: ["breakdown.md is missing"] }, { attempt: 2, outcome: "interrupted", errors: ["stopped by sam (--force)"] }]);
});

test("a play whose driver died between those two writes is recovered without gw stop: ready to run, the recorded outcome kept", async () => {
  t = tempFactory();
  const { ref, proc } = await tornDriver("blocked");
  proc.kill("SIGTERM");
  await until(() => existsSync(join(t.f.root, "torn")));
  proc.kill("SIGKILL");
  await proc.exited;
  expect(loadPlay(t.f, ref)).toMatchObject({ status: "running", attempts: [{ outcome: "blocked" }] });
  const play = recoverInterrupted(t.f, ref);
  expect(play).toMatchObject({ status: "ready", attempts: [{ outcome: "blocked", errors: ["claude exited with code 143"] }] });
  expect(play.statusMessage).toContain("gw run resumes");
});

test("agents.stageTimeoutMs kills a stage agent that runs too long and blocks the stage", async () => {
  t = tempFactory();
  t.f.config.agents.stageTimeoutMs = 2_000;
  const bin = hangingClaude(t.f.root);
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const play = await advance(t.f, ref, { runner: new HeadlessRunner(bin) });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("agents.stageTimeoutMs");
  await until(() => !groupAlive(play.attempts[0]!.childPid!));
});

// ---------------------------------------------------------------------------------------------------------
// ORCHID-449: the per-stage settings file carries the user's API key, so it exists only while the stage's agent runs.

const FAKE_KEY = "sk-ant-test-449-" + Math.random().toString(36).slice(2);

/** A Claude Code config dir (outside the factory) whose settings.json holds FAKE_KEY, which the stage settings copy. */
function configWithKey(): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-cfg-"));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: FAKE_KEY } }));
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.FAKE_KEY = FAKE_KEY; // the fake claude reads it from its environment: the key must not sit in a script on disk
  return dir;
}

test("a stage run reads its settings file while it runs and leaves no key file anywhere afterwards", async () => {
  t = tempFactory();
  const cfg = configWithKey();
  try {
    const bin = fakeClaude(t.f.root, { needsSettings: true });
    const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
    const play = await advance(t.f, ref, { runner: new HeadlessRunner(bin), maxSteps: 1 });
    expect(play.stage).toBe("clarify"); // the stage succeeded, so its settings file existed (the fake exits 1 without it)
    expect(readFileSync(join(t.f.root, "seen-key.txt"), "utf8").trim()).toBe("yes"); // and held the key
    expect(stageSettingsFiles(t.f.root)).toEqual([]);
    // Nothing in the factory (play folder, .greenware) or the temp dir holds the key: the config dir's own settings.json is the only copy.
    expect(filesContaining(t.f.root, FAKE_KEY)).toEqual([]);
    expect(filesContaining(tmpdir(), FAKE_KEY).filter((p) => !p.startsWith(cfg))).toEqual([]);
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

test("a failed stage run leaves no settings file", async () => {
  t = tempFactory();
  const cfg = configWithKey();
  try {
    const bin = fakeClaude(t.f.root, { fail: true, needsSettings: true });
    const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
    const play = await advance(t.f, ref, { runner: new HeadlessRunner(bin) });
    expect(play.status).toBe("blocked");
    expect(existsSync(join(t.f.root, "seen-key.txt"))).toBe(true); // the agent did run with the file
    expect(stageSettingsFiles(t.f.root)).toEqual([]);
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

test("a stage whose agent can't start leaves no settings file", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const play = await advance(t.f, ref, { runner: new HeadlessRunner(join(t.f.root, "no-such-claude")) });
  expect(play.status).toBe("blocked");
  expect(stageSettingsFiles(t.f.root)).toEqual([]);
});

test("aborting a run and the stage timeout both remove the settings file once the agent is gone", async () => {
  t = tempFactory();
  const bin = hangingClaude(t.f.root);
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const ctl = new AbortController();
  const run = advance(t.f, ref, { runner: new HeadlessRunner(bin), signal: ctl.signal });
  await until(() => existsSync(join(t.f.root, "claude.pid")));
  expect(stageSettingsFiles(t.f.root)).toHaveLength(1); // present while the agent runs
  ctl.abort(new Error("SIGINT to gw"));
  await run;
  expect(stageSettingsFiles(t.f.root)).toEqual([]);

  const timed = createPlay(t.f, "acme", "route inbound demo requests");
  t.f.config.agents.stageTimeoutMs = 1_500;
  const play = await advance(t.f, timed, { runner: new HeadlessRunner(bin) });
  expect(play.statusMessage).toContain("agents.stageTimeoutMs");
  expect(stageSettingsFiles(t.f.root)).toEqual([]);
});

test("SIGTERM to gw removes the settings file even though gw dies of the signal with no finally", async () => {
  t = tempFactory();
  const bin = hangingClaude(t.f.root);
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const proc = spawnDriver(t.f.root, "p1", `claude:${bin}`);
  await until(() => existsSync(join(t.f.root, "claude.pid")));
  expect(stageSettingsFiles(t.f.root)).toHaveLength(1);
  proc.kill("SIGTERM");
  await proc.exited;
  expect(stageSettingsFiles(t.f.root)).toEqual([]);
});

test("gw stop --force leaves the settings file only until the next sweep (SIGKILL can't clean up)", async () => {
  t = tempFactory();
  const bin = hangingClaude(t.f.root);
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const proc = spawnDriver(t.f.root, "p1", `claude:${bin}`);
  await until(() => existsSync(join(t.f.root, "claude.pid")));
  expect(stageSettingsFiles(t.f.root)).toHaveLength(1);
  proc.kill("SIGKILL");
  await proc.exited;
  const leader = pidFile(t.f.root, "claude.pid");
  process.kill(-leader, "SIGKILL");
  expect(stageSettingsFiles(t.f.root)).toHaveLength(1); // the control: a hard kill leaves the file
  const { sweepStageSettings } = await import("../src/runner/headless.ts");
  expect(sweepStageSettings(t.f)).toBe(1);
  expect(stageSettingsFiles(t.f.root)).toEqual([]);
});

test("the agent's PWD is its folder as gw names it, through a link too, whatever the caller's env says", async () => {
  t = tempFactory();
  const work = join(t.f.root, "work");
  const link = join(t.f.root, "link");
  mkdirSync(work);
  symlinkSync(work, link);
  for (const cwd of [work, link]) {
    const out = join(t.f.root, "seen.json");
    // Not a shell script: a shell sets its own PWD.
    await runClaude({ bin: process.execPath, args: ["-e", `await Bun.write(${JSON.stringify(out)}, JSON.stringify({ pwd: process.env.PWD, other: process.env.OTHER }))`], cwd, env: { OTHER: "kept", PWD: "/elsewhere" }, prompt: "" });
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ pwd: cwd, other: "kept" });
  }
  expect(realpathSync(link)).toBe(realpathSync(work));
});
