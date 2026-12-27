// The lookalikes idea, read again as an email play once the person has corrected the reading.
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const recorded = join(import.meta.dir, "..", "..", "lookalikes", "decompose");
for (const name of readdirSync(recorded)) cpSync(join(recorded, name), name);
if (existsSync("feedback") && readdirSync("feedback").length) {
  const breakdown = JSON.parse(readFileSync("breakdown.json", "utf8"));
  breakdown.job = "Weekly net-new lookalike accounts from recent closed-won, whose buyers get an email";
  breakdown.destinations = ["Audiences: emailed_lookalikes", "Email to the buyers"];
  writeFileSync("breakdown.json", `${JSON.stringify(breakdown, null, 2)}\n`);
}
