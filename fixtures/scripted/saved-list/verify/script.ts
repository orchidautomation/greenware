// The lookalikes checks, with each assertion resting on the rows the opt-out list let on.
import { readFileSync, writeFileSync } from "node:fs";
import { gwClayCall } from "../../gw-clay.ts";

await import("../../lookalikes/verify/script.ts");
const v = JSON.parse(readFileSync("verification.json", "utf8"));
const { workflowId } = JSON.parse(readFileSync("snapshot.json", "utf8"));
const stopped = new Set(v.runs.filter((r: { runId: string }) => {
  const read = gwClayCall(["workflows", "runs", "steps", workflowId, r.runId]);
  if (read.exitCode !== 0) throw new Error(`gw clay workflows runs steps → ${read.exitCode}: ${read.stderr}`);
  return read.stdout.includes("[GREENWARE] stopped by the opt-out list");
}).map((r: { rowId: string }) => r.rowId));
v.verdicts = v.verdicts.map((x: { id: string; rowIds?: string[]; evidence: string }) => {
  const rowIds = x.rowIds?.filter((id) => !stopped.has(id));
  if (!rowIds || rowIds.length === x.rowIds!.length) return x;
  // Reading the workflow needs no rows; a check on records needs three.
  return rowIds.length < 3 && !x.evidence.startsWith("graph get") ? { id: x.id, status: "unverified", evidence: `the opt-out list let ${rowIds.length} of the ${x.rowIds!.length} rows on, and a pass needs 3` } : { ...x, rowIds };
});
writeFileSync("verification.json", JSON.stringify(v, null, 2));
