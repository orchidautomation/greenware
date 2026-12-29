import { answerOf, clayx } from "../clay/clayx.ts";
import { draftFacts } from "./draft-reach.ts";
import { type Factory, loadClient } from "./factory.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { playDir, refString } from "./play.ts";
import { stepKey } from "./plan-graph.ts";
import { plannedSteps } from "./plan-match.ts";
import { planSends } from "./plan-sends.ts";
import { readOnlyCommand } from "./read-only-functions.ts";
import type { PlayState } from "./schemas.ts";
import { declaredSends, draftSends } from "./send-to.ts";
import { catalogNames, declaredWriteSwitches } from "./standard-constraints.ts";

/**
 * Plan refuses `nobody` on a step that calls a function Greenware can't judge, so the plan is right before the first
 * Gate A instead of after Build (GitHub #464). It judges each explicitly cited function the way Build does, through
 * the same reader, and leaves steps that only name a function to Build.
 */
export function planNobodyFunctionErrors(f: Factory, play: PlayState): string[] {
  if (play.deliverable !== "workflow") return [];
  const dir = playDir(f, play);
  const planFile = join(dir, "plan.md");
  if (!existsSync(planFile)) return [];
  const plan = readFileSync(planFile, "utf8");
  const declared = declaredSends(dir);
  if (declared === "unknown") return [];
  const says = new Map(declared.map((d) => [stepKey(d.step), d]));
  const names = catalogNames(dir);
  const sends = planSends({
    plan,
    told: new Set(declared.filter((d) => d.gets && d.declares).map((d) => d.step)),
    switches: declaredWriteSwitches(dir),
    functions: names,
    twin: f.config.clay !== "live",
  });
  const steps = plannedSteps({ plan, sends, functions: names, twin: f.config.clay !== "live" }) ?? [];
  const cited = /(?<![A-Za-z0-9_])((?:t|wf|c)_[A-Za-z0-9][A-Za-z0-9_-]*)(?![A-Za-z0-9_])/g;
  const facts = draftFacts(f, play, (args) => {
    try {
      return answerOf(clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play, mode: f.config.clay }));
    } catch {
      return undefined; // unread, so Greenware can't tell what it does
    }
  });
  const errors: string[] = [];
  for (const step of steps) {
    if (says.get(step.key)?.declares !== "nobody") continue;
    const text = step.whole ?? "";
    const ids = [...new Set([...text.matchAll(cited)].map((m) => m[1]!))].filter((id) => step.functions.includes(id));
    for (const id of ids) {
      const node = id.startsWith("wf_")
        ? { id: "nd_planfn", name: "Plan function", nodeType: "subworkflow_call", subworkflowId: id }
        : { id: "nd_planfn", name: "Plan function", nodeType: "tool", tools: [{ toolType: "clay_function", tableId: id.startsWith("t_") ? `function:${id}` : id }] };
      const graph = { summary: { workflowId: "wf_planfn", triggers: [], edges: [] }, nodes: [node] };
      const { errors: bad } = draftSends({ graph, facts, says: new Map([["plan function", { kind: "nobody", says: "nobody", byDefault: false }]]), ref: refString(play) });
      if (!bad.length) continue;
      const why = bad[0]!.replace(/^"Plan function" /, "").replace(/\. Take that out of the step.*$/s, "").replace(/\. Take the step out.*$/s, "");
      const vouch = id.startsWith("t_") || id.startsWith("c_") ? ` If it only reads, a person can vouch for it first: ${readOnlyCommand(play.client, id, play.id)}.` : "";
      errors.push(`plan.md "## Graph": "${step.name}" says \`nobody\` and calls ${id}, and Greenware can't tell that it only reads: ${why}. Say who gets it in the row, or name the step and its type for what it does.${vouch}`);
    }
  }
  return [...new Set(errors)];
}

