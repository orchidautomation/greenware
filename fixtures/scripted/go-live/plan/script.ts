// The lookalikes plan, tested at 25 similar companies a customer and unscheduled, and going live at 500, daily.
import { appendFileSync, cpSync, readdirSync } from "node:fs";
import { join } from "node:path";

const plan = join(import.meta.dir, "..", "..", "lookalikes", "plan");
for (const name of readdirSync(plan)) if (name !== "script.ts") cpSync(join(plan, name), name);
await import("../../lookalikes/plan/script.ts");
const schedule = { recurrenceType: "simple", value: { periodUnit: "daily", startDate: "2027-01-04T09:00:00Z", timezone: "America/New_York" } };
// After the sample's own edit, which switches the run mode from test to live.
appendFileSync("golive.md", `- node "Find similar companies" tools.0.inputMappingConfig.limit.value: 25 → 500
- trigger audience_scheduled scheduleConfig: null → ${JSON.stringify(schedule)}
`);
