import { afterEach, beforeEach, expect, test } from "bun:test";
import { ClayTwin } from "../src/clay/twin.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** Account agents and the smaller commands simulated Clay answers since ORCHID-768. */

let t: TempFactory;
const seeded = process.env.GW_TWIN_WORKSPACE;
beforeEach(() => { t = tempFactory(); });
afterEach(() => {
  t.cleanup();
  if (seeded === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = seeded;
});

type Json = Record<string, any>;
function clay(...args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  return { code: r.exitCode, json: (r.stdout ? JSON.parse(r.stdout) : undefined) as Json, error: r.stderr ? (JSON.parse(r.stderr).error as { code: string; message: string }) : undefined };
}
function draft(trigger: object = { triggerType: "audience_segment", entityType: "ACCOUNT" }) {
  const wf = clay("workflows", "create", "--name", "Draft").json.id as string;
  const start = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify(trigger)).json.workflowNodeId as string;
  const node = (spec: object) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify(spec)).json.nodeId as string;
  const read = (id: string) => clay("workflows", "nodes", "get", wf, id).json.node as Json;
  return { wf, start, node, read };
}
const code = (name: string, ...from: string[]) => ({ nodeType: "code", name, incomingEdges: from.map((sourceNode) => ({ sourceNode })) });

test("create-account-agent links a new Claygent and wires accountId, readable on the node and in claygents list", () => {
  const d = draft();
  const id = d.node({ nodeType: "agent", name: "Research", incomingEdges: [{ sourceNode: d.start }] });
  const made = clay("workflows", "nodes", "create-account-agent", d.wf, id, "--name", "Deal reader").json;
  expect(made).toMatchObject({ nodeId: id, accountAgent: { id: expect.any(String) } });
  expect(d.read(id)).toMatchObject({ agentType: "account", agentClaygentId: made.accountAgent.id, agentPrompt: expect.any(String), inputSchema: { properties: { accountId: { type: "number", sourceNodeId: d.start, sourcePath: "$.fields.id" } } } });
  expect(clay("claygents", "list", "--search", "deal").json.data).toEqual([{ id: made.accountAgent.id, name: "Deal reader", agentType: "account", currentVersionId: expect.any(String) }]);
  expect(clay("claygents", "list", "--search", "nothing").json.data).toEqual([]);
  expect(clay("workflows", "graph", "validate", d.wf).json.valid).toBe(true);
  // Its tasks and prompt are edited on the node; the names Clay keeps, the model and Repeat are not the workflow's to set.
  const update = (change: object) => clay("workflows", "nodes", "update", d.wf, id, "--input", JSON.stringify(change));
  expect(update({ outputSchema: { owner: { type: "string", description: "owner" } } }).code).toBe(0);
  for (const change of [{ outputSchema: { confidence: { type: "number", description: "confidence" } } }, { agentModel: "x" }, { listMode: true }]) expect(update(change)).toMatchObject({ code: 2, error: { code: "validation_error" } });
  expect(clay("workflows", "nodes", "create-account-agent", d.wf, id).error?.message).toContain("already has a linked agent");
  expect(clay("workflows", "nodes", "create-account-agent", d.wf, d.node(code("Code", d.start))).code).toBe(2);
  expect(clay("workflows", "nodes", "create-account-agent", d.wf, "nd_none").code).toBe(6);
  // An id is an agent's own text: one that names no stored Claygent changes nothing.
  d.node({ nodeType: "agent", name: "Odd", agentClaygentId: "__proto__", agentPrompt: "polluted" });
  expect(({} as Json).prompt).toBeUndefined();
});

test("under a people trigger the create still succeeds and validation asks for accountId", () => {
  const d = draft({ triggerType: "audience_segment", entityType: "CONTACT" });
  const id = d.node({ nodeType: "agent", name: "Research", incomingEdges: [{ sourceNode: d.start }] });
  expect(clay("workflows", "nodes", "create-account-agent", d.wf, id).code).toBe(0);
  expect(d.read(id).inputSchema.properties.accountId).toEqual({ type: "number" });
  expect(clay("workflows", "graph", "validate", d.wf).json).toMatchObject({ valid: false, errors: [{ nodeId: id, message: expect.stringContaining("accountId") }] });
  clay("workflows", "nodes", "update", d.wf, id, "--input", JSON.stringify({ inputSchema: { type: "object", properties: { accountId: { type: "number", sourceNodeId: d.start, sourcePath: "$.account_id" } } } }));
  expect(clay("workflows", "graph", "validate", d.wf).json.valid).toBe(true);
});

