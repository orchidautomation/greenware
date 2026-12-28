import type { ClayCallResult } from "../src/clay/clayx.ts";
import { AUDIENCE_LOOKUP } from "../src/clay/audience-lookup.ts";
import { compareCompanies } from "../src/core/person-companies.ts";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin, twinCatalog } from "../src/clay/twin.ts";
import { OWNER_ID } from "../src/clay/twin-records.ts";
import { runHandlers } from "../src/clay/twin-code.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { whoCode } from "../src/core/reps.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** A run on the twin follows the graph and records each step (ORCHID-768). */
setDefaultTimeout(60_000);

let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

type Json = Record<string, any>;
function call(...args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  return { code: r.exitCode, json: (r.stdout ? JSON.parse(r.stdout) : undefined) as Json, error: r.stderr ? (JSON.parse(r.stderr).error as { code: string; message: string; hint?: string }) : undefined };
}
function clay(...args: string[]): Json {
  const r = call(...args);
  if (r.code !== 0) throw new Error(`clay ${args.join(" ")} → ${r.code}: ${r.error?.message}`);
  return r.json;
}

const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
const inputs = (properties: object) => ({ type: "object", properties });
const action = (actionKey: string, inputMappingConfig: object) => [{ toolType: "clay_action", actionKey, actionPackageId: actionKey === AUDIENCE_LOOKUP.key ? AUDIENCE_LOOKUP.packageId : "pkg_clay", inputMappingConfig }];
const rule = (id: string, field: string, operator: string, value?: unknown) => ({ id, name: id, condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: [field], operator, ...(value === undefined ? {} : { value }) }] } });

function draft(trigger: object) {
  const wf = clay("workflows", "create", "--name", "Draft").id as string;
  const trig = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify(trigger));
  const node = (spec: object) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify(spec)).nodeId as string;
  return { wf, trigger: trig.resourceId as string, start: trig.workflowNodeId as string, node };
}
/** Adds the rows, runs them and returns each run's id. */
function run(wf: string, rows: object[]): string[] {
  const ids = (clay("workflows", "test-data", "add", wf, "--rows", JSON.stringify(rows)).data as { id: string }[]).map((r) => r.id);
  const answer = clay("workflows", "test-data", "run", wf, "--rows", ids.join(","));
  return answer.runs ? answer.runs.map((r: Json) => r.workflowRunId) : answer.data.map((r: Json) => r.run.id);
}
const steps = (wf: string, id: string, ...flags: string[]) => clay("workflows", "runs", "steps", wf, id, ...flags).data as Json[];
const statuses = (id: string) => Object.fromEntries((clay("workflows", "runs", "get", id, "--nodes").nodes as Json[]).map((n) => [n.nodeName, n.status]));

const DEDUPE = `def handler(context):
    seen, kept = set(), []
    for company in (context.get_input("first") or []) + (context.get_input("second") or []):
        if company["domain"] not in seen:
            seen.add(company["domain"])
            kept.append(company)
    return {"companies": kept, "removed": len(context.get_input("first") or []) + len(context.get_input("second") or []) - len(kept)}
`;
const RESULT = `def handler(context):
    return {"owner": context.get_input("owner") or "unassigned", "enriched": len(context.get_input("results") or [])}
`;

