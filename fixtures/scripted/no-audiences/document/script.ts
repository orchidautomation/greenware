// Scripted Document: the briefs name this play's own fields and workflow, as an agent writing them would.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseRef } from "../../../../src/core/play.ts";

const { client, id } = parseRef(process.env.GW_PLAY ?? "");
const published = JSON.parse(readFileSync("published.json", "utf8")) as { workflowId?: string };
for (const name of readdirSync("deliverables/briefs")) {
  const file = `deliverables/briefs/${name}`;
  writeFileSync(file, readFileSync(file, "utf8").replaceAll("<play>", id).replaceAll("<client>", client).replaceAll("<workflow>", published.workflowId ?? "<workflow>"));
}

// The admin brief names every field the plan writes: add a row for any the recording doesn't know (a test may add fields).
const admin = "deliverables/briefs/crm-admin.md";
const prereqs = existsSync("prereqs.json") ? (JSON.parse(readFileSync("prereqs.json", "utf8")) as { fields?: Array<{ entityType: string; name: string; dataType?: string; purpose: string }> }) : {};
const text = readFileSync(admin, "utf8");
const missing = (prereqs.fields ?? []).filter((f) => !text.includes(f.name));
if (missing.length) {
  const rows = missing.map((f) => `| \`${f.name}\` (${f.entityType}) | ${f.dataType ?? "text"} | ${f.purpose} |`).join("\n");
  writeFileSync(admin, text.replace(/\n+## Created vs updated/, `\n${rows}\n\n## Created vs updated`));
}
