// The lookalikes plan of a client who saved a do-not-contact list: the companies go to a rep, so without the list's step
// Plan is refused, so the script plans it when the client has the list, as the Plan prompt says.
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
const name = "do-not-contact";
const state = JSON.parse(readFileSync("state.json", "utf8"));
const listed = existsSync(`.greenware/context/client/suppression/${name}.csv`) && !state.withoutLists?.[name];
change("plan.md", [
  ...(listed ? [["11. Rep task to seed AE.", `11. Rep task to seed AE.\n12. Code: [GREENWARE] suppress: ${name}; inputs: \`$.domain\`. It runs right after the trigger, before every other step.\n13. Conditional: Cleared by the opt-out list?; inputs: \`$.clear\` of 12. True goes on; the default route stops.`]] as [string, string][] : []),
  ["1. Trigger: audience_scheduled, weekly, segment \"Closed-won last 45d\".", "1. Trigger: audience_scheduled, weekly, segment \"Closed-won last 45d\"; outputs: `$.domain`."],
  ...(listed ? [
    ["| audience_scheduled | trigger | Find similar companies | — |", `| audience_scheduled | trigger | [GREENWARE] suppress: ${name} | — |
| [GREENWARE] suppress: ${name} | code | Cleared by the opt-out list? | — |
| Cleared by the opt-out list? | conditional | Find similar companies, [GREENWARE] stopped by the opt-out list | — |
| [GREENWARE] stopped by the opt-out list | code | — | — |`],
  ] as [string, string][] : []),
]);
await import("../../lookalikes/plan/script.ts");
