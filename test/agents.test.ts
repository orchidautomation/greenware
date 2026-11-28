import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSettings, allAgentSettings, renderAgentSettings } from "../src/core/agents.ts";
import { FactoryError, loadFactory } from "../src/core/factory.ts";
import { shortlistArgs } from "../src/core/functions.ts";
import { researchArgs } from "../src/core/onboard.ts";
import { PIPELINE } from "../src/core/pipeline.ts";
import { createPlay } from "../src/core/play.ts";
import { AGENT_STAGES } from "../src/core/schemas.ts";
import { maestroArgs } from "../src/herdr/maestro.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory | undefined;
let dirs: string[] = [];
afterEach(() => {
  t?.cleanup();
  t = undefined;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** A factory folder holding exactly this factory.yaml. */
function factoryWith(yaml: string) {
  const root = mkdtempSync(join(tmpdir(), "gw-agents-"));
  dirs.push(root);
  writeFileSync(join(root, "factory.yaml"), yaml);
  return root;
}

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

// What `gw init` wrote up to v0.7.0.
const V070_FACTORY = `schema: greenware.factory/v1
runner: scripted
clay: twin
maxClarifyRounds: 2
maxQuestionsPerRound: 5
maxStageAttempts: 2
maxBuildLoops: 3
maxCreditsPerPlay: 500
models:
  strong: opus
  mid: sonnet
agents:
  mcpAllow:
    - mcp__firecrawl
  effort:
    strong: medium
    mid: medium
  mcpStages:
    - research
herdr:
  stageTimeoutMs: 2700000
  maestro: true
`;

test("an agent's own key wins over its tier, for model and effort", () => {
  const f = loadFactory(
    factoryWith(`schema: greenware.factory/v1
models: { strong: opus, mid: sonnet, verify: haiku, maestro: opus }
agents:
  effort: { mid: low, verify: high, shortlist: max }
`),
  );
  const verify = agentSettings(f, "verify");
  expect(verify.model).toEqual({ value: "haiku", source: "models.verify" });
  expect(verify.effort).toEqual({ value: "high", source: "agents.effort.verify" });
  const build = agentSettings(f, "build");
  expect(build.model).toEqual({ value: "sonnet", source: "models.mid (tier)" });
  expect(build.effort).toEqual({ value: "low", source: "agents.effort.mid (tier)" });
  expect(agentSettings(f, "decompose").model.value).toBe("opus");
  expect(agentSettings(f, "decompose").effort).toEqual({ value: "medium", source: "default" }); // strong effort unset
  expect(agentSettings(f, "maestro").model.value).toBe("opus");
  expect(agentSettings(f, "shortlist").effort.value).toBe("max");
});

test("a key that names no agent or tier fails factory.yaml with the valid keys", () => {
  const typo = factoryWith(`schema: greenware.factory/v1
models: { verfy: haiku }
`);
  expect(() => loadFactory(typo)).toThrow(FactoryError);
  expect(() => loadFactory(typo)).toThrow(/models\.verfy: unknown key "verfy"; use strong or mid, a stage \(decompose, .*document\) or onboarding, shortlist, maestro/);
  // Gates and Publish run no agent: an effort for them would silently do nothing.
  expect(() => loadFactory(factoryWith(`schema: greenware.factory/v1
agents:
  effort: { gate_a: high }
`))).toThrow(/agents\.effort\.gate_a: unknown key/);
  expect(() => loadFactory(factoryWith(`schema: greenware.factory/v1
agents:
  effort: { verify: extreme }
`))).toThrow(/agents\.effort\.verify:/);
});

test("a v0.7.0 factory.yaml still loads and runs every agent as before", () => {
  const f = loadFactory(factoryWith(V070_FACTORY));
  for (const s of allAgentSettings(f)) {
    expect(s.model.value).toBe(s.tier === "strong" ? "opus" : "sonnet");
    expect(s.effort.value).toBe("medium");
    expect(s.model.source).toBe(`models.${s.tier} (tier)`);
  }
  // Before this change, onboarding ran on the strong model and shortlist and maestro on mid.
  expect(agentSettings(f, "onboarding").tier).toBe("strong");
  expect(agentSettings(f, "shortlist").tier).toBe("mid");
  expect(agentSettings(f, "maestro").tier).toBe("mid");
});

test("a factory.yaml without models or agents gets the built-in defaults, labelled default", () => {
  const f = loadFactory(factoryWith("schema: greenware.factory/v1\n"));
  expect(agentSettings(f, "spec").model).toEqual({ value: "opus", source: "default" });
  expect(agentSettings(f, "audit").model).toEqual({ value: "sonnet", source: "default" });
  expect(agentSettings(f, "audit").effort).toEqual({ value: "medium", source: "default" });
});

test("gw init writes the tier models and effort so factory.yaml shows them", () => {
  t = tempFactory();
  const yaml = readFileSync(join(t.f.root, "factory.yaml"), "utf8");
  expect(yaml).toContain("models:\n  strong: opus\n  mid: sonnet");
  expect(yaml).toContain("effort:\n    strong: medium\n    mid: medium");
  expect(agentSettings(loadFactory(t.f.root), "plan").model.source).toBe("models.strong (tier)");
});

test("effort.research: the Research stage's key; client research honours it only until onboarding is set", () => {
  const legacy = loadFactory(factoryWith(V070_FACTORY.replace("    mid: medium\n", "    mid: medium\n    research: high\n")));
  expect(agentSettings(legacy, "research").effort).toEqual({ value: "high", source: "agents.effort.research" });
  expect(agentSettings(legacy, "onboarding").effort).toEqual({ value: "high", source: "agents.effort.research (legacy; set onboarding)" });
  expect(flag(researchArgs(legacy, "opus"), "--effort")).toBe("high"); // unchanged from v0.7.0

  const split = loadFactory(factoryWith(V070_FACTORY.replace("    mid: medium\n", "    mid: medium\n    research: high\n    onboarding: low\n")));
  expect(agentSettings(split, "research").effort.value).toBe("high");
  expect(agentSettings(split, "onboarding").effort).toEqual({ value: "low", source: "agents.effort.onboarding" });
  expect(flag(researchArgs(split, "opus"), "--effort")).toBe("low");
});

test("onboarding, the shortlist and the maestro run with their own keys", () => {
  t = tempFactory();
  t.f.config.models = { ...t.f.config.models, maestro: "haiku", onboarding: "sonnet", shortlist: "opus" };
  t.f.config.agents.effort = { ...t.f.config.agents.effort, maestro: "low", onboarding: "xhigh", shortlist: "high" };
  const m = maestroArgs(t.f, createPlay(t.f, "acme", "lookalikes"));
  expect(flag(m, "--model")).toBe("haiku");
  expect(flag(m, "--effort")).toBe("low");
  expect(flag(researchArgs(t.f, agentSettings(t.f, "onboarding").model.value), "--model")).toBe("sonnet");
  expect(flag(researchArgs(t.f, "opus"), "--effort")).toBe("xhigh");
  expect(flag(shortlistArgs(t.f, agentSettings(t.f, "shortlist").model.value), "--model")).toBe("opus");
  expect(flag(shortlistArgs(t.f, "sonnet"), "--effort")).toBe("high");
});

test("the maestro now gets an effort: its tier's when it has no key", () => {
  t = tempFactory();
  t.f.config.agents.effort = { strong: "high", mid: "low" };
  expect(flag(maestroArgs(t.f, createPlay(t.f, "acme", "lookalikes")), "--effort")).toBe("low");
});

test("agent stage keys are exactly the pipeline stages that run an agent", () => {
  const agentStages: string[] = PIPELINE.filter((s) => s.prompt && !s.gate && !s.system).map((s) => s.id);
  expect([...AGENT_STAGES] as string[]).toEqual(agentStages);
});

test("gw models lists every agent with its model, effort and where each came from", () => {
  const f = loadFactory(
    factoryWith(`schema: greenware.factory/v1
models: { strong: opus, verify: haiku }
`),
  );
  const lines = renderAgentSettings(f).split("\n");
  expect(lines[0]).toMatch(/^agent\s+tier\s+model\s+from\s+effort\s+from$/);
  expect(lines).toHaveLength(1 + 12); // 9 agent stages + onboarding, shortlist, maestro
  expect(lines.find((l) => l.startsWith("verify"))).toMatch(/^verify\s+mid\s+haiku\s+models\.verify\s+medium\s+default$/);
  expect(lines.find((l) => l.startsWith("build"))).toMatch(/^build\s+mid\s+sonnet\s+default\s+medium\s+default$/);
  expect(lines.find((l) => l.startsWith("maestro"))).toMatch(/^maestro\s+mid\s+sonnet/);
});
