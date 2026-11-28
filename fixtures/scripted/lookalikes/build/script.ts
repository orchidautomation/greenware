// Scripted Build: drives the Clay twin through `gw clay` exactly like a build agent would.
import { mkdirSync, writeFileSync } from "node:fs";

function gw(...args: string[]) {
  const r = Bun.spawnSync(["gw", "clay", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`gw clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString() || "{}");
}
mkdirSync("build", { recursive: true });
const file = (name: string, v: unknown) => (writeFileSync(`build/${name}.json`, JSON.stringify(v)), `build/${name}.json`);
const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const tool = (actionKey: string, inputMappingConfig: Record<string, unknown>) => [{ toolType: "clay_action", actionKey, actionPackageId: "pkg_clay", inputMappingConfig }];
// Read each action's real inputs first, as the build prompt requires.
for (const key of ["find-similar-companies", "find-people", "upsert-audiences-record"]) gw("workflows", "actions", "schema", "pkg_clay", key);
gw("functions", "get", "function:t_suppress");

const wf = gw("workflows", "create", "--name", "Closed-won lookalikes").id as string;
const trig = gw("workflows", "triggers", "create", wf, "--input", file("trigger", { triggerType: "audience_scheduled" }));
const node = (n: string, spec: Record<string, unknown>) => gw("workflows", "nodes", "create", wf, "--input", file(n, spec)).nodeId as string;
const sim = node("similar", { nodeType: "tool", name: "Find similar companies", tools: tool("find-similar-companies", { domain: ref("{{domain}}"), limit: lit(25) }), incomingEdges: [{ sourceNode: trig.workflowNodeId }] });
const sup = node("suppress", { nodeType: "tool", name: "Suppression check", tools: [{ toolType: "clay_function", tableId: "function:t_suppress", inputMappingConfig: { domain: ref("{{domain}}") } }], incomingEdges: [{ sourceNode: sim }] });
const fit = node("fit", { nodeType: "conditional", name: "Hard ICP filters + fit >= 70", conditionalMode: "rules", incomingEdges: [{ sourceNode: sup }] });
const rej = node("reject", { nodeType: "tool", name: "Write to Audiences: rejected", tools: tool("upsert-audiences-record", { entity_type: lit("companies"), match_key: lit("domain") }), incomingEdges: [{ sourceNode: fit, isDefaultRoute: true }] });
const ppl = node("people", { nodeType: "tool", name: "Find people by persona (max 3)", tools: tool("find-people", { company_domain: ref("{{domain}}"), job_titles: lit(["VP Product", "Head of Product", "VP Engineering"]), limit: lit(3) }), incomingEdges: [{ sourceNode: fit, ruleId: "fit" }] });
const wa = node("pending", { nodeType: "tool", name: "Write to Audiences: pending_ae_review", tools: tool("upsert-audiences-record", { entity_type: lit("companies"), match_key: lit("domain") }), incomingEdges: [{ sourceNode: ppl }] });
// Rename one node, then read it back, as the build prompt requires.
gw("workflows", "nodes", "update", wf, ppl, "--input", file("people-rename", { name: "Find buyers by persona (max 3)", incomingEdges: [{ sourceNode: fit, ruleId: "fit" }] }));
gw("workflows", "nodes", "get", wf, ppl);
const v = gw("workflows", "graph", "validate", wf);
if (!v.valid) throw new Error(`graph invalid: ${JSON.stringify(v.errors)}`);

writeFileSync(
  "build.json",
  JSON.stringify(
    {
      workflowId: wf,
      workflowName: "Closed-won lookalikes",
      triggerIds: [trig.resourceId],
      nodes: [
        { id: sim, name: "Find similar companies", nodeType: "tool" },
        { id: sup, name: "Suppression check", nodeType: "tool" },
        { id: fit, name: "Hard ICP filters + fit >= 70", nodeType: "conditional" },
        { id: rej, name: "Write to Audiences: rejected", nodeType: "tool" },
        { id: ppl, name: "Find buyers by persona (max 3)", nodeType: "tool" },
        { id: wa, name: "Write to Audiences: pending_ae_review", nodeType: "tool" },
      ],
      claims: ["A1", "A3", "A4"],
    },
    null,
    2,
  ),
);
writeFileSync(
  "build.md",
  `# Build\n\n## Built\nDraft workflow ${wf} (Closed-won lookalikes): segment schedule → similar companies → suppression → ICP/fit conditional (default route writes rejected) → buyers by persona → Audiences pending_ae_review.\n\n## Deviations from plan\nRep task to the AE is deferred to the approval re-entry workflow (agreed at Gate A).\n\n## Open issues\nFit threshold is untested against gold data.\n`,
);
