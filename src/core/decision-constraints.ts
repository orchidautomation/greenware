import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseMermaid } from "./briefs.ts";
import { constraintDecisionsIn, parseConstraintValue } from "./decisions.ts";
import { readPlan } from "./plan-people.ts";
import {
  catalogNames,
  checkPrecedes,
  checkRequiresInput,
  checkWriteSwitch,
  type ConstraintOwner,
  primitiveNodes,
} from "./standard-constraints.ts";

/**
 * Machine-checkable client decisions (ORCHID-430): a decision keyed `constraint.<slug>` whose value is a JSON
 * object with `requiresInput`, `precedes` or `writeSwitch` is checked against Plan's artifacts exactly as the
 * same shape on a standard is. No mapping row is required: a decision has no `## Standards` row to quote it in.
 * Decisions without that key remain context; decisions.md says so.
 */
export function checkDecisionConstraints(dir: string): string[] {
  const { decisions, problem } = constraintDecisionsIn(dir);
  if (problem) return [`client decisions can't be checked: ${problem}. Restore the play's context snapshot from the plan run, or reject to Plan so it is written again`];
  if (!decisions.length) return [];
  const planFile = join(dir, "plan.md");
  // Plan's own missing-artifact error names plan.md; there is no plan to check against here.
  if (!existsSync(planFile)) return [];
  const planText = readPlan(planFile);
  const nodes = primitiveNodes(planText);
  const names = catalogNames(dir);
  const mmdFile = join(dir, "workflow.mmd");
  const graph = existsSync(mmdFile) ? parseMermaid(readFileSync(mmdFile, "utf8")) : null;
  const errors: string[] = [];
  for (const d of decisions) {
    const parsed = parseConstraintValue(d.key, d.value);
    if (!parsed.ok) {
      errors.push(`decisions.jsonl: decision \`${d.key}\` can't be checked: ${parsed.problem}. Fix it with gw client decide`);
      continue;
    }
    const owner: ConstraintOwner = { key: d.key, kind: "decision" };
    const label = `decision \`${d.key}\``;
    for (const c of parsed.constraint.requiresInput ?? []) checkRequiresInput(owner, c, planText, nodes, names, errors);
    for (const c of parsed.constraint.precedes ?? []) checkPrecedes(owner, c, nodes, graph, names, errors);
    for (const w of parsed.constraint.writeSwitch ?? []) checkWriteSwitch({ ...w, label }, dir, planText, nodes, names, errors);
  }
  return errors;
}