/** Trigger → two searches → dedupe → US only? → Repeat enrich → account agent → live? → write, or the run's output. */
function lookalikes() {
  const d = draft({ triggerType: "audience_scheduled", entityType: "ACCOUNT", inputSchema: inputs({ domain: { type: "string" }, country: { type: "string" }, run_mode: { type: "string" } }) });
  const search = (name: string) => d.node({ nodeType: "tool", name, inputSchema: inputs({ domain: pin(d.start, "$.domain") }), tools: action("find-similar-companies", { domain: ref("{{domain}}"), limit: lit(3) }), incomingEdges: [{ sourceNode: d.start }] });
  const first = search("Search A");
  const second = search("Search B");
  const dedupe = d.node({ nodeType: "code", name: "Remove duplicates", code: DEDUPE, inputSchema: inputs({ first: pin(first, "$.result.companies", "array"), second: pin(second, "$.result.companies", "array") }), outputSchema: { type: "object", properties: { companies: { type: "array" }, removed: { type: "number" } }, required: ["companies", "removed"] }, incomingEdges: [{ sourceNode: first }, { sourceNode: second }] });
  const us = d.node({ nodeType: "conditional", name: "US only", conditionalMode: "rules", inputSchema: inputs({ country: pin(d.start, "$.country") }), rulesConditionalConfig: { rules: [rule("us", "country", "Equal", "United States")] }, incomingEdges: [{ sourceNode: dedupe }] });
  const enrich = d.node({ nodeType: "tool", name: "Enrich each", listMode: true, listEntriesRef: { sourceNodeId: dedupe, path: "$.companies" }, listFailureMode: "fail_at_end", tools: action("enrich-company", { domain: { type: "item", path: "$.domain" } }), incomingEdges: [{ sourceNode: us, ruleId: "us" }] });
  const agent = d.node({ nodeType: "agent", name: "Read the deal", incomingEdges: [{ sourceNode: enrich }] });
  clay("workflows", "nodes", "create-account-agent", d.wf, agent, "--name", "Deal reader");
  clay("workflows", "nodes", "update", d.wf, agent, "--input", JSON.stringify({ outputSchema: { deal_owner: { type: "string", description: "Owner of the won deal" }, summary: { type: "string", description: "One line" } } }));
  const live = d.node({ nodeType: "conditional", name: "Live run?", conditionalMode: "rules", inputSchema: inputs({ run_mode: pin(d.start, "$.run_mode") }), rulesConditionalConfig: { rules: [rule("live", "run_mode", "Equal", "live")] }, incomingEdges: [{ sourceNode: agent }] });
  const write = d.node({
    nodeType: "tool", name: "Write owner", inputSchema: inputs({ domain: pin(d.start, "$.domain"), owner: pin(agent, "$.deal_owner") }),
    tools: action("upsert-audiences-record", { entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": ref("{{domain}}"), "recordFields|selectedRecordFields": lit(["owner"]), "recordFields|owner": ref("{{owner}}") }),
    incomingEdges: [{ sourceNode: live, ruleId: "live" }],
  });
  const result = d.node({ nodeType: "code", name: "Run output", code: RESULT, inputSchema: inputs({ owner: pin(agent, "$.deal_owner"), results: pin(enrich, "$.results", "array") }), outputSchema: { owner: { type: "string", description: "owner" }, enriched: { type: "number", description: "enriched" } }, incomingEdges: [{ sourceNode: live, isDefaultRoute: true }] });
  const rejected = d.node({ nodeType: "code", name: "Rejected", code: 'def handler(context):\n    return {"status": "skipped:not_us"}\n', inputSchema: inputs({}), outputSchema: { status: { type: "string", description: "status" } }, incomingEdges: [{ sourceNode: us, isDefaultRoute: true }] });
  return { ...d, first, dedupe, us, enrich, agent, live, write, result, rejected };
}

test("a lookalike draft on three records: duplicates go, each row takes its own branch, and the guarded write is skipped", () => {
  const g = lookalikes();
  expect(clay("workflows", "graph", "validate", g.wf)).toMatchObject({ valid: true, errors: [] });
  const before = clay("audiences", "records", "get", "--entity-type", "companies", "--ids", "101,102,103").data;
  const [northwind, globex, initech] = run(g.wf, [{ recordId: 101 }, { recordId: 102 }, { recordId: 103 }]) as [string, string, string];

  // The two searches return the same three companies, so the Python step gets six and keeps three.
  const [deduped] = steps(g.wf, northwind, "--node-id", g.dedupe) as [Json];
  expect(deduped.stepInputs.first).toEqual(deduped.stepInputs.second);
  expect(deduped.stepInputs.first).toHaveLength(3);
  expect(deduped.stepOutputs).toEqual({ companies: deduped.stepInputs.first, removed: 3 });

  // Globex is in Canada: it takes the default branch and nothing past the condition runs.
  expect(statuses(globex)).toEqual({ "Search A": "completed", "Search B": "completed", "Remove duplicates": "completed", "US only": "completed", "Enrich each": "skipped", "Read the deal": "skipped", "Live run?": "skipped", "Write owner": "skipped", "Run output": "skipped", Rejected: "completed" });
  for (const id of [northwind, initech]) expect(statuses(id)).toMatchObject({ "Enrich each": "completed", "Read the deal": "completed", "Live run?": "completed", "Write owner": "skipped", "Run output": "completed", Rejected: "skipped" });
  expect(steps(g.wf, northwind, "--node-id", g.us)[0]).toMatchObject({ status: "completed", statusDetail: expect.stringContaining('took branch "us" to "Enrich each"') });

  // The Repeat ran once per company, each item with its own input and output.
  const entries = clay("workflows", "runs", "entries", g.wf, northwind, "--node-id", g.enrich);
  expect(entries.total).toBe(3);
  expect(entries.data.map((e: Json) => e.input.domain)).toEqual(deduped.stepOutputs.companies.map((x: Json) => x.domain));
  expect(new Set(entries.data.map((e: Json) => e.output.result.name)).size).toBe(3);

  // The account agent answers with the stored deal's owner; Initech has no deal, so there is none to report.
  expect(steps(g.wf, northwind, "--node-id", g.agent)[0]).toMatchObject({ stepInputs: { accountId: 101 }, stepOutputs: { deal_owner: OWNER_ID, summary: expect.stringContaining("simulated") } });
  expect(steps(g.wf, initech, "--node-id", g.agent)[0]!.stepOutputs.deal_owner).toBeNull();
  expect(steps(g.wf, northwind, "--node-id", g.result)[0]!.stepOutputs).toEqual({ owner: OWNER_ID, enriched: 3 });
  expect(steps(g.wf, initech, "--node-id", g.result)[0]!.stepOutputs).toEqual({ owner: "unassigned", enriched: 3 });

  // The write never ran in a test run, and no record changed.
  expect(steps(g.wf, northwind, "--node-id", g.write)).toEqual([]);
  expect(clay("audiences", "records", "get", "--entity-type", "companies", "--ids", "101,102,103").data).toEqual(before);
});

test("runs steps lists and filters steps, and runs get --verbose carries their payloads", () => {
  const g = lookalikes();
  const [id] = run(g.wf, [{ recordId: 101 }]) as [string];
  const all = steps(g.wf, id);
  expect(all.filter((s) => s.stepType === "entry")).toHaveLength(3);
  expect(all.find((s) => s.nodeId === g.enrich && s.stepType === "map_reduce")).toMatchObject({ mapReduceStats: { totalEntries: 3, successCount: 3, failedCount: 0 } });
  expect(steps(g.wf, id, "--parent-only").some((s) => s.stepType === "entry")).toBe(false);
  expect(steps(g.wf, id, "--entries-only")).toHaveLength(3);
  expect(steps(g.wf, id, "--status", "failed")).toEqual([]);
  expect(steps(g.wf, id, "--step-ids", all[0]!.stepId, "--omit-payloads")).toEqual([{ ...all[0]!, stepInputs: null, stepOutputs: null }]);
  expect(call("workflows", "runs", "steps", g.wf, id, "--parent-only", "--entries-only").code).toBe(2);
  expect(call("workflows", "runs", "steps", g.wf, id, "--status", "skipped").code).toBe(2);
  expect(call("workflows", "runs", "steps", g.wf, "wfr_none").code).toBe(6);

  const verbose = clay("workflows", "runs", "get", id, "--verbose");
  const at = (nodeId: string) => verbose.nodes.find((n: Json) => n.nodeId === nodeId);
  expect(at(g.result)).toMatchObject({ inputs: { owner: OWNER_ID }, outputs: { owner: OWNER_ID, enriched: 3 } });
  expect(at(g.enrich).entrySteps).toHaveLength(3);
  expect(at(g.write)).toMatchObject({ status: "skipped", startedAt: null });
  expect(verbose.progress).toMatchObject({ completed: 8, failed: 0, total: 8, percentage: 100 });
  // Without a detail flag only the long-running nodes show.
  expect(clay("workflows", "runs", "get", id).nodes.map((n: Json) => n.nodeId)).toEqual([g.enrich]);
});

test("a step that fails says why, fails its run, and stops what follows; other rows go on", () => {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ n: { type: "number" } }) });
  const half = d.node({ nodeType: "code", name: "Divide", code: 'def handler(context):\n    print("got", context.get_input("n"))\n    return {"x": 10 / context.get_input("n")}\n', inputSchema: inputs({ n: pin(d.start, "$.n", "number") }), outputSchema: { x: { type: "number", description: "x" } }, incomingEdges: [{ sourceNode: d.start }] });
  const typed = d.node({ nodeType: "code", name: "Label", code: 'def handler(context):\n    return {"label": context.get_input("x")}\n', inputSchema: inputs({ x: pin(half, "$.x", "number") }), outputSchema: { label: { type: "string", description: "label" } }, incomingEdges: [{ sourceNode: half }] });
  const [zero, five] = run(d.wf, [{ inputs: { n: 0 } }, { inputs: { n: 5 } }]) as [string, string];
  expect(clay("workflows", "runs", "get", zero, "--nodes")).toMatchObject({ status: "failed", error: expect.stringContaining("Divide: ZeroDivisionError"), nodes: [{ status: "failed", errors: [expect.stringContaining("ZeroDivisionError")] }, { status: "skipped" }] });
  expect(steps(d.wf, five, "--node-id", half)[0]).toMatchObject({ status: "completed", stepOutputs: { x: 2 }, statusDetail: "printed: got 5" });
  // The second node breaks its own output schema, which Clay checks as it runs.
  expect(steps(d.wf, five, "--node-id", typed)[0]).toMatchObject({ status: "failed", errors: ["output schema mismatch: label should be string, got number"] });
});

