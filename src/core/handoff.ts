import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadApproval } from "./gates.ts";
import { measuredLine } from "./credits.ts";
import { liveCostLinesOf } from "./gate-block.ts";
import { writeAtomic } from "./fsutil.ts";
import type { Factory } from "./factory.ts";
import { firstLiveCheck } from "./gate-steps.ts";
import { playDir, refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";

/**
 * ops.md for the routes that have no Document stage (segment, function, routine and one-off search): where the
 * result lives, how to look at it, what it costs to touch, and how it goes away. Written by the engine from the
 * records it already holds, never by an agent, once the route's last step is confirmed.
 */

function record(dir: string, file: string): Record<string, unknown> {
  const body = JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
  if (!body || typeof body !== "object") throw new Error(`${file} is not a JSON object`);
  return body as Record<string, unknown>;
}

/** `source`: what Clay showed of a function's source workflow, when that is live. */
export function writeNativeOps(f: Factory, play: PlayState, source: string[] = []): void {
  const dir = playDir(f, play);
  const ref = refString(play);
  const gw = `gw clay --client ${play.client}`;
  const gateId = play.deliverable === "segment" || play.deliverable === "one_off_search" ? "A" : "B";
  const gate = loadApproval(f, play, gateId);
  const approved = `Approved at Gate ${gateId} by: ${gate?.by ?? "?"} at ${gate?.at ?? "?"}`;
  const retire = `\`gw retire ${ref}\` previews the cleanup and \`gw retire ${ref} --confirm\` applies it.`;
  let lines: string[];
  if (play.deliverable === "segment") {
    const saved = record(dir, "segment-saved.json");
    lines = [
      `- Saved audience: ${saved.name} (${saved.id}), ${saved.entityType}, ${saved.count} records when counted`,
      `- ${approved}`,
      "- Nothing else was written to Clay: no records changed and no workflow was built.",
      "",
      "## Check it",
      "",
      `- \`${gw} audiences get ${saved.id}\``,
      "",
      "## Who may depend on it",
      "",
      "A saved audience is shared: any workflow, signal or play in this workspace can read it, and its filter now decides who they act on. Tell the people who use it before anyone edits its filter in Clay.",
      "",
      "## Retire it",
      "",
      `${retire} The audience is archived unless another play of this client still uses it; then retire keeps it and says so.`,
    ];
  } else if (play.deliverable === "function" || play.deliverable === "routine") {
    const out = record(dir, "published.json");
    const routine = play.deliverable === "routine";
    lines = [
      `- Published function: ${out.functionName} (${out.functionId})`,
      ...(routine ? [`- Routine: ${out.routineName} (${out.routineId}), registered from that function`] : []),
      `- Converted from the tested group ${out.functionGroupId} of workflow ${out.sourceWorkflowId} (snapshot ${out.testedSnapshotId}). Greenware didn't publish that source workflow.`,
      ...source.map((x) => `- ${x}`),
      `- Measured credits per run: ${measuredLine(f, play)}`,
      "- What it costs once live:",
      ...liveCostLinesOf(f, play).map((l) => `  - ${l.text}`),
      `- ${approved}`,
      "",
      "## Check it",
      "",
      `- \`${gw} workflows get ${out.functionId}\``,
      ...(routine ? [`- \`${gw} routines get ${out.routineId}\``] : []),
      "",
      "## Run it",
      "",
      routine
        ? "Start runs from the routine in Clay. Every run spends the credits of the steps inside it, and Greenware starts none for you."
        : "Call the function from a workflow with a function-call node in Clay. Nothing runs it on its own, and each call spends the credits of the steps inside it.",
      "",
      "## Retire it",
      "",
      `The Clay CLI cannot remove a published function or a routine. ${retire} Retire lists them as still live; remove them in Clay if they should go.`,
    ];
  } else {
    const out = record(dir, "published.json");
    lines = [
      `- Search: ${out.searchId}, ${out.count} records, stopped because ${out.stoppedBecause}`,
      ...(out.mayBeMissing ? [`- Up to ${out.mayBeMissing} records may be missing: Clay gave no answer to a page of that size, so it may count against the quota without its records.`] : []),
      ...(out.paidNotHere ? [`- ${out.paidNotHere} records were paid for from the quota and aren't in these results: \`results.json\` was moved or changed since they were saved.`] : []),
      `- ${approved}; ran at ${out.ranAt}`,
      "- Nothing was written to Clay. The records are in this play's folder only.",
      "",
      "## Results",
      "",
      "- `deliverables/results.json` (the records, the search id, the quota Clay reported and why the run stopped)",
      "- `deliverables/results.csv`",
      "",
      "## Run it again",
      "",
      "A search that paged is never repeated automatically: every record counts against the workspace's results quota. Start a new play to pull a fresh list.",
      "",
      "## Retire it",
      "",
      `Nothing in Clay needs cleaning up. ${retire}`,
    ];
  }
  const check = play.deliverable === "function" || play.deliverable === "routine" ? firstLiveCheck(f, play, "a workflow that calls the function", `${gw} workflows runs list <workflowId>`) : "";
  writeAtomic(join(dir, "ops.md"), `# Operations\n\n${lines.join("\n")}\n${check}`);
}
