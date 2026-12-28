import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { classify } from "../src/clay/classes.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, type PlayRef } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
let play: PlayRef | undefined;
afterEach(() => {
  t?.cleanup();
  play = undefined;
});

function c(args: string[]) {
  const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: classify(args).cls === "build" || classify(args).cls === "testdata" ? "build" : "verify", mode: "twin", play: play ??= createPlay(t.f, "acme", "lookalikes") });
  return { code: r.exitCode, json: r.json as Record<string, any>, err: r.stderr };
}

/** A Write to Audiences mapping as real Clay takes it (fixtures/twin/recorded-action-shapes.json). */
const WRITE = {
  entityType: { type: "static", value: "ACCOUNT" },
  "lookupFields|selectedLookupFields": { type: "static", value: ["domain"] }, "lookupFields|domain": { type: "reference", expression: "{{domain}}" },
  "recordFields|selectedRecordFields": { type: "static", value: ["org_name"] }, "recordFields|org_name": { type: "reference", expression: "{{org_name}}" },
};

function buildMinimal() {
  const wf = c(["workflows", "create", "--name", "Lookalikes"]).json.id as string;
  const trig = c(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}']).json;
  const enrich = c(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Enrich", tools: [{ toolType: "clay_action", actionKey: "enrich-company", actionPackageId: "pkg_clay", inputMappingConfig: { domain: { type: "reference", expression: "{{domain}}" } } }], incomingEdges: [{ sourceNode: trig.workflowNodeId }] })]).json.nodeId as string;
  const cond = c(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "conditional", name: "Fit?", conditionalMode: "rules", incomingEdges: [{ sourceNode: enrich }] })]).json.nodeId as string;
  return { wf, trigNode: trig.workflowNodeId as string, enrich, cond };
}