test("a Repeat's failed items fail the step, or are left out with ignore_errors", () => {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ list: { type: "array" } }) });
  const each = d.node({ nodeType: "code", name: "Each", listMode: true, listEntriesRef: { sourceNodeId: d.start, path: "$.list" }, code: 'def handler(context):\n    return {"up": context.item.upper()}\n', outputSchema: { up: { type: "string", description: "up" } }, incomingEdges: [{ sourceNode: d.start }] });
  const row = [{ inputs: { list: ["a", 1, "b"] } }];
  const [strict] = run(d.wf, row) as [string];
  expect(clay("workflows", "runs", "get", strict).status).toBe("failed");
  const page = clay("workflows", "runs", "entries", d.wf, strict, "--node-id", each, "--status", "failed");
  expect(page).toMatchObject({ total: 1, data: [{ index: 1, status: "failed", error: expect.stringContaining("AttributeError") }] });
  expect(clay("workflows", "runs", "entries", d.wf, strict, "--data-list-id", page.dataListId, "--limit", "2")).toMatchObject({ total: 3, nextOffset: 2 });
  expect(clay("workflows", "runs", "entries", d.wf, strict, "--node-id", each, "--search", "\"B\"").total).toBe(1);
  expect(call("workflows", "runs", "entries", d.wf, strict).code).toBe(2);
  expect(call("workflows", "runs", "entries", d.wf, strict, "--node-id", "nd_none").code).toBe(6);

  clay("workflows", "nodes", "update", d.wf, each, "--input", '{"listFailureMode":"ignore_errors"}');
  const [kept] = run(d.wf, row) as [string];
  expect(steps(d.wf, kept, "--node-id", each, "--parent-only")[0]).toMatchObject({ status: "completed", stepOutputs: { results: [{ up: "A" }, { up: "B" }] }, statusDetail: expect.stringContaining("1 of 3 items failed") });
});

test("a required output left empty fails its step, except where only a live run could fill it, which the step says", () => {
  const d = draft({ triggerType: "audience_segment", entityType: "ACCOUNT", inputSchema: inputs({ domain: { type: "string" }, run_id: { type: "string" } }) });
  const echo = (name: string, path: string) => d.node({ nodeType: "code", name, code: 'def handler(context):\n    return {"v": context.get_input("v")}\n', inputSchema: inputs({ v: pin(d.start, path) }), outputSchema: { v: { type: "string", description: "v" } }, incomingEdges: [{ sourceNode: d.start }] });
  const receipt = echo("Receipt", "$.run_id");
  const [first] = run(d.wf, [{ recordId: 101 }]) as [string];
  expect(steps(d.wf, first, "--node-id", receipt)[0]).toMatchObject({ status: "completed", statusDetail: expect.stringContaining("REAL CLAY WOULD FAIL THIS STEP: output schema mismatch: v is required") });
  const typo = echo("Typo", "$.domian");
  const [second] = run(d.wf, [{ recordId: 102 }]) as [string];
  expect(steps(d.wf, second, "--node-id", typo)[0]).toMatchObject({ status: "failed", errors: ["output schema mismatch: v is required"] });
});

test("a conditional without rules still runs every branch, and says real Clay does not", () => {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ x: { type: "string" } }) });
  const fork = d.node({ nodeType: "conditional", name: "Fork", conditionalMode: "rules", incomingEdges: [{ sourceNode: d.start }] });
  for (const [name, edge] of [["Yes", { ruleId: "yes" }], ["No", { isDefaultRoute: true }]] as const) d.node({ nodeType: "code", name, code: "def handler(context):\n    return {}\n", incomingEdges: [{ sourceNode: fork, ...edge }] });
  const [id] = run(d.wf, [{ inputs: { x: "1" } }]) as [string];
  expect(statuses(id)).toEqual({ Fork: "completed", Yes: "completed", No: "completed" });
  expect(steps(d.wf, id, "--node-id", fork)[0]!.statusDetail).toContain("EVERY branch, which real Clay does not");
});

test("a conditional's code mode takes the branch its Python names", () => {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ n: { type: "number" } }) });
  const gate = d.node({ nodeType: "conditional", name: "Gate", conditionalMode: "code", code: 'def handler(context):\n    if context.get_input("n") > 5:\n        context.transition_to("Big", "big")\n', inputSchema: inputs({ n: pin(d.start, "$.n", "number") }), incomingEdges: [{ sourceNode: d.start }] });
  for (const [name, edge] of [["Big", { transitionId: "big" }], ["Small", { isDefaultRoute: true }]] as const) d.node({ nodeType: "code", name, code: "def handler(context):\n    return {}\n", incomingEdges: [{ sourceNode: gate, ...edge }] });
  const [nine, one] = run(d.wf, [{ inputs: { n: 9 } }, { inputs: { n: 1 } }]) as [string, string];
  expect(statuses(nine)).toMatchObject({ Big: "completed", Small: "skipped" });
  expect(statuses(one)).toMatchObject({ Big: "skipped", Small: "completed" });
});

/** A conditional whose Python makes one call, with a branch to each named step, run on one row. */
function transition(python: string, branches: [name: string, edge: object][]) {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ n: { type: "number" } }) });
  const gate = d.node({ nodeType: "conditional", name: "Gate", conditionalMode: "code", code: `def handler(context):\n    ${python}\n`, inputSchema: inputs({ n: pin(d.start, "$.n", "number") }), incomingEdges: [{ sourceNode: d.start }] });
  for (const [name, edge] of branches) d.node({ nodeType: "code", name, code: "def handler(context):\n    return {}\n", incomingEdges: [{ sourceNode: gate, ...edge }] });
  const [id] = run(d.wf, [{ inputs: { n: 1 } }]) as [string];
  return { status: clay("workflows", "runs", "get", id).status as string, steps: statuses(id), gate: steps(d.wf, id, "--node-id", gate)[0]! };
}
const BIG_SMALL: [string, object][] = [["Big", { transitionId: "big" }], ["Small", { isDefaultRoute: true }]];

test("transition_to finds the branch by the step's name alone, the default one included", () => {
  expect(transition('context.transition_to("Big")', BIG_SMALL)).toMatchObject({ status: "completed", steps: { Big: "completed", Small: "skipped" }, gate: { stepOutputs: { branchId: "big", nextNodes: ["Big"] } } });
  expect(transition('context.transition_to("Small")', BIG_SMALL)).toMatchObject({ status: "completed", steps: { Big: "skipped", Small: "completed" }, gate: { stepOutputs: { branchId: "default", nextNodes: ["Small"] } } });
  // An edge that carries no branch id is still the edge to that step, and opens no other.
  expect(transition('context.transition_to("Big")', [["Big", {}], ["Other", {}], ["Small", { isDefaultRoute: true }]])).toMatchObject({ status: "completed", steps: { Big: "completed", Other: "skipped", Small: "skipped" } });
});

test("transition_to that matches no branch, or two, fails the step and names the branches there are", () => {
  const TWO: [string, object][] = [["Big", { transitionId: "big" }], ["Big", { transitionId: "huge" }], ["Small", { isDefaultRoute: true }]];
  for (const [python, branches, why, listed] of [
    ['context.transition_to("Big", "bgi")', BIG_SMALL, 'transition_to("Big", "bgi") matches no branch', '"Big" ("big"), "Small" (default)'],
    ['context.transition_to("Bgi")', BIG_SMALL, 'transition_to("Bgi") matches no branch', '"Big" ("big"), "Small" (default)'],
    ['context.transition_to("Small", "big")', BIG_SMALL, 'transition_to("Small", "big") matches no branch', '"Big" ("big"), "Small" (default)'],
    ['context.transition_to("Big")', TWO, 'transition_to("Big") matches 2 branches', '"Big" ("big"), "Big" ("huge"), "Small" (default)'],
  ] as const) {
    const got = transition(python, branches as [string, object][]);
    expect([python, got.status, got.gate.status]).toEqual([python, "failed", "failed"]);
    expect(got.gate.errors[0]).toContain(why);
    expect(got.gate.errors[0]).toContain(listed);
    expect(got.steps).toMatchObject({ Small: "skipped" });
  }
  expect(transition('context.transition_to("Big", "huge")', TWO).gate.stepOutputs.branchId).toBe("huge");
});

