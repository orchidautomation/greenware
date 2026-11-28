import { afterEach, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { createPlay, readEvents } from "../src/core/play.ts";
import { claudeArgs, HeadlessRunner, stageMcpTools } from "../src/runner/headless.ts";
import { interactiveClaudeArgs, typedLaunchLine } from "../src/runner/herdr.ts";
import type { StageContext } from "../src/runner/types.ts";
import { STAGES } from "../src/core/schemas.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

/** A stand-in for `claude -p`: records its argv and stdin, writes the decompose fixture, streams JSON. */
function fakeClaude(root: string, opts: { fail?: boolean } = {}): string {
  const bin = join(root, "fake-claude");
  const fixture = join(SCRIPTED_DIR, "lookalikes", "decompose");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${root}/claude-args.txt"
cat > "${root}/claude-stdin.txt"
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
  // The user's MCP servers load; dontAsk runs only the allowed ones, and only in agents.mcpStages (Research
  // by default), so this Decompose agent gets none.
  expect(args).not.toContain("--strict-mcp-config");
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

test("MCP tools reach only stages that cannot build or spend in Clay; factory.yaml extends the allow list", () => {
  t = tempFactory();
  const ctx = (stage: StageContext["stage"]) => ({ factory: t.f, play: { client: "acme", id: "p1" }, stage, attempt: 1, model: "sonnet", readDirs: [], dir: join(t.f.root, "p") }) as unknown as StageContext;
  // The interactive runner keeps its rules in a settings file; read them back as the flag value they replace.
  const allowedOf = (args: string[]) =>
    args.includes("--allowedTools") ? args[args.indexOf("--allowedTools") + 1]! : (JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8")) as { permissions: { allow: string[] } }).permissions.allow.join(",");
  // Default: Research only (security review 2026-11-27).
  expect(stageMcpTools(t.f, "research")).toEqual(["mcp__firecrawl"]);
  for (const stage of ["decompose", "clarify", "spec", "plan", "audit", "document"] as const) expect(stageMcpTools(t.f, stage)).toEqual([]);
  t.f.config.agents.mcpStages = ["research", "plan", "build"];
  expect(stageMcpTools(t.f, "plan")).toEqual(["mcp__firecrawl"]);
  expect(stageMcpTools(t.f, "build")).toEqual([]); // a write-capable stage never gets web tools
  for (const stage of ["build", "verify"] as const) {
    expect(stageMcpTools(t.f, stage)).toEqual([]);
    for (const args of [claudeArgs(ctx(stage)), interactiveClaudeArgs(ctx(stage))]) {
      expect(allowedOf(args)).not.toContain("mcp__");
      expect(args).toContain("--disable-slash-commands"); // the user's skills never reach a stage agent
    }
  }
  t.f.config.agents.mcpAllow = ["mcp__firecrawl", "mcp__exa"];
  const allowed = interactiveClaudeArgs(ctx("research"));
  expect(allowedOf(allowed).split(",")).toEqual(expect.arrayContaining(["mcp__firecrawl", "mcp__exa"]));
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
      readDirs: [join(deep, "clients", "acme-holdings")],
      dir: join(deep, "plays", "acme-holdings", "2026-11-28-lookalikes-off-closed-won-routed-to-aes"),
    } as unknown as StageContext;
    const args = interactiveClaudeArgs(ctx);
    const line = typedLaunchLine("claude", args);
    expect(Buffer.byteLength(line)).toBeLessThan(900);
    // Same policy as the headless flags, just moved.
    const headless = claudeArgs(ctx);
    const settings = args[args.indexOf("--settings") + 1]!;
    expect(settings).toStartWith(join(deep, ".greenware") + "/"); // Read and Edit denied to every stage
    const perms = (JSON.parse(readFileSync(settings, "utf8")) as { permissions: { allow: string[]; deny: string[]; additionalDirectories: string[] } }).permissions;
    expect(perms.allow.join(",")).toBe(headless[headless.indexOf("--allowedTools") + 1]!);
    expect(perms.deny.join(",")).toBe(headless[headless.indexOf("--disallowedTools") + 1]!);
    expect(perms.deny).toContain(`Read(/${deep}/.greenware/**)`);
    expect(perms.additionalDirectories).toEqual(ctx.readDirs);
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "dontAsk"]);
    // The old flags put the same rules on the line: well over a shell's 1024-byte limit.
    expect(Buffer.byteLength(typedLaunchLine("claude", headless))).toBeGreaterThan(1024);
  }
});
