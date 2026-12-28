// Scripted Build: drives the Clay twin through `gw clay` exactly like a build agent would.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadFactory } from "../../../../src/core/factory.ts";
import { isSharedLedgerField, playStatusField } from "../../../../src/core/field-budget.ts";
import { parseRef } from "../../../../src/core/play.ts";
import { loadPrereqs, loadSetup } from "../../../../src/core/setup.ts";
import { gwClayCall } from "../../gw-clay.ts";

function gw(...args: string[]) {
  const r = gwClayCall(args);
  if (r.exitCode !== 0) throw new Error(`gw clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr}`);
  return JSON.parse(r.stdout || "{}");
}
mkdirSync("build", { recursive: true });
const factory = loadFactory();
if (factory.config.clay !== "twin") throw new Error("The scripted lookalikes graph models twin run inputs; do not build it in a live workspace.");
const play = parseRef(process.env.GW_PLAY ?? "");
const wanted = loadPrereqs(process.cwd())?.fields.filter((f) => f.entityType === "companies" && (isSharedLedgerField(f.name) || f.name === playStatusField(play.id))) ?? [];
const setup = loadSetup(factory, play);
const fieldIds = new Map(wanted.map((f) => {
  const id = setup?.fields[`companies:${f.name}`] ?? setup?.fields[f.name];
  if (!id) throw new Error(`No signed setup id for companies:${f.name}`);
  return [f.name, id] as const;
}));
const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const tool = (actionKey: string, inputMappingConfig: Record<string, unknown>) => [{ toolType: "clay_action", actionKey, actionPackageId: "pkg_clay", inputMappingConfig }];
const WRITE = "Write to Audiences: ";
const ledgerWrite = (outcome: string) => {
  const values = new Map([
    [playStatusField(play.id), lit(outcome)], ["[GREENWARE] Play", lit(play.id)], ["[GREENWARE] Play Status", lit(`${play.id}:${outcome}`)], ["[GREENWARE] Play Mode", ref("{{run_mode}}")],
    ["[GREENWARE] Play At", ref("{{processed_at}}")], ["[GREENWARE] Play Receipt", ref("{{run_id}}")],
  ]);
  return tool("upsert-audiences-record", {
    entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": ref("{{domain}}"),
    "recordFields|selectedRecordFields": lit([...fieldIds.values()]),
    ...Object.fromEntries([...fieldIds].map(([field, id]) => [`recordFields|${id}`, values.get(field)])),
  });
};
/** Where the draft differs from the approved graph, and why. */
const planDeltas = [
  { kind: "node-added", node: "Play settings", reason: "holds the run mode at a fixed test value, so a test run writes nothing" },
  { kind: "node-dropped", node: "Hard ICP filters", reason: "merged with the fit threshold into one rules conditional, so the firmographic test runs once" },
  { kind: "node-dropped", node: "Code: fit score", reason: "the rules conditional computes the fit score directly; a separate code node reimplemented the same formula" },
  { kind: "node-dropped", node: "Fit >= 70", reason: "merged into `Hard ICP filters + fit >= 70` so one conditional routes both rejections" },
  { kind: "node-dropped", node: "Code: review card", reason: "the approval re-entry workflow owns the review card; this workflow writes the held ledger and run output" },
  { kind: "node-dropped", node: "Audiences: pending_ae_review", reason: "written as `Write to Audiences: held:pending_ae_review` behind a live-run guard, so tests write run outputs only" },
  { kind: "node-dropped", node: "Rep task: seed AE", reason: "deferred to the approval re-entry workflow (agreed at Gate A)" },
  { kind: "node-dropped", node: "Audiences: rejected", reason: "rejections write `Run output: skipped:below_fit`; this play has no rejected audience" },
  { kind: "node-added", node: "Hard ICP filters + fit >= 70", reason: "one rules conditional covers both the hard filters and the fit threshold" },
  { kind: "node-added", node: "Live ledger? skipped:below_fit", reason: "guards the live run before any Audiences write; tests write run outputs only" },
  { kind: "node-added", node: "Write to Audiences: skipped:below_fit", reason: "recovers the planned rejected destination as a held ledger write on live runs" },
  { kind: "node-added", node: "Run output: skipped:below_fit", reason: "the run export and test assertions need a status row on the rejection route" },
  { kind: "node-added", node: "Live ledger? held:pending_ae_review", reason: "same live-run guard on the approval route" },
  { kind: "node-added", node: "Write to Audiences: held:pending_ae_review", reason: "writes the held status only on a live run" },
  { kind: "node-added", node: "Run output: held:pending_ae_review", reason: "every route ends in a run output so test rows complete a contract path node" },
  ...(fieldIds.size ? [] : [{ kind: "edge-added", from: "Find buyers by persona (max 3)", to: "Run output: held:pending_ae_review", reason: "this play writes no ledger fields, so the contacts go straight to the run output" }]),
];
const state = JSON.parse(readFileSync("state.json", "utf8"));
if (state.gateFeedback && existsSync("snapshot.json") && !existsSync("build.json")) {
  // Sent back only because build.json is gone: the draft stands, so it is written again from what the engine recorded of it.
  const { workflowId, draftNodes, planTriggers } = JSON.parse(readFileSync("snapshot.json", "utf8")) as { workflowId: string; draftNodes: Record<string, { name: string; nodeType?: string }>; planTriggers: Record<string, string> };
  writeFileSync("build.json", JSON.stringify({
    workflowId,
    workflowName: "Closed-won lookalikes",
    triggerIds: Object.keys(planTriggers),
    triggers: Object.entries(planTriggers).map(([id, name]) => ({ name, id })),
    nodes: Object.entries(draftNodes).flatMap(([id, { name, nodeType }]) => (nodeType ? [{ id, name, nodeType }] : [])),
    planDeltas,
    retestOnly: "The feedback only asks for build.json again and a new test run; the draft is unchanged.",
  }, null, 2));
  process.exit(0);
}
if (state.goLive === "applying" || (state.gateFeedback && existsSync("snapshot.json"))) {
  const { workflowId, nodes } = JSON.parse(readFileSync("build.json", "utf8"));
  const description = state.goLive === "applying" ? "Go-live read-back fixture" : `Revised after ${state.gateFeedback.at}`;
  gw("workflows", "nodes", "update", workflowId, nodes[0].id, "--input", JSON.stringify({ description }));
  gw("workflows", "nodes", "get", workflowId, nodes[0].id);
  // A draft Clay won't publish, such as one an older Greenware built: its Audiences writes get the mapping Clay takes now.
  if (!JSON.parse(gwClayCall(["workflows", "graph", "validate", workflowId]).stdout || "{}").valid) {
    for (const n of nodes.filter((x: { name: string }) => x.name.startsWith(WRITE))) {
      gw("workflows", "nodes", "update", workflowId, n.id, "--input", JSON.stringify({ tools: ledgerWrite(n.name.slice(WRITE.length)) }));
      gw("workflows", "nodes", "get", workflowId, n.id);
    }
  }
  process.exit(0);
}
const file = (name: string, v: unknown) => (writeFileSync(`build/${name}.json`, JSON.stringify(v)), `build/${name}.json`);
// Read each action's real inputs first, as the build prompt requires.
for (const key of ["find-similar-companies", "find-people", "upsert-audiences-record"]) gw("workflows", "actions", "schema", "pkg_clay", key);
gw("functions", "get", "function:t_suppress");