test("a run costs what its recorded steps cost: a skipped branch is free, and a Repeat is charged for each item", () => {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ domain: { type: "string" }, many: { type: "string" }, list: { type: "array" } }) });
  const gate = d.node({ nodeType: "conditional", name: "Gate", conditionalMode: "rules", inputSchema: inputs({ many: pin(d.start, "$.many") }), rulesConditionalConfig: { rules: [rule("some", "many", "Equal", "yes")] }, incomingEdges: [{ sourceNode: d.start }] });
  const each = d.node({ nodeType: "tool", name: "Each", listMode: true, listEntriesRef: { sourceNodeId: d.start, path: "$.list" }, tools: action("enrich-company", { domain: ref("{{__item}}") }), incomingEdges: [{ sourceNode: gate, ruleId: "some" }] });
  const one = d.node({ nodeType: "tool", name: "One", tools: action("enrich-company", { domain: ref("{{domain}}") }), incomingEdges: [{ sourceNode: gate, isDefaultRoute: true }] });
  const price = clay("workflows", "estimate-credits", d.wf, "--node", one).estimatedCredits.data as number;
  expect(price).toBeGreaterThan(0);

  const [three, none] = run(d.wf, [{ inputs: { domain: "a.example", many: "yes", list: ["a.example", "b.example", "c.example"] } }, { inputs: { domain: "a.example", many: "no", list: [] } }]) as [string, string];
  const cost = (id: string) => { const r = clay("workflows", "runs", "get", id); return [r.dataCreditsUsed, r.actionCreditsUsed]; };
  expect(statuses(three)).toEqual({ Gate: "completed", Each: "completed", One: "skipped" });
  expect(cost(three)).toEqual([3 * price, 4]);
  expect(statuses(none)).toEqual({ Gate: "completed", Each: "skipped", One: "completed" });
  expect(cost(none)).toEqual([price, 2]);
  // The step, its items and the run agree, and so does every other place a run's credits are read.
  expect(steps(d.wf, three, "--node-id", each, "--parent-only")[0]!.mapReduceStats.creditsUsed).toBe(3 * price);
  expect(clay("workflows", "runs", "entries", d.wf, three, "--node-id", each).data.reduce((n: number, e: Json) => n + e.creditsUsed, 0)).toBe(3 * price);
  const queried = clay("workflows", "runs", "query", "run", "--query", "select from runs").data as Json[];
  expect(Object.fromEntries(queried.map((r) => [r.id, [r.dataCreditsUsed, r.actionCreditsUsed]]))).toEqual({ [three]: [3 * price, 4], [none]: [price, 2] });
  // One step tested alone costs what it alone did.
  expect(cost(clay("workflows", "nodes", "test", d.wf, each, "--source-run", three).runId)).toEqual([3 * price, 3]);
});

test("a run that fails is charged for the steps before the failure and the failed one, not for the rest", () => {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ domain: { type: "string" } }) });
  const bad = d.node({ nodeType: "code", name: "Bad", code: "def handler(context):\n    raise ValueError('no')\n", incomingEdges: [{ sourceNode: d.start }] });
  d.node({ nodeType: "tool", name: "Paid", tools: action("enrich-company", { domain: ref("{{domain}}") }), incomingEdges: [{ sourceNode: bad }] });
  const [id] = run(d.wf, [{ inputs: { domain: "a.example" } }]) as [string];
  expect(clay("workflows", "runs", "get", id)).toMatchObject({ status: "failed", dataCreditsUsed: 0, actionCreditsUsed: 1 });
});

