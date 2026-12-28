// The lookalikes draft with its rep task, and the client's do-not-contact list before every other step.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { gwClayCall } from "../../gw-clay.ts";

const again = existsSync("snapshot.json");
await import("../../lookalikes/build/script.ts");
if (!again) {
  const gw = (...args: string[]) => {
    const r = gwClayCall(args);
    if (r.exitCode !== 0) throw new Error(`gw clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr}`);
    return JSON.parse(r.stdout || "{}");
  };
  const file = (name: string, v: unknown) => (writeFileSync(`build/${name}.json`, JSON.stringify(v)), `build/${name}.json`);
  const build = JSON.parse(readFileSync("build.json", "utf8"));
  const wf = build.workflowId as string;
  const nodes = gw("workflows", "graph", "get", wf, "--mode", "full").nodes as { id: string; name: string; nodeType: string; incomingEdges?: { sourceNode: string }[] }[];
  const named = (name: string) => nodes.find((n) => n.name === name)!;
  const settings = named("Play settings");
  const trigger = settings.incomingEdges![0]!.sourceNode;
  const domain = { domain: { type: "string", sourceNodeId: trigger, sourcePath: "$.domain" } };
  const added: { id: string; name: string; nodeType: string }[] = [];
  const node = (key: string, spec: { name: string; nodeType: string } & Record<string, unknown>) => {
    const id = gw("workflows", "nodes", "create", wf, "--input", file(key, spec)).nodeId as string;
    added.push({ id, name: spec.name, nodeType: spec.nodeType });
    return id;
  };
  node("task", { nodeType: "tool", name: "Rep task: seed AE", inputSchema: domain, incomingEdges: [{ sourceNode: named("Live ledger? held:pending_ae_review").id, ruleId: "live" }],
    repTask: { title: "Review {{domain}}", instructions: "A company like a customer you closed. Decide whether to contact it." } });
  // The lookalikes draft calls a Clay table here, and Greenware can't see whom one contacts. A lookup is known to only read.
  const check = named("Suppression check").id;
  gw("workflows", "nodes", "update", wf, check, "--input", file("lookup", { tools: [{ toolType: "clay_action", actionKey: "lookup-audiences-record", actionPackageId: "pkg_clay", inputMappingConfig: { entity_type: { type: "static", value: "companies" }, domain: { type: "reference", expression: "{{domain}}" } } }] }));
  gw("workflows", "nodes", "get", wf, check);
  const name = "do-not-contact";
  if (readFileSync("plan.md", "utf8").includes(`| [GREENWARE] suppress: ${name} |`)) {
    const list = node("suppress-list", { nodeType: "code", name: `[GREENWARE] suppress: ${name}`, code: readFileSync(`.greenware/context/client/suppression/${name}.py`, "utf8"), inputSchema: domain,
      outputSchema: { clear: { type: "boolean", description: "clear" }, suppressed: { type: "boolean", description: "suppressed" }, reason: { type: "string", description: "reason" }, key: { type: "string", description: "key" } }, incomingEdges: [{ sourceNode: trigger }] });
    const rule = node("cleared", { nodeType: "conditional", name: "Cleared by the opt-out list?", conditionalMode: "rules", inputSchema: { clear: { type: "boolean", sourceNodeId: list, sourcePath: "$.clear" } }, incomingEdges: [{ sourceNode: list }],
      rulesConditionalConfig: { rules: [{ id: "clear", name: "Not on the list", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["clear"], operator: "True" }] } }] } });
    node("stopped", { nodeType: "code", name: "[GREENWARE] stopped by the opt-out list", incomingEdges: [{ sourceNode: rule, isDefaultRoute: true }],
      code: 'def handler(context):\n    return {"clear": False, "suppressed": context.get_input("suppressed") is True, "reason": context.get_input("reason") or "no answer"}\n',
      inputSchema: { suppressed: { type: "boolean", sourceNodeId: list, sourcePath: "$.suppressed" }, reason: { type: "string", sourceNodeId: list, sourcePath: "$.reason" } }, outputSchema: { clear: { type: "boolean", description: "clear" }, suppressed: { type: "boolean", description: "suppressed" }, reason: { type: "string", description: "reason" } } });
    gw("workflows", "nodes", "update", wf, settings.id, "--input", file("after-the-list", { incomingEdges: [{ sourceNode: rule, ruleId: "clear" }] }));
    gw("workflows", "nodes", "get", wf, settings.id);
  }
  const v = gw("workflows", "graph", "validate", wf);
  if (!v.valid) throw new Error(`graph invalid: ${JSON.stringify(v.errors)}`);
  const planned = readFileSync("plan.md", "utf8");
  build.nodes.push(...added);
  build.planDeltas = [
    ...build.planDeltas.filter((d: { node?: string }) => d.node !== "Rep task: seed AE"),
    ...(added.length > 1 ? [{ kind: "edge-removed", from: "Cleared by the opt-out list?", to: "Find similar companies", reason: "`Play settings` stands between them" }] : []),
    ...added.filter((n) => !planned.includes(`| ${n.name} |`)).map((n) => ({ kind: "node-added", node: n.name, reason: "not in the plan" })),
  ];
  writeFileSync("build.json", JSON.stringify(build, null, 2));
  writeFileSync("build.md", readFileSync("build.md", "utf8").replace("Rep task to the AE is deferred to the approval re-entry workflow (agreed at Gate A).", "None."));
}
