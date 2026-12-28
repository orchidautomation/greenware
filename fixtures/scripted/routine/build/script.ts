import { writeFileSync } from "node:fs";
import { gwClayCall } from "../../gw-clay.ts";

function gw(...args: string[]) {
  const r = gwClayCall(args);
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

const name = "Normalize domain";
const wf = gw("workflows", "create", "--name", name).id;
const trigger = gw("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "csv_upload" }));
const node = (name: string, upstream: string, code: string, outputSchema: object) => {
  const spec = { nodeType: "code", name, code, inputSchema: { domain: { type: "string", sourceNodeId: upstream, sourcePath: "domain" } }, outputSchema, incomingEdges: [{ sourceNode: upstream }] };
  return { id: gw("workflows", "nodes", "create", wf, "--input", JSON.stringify(spec)).nodeId, name, nodeType: "code" };
};
const normalize = node("Normalize domain", trigger.workflowNodeId, 'def handler(context):\n    return {"domain": (context.get_input("domain") or "").strip().lower()}', { domain: { type: "string", description: "domain" } });
const present = node("Mark presence", normalize.id, 'def handler(context):\n    domain = context.get_input("domain") or ""\n    return {"domain": domain, "present": bool(domain)}', { domain: { type: "string", description: "domain" }, present: { type: "boolean", description: "present" } });
const nodes = [normalize, present];
const group = gw("workflows", "groups", "create", wf, "--node-ids", nodes.map((n) => n.id).join(","), "--name", name).nodeGroup;
writeFileSync("build.json", JSON.stringify({ workflowId: wf, workflowName: name, functionGroupId: group.id, triggerIds: [trigger.resourceId], nodes, claims: ["A1", "A2"] }));
writeFileSync("build.md", `# Build\n\n## Built\nDraft ${wf}, group ${group.id}: normalize a domain and report its presence.\n\n## Deviations from plan\nNone.\n\n## Open issues\nNeeds source-row testing; never publish the parent.\n`);