test("steps the twin can't compute answer the same value for the same input, marked; enrichment and a record lookup answer the stored record", () => {
  const d = draft({ triggerType: "audience_segment", entityType: "ACCOUNT", inputSchema: inputs({ domain: { type: "string" } }) });
  const add = (name: string, key: string, mapping: object) => d.node({ nodeType: "tool", name, tools: action(key, mapping), incomingEdges: [{ sourceNode: d.start }] });
  const enrich = add("Enrich", "enrich-company", { domain: ref("{{domain}}") });
  const lookup = add("Look up", "lookup-audiences-record", { entity_type: lit("ACCOUNT"), domain: ref("{{domain}}") });
  const suppress = d.node({ nodeType: "tool", name: "Suppress", tools: [{ toolType: "clay_function", tableId: "function:t_suppress", inputMappingConfig: { domain: ref("{{domain}}") } }], incomingEdges: [{ sourceNode: d.start }] });
  const score = d.node({ nodeType: "agent", name: "Score", agentName: "Scorer", agentPrompt: "Score {{domain}}", outputSchema: { score: { type: "number", minimum: 1, maximum: 5, description: "score" }, tier: { type: "select", options: '[{"text":"A"},{"text":"B"}]', description: "tier" }, reason: { type: "string", description: "reason" } }, incomingEdges: [{ sourceNode: d.start }] });
  const write = add("Write", "upsert-audiences-record", { entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": ref("{{domain}}"), "recordFields|selectedRecordFields": lit(["industry"]), "recordFields|industry": lit("Changed") });
  const rows = clay("workflows", "test-data", "add", d.wf, "--rows", '[{"recordId":101},{"recordId":103}]').data as { id: string }[];
  const start = () => clay("workflows", "test-data", "run", d.wf, "--rows", rows.map((r) => r.id).join(",")).runs.map((r: Json) => r.workflowRunId) as [string, string];
  const [one, other] = start();
  const [again] = start();
  const out = (id: string, node: string) => steps(d.wf, id, "--node-id", node)[0]!.stepOutputs;
  for (const node of [enrich, score]) {
    expect(out(again, node)).toEqual(out(one, node));
    expect(out(other, node)).not.toEqual(out(one, node));
  }
  expect(out(one, enrich)).toMatchObject({ success: true, result: { name: "Northwind", employee_count: 180, country: "United States" }, simulatorAssumption: expect.stringContaining("Simulated: ") });
  const answer = out(one, score);
  expect([answer.score >= 1 && answer.score <= 5, ["A", "B"].includes(answer.tier), answer.reason.startsWith("simulated ")]).toEqual([true, true, true]);
  expect(out(one, lookup).result).toMatchObject({ found: true, record: { fields: { org_name: "Northwind", industry: "Financial Services" } }, records: [{ fields: { id: 101 } }] });
  expect([out(one, suppress).result, out(other, suppress).result]).toEqual([{ suppressed: true, reason: "customer" }, { suppressed: false, reason: "none" }]);
  expect(steps(d.wf, one, "--node-id", write)[0]).toMatchObject({ stepOutputs: { result: { recordId: "101", created: false } }, statusDetail: expect.stringContaining('it saved "industry" on companies record 101') });
  // The save is kept (ORCHID-744): the second run's lookup reads what the first run wrote.
  expect(out(again, lookup).result.record.fields.industry).toBe("Changed");
  expect(clay("audiences", "records", "get", "--entity-type", "companies", "--ids", "101").data[0].fields.industry).toBe("Changed");
});

test("nodes test records its step: --inputs replace, --source-run reuses, --from-here follows the draft on", () => {
  const g = lookalikes();
  const [source] = run(g.wf, [{ recordId: 101 }]) as [string];
  const start = (...args: string[]) => clay("workflows", "nodes", "test", g.wf, ...args).runId as string;
  const only = start(g.result, "--inputs", '{"owner":"someone","results":[1,2]}');
  expect(steps(g.wf, only)).toMatchObject([{ nodeId: g.result, stepOutputs: { owner: "someone", enriched: 2 } }]);
  const reused = start(g.result, "--source-run", source, "--inputs", '{"owner":"someone"}');
  expect(steps(g.wf, reused)).toMatchObject([{ stepOutputs: { owner: "someone", enriched: 3 } }]);
  const onward = start(g.agent, "--from-here", "--source-run", source);
  expect(statuses(onward)).toEqual({ "Read the deal": "completed", "Live run?": "completed", "Write owner": "skipped", "Run output": "completed" });
  expect(steps(g.wf, onward, "--node-id", g.result)[0]!.stepOutputs).toEqual({ owner: OWNER_ID, enriched: 3 });
  expect(call("workflows", "nodes", "test", g.wf, g.write, "--source-run", source, "--inputs", '{"domain":"x.example"}').error?.message).toContain("no finished inputs");
});

test("a workflow function runs its own graph and answers its bound outputs", () => {
  const fn = draft({ triggerType: "manual", inputSchema: inputs({ domain: { type: "string" } }) });
  const tidy = fn.node({ nodeType: "code", name: "Tidy", code: 'def handler(context):\n    return {"domain": context.get_input("domain").lower()}\n', inputSchema: inputs({ domain: pin(fn.start, "$.domain") }), outputSchema: { domain: { type: "string", description: "domain" } }, incomingEdges: [{ sourceNode: fn.start }] });
  clay("workflows", "set-outputs", fn.wf, "--input", JSON.stringify({ outputSchema: { type: "object", properties: { clean: { type: "string" } } }, outputRefs: { clean: { sourceNodeId: tidy, path: "$.domain" } } }));
  const d = draft({ triggerType: "manual", inputSchema: inputs({ site: { type: "string" } }) });
  const caller = d.node({ nodeType: "subworkflow_call", name: "Call", subworkflowId: fn.wf, inputSchema: inputs({ site: pin(d.start, "$.site") }), inputMappingConfig: { domain: ref("{{site}}") }, incomingEdges: [{ sourceNode: d.start }] });
  const [id] = run(d.wf, [{ inputs: { site: "ACME.example" } }]) as [string];
  expect(steps(d.wf, id, "--node-id", caller)[0]!.stepOutputs).toEqual({ success: true, result: { clean: "acme.example" } });
});

test("what is simulated says so through a function, a function inside a function and a pin with no edge, wherever a run is read", () => {
  const packageId = twinCatalog().actions.find((a) => a.actionKey === "find-company-lookalikes-v2")!.packageId;
  const similar = { nodeType: "tool", name: "Similar", tools: [{ toolType: "clay_action", actionKey: "find-company-lookalikes-v2", actionPackageId: packageId, inputMappingConfig: { company_identifier: ref("{{domain}}"), locations: lit(["Texas"]) } }] };
  const takes = { triggerType: "manual", inputSchema: inputs({ domain: { type: "string" } }) };
  const PLAIN = 'def handler(context):\n    return {"ok": "yes"}\n';
  /** A function that runs `spec`, then a step that adds nothing to say, and gives back what `path` of the first holds. */
  const wrap = (spec: object, path: string) => {
    const fn = draft(takes);
    const step = fn.node({ inputSchema: inputs({ domain: pin(fn.start, "$.domain") }), ...spec, incomingEdges: [{ sourceNode: fn.start }] });
    fn.node({ nodeType: "code", name: "After", code: PLAIN, inputSchema: inputs({}), outputSchema: { ok: { type: "string", description: "ok" } }, incomingEdges: [{ sourceNode: step }] });
    clay("workflows", "set-outputs", fn.wf, "--input", JSON.stringify({ outputSchema: { type: "object", properties: { companies: { type: "array" } } }, outputRefs: { companies: { sourceNodeId: step, path } } }));
    return { nodeType: "subworkflow_call", name: "Call", subworkflowId: fn.wf, inputMappingConfig: { domain: ref("{{domain}}") } };
  };
  const once = wrap(similar, "$.result.companies");
  const twice = wrap(once, "$.result.companies");
  const COUNT = 'def handler(context):\n    return {"n": len(context.get_input("companies"))}\n';
  for (const [spec, depth] of [[similar, 0], [once, 1], [twice, 2]] as const) {
    const d = draft(takes);
    const found = d.node({ inputSchema: inputs({ domain: pin(d.start, "$.domain") }), ...spec, incomingEdges: [{ sourceNode: d.start }] });
    const between = d.node({ nodeType: "code", name: "Between", code: PLAIN, inputSchema: inputs({}), outputSchema: { ok: { type: "string", description: "ok" } }, incomingEdges: [{ sourceNode: d.start }] });
    // Its value comes from the search, and its edge from a step that has nothing to do with it.
    const counted = d.node({ nodeType: "code", name: "Count", code: COUNT, inputSchema: inputs({ companies: pin(found, "$.result.companies", "array") }), outputSchema: { n: { type: "number", description: "n" } }, incomingEdges: [{ sourceNode: between }] });
    const [id] = run(d.wf, [{ inputs: { domain: "northwind.example" } }]) as [string];
    const [source, plain, after] = [found, between, counted].map((node) => steps(d.wf, id, "--node-id", node)[0]!.statusDetail as string | undefined);
    expect([depth, source, after, plain]).toEqual([depth, expect.stringMatching(/simulated result: .* did not run.*Not applied, because the workspace holds nothing to judge locations by/), expect.stringContaining("after a simulated step"), undefined]);
    expect(source!.split("inside the function: ").length - 1).toBe(depth);
    // `runs get --nodes` is where Verify looks. The note is the simulator's own field there.
    for (const flag of ["--nodes", "--verbose"]) {
      const nodes = clay("workflows", "runs", "get", id, flag).nodes as Json[];
      expect([flag, ...[found, between, counted].map((node) => nodes.find((n) => n.nodeId === node)!.simulatorNote)]).toEqual([flag, source, undefined, after]);
    }
  }
});

test("a step real Clay would fail says so on the step that calls it: through functions, a Repeat, a simulated step before it, and a function that fails later", () => {
  const takes = { triggerType: "manual", inputSchema: inputs({ domain: { type: "string" } }) };
  // It reads an input it doesn't declare, so real Clay leaves its required output empty.
  const blind = { nodeType: "code", name: "Blind", code: 'def handler(context):\n    return {"v": context.get_input("domian")}\n', outputSchema: { v: { type: "string", description: "v" } } };
  const similar = { nodeType: "tool", name: "Similar", tools: [{ toolType: "clay_action", actionKey: "find-company-lookalikes-v2", actionPackageId: twinCatalog().actions.find((a) => a.actionKey === "find-company-lookalikes-v2")!.packageId, inputMappingConfig: { company_identifier: ref("{{domain}}") } }] };
  const wrap = (...specs: Json[]) => {
    const fn = draft(takes);
    let last = fn.start;
    for (const spec of specs) last = fn.node({ ...spec, ...(spec.name === "Blind" ? {} : { inputSchema: inputs({ domain: pin(fn.start, "$.domain") }) }), incomingEdges: [{ sourceNode: last }] });
    clay("workflows", "set-outputs", fn.wf, "--input", JSON.stringify({ outputSchema: { type: "object", properties: { v: { type: "string" } } }, outputRefs: { v: { sourceNodeId: last, path: "$.v" } } }));
    return { nodeType: "subworkflow_call", name: "Call", subworkflowId: fn.wf, inputMappingConfig: { domain: ref("{{domain}}") } };
  };
  const once = wrap(blind);
  // Between its own first step and the function's end, one more step fails outright.
  const stops = wrap(blind, { nodeType: "code", name: "Stop", code: "def handler(context):\n    raise ValueError('no')\n" });
  const each = { ...once, listMode: true, listFailureMode: "ignore_errors" };
  for (const [what, spec, status] of [["the step", blind, "completed"], ["a function", once, "completed"], ["a function in a function", wrap(once), "completed"], ["after a simulated step", wrap(similar, blind), "completed"], ["a Repeat", each, "completed"], ["a function that fails", stops, "failed"]] as const) {
    const d = draft({ triggerType: "manual", inputSchema: inputs({ domain: { type: "string" }, list: { type: "array" } }) });
    const step = d.node({ ...spec, ...(spec === blind ? {} : { inputSchema: inputs({ domain: pin(d.start, "$.domain") }) }), ...(spec === each ? { listEntriesRef: { sourceNodeId: d.start, path: "$.list" } } : {}), incomingEdges: [{ sourceNode: d.start }] });
    const [id] = run(d.wf, [{ inputs: { domain: "northwind.example", list: ["a", "b"] } }]) as [string];
    const note = steps(d.wf, id, "--node-id", step)[0]!.statusDetail as string;
    expect([what, note.split("REAL CLAY WOULD FAIL THIS STEP: ").length - 1]).toEqual([what, 1]);
    const shown = clay("workflows", "runs", "get", id, "--nodes").nodes.find((n: Json) => n.nodeId === step);
    expect({ what, ...shown }).toMatchObject({ what, status, simulatorNote: note, clayWouldFail: expect.stringContaining("REAL CLAY WOULD FAIL THIS STEP: output schema mismatch: v is required") });
  }
  // A Repeat that ignores errors goes on without the items real Clay would fail, so it is marked only when none is left.
  const some = { nodeType: "code", name: "Some", code: 'def handler(context):\n    return {"v": "x" if context.item == "a" else None}\n', outputSchema: { v: { type: "string", description: "v" } }, listMode: true };
  for (const [listFailureMode, list, marked] of [["ignore_errors", ["a", "b"], false], ["ignore_errors", ["b", "c"], true], [undefined, ["a", "b"], true]] as const) {
    const fn = draft({ triggerType: "manual", inputSchema: inputs({ list: { type: "array" } }) });
    fn.node({ ...some, ...(listFailureMode ? { listFailureMode } : {}), listEntriesRef: { sourceNodeId: fn.start, path: "$.list" }, incomingEdges: [{ sourceNode: fn.start }] });
    const d = draft({ triggerType: "manual", inputSchema: inputs({ list: { type: "array" } }) });
    d.node({ ...some, ...(listFailureMode ? { listFailureMode } : {}), listEntriesRef: { sourceNodeId: d.start, path: "$.list" }, incomingEdges: [{ sourceNode: d.start }] });
    d.node({ nodeType: "subworkflow_call", name: "Call", subworkflowId: fn.wf, inputSchema: inputs({ list: pin(d.start, "$.list", "array") }), inputMappingConfig: { list: ref("{{list}}") }, incomingEdges: [{ sourceNode: d.start }] });
    const [id] = run(d.wf, [{ inputs: { list } }]) as [string];
    for (const n of clay("workflows", "runs", "get", id, "--nodes").nodes as Json[]) {
      expect({ list, name: n.nodeName, marked: n.clayWouldFail !== undefined, note: n.simulatorNote }).toEqual({ list, name: n.nodeName, marked, note: expect.stringContaining("REAL CLAY WOULD FAIL THIS STEP") });
    }
  }
  // What it hands on is what real Clay would: the items that are left, in order.
  const d3 = draft({ triggerType: "manual", inputSchema: inputs({ list: { type: "array" } }) });
  const kept = d3.node({ ...some, code: some.code.replace('== "a"', '!= "b"'), listFailureMode: "ignore_errors", listEntriesRef: { sourceNodeId: d3.start, path: "$.list" }, incomingEdges: [{ sourceNode: d3.start }] });
  const counted = d3.node({ nodeType: "code", name: "Count", code: 'def handler(context):\n    return {"n": len(context.get_input("all"))}\n', inputSchema: inputs({ all: pin(kept, "$.results", "array") }), outputSchema: { n: { type: "number", description: "n" } }, incomingEdges: [{ sourceNode: kept }] });
  const [three] = run(d3.wf, [{ inputs: { list: ["a", "b", "c"] } }]) as [string];
  expect(steps(d3.wf, three, "--node-id", kept, "--parent-only")[0]).toMatchObject({ status: "completed", stepOutputs: { results: [{ v: "x" }, { v: "x" }] }, mapReduceStats: { totalEntries: 3, successCount: 2, failedCount: 1 }, statusDetail: expect.stringMatching(/REAL CLAY WOULD FAIL THIS STEP.*1 of 3 items failed and were left out/) });
  expect(steps(d3.wf, three, "--node-id", counted)[0]!.stepOutputs).toEqual({ n: 2 });
  // Nothing is marked where real Clay would run it too.
  const d = draft(takes);
  d.node({ nodeType: "code", name: "Fine", code: 'def handler(context):\n    return {"v": "x"}\n', outputSchema: { v: { type: "string", description: "v" } }, incomingEdges: [{ sourceNode: d.start }] });
  const [id] = run(d.wf, [{ inputs: { domain: "a.example" } }]) as [string];
  expect(clay("workflows", "runs", "get", id, "--nodes").nodes[0]).not.toHaveProperty("clayWouldFail");
});

test("a function that fails after a simulated step says what was simulated", () => {
  const fn = draft({ triggerType: "manual", inputSchema: inputs({ domain: { type: "string" } }) });
  const enrich = fn.node({ nodeType: "tool", name: "Enrich", tools: action("enrich-company", { domain: ref("{{domain}}") }), incomingEdges: [{ sourceNode: fn.start }] });
  fn.node({ nodeType: "code", name: "Stop", code: "def handler(context):\n    raise ValueError('too small')\n", incomingEdges: [{ sourceNode: enrich }] });
  const d = draft({ triggerType: "manual", inputSchema: inputs({ domain: { type: "string" } }) });
  const caller = d.node({ nodeType: "subworkflow_call", name: "Call", subworkflowId: fn.wf, inputMappingConfig: { domain: ref("{{domain}}") }, incomingEdges: [{ sourceNode: d.start }] });
  const [id] = run(d.wf, [{ inputs: { domain: "northwind.example" } }]) as [string];
  expect(steps(d.wf, id, "--node-id", caller)[0]).toMatchObject({ status: "failed", errors: [expect.stringContaining("the function failed at Stop")], statusDetail: expect.stringContaining("inside the function: Enrich: simulated result") });
});

test("runs query counts and pages runs by status, time and batch, and refuses what isn't recorded", () => {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ n: { type: "number" } }) });
  d.node({ nodeType: "code", name: "Divide", code: 'def handler(context):\n    return {"x": 1 / context.get_input("n")}\n', inputSchema: inputs({ n: pin(d.start, "$.n", "number") }), outputSchema: { x: { type: "number", description: "x" } }, incomingEdges: [{ sourceNode: d.start }] });
  const [bad, good, last] = run(d.wf, [{ inputs: { n: 0 } }, { inputs: { n: 1 } }, { inputs: { n: 2 } }]) as [string, string, string];
  const query = (q: string, ...rest: string[]) => call("workflows", "runs", "query", "run", "--query", q, ...rest);
  expect(query('select from runs where status = "failed"').json).toMatchObject({ mode: "select", data: [{ id: bad, status: "failed", trigger: { id: d.trigger }, inputFieldCount: 1 }] });
  expect(query('count from runs where created_at >= today() - interval 7 day and not status in ("failed", "running")').json).toMatchObject({ mode: "count", count: 2 });
  const page = query("select from runs", "--limit", "2").json;
  expect(page.data.map((r: Json) => r.id)).toEqual([last, good]);
  expect(query("select from runs", "--limit", "2", "--cursor", page.cursor).json.data.map((r: Json) => r.id)).toEqual([bad]);
  expect(query(`count from runs where run_batch = "${page.data[0].runBatch.id}"`).json.count).toBe(3);
  expect([query("select from people").code, query('select from runs where status = "done"').code, query("select from runs where nodes.exists(status = \"failed\")").code]).toEqual([2, 2, 80]);
  expect(clay("workflows", "runs", "query", "reference").reference).toContain("simulated Clay");
});

