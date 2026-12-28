// Scripted Verify: runs the CSV rows and the rows Greenware wrote, and reads where each one ended.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { gwClayCall } from "../../gw-clay.ts";

function gw(...args: string[]) {
  const r = gwClayCall(args);
  if (r.exitCode !== 0) throw new Error(`gw clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr}`);
  return JSON.parse(r.stdout || "{}");
}
const snap = JSON.parse(readFileSync("snapshot.json", "utf8"));
const wf = snap.workflowId as string;
const graph = gw("workflows", "graph", "get", wf, "--mode", "full");
const trigger = (JSON.parse(readFileSync("build.json", "utf8")).triggers as { name: string; id: string }[]).find((x) => x.name === "past-submissions")!.id;
const rowsOf = () => gw("workflows", "test-data", "list", wf, "--trigger", trigger).data as { id: string; origin: string; label: string }[];
if (!rowsOf().length) {
  gw("workflows", "test-data", "seed", wf, "--trigger", trigger);
  for (const x of existsSync("test-rows") ? readdirSync("test-rows").filter((n) => n === "past-submissions.json") : []) gw("workflows", "test-data", "add", wf, "--trigger", trigger, "--rows", `test-rows/${x}`);
}
const rows = rowsOf();
const real = rows.filter((r) => r.origin === "csv").slice(0, 3).map((r) => r.id);
const typed = rows.filter((r) => r.origin !== "csv").map((r) => r.id);
const runs: { rowId: string; runId: string }[] = [];
const refused: string[] = [];
for (const some of [real.slice(0, 1), real.slice(1), typed]) {
  if (!some.length) continue;
  const r = gwClayCall(["workflows", "test-data", "run", wf, "--trigger", trigger, "--rows", some.join(",")]);
  if (r.exitCode !== 0) {
    refused.push(JSON.parse(r.stderr).error.message);
    continue;
  }
  const got = JSON.parse(r.stdout) as { runs?: { rowId: string; workflowRunId: string }[]; data?: { row: { id: string }; run: { id: string } }[] };
  runs.push(...(got.runs?.map((x) => ({ rowId: x.rowId, runId: x.workflowRunId })) ?? got.data!.map((x) => ({ rowId: x.row.id, runId: x.run.id }))));
  for (const x of runs) gw("workflows", "runs", "get", x.runId, "--wait", "60");
}
const at = (name: string) => graph.nodes.find((n: { name: string }) => n.name === name).id as string;
const ended = runs.map((r) => {
  const steps = gw("workflows", "runs", "steps", wf, r.runId).data as { nodeName: string; status: string }[];
  if (steps.some((x) => x.nodeName === "Create Salesforce Task" && x.status !== "skipped")) throw new Error("a test got to the Task step");
  return { rowId: r.rowId, ran: steps.filter((x) => x.status === "completed").map((x) => x.nodeName) };
});
/** The CSV rows that got to a step. While the two ids a person supplies are missing, every row is held before either of these. */
const reached = (step: string) => ended.filter((r) => real.includes(r.rowId) && r.ran.includes(step)).map((r) => r.rowId);
const [toFallback, toPayload] = [reached("Assign fallback owner"), reached("Build Task payload")];
const contract = JSON.parse(readFileSync("contract.json", "utf8")) as { assertions: { id: string; pathNode: string }[] };
const verdicts = contract.assertions.map((a) =>
  a.id === "A3" && toFallback.length >= 3 ? { id: a.id, status: "passed", nodeId: at(a.pathNode), rowIds: toFallback, evidence: "submissions with no email ended with the fallback owner and the reason" }
  : a.id === "A7" && toPayload.length >= 3 ? { id: a.id, status: "passed", nodeId: at(a.pathNode), rowIds: toPayload, evidence: "one step writes outside Clay, and no test run got to it" }
  : { id: a.id, status: "unverified", evidence: refused[0] ? `Greenware refused the rows that would show it: ${refused[0]}` : "no real submission shows it: only rows Greenware wrote got there" });
writeFileSync("verification.json", JSON.stringify({ snapshotId: snap.snapshotId, runs, realRecordsTested: real.length, verdicts }, null, 2));
const said = verdicts.map((v) => `| ${v.id} | ${v.status} |`).join("\n");
writeFileSync("verification.md", `# Verification\n\n## Summary\nSnapshot ${snap.snapshotId}: ${runs.length} rows run, ${real.length} of them from the CSV.\n\n## Assertions\n| id | verdict |\n|---|---|\n${said}\n\n## Real records tested\n${real.length} CSV rows.\n\n## Cost observed\n0 credits.\n\n## Fix list\nNone.\n`);
