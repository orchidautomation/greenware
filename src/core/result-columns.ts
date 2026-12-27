import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BUILT_GRAPH } from "./built-graph.ts";

/**
 * What the README says is in deliverables/results.csv, on the one line Document writes for it:
 * Columns of `deliverables/results.csv`: `domain`, `status`, `buyers`. Null when it has no such line.
 */
export function readmeColumns(readme: string): string[] | null {
  const line = /^.*\bcolumns of `(?:deliverables\/)?results\.csv`:(.*)$/im.exec(readme)?.[1];
  return line === undefined ? null : [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
}

/** The outputs a step of the built workflow declares, from the engine's record of the build. None when there is no record of it. */
export function declaredOutputs(dir: string, nodeId: string): string[] {
  const path = join(dir, BUILT_GRAPH);
  if (!existsSync(path)) return [];
  const graph = JSON.parse(readFileSync(path, "utf8")) as { nodes?: { id?: unknown; outputSchema?: unknown }[] };
  const schema = (graph.nodes?.find((n) => n.id === nodeId)?.outputSchema ?? {}) as Record<string, unknown>;
  // Clay takes a JSON schema, or a plain map of field to type.
  const json = schema.type === "object" || (typeof schema.properties === "object" && schema.properties !== null);
  return Object.keys((json ? schema.properties : schema) ?? {});
}
