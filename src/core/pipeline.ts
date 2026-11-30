import type { Deliverable, StageId } from "./schemas.ts";

/** Clay command classes enforced by clayx (see src/clay/classes.ts). */
/** segment: create/update a [GREENWARE] saved audience (free; no records change). */
/** schema: add a [GREENWARE] Audiences field (people, or the engine applying an approved Gate A setup). */
/** testdata: add test rows to the play's own draft dataset (the one draft change Verify may make; it never edits the graph). */
export type ClayClass = "read" | "segment" | "sizing" | "schema" | "build" | "testdata" | "spend" | "gated" | "never";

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
  { id: "research", title: "Research", prompt: "research.md", tier: "mid", clay: ["read", "sizing"], outputs: ["research.md", "requirements.json"], implemented: true },
  { id: "spec", title: "Spec + Contract", prompt: "spec.md", tier: "strong", clay: ["read"], outputs: ["spec.md", "contract.json"], implemented: true },
  { id: "plan", title: "Plan", prompt: "plan.md", tier: "strong", clay: ["read", "sizing"], outputs: ["plan.md", "workflow.mmd", "prereqs.json"], implemented: true },
  { id: "gate_a", title: "Gate A", tier: "strong", clay: ["read", "segment", "schema"], outputs: [], gate: "A", implemented: true },
  { id: "build", title: "Build", prompt: "build.md", tier: "mid", clay: ["read", "segment", "build", "testdata"], outputs: ["build.json", "build.md"], implemented: true },
  { id: "verify", title: "Verify", prompt: "verify.md", tier: "mid", clay: ["read", "segment", "sizing", "testdata", "spend"], outputs: ["verification.json", "verification.md"], implemented: true },
  { id: "audit", title: "Audit", prompt: "audit.md", tier: "mid", clay: ["read"], outputs: ["audit.json", "audit.md"], implemented: true },
  { id: "gate_b", title: "Gate B", tier: "strong", clay: [], outputs: [], gate: "B", implemented: true },
  { id: "publish", title: "Publish", tier: "mid", clay: ["read", "gated"], outputs: ["published.json", "ops.md"], implemented: true, system: true },
  { id: "document", title: "Document", prompt: "document.md", tier: "mid", clay: ["read"], outputs: ["deliverables/README.md"], implemented: true },
];

export function stageDef(id: StageId, kind: Deliverable = "workflow"): StageDef {
  const s = pipelineFor(kind).find((p) => p.id === id);
  if (!s) throw new Error(`Unknown stage ${id}`);
  return s;
}

/** Kinds that build, test and publish one draft group as a workflow function (a routine then registers it). */
export function buildsFunction(kind: Deliverable): boolean {
  return kind === "function" || kind === "routine";
}

const base = (id: StageId) => PIPELINE.find((s) => s.id === id)!;
const FUNCTION_BUILD = [
  { ...base("gate_a"), clay: [] },
  { ...base("build"), prompt: "function-build.md", clay: ["read", "build"] },
  { ...base("verify"), prompt: "function-verify.md", clay: ["read", "testdata", "spend"] },
  base("gate_b"),
] satisfies StageDef[];
const ROUTES: Record<Deliverable, StageDef[]> = {
  workflow: PIPELINE,
  segment: [
    base("decompose"),
    { ...base("spec"), title: "Segment contract and count", prompt: "segment-spec.md", clay: ["read"], outputs: ["spec.md", "segment.json"] },
    { ...base("gate_a"), clay: ["read", "segment"], outputs: ["segment-saved.json", "ops.md"] },
  ],
  function: [
    base("decompose"),
    { ...base("spec"), prompt: "function-spec.md", clay: ["read"] },
    ...FUNCTION_BUILD,
    { ...base("publish"), title: "Publish as function", outputs: ["published.json", "ops.md"] },
  ],
  routine: [
    base("decompose"),
    { ...base("spec"), title: "Routine contract", prompt: "routine-spec.md", clay: ["read"], outputs: ["spec.md", "contract.json", "routine.json"] },
    ...FUNCTION_BUILD,
    { ...base("publish"), title: "Publish function and register routine", outputs: ["published.json", "ops.md"] },
  ],
  one_off_search: [
    base("decompose"),
    { ...base("spec"), title: "Search contract and size", prompt: "search-spec.md", clay: ["read", "sizing"], outputs: ["spec.md", "search.json"] },
    { ...base("gate_a"), clay: [] },
    { ...base("publish"), title: "Run search", clay: ["read", "sizing", "spend"], outputs: ["published.json", "ops.md", "deliverables/results.json"] },
  ],
};

export function pipelineFor(kind: Deliverable = "workflow"): readonly StageDef[] {
  return ROUTES[kind];
}

export function nextStage(id: StageId, kind: Deliverable = "workflow"): StageId | null {
  const route = pipelineFor(kind);
  const i = route.findIndex((p) => p.id === id);
  if (i === -1) throw new Error(`Stage ${id} is not in the ${kind} pipeline`);
  return route[i + 1]?.id ?? null;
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