const wf = gw("workflows", "create", "--name", "Closed-won lookalikes").id as string;
// The trigger the plan declares: the sample's schedule, or the `signal` scenario's signal.
const planned = loadPrereqs(process.cwd())?.triggers[0] ?? { name: "closed-won", type: "audience_scheduled" };
const trig = gw("workflows", "triggers", "create", wf, "--input", file("trigger", { triggerType: planned.type, inputSchema: { type: "object", properties: {
  domain: { type: "string" }, run_mode: { type: "string" }, run_id: { type: "string" }, processed_at: { type: "string" },
} } }));
const node = (n: string, spec: Record<string, unknown>) => gw("workflows", "nodes", "create", wf, "--input", file(n, spec)).nodeId as string;
// The draft holds the run mode at a fixed "test", because a value a row brings holds nothing off (draft-reach.ts). A
// signal play is tested on events nobody observed, so it also checks suppression with a step that is known to only read.
const signal = planned.type === "audience_signal";
const settings = node("settings", { nodeType: "merge", name: "Play settings", mergeInputMappingConfig: { run_mode: { type: "coalesce", candidates: [lit("test")] } }, incomingEdges: [{ sourceNode: trig.workflowNodeId }] });
const sim = node("similar", { nodeType: "tool", name: "Find similar companies", tools: tool("find-similar-companies", { domain: ref("{{domain}}"), limit: lit(25) }), incomingEdges: [{ sourceNode: settings }] });
const sup = signal ? node("suppress", { nodeType: "tool", name: "Suppression check", tools: tool("lookup-audiences-record", { entity_type: lit("companies"), domain: ref("{{domain}}") }), incomingEdges: [{ sourceNode: sim }] }) : node("suppress", { nodeType: "tool", name: "Suppression check", tools: [{ toolType: "clay_function", tableId: "function:t_suppress", inputMappingConfig: { domain: ref("{{domain}}") } }], incomingEdges: [{ sourceNode: sim }] });
const fit = node("fit", { nodeType: "conditional", name: "Hard ICP filters + fit >= 70", conditionalMode: "rules", incomingEdges: [{ sourceNode: sup }] });
const ppl = node("people", { nodeType: "tool", name: "Find people by persona (max 3)", tools: tool("find-people", { company_domain: ref("{{domain}}"), job_titles: lit(["VP Product", "Head of Product", "VP Engineering"]), limit: lit(3) }), incomingEdges: [{ sourceNode: fit, ruleId: "fit" }] });
const inputs = { type: "object", properties: Object.fromEntries(["domain", "run_mode", "run_id", "processed_at"].map((name) =>
  [name, { type: "string", sourceNodeId: name === "run_mode" ? settings : trig.workflowNodeId, sourcePath: `$.${name}` }])) };