describe("Clay twin reproduces the real CLI's traps", () => {
  test("a conditional without an isDefaultRoute edge fails validation (exit 0 upstream → clayx exit 2)", () => {
    t = tempFactory();
    const { wf, cond } = buildMinimal();
    c(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Write fit", tools: [{ toolType: "clay_action", actionKey: "upsert-audiences-record", actionPackageId: "pkg_clay", inputMappingConfig: WRITE }], incomingEdges: [{ sourceNode: cond, ruleId: "fit" }] })]);
    const bad = c(["workflows", "graph", "validate", wf]);
    expect(bad.code).toBe(2);
    c(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Write rejected", tools: [{ toolType: "clay_action", actionKey: "upsert-audiences-record", actionPackageId: "pkg_clay", inputMappingConfig: WRITE }], incomingEdges: [{ sourceNode: cond, isDefaultRoute: true }] })]);
    expect(c(["workflows", "graph", "validate", wf]).json.valid).toBe(true);
  });

  test("nodes update replaces incomingEdges wholesale: forgetting the trigger edge unwires the workflow", () => {
    t = tempFactory();
    const { wf, enrich } = buildMinimal();
    c(["workflows", "nodes", "update", wf, enrich, "--input", '{"incomingEdges":[]}']);
    const v = c(["workflows", "graph", "get", wf]).json;
    expect(v.summary.edges.some((e: { targetNodeId: string }) => e.targetNodeId === enrich)).toBe(false);
  });

  test("nodes update re-creates the node's incoming edges: same endpoints, new ids; reads show outgoingEdges (GitHub #163)", () => {
    t = tempFactory();
    const { wf, trigNode, enrich, cond } = buildMinimal();
    const full = () => c(["workflows", "graph", "get", wf, "--mode", "full"]).json;
    const before = full();
    const enrichBefore = before.nodes.find((n: { id: string }) => n.id === enrich);
    expect(enrichBefore.incomingEdges).toEqual([{ id: expect.stringMatching(/^wfe_/), sourceNode: trigNode }]);
    expect(enrichBefore.outgoingEdges).toEqual([{ id: expect.stringMatching(/^wfe_/), targetNode: cond }]);
    expect(before.summary.edges.find((e: { targetNodeId: string }) => e.targetNodeId === enrich).id).toBe(enrichBefore.incomingEdges[0].id);
    // An update that doesn't mention edges still re-creates them, as live Clay does.
    expect(c(["workflows", "nodes", "update", wf, enrich, "--input", '{"description":"x"}']).code).toBe(0);
    const enrichAfter = full().nodes.find((n: { id: string }) => n.id === enrich);
    expect(enrichAfter.incomingEdges).toEqual([{ id: expect.stringMatching(/^wfe_/), sourceNode: trigNode }]);
    expect(enrichAfter.incomingEdges[0].id).not.toBe(enrichBefore.incomingEdges[0].id);
    expect(enrichAfter.outgoingEdges).toEqual(enrichBefore.outgoingEdges); // its edge to Fit? wasn't touched
    // outgoingEdges is read-side only: sending a read node back doesn't store it.
    c(["workflows", "nodes", "update", wf, enrich, "--input", JSON.stringify({ outgoingEdges: [{ targetNode: enrich }] })]);
    expect(full().nodes.find((n: { id: string }) => n.id === enrich).outgoingEdges).toEqual(enrichBefore.outgoingEdges);
  });

  test("incomingEdges must use sourceNode (sourceNodeId is read-side only); classify is not a nodeType", () => {
    t = tempFactory();
    const wf = c(["workflows", "create", "--name", "Test workflow"]).json.id as string;
    expect(c(["workflows", "nodes", "create", wf, "--input", '{"nodeType":"tool","name":"x","incomingEdges":[{"sourceNodeId":"tn_1"}]}']).code).toBe(2);
    expect(c(["workflows", "nodes", "create", wf, "--input", '{"nodeType":"classify","name":"x"}']).code).toBe(2);
  });

  test("every edit takes a snapshot; test-data seeds real-origin rows and runs report credits", () => {
    t = tempFactory();
    const { wf, cond } = buildMinimal();
    const reject = c(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Reject", code: 'def handler(context):\n    return {"outcome": "rejected"}', outputSchema: { outcome: { type: "string", description: "outcome" } }, incomingEdges: [{ sourceNode: cond, isDefaultRoute: true }] })]).json.nodeId as string;
    expect(c(["workflows", "snapshots", "list", wf]).json.data.length).toBe(4);
    const seeded = c(["workflows", "test-data", "seed", wf]).json.data;
    expect(seeded.every((r: { origin: string }) => ["csv", "record", "search", "ai"].includes(r.origin))).toBe(true);
    const run = c(["workflows", "test-data", "run", wf, "--rows", seeded[0].id]).json.data[0].run.id;
    const got = c(["workflows", "runs", "get", run]).json;
    expect(got.status).toBe("completed");
    expect(got.dataCreditsUsed).toBeGreaterThan(0);
    // Clay made this manual trigger's rows up, so none may reach a write: a saved record can start another live workflow.
    c(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Write rejected", tools: [{ toolType: "clay_action", actionKey: "upsert-audiences-record", actionPackageId: "pkg_clay", inputMappingConfig: WRITE }], incomingEdges: [{ sourceNode: reject }] })]);
    const refused = c(["workflows", "test-data", "run", wf, "--rows", seeded[0].id]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("made_event_write");
  });

  test("publish refuses an invalid graph and pins the latest snapshot when valid", () => {
    t = tempFactory();
    const pub = (args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "publish", mode: "twin" });
    expect(c(["workflows", "publish", "wf_x"]).code).toBe(77); // Verify may never publish
    const empty = c(["workflows", "create", "--name", "Test workflow"]).json.id as string;
    expect(pub(["workflows", "publish", empty, "--no-launch-sequences"]).exitCode).toBe(2);
    const { wf, cond } = buildMinimal();
    c(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Reject", tools: [{ toolType: "clay_action", actionKey: "upsert-audiences-record", actionPackageId: "pkg_clay", inputMappingConfig: WRITE }], incomingEdges: [{ sourceNode: cond, isDefaultRoute: true }] })]);
    const latest = c(["workflows", "snapshots", "list", wf]).json.data[0].id;
    const r = pub(["workflows", "publish", wf, "--no-launch-sequences"]);
    expect(r.exitCode).toBe(0);
    expect((r.json as any).workflow.publishedSnapshotId).toBe(latest);
  });
});

test("the twin serves real-shaped action schemas and rejects tool nodes that skip required inputs", () => {
  t = tempFactory();
  const schema = c(["workflows", "actions", "schema", "pkg_clay", "find-people"]).json;
  expect(schema.inputParameters.filter((p: { required?: boolean }) => p.required).map((p: { name: string }) => p.name)).toEqual(["company_domain", "job_titles"]);
  const { wf, enrich } = buildMinimal();
  c(["workflows", "nodes", "update", wf, enrich, "--input", JSON.stringify({ tools: [{ toolType: "clay_action", actionKey: "enrich-company", actionPackageId: "pkg_clay" }] })]);
  const v = c(["workflows", "graph", "validate", wf]);
  expect(v.code).toBe(2);
  expect(JSON.stringify(v.json)).toContain('does not map required input \\"domain\\"');
});

describe("the twin never runs a command for a help request", () => {
  test("ClayTwin.exec declines every help form (no state is written); clayx answers help instead", () => {
    t = tempFactory();
    const twin = new ClayTwin(t.f.root);
    for (const args of [["workflows", "create", "--help"], ["workflows", "create", "-h"], ["help", "workflows", "create"], ["workflows", "publish", "wf_1", "--help"]]) {
      expect(twin.exec(args, t.f.root)).toBeNull();
    }
    expect(existsSync(join(t.f.root, ".greenware", "twin", "state.json"))).toBe(false);
    const r = c(["workflows", "create", "--help"]);
    expect(r.code).toBe(0);
    expect(r.json.simulated).toBe(true);
    expect(c(["workflows", "list"]).json.data).toEqual([]);
  });
});
