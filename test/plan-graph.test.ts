import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtGraph, describeDifference, graphDifferences, parsePlanNodeTable, planGraph, uncoveredDifferences } from "../src/core/plan-graph.ts";
import { PlanDelta } from "../src/core/schemas.ts";

const delta = (d: unknown) => PlanDelta.parse(d);

test("the plan's ## Graph table becomes nodes with types and edges", () => {
  const plan = `# Plan

## Graph

| Node | Type | Goes to |
|---|---|---|
| audience_scheduled | trigger | Find companies |
| Find companies | tool | Check suppression |
| Check suppression | tool | Reject |
| Reject | code | — |

Linear with a rejection branch; see workflow.mmd.

## Gates
`;
  const graph = parsePlanNodeTable(plan)!;
  expect(graph.nodes).toEqual([
    { name: "audience_scheduled", type: "trigger" },
    { name: "Find companies", type: "tool" },
    { name: "Check suppression", type: "tool" },
    { name: "Reject", type: "code" },
  ]);
  expect(graph.edges).toEqual([
    { from: "audience_scheduled", to: "Find companies" },
    { from: "Find companies", to: "Check suppression" },
    { from: "Check suppression", to: "Reject" },
  ]);
});

test("a plan without the node table has no machine-readable graph; workflow.mmd is only the picture", () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-plan-graph-"));
  try {
    writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Graph\n\nSee workflow.mmd.\n");
    writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n  A[Find companies] --> B[Check suppression]\n");
    expect(planGraph(dir)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the built graph is read from graph get with triggers and both edge views", () => {
  const graph = builtGraph({
    summary: {
      triggers: [{ id: "trg_1", nodeId: "trg_node", triggerType: "audience_scheduled" }],
      edges: [{ sourceNodeId: "nd_a", targetNodeId: "nd_b" }],
    },
    nodes: [
      { id: "nd_a", name: "Find companies", nodeType: "tool", incomingEdges: [{ sourceNode: "trg_node" }] },
      { id: "nd_b", name: "Check suppression", nodeType: "code", incomingEdges: [{ sourceNode: "nd_a" }] },
    ],
  })!;
  expect(graph.nodes).toContainEqual({ name: "audience_scheduled", type: "trigger" });
  expect(graph.nodes).toContainEqual({ name: "Find companies", type: "tool" });
  expect(graph.edges).toContainEqual({ from: "Find companies", to: "Check suppression" });
});

test("an added node, a dropped node and a rewired edge are each a difference a planDelta can record", () => {
  const planned = {
    nodes: [
      { name: "A", type: "tool" },
      { name: "B", type: "code" },
      { name: "C", type: "code" },
    ],
    edges: [
      { from: "A", to: "B" },
      { from: "B", to: "C" },
    ],
  };
  const built = {
    nodes: [
      { name: "A", type: "tool" },
      { name: "B", type: "code" },
      { name: "C", type: "code" },
      { name: "D", type: "tool" },
    ],
    edges: [
      { from: "A", to: "B" },
      { from: "A", to: "C" },
    ],
  };
  const differences = graphDifferences(planned, built);
  expect(differences.map(describeDifference).sort()).toEqual([
    'the built graph has node "D", which the plan\'s graph does not plan',
    'the draft wires "A" → "C", which the plan\'s graph does not',
    'the plan\'s graph wires "B" → "C", which the draft does not',
  ]);
  // Nothing recorded: every difference fails.
  expect(uncoveredDifferences(differences, []).length).toBe(3);
  // A recorded delta with a reason clears exactly its difference.
  const deltas = [
    delta({ kind: "node-added", node: "D", reason: "run output every route needs" }),
    delta({ kind: "edge-added", from: "A", to: "C", reason: "C is the rejection target" }),
    delta({ kind: "edge-removed", from: "B", to: "C", reason: "B no longer routes to C" }),
  ];
  expect(uncoveredDifferences(differences, deltas)).toEqual([]);
  expect(uncoveredDifferences(differences, deltas.slice(0, 2)).map(describeDifference)).toEqual([
    'the plan\'s graph wires "B" → "C", which the draft does not',
  ]);
});

test("a node whose type changed is a difference", () => {
  const planned = { nodes: [{ name: "Check", type: "tool" }], edges: [] };
  const built = { nodes: [{ name: "Check", type: "code" }], edges: [] };
  expect(graphDifferences(planned, built)).toEqual([
    { kind: "node-retyped", node: "Check", plannedType: "tool", builtType: "code", key: "check" },
  ]);
});

test("a built type the plan cannot name is a retype, never a silent match", () => {
  const planned = { nodes: [{ name: "Fan out", type: "tool" }], edges: [] };
  for (const builtType of ["repeat", "map", "fork", "merge", "collect", "some_future_type"]) {
    const built = { nodes: [{ name: "Fan out", type: builtType }], edges: [] };
    expect(graphDifferences(planned, built)).toEqual([
      { kind: "node-retyped", node: "Fan out", plannedType: "tool", builtType, key: "fan out" },
    ]);
  }
  // A message or rep task is a Clay tool node; the plan's word for it is not a retype.
  expect(graphDifferences({ nodes: [{ name: "Email", type: "message" }], edges: [] }, { nodes: [{ name: "Email", type: "tool" }], edges: [] })).toEqual([]);
  expect(graphDifferences({ nodes: [{ name: "Task", type: "rep task" }], edges: [] }, { nodes: [{ name: "Task", type: "tool" }], edges: [] })).toEqual([]);
});

test("manual and scheduled-search entries and waterfall nodes are planned as what the draft calls them (ORCHID-604)", () => {
  const retyped = (plannedType: string, builtType: string) =>
    graphDifferences({ nodes: [{ name: "n", type: plannedType }], edges: [] }, { nodes: [{ name: "n", type: builtType }], edges: [] }).length > 0;
  // The draft names an entry by its trigger type, so these planned cells all mean "the trigger".
  for (const cell of ["manual", "manual run", "action_source_scheduled"]) expect(retyped(cell, "trigger")).toBe(false);
  for (const cell of ["waterfall", "native waterfall node"]) expect(retyped(cell, "waterfall")).toBe(false);
  expect(retyped("waterfall", "tool")).toBe(true);
  // A tool that works on signals or webhooks is a tool, not an entry point; a rep's manual review is neither.
  for (const cell of ["signal enrichment tool", "webhook tool"]) {
    expect(retyped(cell, "tool")).toBe(false);
    expect(retyped(cell, "trigger")).toBe(true);
  }
  expect(retyped("manual review", "trigger")).toBe(true);
  for (const cell of ["signal", "webhook", "schedule"]) expect(retyped(cell, "trigger")).toBe(false);
});

test("a node name with a comma is one edge target, not two (ORCHID-604)", () => {
  const graph = parsePlanNodeTable(`## Graph

| Node | Type | Goes to |
|---|---|---|
| Start | trigger | Score, rank and route; Log |
| Score, rank and route | code | Log |
| Log | code | — |
`)!;
  expect(graph.edges).toEqual([
    { from: "Start", to: "Score, rank and route" },
    { from: "Start", to: "Log" },
    { from: "Score, rank and route", to: "Log" },
  ]);
});
