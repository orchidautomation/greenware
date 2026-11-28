import { afterEach, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { createPlay, readEvents } from "../src/core/play.ts";
import { claudeArgs, HeadlessRunner, stageMcpTools } from "../src/runner/headless.ts";
import { interactiveClaudeArgs } from "../src/runner/herdr.ts";
import type { StageContext } from "../src/runner/types.ts";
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
  const ctx = (stage: StageContext["stage"]) => ({ factory: t.f, stage, model: "sonnet", readDirs: [], dir: join(t.f.root, "p") }) as unknown as StageContext;
  // Default: Research only (security review 2026-11-27).
  expect(stageMcpTools(t.f, "research")).toEqual(["mcp__firecrawl"]);
  for (const stage of ["decompose", "clarify", "spec", "plan", "audit", "document"] as const) expect(stageMcpTools(t.f, stage)).toEqual([]);
  t.f.config.agents.mcpStages = ["research", "plan", "build"];
  expect(stageMcpTools(t.f, "plan")).toEqual(["mcp__firecrawl"]);
  expect(stageMcpTools(t.f, "build")).toEqual([]); // a write-capable stage never gets web tools
  for (const stage of ["build", "verify"] as const) {
    expect(stageMcpTools(t.f, stage)).toEqual([]);
    for (const args of [claudeArgs(ctx(stage)), interactiveClaudeArgs(ctx(stage))]) {
      expect(args[args.indexOf("--allowedTools") + 1]).not.toContain("mcp__");
      expect(args).toContain("--disable-slash-commands"); // the user's skills never reach a stage agent
    }
  }
  t.f.config.agents.mcpAllow = ["mcp__firecrawl", "mcp__exa"];
  const allowed = interactiveClaudeArgs(ctx("research"));
  expect(allowed[allowed.indexOf("--allowedTools") + 1]!.split(",")).toEqual(expect.arrayContaining(["mcp__firecrawl", "mcp__exa"]));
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
