import type { Factory } from "./factory.ts";
import { stageDef } from "./pipeline.ts";
import { AGENT_KEYS, AGENT_STAGES, type AgentKey, DEFAULT_EFFORT, DEFAULT_MODELS, type Effort, type StageId, type Tier } from "./schemas.ts";

/** One resolved setting and the factory.yaml key it came from ("default" when none set it). */
export interface Resolved<T> {
  value: T;
  source: string;
}

export interface AgentSettings {
  agent: AgentKey;
  tier: Tier;
  model: Resolved<string>;
  effort: Resolved<Effort>;
}

const OTHER_TIERS: Record<Exclude<AgentKey, (typeof AGENT_STAGES)[number]>, Tier> = { onboarding: "strong", shortlist: "mid", maestro: "mid" };

function tierOf(agent: AgentKey): Tier {
  return agent in OTHER_TIERS ? OTHER_TIERS[agent as keyof typeof OTHER_TIERS] : stageDef(agent as (typeof AGENT_STAGES)[number]).tier;
}

/**
 * The model and --effort an agent runs with: its own key in factory.yaml `models` / `agents.effort`, else
 * its tier's, else the built-in default. Every agent the factory starts takes its settings from here.
 */
export function agentSettings(f: Factory, agent: AgentKey): AgentSettings {
  const tier = tierOf(agent);
  const { models } = f.config;
  const { effort } = f.config.agents;
  const model: Resolved<string> =
    models[agent] !== undefined
      ? { value: models[agent], source: `models.${agent}` }
      : models[tier] !== undefined
        ? { value: models[tier], source: `models.${tier} (tier)` }
        : { value: DEFAULT_MODELS[tier], source: "default" };
  let eff: Resolved<Effort>;
  if (effort[agent] !== undefined) eff = { value: effort[agent], source: `agents.effort.${agent}` };
  // Before `onboarding` existed, client research read `research`; keep honouring it until onboarding is set.
  else if (agent === "onboarding" && effort.research !== undefined) eff = { value: effort.research, source: "agents.effort.research (legacy; set onboarding)" };
  else if (effort[tier] !== undefined) eff = { value: effort[tier], source: `agents.effort.${tier} (tier)` };
  else eff = { value: DEFAULT_EFFORT[tier], source: "default" };
  return { agent, tier, model, effort: eff };
}

/** A pipeline stage as an agent key; gates and Publish run no agent. */
export function stageAgent(stage: StageId): AgentKey {
  if (!(AGENT_STAGES as readonly string[]).includes(stage)) throw new Error(`Stage ${stage} runs no agent`);
  return stage as AgentKey;
}

/** Every agent's settings, pipeline stages first. */
export function allAgentSettings(f: Factory): AgentSettings[] {
  return AGENT_KEYS.map((a) => agentSettings(f, a));
}

/** `gw models`: a table of what each agent runs with and why. */
export function renderAgentSettings(f: Factory): string {
  const rows = [["agent", "tier", "model", "from", "effort", "from"], ...allAgentSettings(f).map((s) => [s.agent, s.tier, s.model.value, s.model.source, s.effort.value, s.effort.source])];
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join("  ")).join("\n");
}
