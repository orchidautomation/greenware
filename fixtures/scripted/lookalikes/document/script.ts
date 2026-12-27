// Scripted Document: the briefs name this play's own fields and workflow, as an agent writing them would.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseRef } from "../../../../src/core/play.ts";
import { declaredOutputs } from "../../../../src/core/result-columns.ts";
import { RESULT_NODE } from "../../../../src/core/validate.ts";

const { client, id } = parseRef(process.env.GW_PLAY ?? "");
const published = JSON.parse(readFileSync("published.json", "utf8")) as { workflowId?: string };
for (const name of readdirSync("deliverables/briefs")) {
  const file = `deliverables/briefs/${name}`;
  // The flow picture may be 80 columns wide, and a play named from its idea can have a 43-character id: shorten it there.
  const recorded = readFileSync(file, "utf8").replace(/```text\n[\s\S]*?```/, (flow) => flow.replaceAll("<play>", id.length > 24 ? `${id.slice(0, 23)}…` : id));
  writeFileSync(file, recorded.replaceAll("<play>", id).replaceAll("<client>", client).replaceAll("<workflow>", published.workflowId ?? "<workflow>"));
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

// The audience the workflow runs on, as the engine read it from Clay (audience-live.json): never the plan's text.
if (existsSync("audience-live.json")) {
  const live = JSON.parse(readFileSync("audience-live.json", "utf8")) as { checkedAt: string; audiences: Array<{ audienceId: string; name: string | null; count: number | null; filterText: string | null; mismatches: string[] }> };
  const named = live.audiences.filter((a) => a.name !== null);
  if (named.length) {
    const lines = named.map((a) => [
      `Runs on the saved audience **${a.name}** (\`${a.audienceId}\`): ${a.count ?? "an unknown number of"} records as of ${live.checkedAt}.`,
      ...a.mismatches.map((m) => `Changed since the plan: ${m}.`),
      "",
      "```json",
      a.filterText ?? "",
      "```",
    ].join("\n"));
    const readme = "deliverables/README.md";
    writeFileSync(readme, readFileSync(readme, "utf8").replace(/\n## Cost/, `\n${lines.join("\n\n")}\n\n## Cost`));
  }
}

// A play that ends in a results file names the file's columns; the names come from the step a test added to the build.
const { nodes } = JSON.parse(readFileSync("build.json", "utf8")) as { nodes: Array<{ id: string; name: string }> };
const result = nodes.find((n) => n.name === RESULT_NODE);
if (result) {
  const readme = "deliverables/README.md";
  const columns = declaredOutputs(".", result.id);
  const line = `Columns of \`deliverables/results.csv\`: ${(columns.length ? columns : ["domain", "status"]).map((c) => `\`${c}\``).join(", ")}.`;
  writeFileSync(readme, readFileSync(readme, "utf8").replace(/\n## How to change it/, `\n${line}\n\n## How to change it`));
}

// Events Greenware made for a signal are never called real: the README says so in the engine's words.
if (existsSync("made-events.json")) {
  const { source, events } = JSON.parse(readFileSync("made-events.json", "utf8")) as { source: string; events: Array<{ rowId: string }> };
  const runs = JSON.parse(readFileSync("verification.json", "utf8")).runs as Array<{ rowId: string }>;
  const n = new Set(runs.map((r) => r.rowId).filter((id) => events.some((e) => e.rowId === id))).size;
  if (n) {
    const readme = "deliverables/README.md";
    writeFileSync(readme, `${readFileSync(readme, "utf8")}\nThis workflow was tested on ${n} event${n === 1 ? "" : "s"} Greenware made ${source === "records" ? "from real records" : "up from the plan's sample shape"}.\n`);
  }
}
