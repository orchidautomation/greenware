/**
 * The reader of a draft (src/core/draft-reach.ts): what a run of the whole draft may write, what a test of one step may,
 * and what a table function's columns and an agent's tools say. What the answers allow is tested in made-guard.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { type DraftFacts, draftWrites, STAYS_IN_CLAY, stepWrites } from "../src/core/draft-reach.ts";

const lit = (value: unknown) => ({ type: "static", value });
const ref = (expression: string) => ({ type: "reference", expression });
const action = (actionKey: string, inputMappingConfig: object = {}) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey, inputMappingConfig }] });
const TASK = action("salesforce-create-task");
type Body = Record<string, unknown> & { from?: string | object };
const draft = (steps: Record<string, Body>, id = "wf_1") => ({
  summary: { workflowId: id, triggers: [{ id: "trg_1", nodeId: "tn" }], edges: [] as object[] },
  nodes: Object.entries(steps).map(([name, { from = "tn", ...body }]) => ({ id: name, name, ...body, incomingEdges: [typeof from === "string" ? { sourceNode: from } : from] })),
});
/** `workflows snapshots get` of a version with this graph: a step's settings in nodeConfig, a route as the connection's handle. */
const published = (wf: string, id: string, graph: ReturnType<typeof draft>) => ({
  id, workflow: { id: wf },
  nodes: graph.nodes.map(({ id: n, name, incomingEdges: _, ...nodeConfig }) => ({ id: n, name, nodeType: (nodeConfig as Record<string, unknown>).nodeType, tools: (nodeConfig as Record<string, unknown>).tools ?? [], nodeConfig })),
  edges: graph.nodes.flatMap((n) => (n.incomingEdges as Record<string, unknown>[]).map((e) => ({ sourceNodeId: e.sourceNode, targetNodeId: n.id, metadata: e.isDefaultRoute ? { conditionalSourceHandle: "default" } : e.ruleId ? { conditionalSourceHandle: e.ruleId } : null }))),
});
const factsOf = (over: Partial<DraftFacts> = {}): DraftFacts => ({ switches: [], readOnly: new Set(), client: "acme", read: () => undefined, ...over });
const whole = (graph: unknown, facts = factsOf()) => draftWrites(graph, null, facts);
const pin = (key: string, from: string) => ({ properties: { [key]: { sourceNodeId: from, sourcePath: `$.${key}` } } });
const when = (key: string, value: unknown, operator = "Equal") => ({ rules: [{ id: "go", condition: { type: "BinOp", dataPath: [key], operator, value } }] });
/** A task behind one rule, whose value `source` brings. */
const behind = (source: Body, key: string, value: unknown, operator?: string) => draft({
  source,
  gate: { from: "source", nodeType: "conditional", conditionalMode: "rules", inputSchema: pin(key, "source"), rulesConditionalConfig: when(key, value, operator) },
  task: { from: { sourceNode: "gate", ruleId: "go" }, ...TASK },
});

describe("a code step's fixed value", () => {
  const code = (body: string) => behind({ nodeType: "code", code: body }, "release", "off");
  const closed = (body: string) => whole(code(body)).length === 0;

  test("one text and no other way to set the field closes a rule for another value", () => {
    expect(closed('def main(context):\n    if not context.get_input("owner"):\n        raise ValueError("no owner")\n    return {"owner": context.get_input("owner"), "release": "live"}')).toBe(true);
    expect(closed("def main(context):\n    out = {'release': 'live', 'x': 1}\n    out[\"y\"] = 2\n    return out")).toBe(true);
    expect(closed('def one(x):\n    return x\ndef main(context):\n    if one(1):\n        return {"release": "live"}\n    return {"release": "live", "held": True}')).toBe(true);
    expect(closed('return {"note": "a } in text", "deep": {"a": 1},\n  "release": "live"}  # done')).toBe(true);
  });

  test("anything a row could change it through leaves the rule open", () => {
    for (const body of [
      'return {"release": "off"}',
      'return {"release": context.get_input("release")}',
      'return {"release": "live" if x else "off"}',
      'x = {"release": "live"}\nif y:\n    x["release"] = "off"\nreturn x',
      'return {"release": "live", **row}',
      'x = {"release": "live"}\nx.update(row)\nreturn x',
      'x = {"release": "live"}\nx[key] = value\nreturn x',
      'x = {"release": "live"}\nfor k in row: x[k] = row[k]\nreturn x',
      'x = {"release": "live"}\nreturn row',
      'x = {"release": "live"}\nx = row\nreturn x',
      'x = {"release": "live"}\nreturn x | row',
      'return {"release": "live", key: value}',
      'return {"release": "live", "rel" "ease": value}',
      'return {"release": "live", "rel" + "ease": value}',
      'x = {"release": "live"}\nreturn {k: v for k, v in row.items()}',
      'x = {"release": "live"}\nreturn json.loads(row)',
      '# "release": "live"\nreturn {"other": 1}["x"]\nreturn row',
      'return {"release": "live"} if ok else row',
      'x = {"release": "live"} if ok else row\nreturn x',
      'y = {"release": "live"}\nreturn {"a": row}["a"]',
      "",
    ]) expect([body, closed(body)]).toEqual([body, false]);
    expect(closed(undefined as unknown as string)).toBe(false);
  });

  test("a step can fail and leave the field empty, so it opens nothing and closes no route that means 'not this'", () => {
    const live = { nodeType: "code", code: 'return {"release": "live"}' };
    expect(whole(behind(live, "release", "live"))).toHaveLength(1);
    expect(whole(behind(live, "release", " LIVE"))).toHaveLength(1);
    expect(whole(behind(live, "release", "live", "NotEqual"))).toHaveLength(1);
    expect(whole(behind(live, "release", "", "Equal"))).toHaveLength(1);
    // The default route behind a rule that seems always true.
    const other = behind(live, "release", "live");
    other.nodes[2]!.incomingEdges = [{ sourceNode: "gate", isDefaultRoute: true }];
    expect(whole(other)).toHaveLength(1);
  });

  test("a rule compared with a row's or an input's value is never closed", () => {
    const g = behind({ nodeType: "code", code: 'return {"release": "live"}' }, "release", "off");
    (g.nodes[1] as Record<string, unknown>).inputSchema = pin("release", "tn");
    expect(whole(g)).toHaveLength(1);
  });
});

