// The lookalikes plan without its last step: the idea asks for the AEs to get the companies, and nothing tells them.
import { cpSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { graphRow } from "../../plan-table.ts";

const plan = join(import.meta.dir, "..", "..", "lookalikes", "plan");
for (const name of readdirSync(plan)) if (name !== "script.ts") cpSync(join(plan, name), name);
const change = (file: string, edits: [string, string][]) => {
  let text = readFileSync(file, "utf8");
  for (const [from, to] of edits) {
    if (!text.includes(from)) throw new Error(`the lookalikes ${file} no longer has: ${from}`);
    text = text.replace(from, to);
  }
  writeFileSync(file, text);
};
change("plan.md", [
  ["11. Rep task to seed AE.", "11. Run output. Companies stay in the review audience; a task or message to the AEs is left for a later version."],
  [" Keep the review card and AE assignment on the task, not in record fields.", " Keep the review card in the run output, not in record fields."],
]);
const graph = graphRow(readFileSync("plan.md", "utf8"), "Audiences: pending_ae_review", { "Goes to": "Run output: held:pending_ae_review" });
writeFileSync("plan.md", graphRow(graph, "Rep task: seed AE", null));
change("workflow.mmd", [["  WA --> AE[Rep task: seed AE]", "  WA --> OUT[Run output: held:pending_ae_review]"]]);
await import("../../lookalikes/plan/script.ts");
