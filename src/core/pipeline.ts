import type { StageId } from "./schemas.ts";

/** Clay command classes enforced by clayx (see src/clay/classes.ts). */
/** segment: create/update a [GREENWARE] saved audience (free; no records change). */
/** schema: add a [GREENWARE] Audiences field (people, or the engine applying an approved Gate A setup). */
export type ClayClass = "read" | "segment" | "schema" | "build" | "spend" | "gated" | "never";

export interface StageDef {
  id: StageId;
  title: string;
  /** Prompt file under prompts/stages/. Gates have none. */
  prompt?: string;
  /** Model tier from factory.yaml models. */
  tier: "strong" | "mid";
  /** Clay command classes this stage may run through clayx. */
  clay: ClayClass[];
  /** Artifacts the stage must produce (validated in validate.ts). */
  outputs: string[];
  /** True when the stage is a human gate, not an agent run. */
  gate?: "A" | "B";
  /** Slice that implements it; stages not yet built stop the play as blocked. */
  implemented: boolean;
  /** Deterministic engine step (no agent), e.g. Publish. */
  system?: boolean;
}

export const PIPELINE: StageDef[] = [
  { id: "decompose", title: "Decompose", prompt: "decompose.md", tier: "strong", clay: ["read"], outputs: ["breakdown.md", "breakdown.json"], implemented: true },
  { id: "clarify", title: "Clarify", prompt: "clarify.md", tier: "strong", clay: ["read"], outputs: ["questions.json"], implemented: true },
  { id: "research", title: "Research", prompt: "research.md", tier: "mid", clay: ["read", "segment"], outputs: ["research.md", "requirements.json"], implemented: true },
  { id: "spec", title: "Spec + Contract", prompt: "spec.md", tier: "strong", clay: ["read", "segment"], outputs: ["spec.md", "contract.json"], implemented: true },
  { id: "plan", title: "Plan", prompt: "plan.md", tier: "strong", clay: ["read", "segment"], outputs: ["plan.md", "workflow.mmd", "prereqs.json"], implemented: true },
  { id: "gate_a", title: "Gate A", tier: "strong", clay: ["read", "segment", "schema"], outputs: [], gate: "A", implemented: true },
  { id: "build", title: "Build", prompt: "build.md", tier: "mid", clay: ["read", "segment", "build"], outputs: ["build.json", "build.md"], implemented: true },
  { id: "verify", title: "Verify", prompt: "verify.md", tier: "mid", clay: ["read", "segment", "build", "spend"], outputs: ["verification.json", "verification.md"], implemented: true },
  { id: "audit", title: "Audit", prompt: "audit.md", tier: "mid", clay: ["read"], outputs: ["audit.json", "audit.md"], implemented: true },
  { id: "gate_b", title: "Gate B", tier: "strong", clay: [], outputs: [], gate: "B", implemented: true },
  { id: "publish", title: "Publish", tier: "mid", clay: ["read", "gated"], outputs: ["published.json", "ops.md"], implemented: true, system: true },
  { id: "document", title: "Document", prompt: "document.md", tier: "mid", clay: ["read"], outputs: ["deliverables/README.md"], implemented: true },
];

export function stageDef(id: StageId): StageDef {
  const s = PIPELINE.find((p) => p.id === id);
  if (!s) throw new Error(`Unknown stage ${id}`);
  return s;
}

export function nextStage(id: StageId): StageId | null {
  const i = PIPELINE.findIndex((p) => p.id === id);
  return PIPELINE[i + 1]?.id ?? null;
}

/** Short column labels for boards. */
export const STAGE_SHORT: Record<StageId, string> = {
  decompose: "DEC",
  clarify: "CLA",
  research: "RES",
  spec: "SPC",
  plan: "PLN",
  gate_a: "A",
  build: "BLD",
  verify: "VER",
  audit: "AUD",
  gate_b: "B",
  publish: "PUB",
  document: "DOC",
};

/**
 * Whether a stage gets the factory's MCP (web) tools: it must be listed in agents.mcpStages and must not
 * be able to build, spend or publish in Clay. Such a stage also may not read record contents (clayx).
 */
export function webEnabledStage(config: { agents: { mcpAllow: string[]; mcpStages: string[] } }, stage: string): boolean {
  if (!config.agents.mcpAllow.length || !config.agents.mcpStages.includes(stage)) return false;
  const def = PIPELINE.find((p) => p.id === stage);
  return !!def && !def.clay.some((c) => c === "build" || c === "spend" || c === "gated");
}
