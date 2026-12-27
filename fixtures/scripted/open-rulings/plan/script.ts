// The lookalikes plan with two decisions left for the person, as real planners leave them.
import { cpSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const plan = join(import.meta.dir, "..", "..", "lookalikes", "plan");
for (const name of readdirSync(plan)) if (name !== "script.ts") cpSync(join(plan, name), name);
await import("../../lookalikes/plan/script.ts");
const prereqs = JSON.parse(readFileSync("prereqs.json", "utf8"));
prereqs.decisions = [
  {
    id: "seed-cap",
    question: "How many similar companies may one won company bring in?",
    recommended: "cap-25",
    options: [
      { id: "cap-25", action: "approve", what: "At most 25 for each won company" },
      { id: "no-cap", action: "later", what: "No cap. The cost has no upper bound then, so this is replanned" },
    ],
  },
  {
    id: "no-owner",
    question: "What happens to a company whose won account has no active AE?",
    recommended: "leave-out",
    options: [
      { id: "leave-out", action: "approve", what: "Leave its similar companies out of the list" },
      { id: "manager", action: "later", what: "Give it to the sales manager. That needs a field Clay doesn't have yet" },
    ],
  },
];
writeFileSync("prereqs.json", JSON.stringify(prereqs, null, 2));
