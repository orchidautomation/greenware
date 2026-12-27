// The lookalikes plan, tested at 25 similar companies a customer and unscheduled, and going live at 500, daily.
import { cpSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const plan = join(import.meta.dir, "..", "..", "lookalikes", "plan");
for (const name of readdirSync(plan)) if (name !== "script.ts") cpSync(join(plan, name), name);
await import("../../lookalikes/plan/script.ts");
const schedule = { recurrenceType: "simple", value: { periodUnit: "daily", startDate: "2027-01-04T09:00:00Z", timezone: "America/New_York" } };
writeFileSync("golive.md", `# Go-live

- node "Find similar companies" tools.0.inputMappingConfig.limit.value: 25 → 500
- trigger audience_scheduled scheduleConfig: null → ${JSON.stringify(schedule)}
`);
