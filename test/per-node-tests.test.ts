import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_BUDGET, EXIT_DENIED } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { injectFault, loadTwinConfig, saveTwinConfig } from "../src/clay/twin-faults.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, refString } from "../src/core/play.ts";
import { fakeClayBin, tempFactory, type TempFactory } from "./helpers.ts";

// ORCHID 575: Clay CLI 1.32's `nodes test <wf> <node> --source-run <run> --from-here` runs the node and its downstream
// path from the source run's saved upstream results, so a fix to one node is re-tested without re-paying for the nodes
// above it. clayx prices every node on the path before Clay runs it, and refuses a path that reaches outside Clay.

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

const errorOf = (r: { stderr: string }) => (JSON.parse(r.stderr.trim()) as { error: { code: string; message: string } }).error;
const json = (r: { json?: unknown }) => r.json as Record<string, any>;
const tool = (name: string, actionKey: string, from: string) => JSON.stringify({
  nodeType: "tool", name, incomingEdges: [{ sourceNode: from }],
  tools: [{ toolType: "clay_action", actionKey, actionPackageId: "pkg_clay", inputMappingConfig: { domain: { type: "reference", expression: "{{domain}}" } } }],
});

/** A twin play whose draft is a manual trigger and `count` paid enrichment nodes in a row, with one test row. */
function chain(count = 3) {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Per-node tests");
  const build = { factory: t.f, client, play, stage: "build" as const, mode: "twin" as const };
  const verify = { ...build, stage: "verify" as const };
  const wf: string = json(clayx(["workflows", "create", "--name", "Chain"], build)).id;
  let prev: string = json(clayx(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}'], build)).workflowNodeId;
  const nodes: string[] = [];
  for (const name of ["Company", "Headcount", "Funding", "Tech", "Hiring", "News"].slice(0, count)) {
    prev = json(clayx(["workflows", "nodes", "create", wf, "--input", tool(name, "enrich-company", prev)], build)).nodeId;
    nodes.push(prev);
  }
  const node = (n: string) => { const c = json(clayx(["workflows", "estimate-credits", wf, "--node", n], build)).estimatedCredits; return c.data + (c.action ?? 0); };
  const row: string = json(clayx(["workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"domain":"a.example"}}]'], verify)).data[0].id;
  const spent = () => loadPlay(t.f, play).spend.actualCredits;
  /** Settle a run so metering counts it (the twin finishes runs as time passes). */
  const settle = (runId: string, o: typeof build | typeof verify = verify) => { for (let i = 0; i < 10; i++) if (json(clayx(["workflows", "runs", "get", runId], o)).status !== "running") return; };
  return { t, build, verify, wf, nodes, node, row, spent, settle, play };
}

test("re-testing a fixed node from a Verify run pays for that node's path, not the nodes above it", () => {
  const d = chain();
  const full = clayx(["workflows", "test-data", "run", d.wf, "--rows", d.row], d.verify);
  expect(full.exitCode).toBe(0);
  const source: string = json(full).data[0].run.id;
  d.settle(source);
  const fullCost = d.spent();
  expect(fullCost).toBeGreaterThan(0);
  const last = d.nodes[2]!;
  // Build's fix loop: re-test the fixed last node from the Verify run.
  const retest = clayx(["workflows", "nodes", "test", d.wf, last, "--source-run", source, "--from-here"], d.build);
  expect([retest.exitCode, retest.stderr]).toEqual([0, ""]);
  d.settle(json(retest).runId, d.build);
  const oneNode = d.spent() - fullCost;
  expect(oneNode).toBe(d.node(last));
  expect(oneNode).toBeLessThan(fullCost);
  expect(loadPlay(d.t.f, d.play).spend.buildTestCredits).toBe(oneNode);
});

test("a downstream path is priced at every node on it, against Build's allowance and the play's ceiling", () => {
  const d = chain(6);
  const source: string = json(clayx(["workflows", "test-data", "run", d.wf, "--rows", d.row], d.verify)).data[0].run.id;
  d.settle(source);
  const fromFirst = ["workflows", "nodes", "test", d.wf, d.nodes[0]!, "--source-run", source, "--from-here"];
  const path = d.nodes.reduce((a, n) => a + d.node(n), 0);
  const runs = () => Object.keys(json(clayx(["workflows", "runs", "list", d.wf], d.verify)).data ?? {}).length;
  // Six nodes at the twin's 2 credits each: over Build's 10-credit allowance, though the named node alone is 2.
  expect([path, d.node(d.nodes[0]!)]).toEqual([12, 2]);
  const overAllowance = clayx(fromFirst, d.build);
  expect([overAllowance.exitCode, errorOf(overAllowance).code]).toEqual([EXIT_BUDGET, "build_test_allowance"]);
  expect(errorOf(overAllowance).message).toContain("downstream path's estimate");
  // From the fifth node the path is 4 credits: inside the allowance.
  const inside = clayx(["workflows", "nodes", "test", d.wf, d.nodes[4]!, "--source-run", source, "--from-here"], d.build);
  expect(inside.exitCode).toBe(0);
  d.settle(json(inside).runId, d.build);
  expect(loadPlay(d.t.f, d.play).spend.buildTestCredits).toBe(4);
  const counted = runs();
  expect(counted).toBe(2);
  // Verify is held to the ceiling: one credit short of the whole path is refused, though the named node alone fits.
  d.t.f.config.maxCreditsPerPlay = d.spent() + path - 1;
  expect(d.node(d.nodes[0]!)).toBeLessThan(path);
  const r = clayx(fromFirst, d.verify);
  expect([r.exitCode, errorOf(r).code]).toEqual([EXIT_BUDGET, "budget_would_exceed"]);
  expect(runs()).toBe(counted);
  d.t.f.config.maxCreditsPerPlay = d.spent() + path;
  expect(clayx(fromFirst, d.verify).exitCode).toBe(0);
});

test("a downstream path that reaches outside Clay is refused, and nothing runs", () => {
  const d = chain();
  clayx(["workflows", "nodes", "create", d.wf, "--input", tool("Notify AE", "send-slack-message", d.nodes[2]!)], d.build);
  const source: string = json(clayx(["workflows", "test-data", "run", d.wf, "--rows", d.row], d.verify)).data[0].run.id;
  d.settle(source);
  const spent = d.spent();
  for (const o of [d.build, d.verify]) {
    const r = clayx(["workflows", "nodes", "test", d.wf, d.nodes[1]!, "--source-run", source, "--from-here"], o);
    expect([r.exitCode, errorOf(r).code]).toEqual([EXIT_DENIED, "downstream_writes_outside"]);
    expect(errorOf(r).message).toContain("Notify AE");
  }
  expect(d.spent()).toBe(spent);
  // The single node it names still tests on its own.
  expect(clayx(["workflows", "nodes", "test", d.wf, d.nodes[1]!, "--source-run", source], d.build).exitCode).toBe(0);
});

test("Build can't approve its own held --from-here test: approving it would price one node on a draft it may have changed since", () => {
  const d = chain();
  const source: string = json(clayx(["workflows", "test-data", "run", d.wf, "--rows", d.row], d.verify)).data[0].run.id;
  d.settle(source);
  injectFault(d.t.f.root, { command: "workflows nodes test", kind: "approval_required" });
  const held = clayx(["workflows", "nodes", "test", d.wf, d.nodes[1]!, "--source-run", source, "--from-here"], d.build);
  expect([held.exitCode, errorOf(held).code]).toEqual([1, "approval_required"]);
  const aar = /aar_[A-Za-z0-9]+/.exec(held.stderr + held.stdout)![0];
  // Meanwhile Build adds a write node downstream; approving now would run it, priced as the one named node.
  clayx(["workflows", "nodes", "create", d.wf, "--input", tool("Notify AE", "send-slack-message", d.nodes[2]!)], d.build);
  const spent = d.spent();
  const approve = clayx(["approvals", "approve", aar], d.build);
  expect(approve.exitCode).toBe(EXIT_DENIED);
  expect(approve.stderr).toContain("Build may approve only a pending single-node test");
  expect(d.spent()).toBe(spent);
});

/** Hold a node test in the twin whose recorded input is only { nodeId, sourceRunId }: nothing says whether it runs downstream. */
function holdSourceRunTest(d: ReturnType<typeof chain>, id: string, node: string, source: string) {
  const config = loadTwinConfig(d.t.f.root);
  config.requests[id] = { args: ["workflows", "nodes", "test", d.wf, node, "--source-run", source], cwd: d.t.f.root, action: "workflows.nodes.test", workflowId: d.wf, decision: null };
  saveTwinConfig(d.t.f.root, config);
}

test("a held source-run test is approved as a downstream test, even when Clay's record carries no marker", () => {
  const d = chain();
  const source: string = json(clayx(["workflows", "test-data", "run", d.wf, "--rows", d.row], d.verify)).data[0].run.id;
  d.settle(source);
  // Build adds a write node at the end. A held source-run test of the middle node names one node, but may run the path.
  clayx(["workflows", "nodes", "create", d.wf, "--input", tool("Notify AE", "send-slack-message", d.nodes[2]!)], d.build);
  holdSourceRunTest(d, "aar_middle", d.nodes[1]!, source);
  const spent = d.spent();
  const r = clayx(["approvals", "approve", "aar_middle"], d.build);
  expect([r.exitCode, errorOf(r).code]).toEqual([EXIT_DENIED, "downstream_writes_outside"]);
  expect(errorOf(r).message).toContain("Notify AE");
  expect(d.spent()).toBe(spent);
});

test("a held source-run test whose path is inside Clay is priced as the whole path against Build's allowance", () => {
  const d = chain(6);
  const source: string = json(clayx(["workflows", "test-data", "run", d.wf, "--rows", d.row], d.verify)).data[0].run.id;
  d.settle(source);
  // From the first node the path is 12 credits: over the allowance, though the node alone is 2.
  holdSourceRunTest(d, "aar_first", d.nodes[0]!, source);
  const over = clayx(["approvals", "approve", "aar_first"], d.build);
  expect([over.exitCode, errorOf(over).code]).toEqual([EXIT_BUDGET, "build_test_allowance"]);
  // From the last node it is 2: approved.
  holdSourceRunTest(d, "aar_last", d.nodes[5]!, source);
  expect(clayx(["approvals", "approve", "aar_last"], d.build).exitCode).toBe(0);
});

/** A live Build call against a fake `clay` whose `graph get --mode full` answers `graph`: two paid nodes, then Slack. */
function liveGraph(graph: { edges: unknown[]; incoming?: Record<string, unknown[]> }) {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Live edge shapes");
  addResource(t.f, client, { kind: "workflow", id: "wf_mine", name: "draft", createdAt: "x", stage: "build", play: refString(play), workspaceId: "ws_demo", mode: "live" });
  const node = (id: string, name: string, actionKey: string) => ({
    id, name, nodeType: "tool", ...(graph.incoming?.[id] ? { incomingEdges: graph.incoming[id] } : {}),
    tools: [{ toolType: "clay_action", actionKey, actionPackageId: "pkg_clay", inputMappingConfig: {} }],
  });
  const body = JSON.stringify({
    summary: { workflowId: "wf_mine", edges: graph.edges },
    nodes: [node("nd_1", "Company", "enrich-company"), node("nd_2", "Headcount", "enrich-company"), node("nd_3", "Notify AE", "send-slack-message")],
  });
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows estimate-credits") echo '{"estimatedCredits":{"data":1,"action":0,"hasFanOut":false}}';;
  "workflows get") echo '{"id":"wf_mine","publishedSnapshotId":null}';;
  "workflows graph") echo '${body}';;
  "workflows nodes") echo '{"runId":"wfr_p1"}';;
  "workflows runs")
    if [[ "$3" = list ]]; then echo '{"data":[]}';
    else echo '{"runId":"wfr_p1","workflow":{"id":"wf_mine"},"status":"succeeded","dataCreditsUsed":0,"actionCreditsUsed":0}'; fi;;
`);
  const o = { factory: t.f, client, play, stage: "build" as const, mode: "live" as const };
  const r = clayx(["workflows", "nodes", "test", "wf_mine", "nd_1", "--source-run", "wfr_7", "--from-here"], o);
  return { r, ran: readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").includes("workflows nodes test") };
}

test("the downstream walk reads edges in either key spelling and from each node's own edge lists", () => {
  // summary.edges spelled the way Clay writes them (sourceNode/targetNode), not the read side's *NodeId.
  const written = liveGraph({ edges: [{ sourceNode: "nd_1", targetNode: "nd_2" }, { sourceNode: "nd_2", targetNode: "nd_3" }] });
  expect([written.r.exitCode, errorOf(written.r).code, written.ran]).toEqual([EXIT_DENIED, "downstream_writes_outside", false]);
  expect(errorOf(written.r).message).toContain("Notify AE");
  // summary.edges empty while the nodes' incomingEdges carry the wiring.
  const stored = liveGraph({ edges: [], incoming: { nd_2: [{ sourceNode: "nd_1" }], nd_3: [{ sourceNodeId: "nd_2" }] } });
  expect([stored.r.exitCode, errorOf(stored.r).code, stored.ran]).toEqual([EXIT_DENIED, "downstream_writes_outside", false]);
});

test("an edge the downstream walk can't read refuses the call instead of shortening the path", () => {
  const unread = liveGraph({ edges: [{ from: "nd_1", to: "nd_3" }] });
  expect([unread.r.exitCode, errorOf(unread.r).code, unread.ran]).toEqual([EXIT_BUDGET, "build_test_allowance", false]);
});