test("upgrade-to-account-agent copies the linked agent and leaves the original alone", () => {
  const d = draft();
  const id = d.node({ nodeType: "agent", name: "Research", agentName: "Researcher", agentPrompt: "Read {{domain}}", outputSchema: { note: { type: "string", description: "note" } }, incomingEdges: [{ sourceNode: d.start }] });
  const [original] = clay("claygents", "list").json.data;
  expect(original).toMatchObject({ name: "Researcher", agentType: null });
  const made = clay("workflows", "nodes", "upgrade-to-account-agent", d.wf, id).json;
  expect(made.accountAgent.id).not.toBe(original.id);
  expect(d.read(id)).toMatchObject({ agentType: "account", agentClaygentId: made.accountAgent.id, agentPrompt: "Read {{domain}}", outputSchema: { note: { type: "string", description: "note" } } });
  expect(clay("claygents", "list").json.data).toEqual([original, expect.objectContaining({ id: made.accountAgent.id, agentType: "account" })]);
  expect(clay("workflows", "nodes", "upgrade-to-account-agent", d.wf, id).error?.message).toContain("already runs");
  expect(clay("workflows", "nodes", "upgrade-to-account-agent", d.wf, d.node({ nodeType: "agent", name: "Bare", incomingEdges: [{ sourceNode: d.start }] })).error?.message).toContain("no linked agent");
});

test("graph format reports the graph's problems and the layout, and takes snapshots only when there is one to lay out", () => {
  const d = draft();
  const snapshots = () => clay("workflows", "snapshots", "list", d.wf).json.data.length as number;
  const before = snapshots();
  expect(clay("workflows", "graph", "format", d.wf).json).toMatchObject({ valid: false, suggestions: [] });
  expect(snapshots()).toBe(before);
  d.node(code("One", d.start));
  const wired = snapshots();
  expect(clay("workflows", "graph", "format", d.wf).json).toMatchObject({ valid: true, errors: [], suggestions: [expect.stringContaining("Workflow re-layouted: 1 nodes repositioned")] });
  expect(snapshots()).toBe(wired + 2);
});

test("groups add-nodes answers the whole group and refuses what would break it", () => {
  const d = draft();
  const a = d.node(code("A", d.start));
  const b = d.node(code("B", a));
  const third = d.node(code("C", b));
  const fourth = d.node(code("D", third));
  const group = clay("workflows", "groups", "create", d.wf, "--node-ids", `${a},${b}`).json.nodeGroup;
  const add = (...ids: string[]) => clay("workflows", "groups", "add-nodes", d.wf, group.id, "--node-ids", ids.join(","));
  // D without C: C would be both below and above the group.
  expect(add(fourth).error?.message).toContain(third);
  expect(add(a).error?.message).toContain("already in group");
  expect(add(d.start).error?.message).toContain("trigger");
  expect(add(third)).toMatchObject({ code: 0, json: { operation: "nodes_added", nodeGroup: group, nodes: [{ id: a }, { id: b }, { id: third }] } });
  expect(clay("workflows", "graph", "get", d.wf).json.summary.nodeGroups[0].nodes).toHaveLength(3);
  expect(clay("workflows", "groups", "add-nodes", d.wf, "wfg_none", "--node-ids", fourth).code).toBe(6);
});

test("sources and budgets answer in Clay's shape without inventing a price or a budget", () => {
  const sources = clay("workflows", "sources", "list").json.data as Json[];
  expect(sources.map((s) => [s.kind, s.entityType, s.available, s.pricing])).toEqual([["cpj_criteria", "people", true, null], ["cpj_criteria", "companies", true, null]]);
  expect(clay("budgets", "list").json.data).toEqual([]);
});

