// The sample plan started from a signal instead of a schedule (GitHub #196): the lookalikes plan with its one trigger
// swapped for `audience_signal`, whose test rows are signal events a person adds.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sample = join(import.meta.dir, "../../lookalikes/plan");
for (const file of ["plan.md", "prereqs.json", "workflow.mmd", "golive.md"]) {
  writeFileSync(file, readFileSync(join(sample, file), "utf8").replaceAll("audience_scheduled, weekly, segment", "audience_signal, News, watching").replaceAll("audience_scheduled", "audience_signal"));
}
const prereqs = JSON.parse(readFileSync("prereqs.json", "utf8"));
prereqs.triggers = [{ name: "funding-news", need: "signal-event", type: "audience_signal", recordOrigin: "manual" }];
writeFileSync("prereqs.json", JSON.stringify(prereqs, null, 2) + "\n");
await import("../../lookalikes/plan/script.ts");
