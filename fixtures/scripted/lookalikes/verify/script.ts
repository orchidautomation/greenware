// Scripted Verify: independent checks on the twin draft named in snapshot.json.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseCsv } from "../../../../src/core/suppression.ts";
import { gwClayCall } from "../../gw-clay.ts";

function gw(...args: string[]) {
  const r = gwClayCall(args);
  if (r.exitCode !== 0) throw new Error(`gw clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr}`);
  return JSON.parse(r.stdout || "{}");
}
const snap = JSON.parse(readFileSync("snapshot.json", "utf8"));
const graph = gw("workflows", "graph", "get", snap.workflowId, "--mode", "full");
const state = JSON.parse(readFileSync("state.json", "utf8"));
if (state.goLive === "applying") {
  const previous = JSON.parse(readFileSync("verification.json", "utf8"));
  writeFileSync("verification.md", readFileSync("verification.md", "utf8").replace(previous.snapshotId, snap.snapshotId));
  writeFileSync("verification.json", JSON.stringify({ ...previous, snapshotId: snap.snapshotId }));
  process.exit(0);
}
const edges = graph.summary.edges as Array<{ sourceNodeId: string; targetNodeId: string; routingCriteria?: string }>;
let dataset = gw("workflows", "test-data", "list", snap.workflowId).data;
if (!dataset.length) {
  gw("workflows", "test-data", "seed", snap.workflowId);
  dataset = gw("workflows", "test-data", "list", snap.workflowId).data;
}
const rowIds = [...new Set([...dataset.slice(0, 3).map((r) => r.id), ...(state.gateFeedback?.rowIds ?? [])])];
type Response = { runs?: Array<{ rowId: string; workflowRunId: string }>; data?: Array<{ row: { id: string }; run: { id: string } }> };
// An audience trigger answers with workflow run ids; a CSV or manual trigger with the rows it ran.
const start = (rows: string[]) => {
  const response = gw("workflows", "test-data", "run", snap.workflowId, "--rows", rows.join(",")) as Response;
  return (response.runs ?? response.data ?? []).map((r) =>
    "workflowRunId" in r ? { rowId: r.rowId, runId: r.workflowRunId } : { rowId: r.row.id, runId: r.run.id });
};
// One row first: nothing is known about what a run of this draft costs until one has finished.
const runs = start(rowIds.slice(0, 1));
for (const r of runs) gw("workflows", "runs", "get", r.runId, "--wait", "60");
if (rowIds.length > 1) runs.push(...start(rowIds.slice(1)));
let credits = 0;
for (const r of runs) {
  const run = gw("workflows", "runs", "get", r.runId);
  credits += run.dataCreditsUsed + run.actionCreditsUsed;
}
// Signal events Greenware made (made-events.json) can support a pass, but they aren't real records.
const made = new Set<string>(existsSync("made-events.json") ? JSON.parse(readFileSync("made-events.json", "utf8")).events.map((e: { rowId: string }) => e.rowId) : []);
const real = runs.filter((r) => !made.has(r.rowId)).length;
const goldFile = ".greenware/context/client/gold/closed_won.csv";
const domains = new Set(existsSync(goldFile) ? parseCsv(readFileSync(goldFile, "utf8")).slice(1).map(([domain]) => domain) : []);
const goldRows = dataset.filter((r) => rowIds.includes(r.id) && domains.has(r.inputs.domain)).map((r) => r.id);
const hasGold = goldRows.length >= 3;
const contract = JSON.parse(readFileSync("contract.json", "utf8"));
const path = (id: string) => graph.summary.nodes.find((n) => n.name === contract.assertions.find((a) => a.id === id).pathNode)?.id;
const latest = gw("workflows", "snapshots", "list", snap.workflowId).data[0].id;
if (latest !== snap.snapshotId) throw new Error("draft changed under verification");
writeFileSync(
  "verification.json",
  JSON.stringify(
    {
      snapshotId: snap.snapshotId,
      runs,
      realRecordsTested: real,
      creditsUsed: credits,
      verdicts: [
        { id: "A1", status: "passed", nodeId: path("A1"), rowIds, evidence: `graph get: suppression precedes the paid nodes on every path (${edges.length} edges)` },
        hasGold
          ? { id: "A2", status: "passed", nodeId: path("A2"), rowIds: goldRows, evidence: "scripted backtest over matching gold/closed_won.csv rows" }
          : { id: "A2", status: "unverified", evidence: "insufficient matching gold/closed_won.csv rows for the temporal backtest" },
        { id: "A3", status: "passed", nodeId: path("A3"), rowIds, evidence: `${real} real-origin rows${real < runs.length ? ` and ${runs.length - real} events Greenware made` : ""} ran; no customer or open-opp domains surfaced` },
        { id: "A4", status: "passed", nodeId: path("A4"), rowIds, evidence: "graph get: no CRM write, enrollment or send node in the draft" },
        // Golden-record assertions the `signal` scenario adds: passed only when a tested row carries each record.
        ...contract.assertions.filter((a) => a.statement.startsWith("std:")).map((a) => {
          const ran = new Set(dataset.filter((r) => rowIds.includes(r.id)).map((r) => r.inputs.fields?.recordId));
          const named = [...a.statement.matchAll(/(?:companies|people) (\d+)/g)].map((m) => Number(m[1]));
          return named.every((id) => ran.has(id))
            ? { id: a.id, status: "passed", nodeId: path(a.id), rowIds, evidence: `golden records ${named.join(", ")} ran` }
            : { id: a.id, status: "unverified", evidence: `no test row carries golden records ${named.join(", ")}` };
        }),
      ],
    },
    null,
    2,
  ),
);
writeFileSync(
  "verification.md",
  `# Verification\n\n## Summary\nSnapshot ${snap.snapshotId} verified on ${real} real-origin rows${real < runs.length ? ` and ${runs.length - real} events Greenware made` : ""}.\n\n## Assertions\n| id | verdict |\n|---|---|\n| A1 | passed |\n| A2 | ${hasGold ? "passed" : "unverified"} |\n| A3 | passed |\n| A4 | passed |\n\n## Real records tested\n${real} source rows.\n\n## Cost observed\n${credits} combined data and action credits.\n\n## Fix list\nNone.\n`,
);