test("a machine without Python answers not modelled, with a hint, and starts no run", () => {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ n: { type: "number" } }) });
  d.node({ nodeType: "code", name: "Score", code: "def handler(context):\n    return {}\n", incomingEdges: [{ sourceNode: d.start }] });
  const [row] = clay("workflows", "test-data", "add", d.wf, "--rows", '[{"inputs":{"n":1}}]').data as [{ id: string }];
  writeFileSync(join(t.f.root, "h.py"), "def handler(context):\n    return {}\n");
  const without = new ClayTwin(t.f.root, { python: null });
  for (const args of [["workflows", "test-data", "run", d.wf, "--rows", row.id], ["workflows", "code", "test", "--file", "h.py"]]) {
    const r = without.exec(args, t.f.root)!;
    expect(r.exitCode).toBe(80);
    expect(JSON.parse(r.stderr).error).toMatchObject({ code: "twin_unsupported", retryable: false, hint: expect.stringContaining("install Python 3") });
  }
  expect(clay("workflows", "runs", "list", d.wf).data).toEqual([]);
});

test("a retest of a tool needs only the values that come from the bad run typed, not a setting the step fixes (ORCHID-782)", () => {
  const d = draft({ triggerType: "manual", inputSchema: inputs({ domain: { type: "string" } }) });
  const blind = d.node({ nodeType: "code", name: "Blind", code: 'def handler(context):\n    return {"v": context.get_input("v")}\n', outputSchema: { v: { type: "string", description: "v" } }, incomingEdges: [{ sourceNode: d.start }] });
  const search = d.node({ nodeType: "tool", name: "Search", inputSchema: inputs({ v: pin(blind, "$.v") }), tools: action("find-similar-companies", { domain: ref("{{v}}"), limit: lit(3) }), incomingEdges: [{ sourceNode: blind }] });
  const [source] = run(d.wf, [{ inputs: { domain: "acme.com" } }]) as [string];
  const test = (from: string, ...typed: string[]) => clay("workflows", "nodes", "test", d.wf, search, "--source-run", from, ...typed).runId as string;
  const marked = (id: string) => clay("workflows", "runs", "get", id, "--nodes").nodes[0].clayWouldFail !== undefined;
  const alone = test(source); // its own run holds the tool alone, with both values
  expect(marked(alone)).toBe(true);
  for (const [given, bad] of [[{ limit: 5 }, true], [{ v: "x.example", limit: 5 }, true], [{ v: "x.example", domain: "x.example" }, false]] as const) {
    expect({ given, bad: marked(test(alone, "--inputs", JSON.stringify(given))) }).toEqual({ given, bad });
  }
});

