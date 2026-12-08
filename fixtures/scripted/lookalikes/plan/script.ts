import { readFileSync, writeFileSync } from "node:fs";
import { parseRef } from "../../../../src/core/play.ts";
import { standardsIn } from "../../../../src/core/standards.ts";
import { citeAnswersInPlan } from "../../cite-answers.ts";

const { id } = parseRef(process.env.GW_PLAY ?? "");
for (const file of ["plan.md", "prereqs.json"]) {
  writeFileSync(file, readFileSync(file, "utf8").replaceAll("{{ledgerPlay}}", id));
}

/** Where the sample plan applies each core standard (the node numbers are plan.md's Primitives). */
const NODES: Record<string, [string, string]> = {
  "customer.definition": ["node 4, Suppression check (`t_suppress`)", "customers are suppressed before any paid node"],
  "reach.company.exclude": ["node 4, Suppression check (`t_suppress`)", "fails closed; customers, open opps, partners and competitors never reach node 8"],
  "icp.company.default": ["node 5, Hard ICP filters", "failures route to Audiences: rejected"],
  "persona.default": ["node 8, Find buyers by persona (max 3)", "the default titles are the persona"],
  "reach.person.exclude": ["node 8, Find buyers by persona (max 3)", "runs only on accounts that passed suppression"],
};

// A plan maps every standard the client has (the plan prompt's `## Standards`), and has no such section without them.
const standards = standardsIn(".");
if (standards.length) {
  const rows = standards.map((s) => {
    const [node, note] = NODES[s.key] ?? [`n/a: the scripted sample plan has no node for ${s.key}`, ""];
    return `| \`${s.key}\` | ${node} | ${note} |`;
  });
  const plan = readFileSync("plan.md", "utf8");
  writeFileSync("plan.md", `${plan.trimEnd()}\n\n## Standards\n| Standard | Implementation | Note |\n|---|---|---|\n${rows.join("\n")}\n`);
}
citeAnswersInPlan();
