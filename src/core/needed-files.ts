import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT } from "./factory.ts";
import { gateArtifacts } from "./gates.ts";
import { pipelineFor } from "./pipeline.ts";
import type { Deliverable, StageId } from "./schemas.ts";

/** A play file that a stage's prompt names: `plan.md`, `deliverables/README.md`. */
const NAMED = /`([\w.-]+(?:\/[\w.-]+)*\.[a-z]+)`/g;

/** A stage and those after it; none in a play that hasn't got it. */
const madeFrom = (kind: Deliverable, stage: StageId) => { const route = pipelineFor(kind); const at = route.findIndex((s) => s.id === stage); return at < 0 ? [] : route.slice(at); };

/**
 * The files a play can't go on without, on this computer or on another one that has it through git (ORCHID-772): what a
 * gate is bound to, what a stage must write, and what a stage after Build is told to read. Taken from where each of
 * those is said, so a gate or a prompt that names one more file needs nothing here.
 */
export function neededFiles(kind: Deliverable): Set<string> {
  const told = madeFrom(kind, "verify").flatMap((s) => (s.prompt ? [...readFileSync(join(PACKAGE_ROOT, "prompts", "stages", s.prompt), "utf8").matchAll(NAMED)].map((m) => m[1]!) : []));
  return new Set([...gateArtifacts(kind, "A", true).map((x) => x.replace(/\?$/, "")), ...pipelineFor(kind).flatMap((s) => s.outputs), ...gateArtifacts(kind, "B", true), ...told]);
}