test("where the deals have no owner, an account agent gives the company's own, and none for a deal's", () => {
  const was = process.env.GW_TWIN_WORKSPACE;
  process.env.GW_TWIN_WORKSPACE = "company-owners";
  try {
    const d = draft({ triggerType: "audience_scheduled", entityType: "ACCOUNT", inputSchema: inputs({ domain: { type: "string" } }) });
    const agent = d.node({ nodeType: "agent", name: "Read the account", incomingEdges: [{ sourceNode: d.start }] });
    clay("workflows", "nodes", "create-account-agent", d.wf, agent, "--name", "Reader");
    const text = { type: "string", description: "A CRM user ID" };
    clay("workflows", "nodes", "update", d.wf, agent, "--input", JSON.stringify({ outputSchema: { deal_owner: text, account_owner_id: text, owner_id: text } }));
    const [northwind, initech] = run(d.wf, [{ recordId: 101 }, { recordId: 103 }]) as [string, string];
    expect(steps(d.wf, northwind, "--node-id", agent)[0]!.stepOutputs).toEqual({ deal_owner: null, account_owner_id: OWNER_ID, owner_id: OWNER_ID });
    expect(steps(d.wf, initech, "--node-id", agent)[0]!.stepOutputs).toEqual({ deal_owner: null, account_owner_id: null, owner_id: null });
  } finally {
    if (was === undefined) delete process.env.GW_TWIN_WORKSPACE; else process.env.GW_TWIN_WORKSPACE = was;
  }
});

test("a people trigger gives a person's own fields and the record IDs of their companies: no owner and no domain", () => {
  const was = process.env.GW_TWIN_WORKSPACE;
  process.env.GW_TWIN_WORKSPACE = "company-owners";
  try {
    const d = draft({ triggerType: "audience_scheduled", entityType: "CONTACT", inputSchema: inputs({ first_name: { type: "string" } }) });
    const echo = d.node({ nodeType: "code", name: "Echo", inputSchema: inputs({ accounts: pin(d.start, "$.accounts", "array"), name: pin(d.start, "$.fields.first_name"), flat: pin(d.start, "$.first_name") }), code: 'def handler(context):\n    return {"got": [context.get_input(k) for k in ("name", "accounts", "flat")]}\n', outputSchema: { type: "object", properties: { got: { type: "array" } }, required: ["got"] }, incomingEdges: [{ sourceNode: d.start }] });
    const read = d.node({ nodeType: "tool", name: "Read one", inputSchema: inputs({ id: pin(d.start, "$.accounts[0].id", "number") }), tools: action("lookup-in-audiences", { entityType: lit("ACCOUNT"), "fields|fieldsToFilterBy": lit(["__entity_id__"]), "fields|__entity_id__": ref("{{id}}") }), incomingEdges: [{ sourceNode: echo }] });
    const [kofi, lena] = run(d.wf, [{ recordId: 107 }, { recordId: 108 }]) as [string, string];
    const got = (id: string) => steps(d.wf, id, "--node-id", echo)[0]!.stepOutputs.got;
    // Two companies, each only its record ID, and nothing of the person outside `fields`.
    expect(got(kofi)).toEqual(["Kofi", [{ id: expect.any(Number) }, { id: expect.any(Number) }], null]);
    expect(got(lena)).toEqual(["Lena", [], null]);
    // The owner is on the company, found by that ID.
    expect(JSON.stringify(steps(d.wf, kofi, "--node-id", read)[0]!.stepOutputs)).toContain("005SIM");
  } finally {
    if (was === undefined) delete process.env.GW_TWIN_WORKSPACE; else process.env.GW_TWIN_WORKSPACE = was;
  }
});

