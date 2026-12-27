// Scripted Plan: cite the person's answers and map the client's standards, as a planner does (the recorded plan predates both).
import { readFileSync, writeFileSync } from "node:fs";
import { standardsIn } from "../../../../src/core/standards.ts";
import { citeAnswersInPlan } from "../../cite-answers.ts";
import { emailLists, otherLists } from "../lists.ts";

/** Where this plan applies each core standard (the node numbers are plan.md's Primitives). */
const NODES: Record<string, string> = {
  "customer.definition": "node 4, [GREENWARE] suppress",
  "reach.company.exclude": "node 4, [GREENWARE] suppress",
  "icp.company.default": "node 5, Hard ICP filters",
  "persona.default": "node 8, Find buyers by persona (max 3)",
  "reach.person.exclude": "node 8, Find buyers by persona (max 3)",
};
// The recorded plan applies the customers list. Every other list of companies the client saved is checked right after it.
const lists = otherLists();
if (lists.length) {
  const steps = ["customers", ...lists].map((x) => `[GREENWARE] suppress: ${x}`);
  const rule = "Not suppressed, hard ICP filters, fit >= 70";
  const last = `| ${steps[0]} | code | ${rule} | — |`;
  const text = readFileSync("plan.md", "utf8");
  if (!text.includes(last)) throw new Error(`the no-audiences plan no longer has: ${last}`);
  const chain = steps.map((x, i) => `| ${x} | code | ${steps[i + 1] ?? rule} | — |`).join("\n");
  const notes = lists.map((x, i) => `${12 + i}. Code: [GREENWARE] suppress: ${x}, the handler from suppression/${x}.py, verbatim; inputs: \`$.domain\`; outputs: \`$.clear\`, \`$.suppressed\`, \`$.reason\`. It runs right after 4, and 5 needs \`clear\` from it too.`).join("\n");
  writeFileSync("plan.md", text.replace(last, () => chain).replace("\n\n## Graph", () => `\n${notes}\n\n## Graph`));
}
const emails = emailLists();
if (emails.length) {
  const text = readFileSync("plan.md", "utf8");
  const after = /(## Graph\n+(?:\|.*\n)+)/;
  if (!after.test(text)) throw new Error("the no-audiences plan no longer has its graph");
  writeFileSync("plan.md", text.replace(after, (all) => `${all}\n${emails.map((x) => `Nothing to look up for the opt-out list ${x}: every row is a company, and buyers come back without an email`).join("\n")}\n`));
}
const standards = standardsIn(".");
if (standards.length) {
  const rows = standards.map((s) => `| \`${s.key}\` | ${NODES[s.key] ?? `n/a: the scripted plan has no node for ${s.key}`} | |`);
  writeFileSync("plan.md", `${readFileSync("plan.md", "utf8").trimEnd()}\n\n## Standards\n| Standard | Implementation | Note |\n|---|---|---|\n${rows.join("\n")}\n`);
}
citeAnswersInPlan();