describe("a test of one step", () => {
  const inside = { graph: draft({
    gate: { nodeType: "conditional", conditionalMode: "rules", inputSchema: pin("run_mode", "tn"), rulesConditionalConfig: when("run_mode", "live") },
    task: { from: { sourceNode: "gate", ruleId: "go" }, ...TASK },
  }, "wf_fn") };
  const read = (args: string[]): unknown => (args[1] === "snapshots" ? published("wf_fn", "s2", inside.graph) : { publishedSnapshotId: "s2" });

  test("nothing the draft fixes proves anything: --inputs and --source-run bring other values", () => {
    const g = draft({ call: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMappingConfig: { run_mode: lit("test") } } });
    const facts = factsOf({ read });
    expect(whole(g, facts)).toEqual([]);
    for (const fromHere of [false, true]) expect(stepWrites(g, "call", fromHere, facts)).toEqual([expect.objectContaining({ name: "call", kind: "sends", why: expect.stringContaining('runs "task"') })]);
  });

  test("nor does a declared write switch at its dry-run value", () => {
    const g = draft({ crm: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "t_crm", inputMappingConfig: { Production: lit(false) } }] } });
    const facts = factsOf({ switches: [{ function: "t_crm", writesWhen: { Production: true }, label: "x" }] });
    expect(whole(g, facts)).toEqual([]);
    expect(stepWrites(g, "crm", false, facts)).toEqual([expect.objectContaining({ kind: "unproven", declare: "t_crm" })]);
  });

  test("from here on, every later step counts, whatever routes lie between", () => {
    const g = behind({ nodeType: "merge", mergeInputMappingConfig: { run_mode: lit("test") } }, "run_mode", "live");
    expect(whole(g)).toEqual([]);
    expect(stepWrites(g, "source", false, factsOf())).toEqual([]);
    expect(stepWrites(g, "gate", false, factsOf())).toEqual([]);
    expect(stepWrites(g, "source", true, factsOf())).toEqual([expect.objectContaining({ name: "task", kind: "sends" })]);
  });

  test("a step or a wiring that can't be read is no answer", () => {
    const g = draft({ a: TASK });
    expect(stepWrites(g, "gone", false, factsOf())).toBeNull();
    expect(stepWrites(undefined, "a", false, factsOf())).toBeNull();
    g.summary.edges.push({ sourceNodeId: "a" });
    expect(stepWrites(g, "a", true, factsOf())).toBeNull();
    expect(stepWrites({ ...g, nodes: [...g.nodes, null] }, "a", false, factsOf())).toBeNull();
  });
});