test("a filter on people judges all its conditions on the company on one company, and somebody with no company meets none", () => {
  const was = process.env.GW_TWIN_WORKSPACE;
  process.env.GW_TWIN_WORKSPACE = "company-owners";
  try {
    const group = (combinationMode: string, ...items: object[]) => ({ type: "GroupOp", combinationMode, items });
    const owner = (operator: string, value?: string) => ({ type: "BinOp", key: "sfdc_owner_id", dataPath: ["account_entity_field_values", "field", "sfdc_owner_id"], operator, ...(value ? { value } : {}), entityType: "ACCOUNT" });
    const named = (value: string) => ({ type: "BinOp", key: "first_name", dataPath: ["contact_entity_field_values", "field", "first_name"], operator: "Equal", value, entityType: "CONTACT" });
    const count = (...items: object[]) => clay("audiences", "records", "search-count", "--entity-type", "people", "--filter", JSON.stringify(group("And", ...items))).count as number;
    // Lena has no company: neither with an owner nor without one.
    expect([count(named("Lena")), count(named("Lena"), group("Or", owner("Empty"), owner("NotEmpty"))), count(named("Lena"), owner("Empty"))]).toEqual([1, 0, 0]);
    // Ines has one company with an owner and one without: each is met by one of them, both by none, however deep they stand.
    expect([count(named("Ines"), owner("Empty")), count(named("Ines"), owner("NotEmpty")), count(named("Ines"), owner("Empty"), owner("NotEmpty")), count(group("And", named("Ines"), owner("Empty")), owner("NotEmpty"))]).toEqual([1, 1, 0, 0]);
  } finally {
    if (was === undefined) delete process.env.GW_TWIN_WORKSPACE; else process.env.GW_TWIN_WORKSPACE = was;
  }
});

test("the steps the handoff reference gives for people read every company, and hold whoever has one that couldn't be read", async () => {
  const was = process.env.GW_TWIN_WORKSPACE;
  process.env.GW_TWIN_WORKSPACE = "company-owners";
  try {
    const part = readFileSync(join(PACKAGE_ROOT, "knowledge", "synthesis", "07-handoffs-graph.md"), "utf8").split("### The owners of a person's companies")[1]!;
    const [steps1, code] = ["json", "python"].map((x) => new RegExp("```" + x + "\\n([\\s\\S]*?)```").exec(part)![1]!) as [string, string];
    const d = draft({ triggerType: "audience_scheduled", entityType: "CONTACT", inputSchema: inputs({ first_name: { type: "string" } }) });
    const lookupPackage = AUDIENCE_LOOKUP.packageId;
    const ids: Record<string, string> = { trigger: d.start, package: lookupPackage };
    for (const step of JSON.parse(steps1) as { name: string }[]) ids[step.name] = d.node({ ...JSON.parse(JSON.stringify(step).replace(/"<([^>]+)>"/g, (all, name: string) => (ids[name] ? JSON.stringify(ids[name]) : all))), ...("code" in step ? { code } : {}) });
    const RILEY = OWNER_ID;
    const SAM = OWNER_ID.replace("1AAA", "2AAA");
    const reps = [RILEY, SAM].map((ownerId, i) => ({ ownerId, name: `Rep ${i}`, email: `rep${i}@acme.example`, status: "active" })) as unknown as Parameters<typeof whoCode>[0];
    const who = d.node({ nodeType: "code", name: "Who", code: whoCode(reps, false), inputSchema: inputs({ owner_id: pin(ids.Owner!, "$.owner_ids", "array") }), outputSchema: { send_to: { type: "string", description: "send to" }, reason: { type: "string", description: "reason" } }, incomingEdges: [{ sourceNode: ids.Owner! }] });
    // Riley twice; Riley and Sam; Sam and a company without an owner; no company.
    const got = run(d.wf, [105, 104, 106, 108].map((recordId) => ({ recordId }))).map((id) => { const x = steps(d.wf, id, "--node-id", who)[0]!.stepOutputs; return x.send_to || x.reason; });
    expect(got).toEqual([RILEY, expect.stringMatching(/^held: this person's companies have different owners: /), SAM, expect.stringMatching(/^held: no owner was read for this person: /)]);
    // Clay's own list of their companies, beside what the runs had: Riley twice is the one that shows something.
    const read = async (calls: string[][]) => calls.map((x) => ({ exitCode: 0, json: clay(...x) }) as unknown as ClayCallResult);
    const person = (id: number, companies: number, owners: string[]) => ({ id: String(id), companies: (clay("audiences", "records", "get", "--entity-type", "people", "--ids", String(id)).data[0].relatedRecords.items as { recordId: number }[]).slice(0, companies).map((x) => String(x.recordId)), owners });
    expect(await compareCompanies(read, [person(105, 2, [RILEY, RILEY]), person(104, 2, [RILEY, SAM]), person(108, 0, [])], "sfdc_owner_id")).toEqual({ same: 2, several: 1, unsure: 1, missed: 0, companies: 0, otherOwner: 0, wrong: [] });
    expect(await compareCompanies(read, [person(105, 1, [RILEY]), person(105, 2, [SAM, SAM])], "sfdc_owner_id")).toEqual({ same: 0, several: 0, unsure: 0, missed: 1, companies: 1, otherOwner: 1, wrong: [0, 1] });
    // Riley and Sam have a company each: the step got one of them, or a third person. Only the right two can't be told.
    for (const used of [[RILEY], [SAM], [RILEY, OWNER_ID.replace("1AAA", "3AAA")]]) expect(await compareCompanies(read, [person(104, 2, used)], "sfdc_owner_id")).toEqual({ same: 0, several: 0, unsure: 0, missed: 0, companies: 0, otherOwner: 1, wrong: [0] });
    // One lookup failed and is left out of the list, or found nothing.
    const answer = (...records: object[]) => ({ success: true, result: { records } });
    const found = answer({ fields: { sfdc_owner_id: RILEY } });
    const none = answer({ fields: { sfdc_owner_id: null } });
    const accounts = [{ id: 1 }, { id: 2 }];
    const two = answer({ fields: { sfdc_owner_id: RILEY } }, { fields: { sfdc_owner_id: RILEY } });
    // More than one match, and answers in a shape nobody has seen: none of them picks an owner.
    const odd = [two, answer("x" as unknown as object), answer({ fields: [RILEY] }), { success: true, result: [{ sfdc_owner_id: RILEY }] }, { success: true, result: { records: { sfdc_owner_id: RILEY } } }, null];
    expect(runHandlers({ root: t.f.root, budget: { spent: 0 }, code, calls: odd.map((x) => ({ inputs: { accounts, read: [found, x] } })) }).map((r) => (r as { output: { owner_ids: unknown } }).output.owner_ids)).toEqual(odd.map(() => [RILEY, null]));
    const owners = runHandlers({ root: t.f.root, budget: { spent: 0 }, code, calls: [[found], [found, answer()], [found, answer({ fields: { id: 1 } })], [found, none]].map((read) => ({ inputs: { accounts, read } })) }).map((r) => (r as { output: { owner_ids: unknown } }).output.owner_ids);
    expect(owners).toEqual([[RILEY, null], [RILEY, null], [RILEY, null], [RILEY, ""]]);
  } finally {
    if (was === undefined) delete process.env.GW_TWIN_WORKSPACE; else process.env.GW_TWIN_WORKSPACE = was;
  }
});
