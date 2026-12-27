// Scripted Plan: cite the person's answers and map the client's standards, as a planner does (the recorded plan predates both).
import { readFileSync, writeFileSync } from "node:fs";
import { standardsIn } from "../../../../src/core/standards.ts";
import { citeAnswersInPlan } from "../../cite-answers.ts";

/** Where this plan applies each core standard (the node numbers are plan.md's Primitives). */
const NODES: Record<string, string> = {
  "customer.definition": "node 4, [GREENWARE] suppress",
  "reach.company.exclude": "node 4, [GREENWARE] suppress",
  "icp.company.default": "node 5, Hard ICP filters",
  "persona.default": "node 8, Find buyers by persona (max 3)",
  "reach.person.exclude": "node 8, Find buyers by persona (max 3)",
};
const standards = standardsIn(".");
if (standards.length) {
  const rows = standards.map((s) => `| \`${s.key}\` | ${NODES[s.key] ?? `n/a: the scripted plan has no node for ${s.key}`} | |`);
  writeFileSync("plan.md", `${readFileSync("plan.md", "utf8").trimEnd()}\n\n## Standards\n| Standard | Implementation | Note |\n|---|---|---|\n${rows.join("\n")}\n`);
}
citeAnswersInPlan();