test("list-values counts any stored field of people, companies and deals", () => {
  process.env.GW_TWIN_WORKSPACE = "seeded";
  const values = (field: string, entity: string) => clay("audiences", "fields", "list-values", field, "--entity-type", entity);
  expect(values("industry", "companies").json).toMatchObject({ data: [{ value: "Financial Services", count: 2 }, { value: "Software Development", count: 1 }], truncated: false });
  expect(values("email", "people").json.data).toContainEqual({ value: null, count: 1 });
  expect(values("employees", "companies").json.data).toEqual([{ value: 180, count: 1 }, { value: 420, count: 1 }, { value: 65, count: 1 }]);
  expect(values("stage", "deals").json.data).toEqual([{ value: "Closed Won", count: 2 }, { value: "Rejected", count: 1 }]);
  // A field the workspace defines and no record fills is one blank group; a boolean one, and one that isn't there, are refused.
  expect(values("audf_play", "companies").json.data).toEqual([{ value: null, count: 3 }]);
  expect([values("audf_customer", "companies").code, values("nope", "companies").code, values("industry", "accounts").code]).toEqual([2, 2, 2]);
  expect(clay("audiences", "fields", "list-values", "country", "--entity-type", "companies", "--limit", "1").json).toMatchObject({ data: [{ value: "United States", count: 2 }], truncated: true });
});

test("search-calls finds companies by their stored calls, within an audience when asked", () => {
  const search = (query: string, ...rest: string[]) => clay("audiences", "records", "search-calls", "--query", query, ...rest);
  expect(search("asked about SOC 2").json).toMatchObject({ data: [{ recordId: 101, fields: { org_name: "Northwind" } }], totalMatched: 1 });
  expect(search("pricing").json.totalMatched).toBe(2);
  expect(search("pricing", "--limit", "1", "--offset", "1").json).toMatchObject({ data: [{ recordId: 102 }], totalMatched: 2 });
  expect(search("migrating a warehouse").json).toMatchObject({ data: [], totalMatched: 0 });
  const canada = clay("audiences", "create", "--entity-type", "companies", "--name", "Canada", "--filter", JSON.stringify({ type: "BinOp", key: "country", dataPath: ["country"], operator: "Equal", value: "Canada" })).json.id as string;
  expect(search("pricing", "--audience-id", canada).json.data.map((r: Json) => r.recordId)).toEqual([102]);
  expect([search("x", "--limit", "101").code, clay("audiences", "records", "search-calls").code, search("x", "--audience-id", "audseg_none").code]).toEqual([2, 2, 6]);
});

test("search-count answers activity and signal criteria over the stored calls", () => {
  const count = (query: string) => clay("audiences", "records", "search-count", "--query", query);
  // The recorded activities summary: 4 calls on 2 companies, and nothing else.
  expect(count("count from activities").json.count).toBe(4);
  expect(count('count from activities where activity_type = "call" and activity_timestamp >= today() - interval 36500 day').json.count).toBe(4);
  expect(count('count from companies where activities.exists(activity_type in ("call", "meeting"))').json.count).toBe(2);
  expect(count('count from companies where not activities.exists(activity_type in ("email", "meeting") and activity_timestamp >= today() - interval 30 day)').json.count).toBe(3);
  expect(count('count from companies where country = "Canada" and activities.exists(activity_type = "call")').json.count).toBe(1);
  expect(count('count from companies where signals.news.exists(activity_time >= today() - interval 30 day and topics = "Fundraising")').json.count).toBe(0);
  expect(count("count from companies where not signals.job_post.exists(activity_time >= today() - interval 30 day)").json.count).toBe(3);
  // Beyond what Clay's help shows, still "not modelled", never a number.
  for (const where of ['activities.exists(subject = "x")', "activities.exists()", 'signals.other.exists(topics = "x")', "activities.count > 2"]) expect(count(`count from companies where ${where}`).code).toBe(80);
  expect(count('count from people where activities.exists(activity_type = "call")').code).toBe(80);
  expect(clay("audiences", "records", "search-ids", "--query", "select from activities").code).toBe(80);
});