describe("inside a table function", () => {
  const g = draft({ check: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_1", inputMappingConfig: {} }] } });
  const column = (name: string, type: string, actionKey?: string) => ({ id: `f_${name}`, name, type, settings: actionKey ? { actionPackageId: "pkg_clay", actionKey } : {} });
  const facts = (columns: unknown, declared = false) => factsOf({ readOnly: new Set(declared ? ["t_1"] : []), read: (a) => (a.join(" ") === "tables columns get t_1" ? columns : undefined) });

  test("columns that only read prove it, with nothing declared", () => {
    expect(whole(g, facts({ data: [column("Domain", "basic"), column("Source", "source"), column("Find", "action", "lookup-audiences-record")] }))).toEqual([]);
  });

  test("a column that writes decides, and a declaration never overrides it", () => {
    for (const declared of [false, true]) {
      expect(whole(g, facts({ data: [column("Domain", "basic"), column("Make task", "action", "salesforce-create-task")] }, declared))).toEqual([{ id: "check", name: "check", kind: "sends", why: 'calls the table function t_1, whose column "Make task" writes or sends outside Clay (salesforce-create-task)' }]);
      expect(whole(g, facts({ data: [column("Save", "action", "upsert-audiences-record")] }, declared))[0]!.kind).toBe("saves");
    }
  });

  test("what the columns leave open, or columns that can't be read, a person may settle", () => {
    const open = [undefined, {}, { data: [] }, { data: [null] }, { data: [column("Call", "action", "http-api")] }, { data: [column("New", "action", "some-new-thing")] }, { data: [column("Fn", "action", "execute-subroutine")] }, { data: [column("Odd", "teleport")] }, { data: [column("Bare", "action")] }];
    for (const columns of open) {
      expect(whole(g, facts(columns))).toEqual([expect.objectContaining({ kind: "unproven", declare: "t_1", why: expect.stringContaining("gw client read-only acme t_1") })]);
      expect(whole(g, facts(columns, true))).toEqual([]);
    }
  });

  test("a write beside an unclear column still decides", () => {
    expect(whole(g, facts({ data: [column("New", "action", "some-new-thing"), column("Tell", "action", "slack-send-message")] }, true))[0]).toMatchObject({ kind: "sends" });
  });
});

describe("an agent", () => {
  const agent = (over: object = {}) => draft({ research: { nodeType: "agent", agentClaygentId: "c_1", agentPrompt: "x", tools: [], ...over } });
  const facts = (over: object | null, declared = false) => factsOf({ readOnly: new Set(declared ? ["c_1"] : []), read: (a) => (over && a.join(" ") === "claygents get c_1" ? { id: "c_1", version: { id: "v_1", number: 1 }, internetSearchEnabled: true, tools: [], ...over } : undefined) });
  const kinds = (g: unknown, f: DraftFacts) => whole(g, f).map((w) => w.kind);

  test("searching the web and reading documents are safe, any other tool is a write no declaration overrides", () => {
    expect(kinds(agent(), facts({ tools: [{ type: "document_source" }] }))).toEqual([]);
    for (const type of ["mcp_server", "routine", "integration", undefined]) expect(kinds(agent(), facts({ tools: [{ type }] }, true))).toEqual(["sends"]);
  });

  test("a saved Claygent counts only as the version the step uses", () => {
    const second = { version: { id: "v_2", number: 2 } };
    expect(whole(agent(), facts(second))).toEqual([expect.objectContaining({ kind: "unproven", declare: "c_1" })]);
    expect(kinds(agent(), facts(second, true))).toEqual([]);
    expect(kinds(agent({ agentClaygentVersionId: "v_2" }), facts(second))).toEqual([]);
    expect(kinds(agent({ agentVersionNumber: 2 }), facts(second))).toEqual([]);
    expect(kinds(agent({ agentClaygentVersionId: "v_1" }), facts(second))).toEqual(["unproven"]);
  });

  test("one Clay doesn't show may be declared", () => {
    for (const shown of [null, { id: "c_2" }, { tools: undefined }, { version: null }]) {
      expect(kinds(agent(), facts(shown))).toEqual(["unproven"]);
      expect(kinds(agent(), facts(shown, true))).toEqual([]);
    }
  });

  test("one with no Claygent is judged by what the draft holds", () => {
    expect(kinds(agent({ agentClaygentId: undefined }), factsOf())).toEqual([]);
    expect(kinds(agent({ agentClaygentId: undefined, tools: [{ toolType: "document_source" }] }), factsOf())).toEqual([]);
    expect(kinds(agent({ agentClaygentId: undefined, tools: [{ toolType: "mcp_server" }] }), factsOf())).toEqual(["unproven"]);
    expect(kinds(agent({ agentClaygentId: undefined, tools: TASK.tools }), factsOf())).toEqual(["sends"]);
    expect(kinds(agent({ agentClaygentId: undefined, tools: undefined }), factsOf())).toEqual(["unproven"]);
    expect(kinds(agent({ agentClaygentId: undefined, mcpServers: ["x"] }), factsOf())).toEqual(["unproven"]);
  });
});

test("only a write to Audiences is known to stay in Clay", () => {
  const g = draft({ Save: action("upsert-audiences-record"), set: action("update-audiences-record"), task: TASK, odd: { nodeType: "teleport" }, fn: { nodeType: "subworkflow_call", subworkflowId: "wf_x" }, get: action("http-api", { method: ref("{{m}}") }) });
  expect(whole(g).filter((w) => STAYS_IN_CLAY.has(w.kind)).map((w) => w.name)).toEqual(["Save", "set"]);
  expect(whole(g)).toHaveLength(6);
});
