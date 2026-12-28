import { readFileSync, writeFileSync } from "node:fs";
import { gwClayCall } from "../../gw-clay.ts";

function gw(...args: string[]) {
  const r = gwClayCall(args);
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

const snap = JSON.parse(readFileSync("snapshot.json", "utf8"));
const wf = snap.workflowId;
const graph = gw("workflows", "graph", "get", wf, "--mode", "full");
const group = graph.summary.nodeGroups.find((g) => g.id === snap.functionTarget.groupId);
const normalize = graph.nodes.find((n) => n.name === "Normalize domain" && group.nodes.some((m) => m.id === n.id));
const present = graph.nodes.find((n) => n.name === "Mark presence" && group.nodes.some((m) => m.id === n.id));
if (!normalize?.code.includes('(context.get_input("domain") or "").strip().lower()') || !present?.code.includes('"present": bool(domain)') ||
    present.inputSchema.domain.sourceNodeId !== normalize.id || present.outputSchema.present?.type !== "boolean") throw new Error("Wrong domain normalization, output, or missing-input logic");
let rows = gw("workflows", "test-data", "list", wf).data;
if (!rows.length) rows = gw("workflows", "test-data", "seed", wf).data;
const sample = rows.filter((row) => row.origin === "csv").slice(0, 3);
if (!sample.length) throw new Error("No real-source test rows");
const start = (ids: string[]) => {
  const response = gw("workflows", "test-data", "run", wf, "--rows", ids.join(","));
  if (response.failedRows.length) throw new Error("Clay could not start every row");
  return response.data;
};
// One row first: nothing is known about what a run of this draft costs until one has finished.
const [first, ...rest] = sample.map((r) => r.id);
const started = start([first]);
for (const { run } of started) gw("workflows", "runs", "get", run.id, "--wait", "60");
if (rest.length) started.push(...start(rest));
let creditsUsed = 0;
for (const { run } of started) {
  const detail = gw("workflows", "runs", "get", run.id, "--nodes");
  if (detail.status !== "completed") throw new Error(`Run ${run.id}: ${detail.status}`);
  creditsUsed += detail.dataCreditsUsed;
}
const verdicts = [
  { id: "A1", status: "passed", nodeId: normalize.id, rowIds: sample.map((r) => r.id), evidence: `Graph read-back: ${normalize.id} trims/lowercases domain, and ${present.id} consumes its output.` },
  { id: "A2", status: "passed", nodeId: present.id, rowIds: sample.map((r) => r.id), evidence: "Read both handlers: missing input becomes an empty domain and bool(empty) is false." },
  { id: "A3", status: "unverified", evidence: "No independent holdout was provided." },
];
writeFileSync("verification.json", JSON.stringify({ snapshotId: snap.snapshotId, realRecordsTested: sample.length, creditsUsed, verdicts }));
writeFileSync("verification.md", `# Verification\n\n## Summary\nVerified the group ${group.id} on ${snap.snapshotId} in the Clay twin.\n\n## Assertions\n${verdicts.map((v) => v.id + ": " + v.evidence).join("\n")}\n\n## Real records tested\n${sample.length} simulated CSV-source rows; runs ${started.map((r) => r.run.id).join(", ")}.\n\n## Cost observed\n${creditsUsed} data credits (simulated).\n\n## Fix list\nNone.\n`);