const terminals: Array<{ id: string; name: string; nodeType: string }> = [];
for (const [key, outcome, edge] of [
  ["reject", "skipped:below_fit", { sourceNode: fit, isDefaultRoute: true }],
  ["pending", "held:pending_ae_review", { sourceNode: ppl }],
] as const) {
  const status = `${play.id}:${outcome}`;
  let outputEdges: Record<string, unknown>[] = [edge];
  if (fieldIds.size) {
    const name = `Live ledger? ${outcome}`;
    const guard = node(key + "-live", {
      name, nodeType: "conditional", conditionalMode: "rules", inputSchema: inputs,
      rulesConditionalConfig: { rules: [{ id: "live", name: "Live run", condition: { type: "GroupOp", combinationMode: "And", items: [
        { type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" },
      ] } }] }, incomingEdges: [edge],
    });
    terminals.push({ id: guard, name, nodeType: "conditional" });
    const write = WRITE + outcome;
    const id = node(key, { nodeType: "tool", name: write, inputSchema: inputs, tools: ledgerWrite(outcome), incomingEdges: [{ sourceNode: guard, ruleId: "live" }] });
    terminals.push({ id, name: write, nodeType: "tool" });
    outputEdges = [{ sourceNode: guard, isDefaultRoute: true }, { sourceNode: id }];
  }
  const name = "Run output: " + outcome;
  const id = node(key + "-output", { name, nodeType: "code", inputSchema: inputs, outputSchema: { status: { type: "string", description: "status" }, receipt: { type: "string", description: "receipt" } },
    code: `def handler(context):\n    return {"status": ${JSON.stringify(status)}, "receipt": context.get_input("run_id") or ""}\n`, incomingEdges: outputEdges });
  terminals.push({ id, name, nodeType: "code" });
}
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
      triggers: [{ name: planned.name, id: trig.resourceId }],
      nodes: [
        { id: sim, name: "Find similar companies", nodeType: "tool" },
        { id: sup, name: "Suppression check", nodeType: "tool" },
        { id: fit, name: "Hard ICP filters + fit >= 70", nodeType: "conditional" },
        { id: ppl, name: "Find buyers by persona (max 3)", nodeType: "tool" },
        ...terminals,
      ],
      claims: ["A1", "A3", "A4"],
      planDeltas,
    },
    null,
    2,
  ),
);
writeFileSync(
  "build.md",
  `# Build\n\n## Built\nDraft workflow ${wf} (Closed-won lookalikes): segment schedule → similar companies → suppression → ICP/fit conditional (default route writes rejected) → buyers by persona → Audiences pending_ae_review.\n\n## Deviations from plan\nRep task to the AE is deferred to the approval re-entry workflow (agreed at Gate A).\n\n## Open issues\nFit threshold is untested against gold data.\n`,
);
