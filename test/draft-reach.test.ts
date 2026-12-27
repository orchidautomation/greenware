/**
 * The reader of a draft (src/core/draft-reach.ts): what a run of the whole draft may write, what a test of one step may,
 * and what a table function's columns and an agent's tools say. What the answers allow is tested in made-guard.test.ts.
 */
import { describe, expect, test } from "bun:test";
import catalog from "../src/clay/action-catalog.json" with { type: "json" };
import { audiencesStart, type DraftFacts, draftWrites, functionsIn, holdsWaterfall, leavesClay, neverLive, stepsNow, stepWrites } from "../src/core/draft-reach.ts";
import { nodeFacts, nodeReach } from "../src/core/golive.ts";
import { liveSteps, ungatedWrites } from "../src/core/made-guard.ts";
import { whatClayShows } from "../src/core/read-only-functions.ts";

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
const factsOf = (over: Partial<DraftFacts> = {}): DraftFacts => ({ switches: [], readOnly: [], client: "acme", play: "p", twin: true, read: () => undefined, ...over });
/** What a person's word about `id` looks like, given while Clay answered as `read` does: for this play when Clay doesn't show it in full. */
const word = (id: string, read: DraftFacts["read"], play = "p"): DraftFacts["readOnly"] => {
  const { seen, showed, whole } = whatClayShows(id, read);
  return [{ id, by: "pat", at: "2026-01-01T00:00:00Z", seen, showed, ...(whole ? {} : { play }) }];
};
const whole = (graph: unknown, facts = factsOf()) => draftWrites(graph, null, facts);
const pin = (key: string, from: string) => ({ properties: { [key]: { sourceNodeId: from, sourcePath: `$.${key}` } } });
const when = (key: string, value: unknown, operator = "Equal") => ({ rules: [{ id: "go", condition: { type: "BinOp", dataPath: [key], operator, value } }] });
/** A task behind one rule, whose value `source` brings. */
const behind = (source: Body, key: string, value: unknown, operator?: string) => draft({
  source,
  gate: { from: "source", nodeType: "conditional", conditionalMode: "rules", inputSchema: pin(key, "source"), rulesConditionalConfig: when(key, value, operator) },
  task: { from: { sourceNode: "gate", ruleId: "go" }, ...TASK },
});

describe("a waterfall inside a function the draft calls (ORCHID-784)", () => {
  const step = (from: string, body: object) => ({ from, ...body });
  const calls = (id: string) => ({ nodeType: "tool", tools: [{ toolType: "clay_function", tableId: `function:${id}` }] });
  const paid = (id: string, settings: object = { actionPackageId: "pkg_x", actionKey: "find-email" }) => ({ type: "action", id, name: id, settings });
  const held = (answers: Record<string, unknown>, id = "wf_fn") => holdsWaterfall(id, factsOf({ read: (args) => answers[args.join(" ")] }));
  const version = (wf: string, steps: Record<string, Body>) => ({ [`workflows get ${wf}`]: { publishedSnapshotId: "s2" }, [`workflows snapshots get ${wf} s2`]: published(wf, "s2", draft(steps, wf)) });

  test("in the published steps of a workflow function, at any depth, and not in one without", () => {
    expect(held(version("wf_fn", { find: step("tn", { nodeType: "waterfall" }) }))).toBe(true);
    expect(held(version("wf_fn", { find: step("tn", action("lookup-audiences-record")) }))).toBe(false);
    const outer = version("wf_fn", { one: step("tn", { nodeType: "subworkflow_call", subworkflowId: "wf_in" }) });
    expect(held({ ...outer, ...version("wf_in", { find: step("tn", { nodeType: "waterfall" }) }) })).toBe(true);
    expect(held(outer)).toBeNull();
    // One that calls itself ends.
    expect(held(version("wf_fn", { again: step("tn", { nodeType: "subworkflow_call", subworkflowId: "wf_fn" }) }))).toBe(false);
  });

  test("in a table function: known where Clay says so, ruled out with one action at most, and else not known", () => {
    const table = (...data: object[]) => held({ "tables columns get t_1": { data } }, "t_1");
    expect(table({ type: "basic", id: "f_a", name: "Domain" }, paid("f_b"))).toBe(false);
    expect(table(paid("f_b"), paid("f_c"))).toBeNull();
    expect(table(paid("f_b", { actionKey: "find-email", waterfallId: "w1" }))).toBe(true);
    expect(held({ "tables columns get t_1": { data: [paid("f_b")], hasMore: true } }, "t_1")).toBeNull();
    expect(held({}, "t_1")).toBeNull();
  });

  test("the functions among a step's tools", () => {
    const tools = [calls("t_1"), { nodeType: "subworkflow_call", subworkflowId: "wf_in" }, action("find-email")].flatMap((n) => nodeFacts(n).tools ?? []);
    expect(functionsIn(tools)).toEqual(["t_1", "wf_in"]);
  });
});

describe("a settings step's fixed value", () => {
  const code = (body: string) => behind({ nodeType: "code", code: body }, "release", "off");
  const closed = (body: string) => whole(code(body)).length === 0;
  const live = 'def handler(context):\n    return {"release": "live"}';

  // Clay's own shape is `def handler(context)` (fixtures/plays/inbound-routing).
  test("a whole body that is one return of values written out closes a rule for another value", () => {
    for (const body of [
      live, live.replace("handler", "main"), `${live}\n`, live.replaceAll("\n", "\r\n"),
      'def handler(context):\n    return {"owner": "005", "release": "live", "limit": -2.5, "on": True, "note": None, "a": [1, {"b": "x"}]}',
      "# settings\n\ndef handler(context):\n    # fixed until go-live\n    return {\n        'release': 'live',  # golive.md\n        'note': 'a } in, # text',\n    }  # done\n",
      'def handler(context): return {"release": "live"}',
    ]) expect([body, closed(body)]).toEqual([body, true]);
  });

  // Many of these passed for fixed once: a loop, another name, a method, a built key, one value read from the row.
  test("any other body leaves the rule open, however sure its text looks", () => {
    const def = (body: string) => `def handler(context):\n${body.split("\n").map((l) => `    ${l}`).join("\n")}`;
    const out = 'out = {"release": "live"}\n';
    for (const body of [
      'return {"release": "live"}', "", 'x = 1\n' + live, `${live}\nx = 1`, `${live}\n${live}`, `import os\n${live}`, `@late\n${live}`, `async ${live}`,
      live.replace("handler", "helper"), live.replace("(context)", "(context=late())"), live.replace("def handler", "class A:\n  def handler"), live.replace("return", "yield"),
      ...[
        'return {"release": "live", "owner": context.get_input("owner")}', 'return {"release": "live", "n": 1 + 1}', 'return {"release": "live", "n": 1_000}', 'return {"release": "live", "n": x}', 'return {"release": "live", "n": Truely}',
        `${out}for k in ["release"]:\n    out[k] = row["mode"]\nreturn out`, `${out}alias = out\nalias["release"] = row["mode"]\nreturn out`, `${out}out["rel" + "ease"] = row["mode"]\nreturn out`, `${out}return out`,
        'if x:\n    return {"release": "live"}\nreturn {"release": "live"}', 'return {"release": "live"}\nreturn row', 'return {"release": "live"}.get("x", row)', 'return {"release": "live"} if ok else row', 'return {"release": "live"} | row',
        'return {"release": "live", "release": row["mode"]}', 'return {"release": "live", "release": "live"}', 'return {"release": "live", "rel\\x65ase": "off"}', 'return {"release": """live"""}', 'return {"release": f"live"}', 'return {"release": "li" "ve"}', 'return {"release": "live", **row}',
        'return {"release": "live", key: "x"}', 'return {"release": "live", "rel" "ease": "x"}', 'return {"release": "live" "x": 1}', 'return {"release": "live",, "x": 1}', 'return {"release": "{{mode}}"}', 'return ({"release": "live"})', 'return {"release": ["live"]}', 'return {"other": "live"}',
        '"""notes"""\nreturn {"release": "live"}', 'print("x")\nreturn {"release": "live"}',
      ].map(def),
    ]) expect([body, closed(body)]).toEqual([body, false]);
    expect(closed(undefined as unknown as string)).toBe(false);
    // Clay may keep the code twice.
    expect(whole(behind({ nodeType: "code", code: live, nodeConfig: { code: "return row" } }, "release", "off"))).toHaveLength(1);
  });

  // Python ends a comment at a lone carriage return, and a person reading the step doesn't see one.
  test("a lone carriage return, or any other line break or character a person can't see, proves nothing", () => {
    for (const c of ["\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029", "\u200b", "\0"]) {
      for (const body of [`# note${c}    return row\n${live}`, live.replace(":\n", `: # note${c}    return row\n`), live.replace(' "live"', `${c}"live"`), `${live}${c}`]) expect([c.codePointAt(0), closed(body)]).toEqual([c.codePointAt(0), false]);
    }
  });

  test("a switch and a number close a rule too; a step can fail and leave the field empty, so nothing it says opens one", () => {
    const at = (said: string, value: unknown, operator?: string) => whole(behind({ nodeType: "code", code: `def handler(context):\n    return {"release": ${said}}` }, "release", value, operator)).length;
    expect([at("False", undefined, "True"), at('"off"', "on"), at("0", 1), at("None", "live")]).toEqual([0, 0, 0, 0]);
    expect([at('"live"', "live"), at('"live"', " LIVE"), at('"live"', "live", "NotEqual"), at('"live"', ""), at("True", undefined, "False"), at("True", undefined, "True"), at("1", "1.0"), at('"live"', "off", "Contains")]).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    // The default route behind a rule that seems always true.
    const other = behind({ nodeType: "code", code: live }, "release", "live");
    other.nodes[2]!.incomingEdges = [{ sourceNode: "gate", isDefaultRoute: true }];
    expect(whole(other)).toHaveLength(1);
  });

  test("a rule compared with a row's or an input's value is never closed", () => {
    const g = behind({ nodeType: "code", code: live }, "release", "off");
    (g.nodes[1] as Record<string, unknown>).inputSchema = pin("release", "tn");
    expect(whole(g)).toHaveLength(1);
  });
});

describe("a value the draft seems to fix", () => {
  const settings = (value: unknown) => behind({ nodeType: "merge", mergeInputMappingConfig: { run_mode: value } }, "run_mode", "live");

  test("a text Clay fills in when the step runs isn't fixed", () => {
    expect(whole(settings(lit("test")))).toEqual([]);
    for (const value of ["{{signal.mode}}", "x{{mode}}", "${mode}", "{% if x %}live{% endif %}"]) expect(whole(settings(lit(value)))).toHaveLength(1);
    const g = settings(lit("test"));
    (g.nodes[1] as unknown as { rulesConditionalConfig: object }).rulesConditionalConfig = when("run_mode", "{{signal.mode}}");
    expect(whole(g)).toHaveLength(1);
  });

  test("a function's input counts wherever Clay keeps it, and two places that differ settle nothing", () => {
    const inside = draft({
      gate: { nodeType: "conditional", conditionalMode: "rules", inputSchema: pin("run_mode", "tn"), rulesConditionalConfig: when("run_mode", "live") },
      task: { from: { sourceNode: "gate", ruleId: "go" }, ...TASK },
    }, "wf_fn");
    const facts = factsOf({ read: (args) => (args[1] === "snapshots" ? published("wf_fn", "s2", inside) : args[1] === "get" ? { publishedSnapshotId: "s2" } : undefined) });
    const call = (over: object) => whole(draft({ call: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", ...over } }), facts).length;
    const mode = (value: string) => ({ inputMappingConfig: { run_mode: lit(value) } });
    expect(call(mode("test"))).toBe(0);
    expect(call({ nodeConfig: mode("test") })).toBe(0);
    expect(call({ ...mode("test"), nodeConfig: mode("test") })).toBe(0);
    for (const over of [{ ...mode("test"), nodeConfig: mode("live") }, { ...mode("live"), nodeConfig: mode("test") }, { ...mode("test"), tools: [{ toolType: "clay_function", tableId: "wf_fn", ...mode("live") }] }, { ...mode("test"), nodeConfig: { inputs: { run_mode: "live" } } }]) expect(call(over)).toBeGreaterThan(0);
  });

  test("a declared write switch held off in one place and on in another isn't off", () => {
    const switches = [{ function: "wf_crm", writesWhen: { dry_run: false }, label: "x" }];
    const call = (over: object) => whole(draft({ call: { nodeType: "subworkflow_call", subworkflowId: "wf_crm", inputMappingConfig: { dry_run: lit(true) }, ...over } }), factsOf({ switches })).length;
    expect(call({})).toBe(0);
    expect(call({ nodeConfig: { inputMappingConfig: { "Dry Run": lit(false) } } })).toBe(1);
    expect(call({ nodeConfig: { inputs: { dryRun: false } } })).toBe(1);
  });

  test("what an agent step holds says nothing about the functions it can use: the agent picks their inputs", () => {
    const inside = draft({
      gate: { nodeType: "conditional", conditionalMode: "rules", inputSchema: pin("run_mode", "tn"), rulesConditionalConfig: when("run_mode", "live") },
      task: { from: { sourceNode: "gate", ruleId: "go" }, ...TASK },
    }, "wf_fn");
    const facts = factsOf({ read: (args) => (args[1] === "snapshots" ? published("wf_fn", "s2", inside) : args[1] === "get" ? { publishedSnapshotId: "s2" } : undefined) });
    const mode = { inputMappingConfig: { run_mode: lit("test") } };
    const calls = (nodeType: string, onTool: boolean) => draft({ call: { nodeType, agentPrompt: "Research it", ...(onTool ? {} : mode), tools: [{ toolType: "clay_function", tableId: "wf_fn", ...(onTool ? mode : {}) }] } });
    for (const onTool of [false, true]) {
      // A tool step runs its function with these inputs, so there they count.
      expect([onTool, whole(calls("tool", onTool), facts)]).toEqual([onTool, []]);
      expect([onTool, whole(calls("agent", onTool), facts)]).toEqual([onTool, [expect.objectContaining({ name: "call", kind: "sends", why: expect.stringContaining('runs "task"') })]]);
      // Nor is a send that the agent can still set off told as one that stays off after go-live.
      expect(neverLive(calls("tool", onTool), calls("tool", onTool), facts, () => true)).toHaveLength(1);
      expect(neverLive(calls("agent", onTool), calls("agent", onTool), facts, () => true)).toEqual([]);
    }
  });

  test("nor does a declared write switch that an agent step holds at its dry-run value", () => {
    const facts = factsOf({ switches: [{ function: "t_crm", writesWhen: { Production: true }, label: "x" }] });
    const crm = (nodeType: string) => whole(draft({ crm: { nodeType, agentPrompt: "Research it", tools: [{ toolType: "clay_function", tableId: "t_crm", inputMappingConfig: { Production: lit(false) } }] } }), facts);
    expect(crm("tool")).toEqual([]);
    expect(crm("agent")).toEqual([expect.objectContaining({ kind: "unproven", declare: "t_crm" })]);
  });

  test("a route that only the draft's summary lists counts", () => {
    const g = settings(lit("test"));
    const add = (edge: object) => ({ ...g, summary: { ...g.summary, edges: [edge] } });
    (g.nodes[1] as unknown as { rulesConditionalConfig: { rules: object[] } }).rulesConditionalConfig.rules.push({ id: "r_2", name: "Otherwise live", condition: { type: "BinOp", dataPath: ["tier"], operator: "Equal", value: "1" } });
    // The same connection again, with its route, a label that names none, or neither.
    for (const edge of [{ sourceNodeId: "gate", targetNodeId: "task", ruleId: "go" }, { sourceNodeId: "gate", targetNodeId: "task", routingCriteria: "go" }, { sourceNodeId: "gate", targetNodeId: "task", routingCriteria: "run_mode is live" }, { sourceNodeId: "gate", targetNodeId: "task" }]) expect(whole(add(edge))).toEqual([]);
    for (const other of [{ isDefaultRoute: true }, { routingCriteria: "Default" }, { routingCriteria: "Else" }, { ruleId: "r_2" }, { routingCriteria: "r_2" }, { routingCriteria: "Otherwise live" }]) expect(whole(add({ sourceNodeId: "gate", targetNodeId: "task", ...other }))).toHaveLength(1);
    expect(whole({ ...g, summary: { ...g.summary, edges: [{ sourceNodeId: "gate", targetNodeId: "task" }, { sourceNodeId: "gate", targetNodeId: "task" }] } })).toHaveLength(1);
    expect(whole(add({ sourceNodeId: "source", targetNodeId: "task" }))).toHaveLength(1);
  });
});

describe("a test of one step", () => {
  const inside = { graph: draft({
    gate: { nodeType: "conditional", conditionalMode: "rules", inputSchema: pin("run_mode", "tn"), rulesConditionalConfig: when("run_mode", "live") },
    task: { from: { sourceNode: "gate", ruleId: "go" }, ...TASK },
  }, "wf_fn") };
  const read = (args: string[]): unknown => (args[1] === "snapshots" ? published("wf_fn", "s2", inside.graph) : { publishedSnapshotId: "s2" });

  test("a published function whose versions come back empty wasn't read: it counts as a write only until it is", () => {
    const g = draft({ call: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMappingConfig: { run_mode: lit("test") } } });
    const failed = (part: string, body: unknown) => whole(g, factsOf({ read: (args) => (args[1] === part ? body : read(args)) }));
    for (const [part, body] of [["snapshots", { data: [] }], ["snapshots", undefined]] as const) expect(failed(part, body)).toMatchObject([{ failed: true }]);
  });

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
  const facts = (columns: unknown, declared = false) => {
    const read: DraftFacts["read"] = (a) => (a.join(" ") === "tables columns get t_1" ? columns ?? null : null);
    return factsOf({ readOnly: declared ? word("t_1", read) : [], read });
  };

  test("columns that only read prove it, with nothing declared", () => {
    expect(whole(g, facts({ data: [column("Domain", "basic"), column("Source", "source"), column("Find", "action", "lookup-audiences-record")] }))).toEqual([]);
  });

  test("a column that writes decides, and a declaration never overrides it", () => {
    for (const declared of [false, true]) {
      expect(whole(g, facts({ data: [column("Domain", "basic"), column("Make task", "action", "salesforce-create-task")] }, declared))).toEqual([{ id: "check", name: "check", kind: "sends", what: '"Make task" in t_1', why: 'calls the table function t_1, whose column "Make task" writes or sends outside Clay (salesforce-create-task)' }]);
      expect(whole(g, facts({ data: [column("Save", "action", "upsert-audiences-record")] }, declared))[0]!.kind).toBe("saves");
    }
  });

  test("a second action anywhere in a column counts, as it does in a step", () => {
    const find = column("Find", "action", "lookup-audiences-record");
    const inner = (actionKey: string, more: object = {}) => ({ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey, ...more });
    const kindsOf = (...columns: object[]) => whole(g, facts({ data: columns })).map((w) => w.kind);
    const beside = (at: object) => ({ ...find, settings: { ...find.settings, ...at } });
    expect(kindsOf(beside({ then: inner("salesforce-create-task") }))).toEqual(["sends"]);
    expect(kindsOf(beside({ steps: [{ providers: [inner("salesforce-create-task")] }] }))).toEqual(["sends"]);
    expect(kindsOf({ ...find, onDone: inner("salesforce-create-task") })).toEqual(["sends"]);
    expect(kindsOf({ ...column("Domain", "basic"), settings: { then: inner("salesforce-create-task") } })).toEqual(["sends"]);
    expect(kindsOf(beside({ then: { toolType: "clay_function", tableId: "t_2" } }))).toEqual(["unproven"]);
    expect(kindsOf(beside({ then: inner("some-new-thing") }))).toEqual(["unproven"]);
    // One that only reads is fine, as in a step.
    expect(kindsOf(beside({ then: inner("enrich-company") }))).toEqual([]);
  });

  test("what the columns leave open, or columns that can't be read, a person may settle", () => {
    const open = [undefined, { data: [column("Call", "action", "http-api")] }, { data: [column("New", "action", "some-new-thing")] }, { data: [column("Fn", "action", "execute-subroutine")] }, { data: [column("Odd", "teleport")] }, { data: [column("Bare", "action")] }];
    for (const columns of open) {
      expect(whole(g, facts(columns))).toEqual([expect.objectContaining({ kind: "unproven", declare: "t_1", why: expect.stringContaining("gw client read-only acme t_1") })]);
      expect(whole(g, facts(columns, true))).toEqual([]);
    }
    // Clay answered nothing, so nobody can say what it is now.
    for (const columns of [{}, { data: [] }, { data: [null] }, { error: { code: "internal_error" } }]) for (const declared of [false, true]) {
      expect(whole(g, facts(columns, declared))).toEqual([expect.objectContaining({ kind: "unproven", failed: true, why: expect.stringContaining("Clay gave no answer about it just now") })]);
    }
  });

  // Two that passed for shown in full: a formula with no settings, and a Use AI column that names its MCP servers.
  test("a formula nobody can read, or an agent's connections, make the word hold for one play", () => {
    const ai = (more: object) => ({ id: "f_ai", name: "Label", type: "action", settings: { actionPackageId: "pkg_clay", actionKey: "use-ai", inputsBinding: [{ name: "prompt", formulaText: "Label it" }], ...more } });
    const shownWhole = (data: object[]) => whatClayShows("t_1", () => ({ data })).whole;
    const web = http("GET").data[0]!;
    expect([shownWhole([web, column("Domain", "basic")]), shownWhole([ai({})])]).toEqual([true, true]);
    expect(shownWhole([web, { id: "f_2", name: "Score", type: "formula", settings: { formulaText: "{{a}} + 1" } }])).toBe(true);
    for (const c of [{ id: "f_2", name: "Score", type: "formula", settings: {} }, { id: "f_2", name: "Score", type: "formula" }, { id: "f_2", name: "Score", type: "basic", dataType: "formula", settings: {} }, { id: "f_2", name: "Score", type: "basic" }, ai({ mcpServers: ["slack"] }), ai({ inputsBinding: [{ name: "mcp", formulaText: "slack" }] })]) expect([c, shownWhole([web, c])]).toEqual([c, false]);
    expect(whole(g, facts({ data: [{ id: "f_2", name: "Score", type: "formula", settings: { formulaText: "1" } }] }))).toEqual([]);
    expect(whole(g, facts({ data: [{ id: "f_2", name: "Score", type: "formula", settings: {} }] }))).toHaveLength(1);
  });

  type Column = { id: string; name: string; type: string; updatedAt?: string; settings: object };
  const http = (method: string, more: Column[] = []): { data: Column[] } => ({ data: [{ id: "f_1", name: "Partner list", type: "action", updatedAt: "1", settings: { actionPackageId: "pkg_clay", actionKey: "http-api-v2", inputsBinding: [{ name: "method", formulaText: method }] } }, ...more] });
  const now = (columns: unknown, readOnly: DraftFacts["readOnly"], play = "p") => whole(g, { ...facts(columns), readOnly, play }).map((w) => w.kind);

  test("a person's word is about the columns as they were: a GET made a POST, or one more column, and it says nothing", () => {
    const said = facts(http("GET"), true).readOnly;
    expect(said[0]!.play).toBeUndefined();
    // Every play of the client, for as long as nothing decides otherwise.
    expect([now(http("GET"), said), now(http("GET"), said, "another")]).toEqual([[], []]);
    const touched = http("GET");
    touched.data[0]!.updatedAt = "2";
    expect(now(touched, said)).toEqual([]);
    expect(now(http("POST"), said)).toEqual(["unproven"]);
    expect(now(http("GET", [column("Domain", "basic")]), said)).toEqual(["unproven"]);
    expect(now(undefined, said)).toEqual(["unproven"]);
  });

  test("where Clay doesn't show a column's settings, or it calls something else, the word holds for one play", () => {
    const calls = { data: [{ ...http("GET").data[0]!, settings: { ...http("GET").data[0]!.settings, actionKey: "execute-subroutine" } }] };
    const names = { data: [{ ...http("GET").data[0]!, settings: { ...http("GET").data[0]!.settings, inputsBinding: [{ name: "agent", formulaText: "c_abc123" }] } }] };
    for (const columns of [undefined, { data: [column("Call", "action", "http-api")] }, calls, names]) {
      const said = facts(columns, true).readOnly;
      expect(said[0]!.play).toBe("p");
      expect(now(columns, said)).toEqual([]);
      expect(now(columns, said, "next")).toEqual(["unproven"]);
    }
    // It is asked for with the play in the command, and a table shown in full without it.
    expect(whole(g, facts(undefined))[0]!.why).toEndWith("say so with gw client read-only acme t_1 --play p");
    expect(whole(g, facts(http("GET")))[0]!.why).toEndWith("say so with gw client read-only acme t_1");
  });

  test("what `functions get` shows counts too when the columns can't be read", () => {
    const read = (schema: string): DraftFacts["read"] => (a) => (a.join(" ") === "functions get t_1" ? { id: "t_1", schema } : null);
    const said = word("t_1", read("GET"));
    expect(whole(g, factsOf({ readOnly: said, read: read("GET") }))).toEqual([]);
    expect(whole(g, factsOf({ readOnly: said, read: read("POST") }))).toHaveLength(1);
  });

  test("while a read fails, no word given earlier counts", () => {
    const shows: DraftFacts["read"] = (a) => (a[0] === "functions" ? { id: "t_1" } : null);
    const said = word("t_1", shows);
    const down = (which: string): DraftFacts["read"] => (a) => (a[0] === which ? undefined : shows(a));
    expect(whole(g, factsOf({ readOnly: said, read: shows }))).toEqual([]);
    for (const which of ["tables", "functions"]) expect(whole(g, factsOf({ readOnly: said, read: down(which) }))).toHaveLength(1);
  });

  test("what a column calls is read too, and where Clay doesn't name it the line says so", () => {
    const call = (settings: object) => ({ id: "f_call", name: "Partner", type: "action", settings: { actionPackageId: "pkg_clay", actionKey: "execute-subroutine", ...settings } });
    const with2 = (inner: object | undefined, outer = call({ inputsBinding: [{ name: "tableId", formulaText: '"t_second"' }] })) => {
      const asked: string[] = [];
      const read: DraftFacts["read"] = (a) => (asked.push(a.join(" ")), a.join(" ") === "tables columns get t_1" ? { data: [outer] } : a.join(" ") === "tables columns get t_second" ? inner : null);
      return { asked, found: whole(g, factsOf({ read })) };
    };
    const quiet = with2({ data: [column("Find", "action", "enrich-company")] });
    expect(quiet.asked).toContain("tables columns get t_second");
    expect(quiet.found).toMatchObject([{ kind: "unproven", declare: "t_1", why: expect.stringContaining('Its column "Partner" calls t_second') }]);
    expect(with2({ data: [column("Post it", "action", "slack-send-message")] }).found).toMatchObject([{ kind: "sends", why: 'calls the table function t_1, whose column "Partner" calls the table function t_second, whose column "Post it" writes or sends outside Clay (slack-send-message)' }]);
    expect(with2(undefined, call({})).found[0]!.why).toContain("Clay doesn't show which function or agent \"Partner\" calls, so Greenware can't notice when that one changes");
  });

  test("a write beside an unclear column still decides", () => {
    expect(whole(g, facts({ data: [column("New", "action", "some-new-thing"), column("Tell", "action", "slack-send-message")] }, true))[0]).toMatchObject({ kind: "sends" });
  });
});

describe("an agent", () => {
  const agent = (over: object = {}) => draft({ research: { nodeType: "agent", agentClaygentId: "c_1", agentPrompt: "x", tools: [], ...over } });
  const facts = (over: object | null, declared: boolean | DraftFacts["readOnly"] = false) => {
    const read: DraftFacts["read"] = (a) => (over && a.join(" ") === "claygents get c_1" ? { id: "c_1", version: { id: "v_1", number: 1 }, internetSearchEnabled: true, tools: [], ...over } : null);
    return factsOf({ readOnly: Array.isArray(declared) ? declared : declared ? word("c_1", read) : [], read });
  };
  const kinds = (g: unknown, f: DraftFacts) => whole(g, f).map((w) => w.kind);

  const LOOKUP = { type: "integration", key: "find-similar-companies" };
  const SENDER = { type: "integration", key: "slack-send-message-to-dm" };

  // Any tool but a document used to count as a known send, so Build failed over a lookup it can't put behind a gate.
  test("each of its tools is judged as a step's is: a lookup is harmless, a known send decides, and what nobody knows is left to a person", () => {
    const safe = [[{ type: "document_source", key: "notion" }], [LOOKUP], [{ type: "integration", key: "enrich-company", usesClayKey: true, config: null }, { type: "document_source", key: "google_drive" }]];
    for (const tools of safe) expect([tools, kinds(agent(), facts({ tools }))]).toEqual([tools, []]);
    const sends: [object[], string][] = [
      [[SENDER], 'is an agent (c_1) that can use "slack-send-message-to-dm", which writes or sends outside Clay (slack-send-message-to-dm)'],
      // Not in Clay's list, but its name says so. A save to Audiences by an agent is one no gate and no test can hold off.
      [[{ type: "integration", key: "acme-create-deal" }], "acme-create-deal"], [[{ type: "integration", key: "upsert-audiences-record" }], "writes to Audiences"],
      [[LOOKUP, SENDER], '"slack-send-message-to-dm"'],
    ];
    for (const [tools, why] of sends) for (const declared of [false, true]) {
      expect([tools, whole(agent(), facts({ tools }, declared))]).toEqual([tools, [expect.objectContaining({ kind: "sends", why: expect.stringContaining(why) })]]);
      expect(ungatedWrites(agent(), facts({ tools }, declared), false)).toEqual([expect.stringContaining('The draft\'s step "research" is an agent (c_1) that can use')]);
    }
    const unknown: [object, string][] = [
      [{ type: "mcp_server", key: "notion-mcp" }, 'the MCP server "notion-mcp"'], [{ type: "integration", key: "some-new-thing" }, '"some-new-thing"'], [{ type: "integration", key: "http-api-v2" }, '"http-api-v2"'],
      [{ type: "integration", key: "use-ai" }, '"use-ai"'], [{ type: "integration" }, '"integration"'], [{ type: "new_kind" }, '"new_kind"'], [{}, '"a tool with no name"'], [{ type: "routine", routine: { id: "rt_1" } }, '"rt_1"'],
    ];
    for (const [tool, name] of unknown) {
      const [w, ...more] = whole(agent(), facts({ tools: [LOOKUP, tool] }));
      expect([w!.kind, w!.declare, w!.why, more]).toEqual(["unproven", "c_1", expect.stringContaining(`is an agent (c_1) that can use ${name}, and Greenware can't tell what that does, so it counts as a write. If it only reads, say so with gw client read-only acme c_1`), []]);
      expect(ungatedWrites(agent(), facts({ tools: [tool] }), false)).toEqual([]);
      // The command it prints is enough, and the word is about these tools.
      const said = facts({ tools: [tool] }, true);
      expect(kinds(agent(), said)).toEqual([]);
      expect(kinds(agent(), facts({ tools: [tool, { type: "mcp_server", key: "slack" }] }, said.readOnly as DraftFacts["readOnly"]))).toEqual(["unproven"]);
    }
    expect(whole(agent(), facts({ tools: [{ type: "mcp_server", key: "b" }, { type: "mcp_server", key: "a" }] }))[0]!.why).toContain('can use the MCP server "a" and the MCP server "b", and Greenware can\'t tell what those do');
    // What an MCP server does can change behind the same agent, so the word is for one play.
    const shown = (tools: object[]) => whatClayShows("c_1", () => ({ id: "c_1", version: { id: "v_1", number: 1 }, prompt: "x", tools })).whole;
    expect([shown([LOOKUP]), shown([{ type: "mcp_server", key: "notion" }]), shown([{ type: "routine", routine: { id: "function:t_1" } }])]).toEqual([true, false, false]);
  });

  test("a function it can call is read as one a step calls, also when that one calls the agent back", () => {
    const routine = (id: string) => ({ type: "routine", routine: { id } });
    const over = (tool: object, answers: Record<string, unknown>, declared = false): DraftFacts => {
      const base = facts({ tools: [tool] });
      const read: DraftFacts["read"] = (a) => (a.join(" ") in answers ? answers[a.join(" ")] : base.read(a));
      return factsOf({ read, readOnly: declared ? word("c_1", read) : [] });
    };
    const column = (name: string, settings: object) => ({ id: `f_${name}`, name, type: "action", settings });
    const columns = (...settings: object[]) => ({ "tables columns get t_1": { data: settings.map((x, i) => column(`Post${i}`, x)) } });
    const act = (actionKey: string) => ({ actionPackageId: "pkg_clay", actionKey });
    expect(kinds(agent(), over(routine("function:t_1"), columns(act("enrich-company"))))).toEqual([]);
    expect(whole(agent(), over(routine("function:t_1"), columns(act("slack-send-message")), true))).toMatchObject([{ kind: "sends", why: expect.stringContaining('is an agent (c_1) that calls the table function t_1, whose column "Post0" writes or sends outside Clay') }]);
    expect(whole(agent(), over(routine("function:t_1"), columns(act("some-new-thing"))))).toMatchObject([{ kind: "unproven", declare: "t_1", why: expect.stringContaining("gw client read-only acme t_1") }]);
    expect(whole(agent(), over(routine("function:t_1"), { "tables columns get t_1": undefined }))).toMatchObject([{ kind: "unproven", failed: true }]);
    const flow = (steps: Record<string, Body>) => ({ "workflows get wf_a": { id: "wf_a", publishedSnapshotId: "s_1" }, "workflows snapshots get wf_a s_1": published("wf_a", "s_1", draft(steps, "wf_a")) });
    expect(kinds(agent(), over(routine("workflow:wf_a"), flow({ look: action("enrich-company") })))).toEqual([]);
    expect(kinds(agent(), over(routine("workflow:wf_a"), flow({ task: TASK })))).toEqual(["sends"]);
    // Round and round it ends, and what is on the way still counts.
    const again = { nodeType: "agent", agentClaygentId: "c_1", agentPrompt: "x", tools: [] };
    expect(kinds(agent(), over(routine("workflow:wf_a"), flow({ again })))).toEqual([]);
    expect(kinds(agent(), over(routine("workflow:wf_a"), flow({ again, task: { from: "again", ...TASK } })))).toEqual(["sends"]);
    expect(kinds(agent(), over(routine("function:t_1"), columns({ ...act("run-claygent"), claygentId: "c_1" })))).toEqual(["sends"]);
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
    for (const shown of [null, { tools: undefined }, { version: null }]) {
      expect(kinds(agent(), facts(shown))).toEqual(["unproven"]);
      expect(kinds(agent(), facts(shown, true))).toEqual([]);
    }
    // An answer about another agent is none about this one.
    expect(whole(agent(), facts({ id: "c_2" }, true))).toMatchObject([{ kind: "unproven", failed: true }]);
  });

  test("a person's word is about its version, tools and prompt as they were", () => {
    const second = { version: { id: "v_2", number: 2 }, prompt: "Label it" };
    const said = facts(second, true).readOnly as DraftFacts["readOnly"];
    expect(said[0]!.play).toBeUndefined();
    expect(kinds(agent(), { ...facts(second, said), play: "next" })).toEqual([]);
    for (const change of [{ version: { id: "v_3", number: 3 } }, { prompt: "Label it, then tell Slack" }, { tools: [{ type: "document_source", key: "notion" }] }]) expect(kinds(agent(), facts({ ...second, ...change }, said))).toEqual(["unproven"]);
    // Without its prompt a change could go unseen.
    expect(facts({ version: { id: "v_2", number: 2 } }, true).readOnly[0]!.play).toBe("p");
  });

  test("its Claygent is read wherever Clay keeps the id, and two ids are no answer", () => {
    const bare = (nodeConfig: object, over: object = {}) => agent({ agentClaygentId: undefined, nodeConfig, ...over });
    expect(kinds(bare({ agentClaygentId: "c_1" }), facts({}))).toEqual([]);
    expect(kinds(bare({ agentClaygentId: "c_1" }), facts({ tools: [{ type: "mcp_server", key: "slack" }] }))).toEqual(["unproven"]);
    expect(kinds(bare({ agentClaygentId: "c_1" }), factsOf())).toEqual(["unproven"]);
    expect(kinds(bare({ agentClaygentId: "c_1", agentClaygentVersionId: "v_1" }), facts({ version: { id: "v_2", number: 2 } }))).toEqual(["unproven"]);
    expect(kinds(agent({ nodeConfig: { agentClaygentId: "c_2" } }), facts({}))).toEqual(["unproven"]);
    expect(kinds(bare({ mcpServers: ["slack-mcp"] }), factsOf())).toEqual(["unproven"]);
    expect(kinds(bare({ tools: [{ type: "mcp_server", key: "slack" }] }), factsOf())).not.toEqual([]);
  });

  test("a browser or an MCP server turned on, on the step or on its saved Claygent, counts as a write", () => {
    const answer = (over: object) => ({ id: "c_1", version: { id: "v_1", number: 1 }, internetSearchEnabled: true, tools: [], prompt: "x", ...over });
    const judged = (step: object, saved: object) => kinds(agent(step), factsOf({ read: () => answer(saved) }));
    for (const on of [{ browserEnabled: true }, { browser: { mode: "full" } }, { mcpServers: ["slack"] }]) {
      expect([on, judged(on, {}), judged({ nodeConfig: on }, {}), judged({}, on), judged({}, { settings: on })]).toEqual([on, ["unproven"], ["unproven"], ["unproven"], ["unproven"]]);
    }
    for (const off of [{ browserEnabled: false }, { mcpServers: [] }, { browser: null }, { inputSchema: { properties: { browser: { type: "string" } } } }]) expect([off, judged(off, {}), judged({}, off)]).toEqual([off, [], []]);
  });

  test("one with no Claygent is judged by what the draft holds", () => {
    expect(kinds(agent({ agentClaygentId: undefined }), factsOf())).toEqual([]);
    expect(kinds(agent({ agentClaygentId: undefined, tools: [{ toolType: "document_source" }] }), factsOf())).toEqual([]);
    expect(kinds(agent({ agentClaygentId: undefined, tools: [{ toolType: "mcp_server" }] }), factsOf())).toEqual(["unproven"]);
    expect(kinds(agent({ agentClaygentId: undefined, tools: TASK.tools }), factsOf())).toEqual(["sends"]);
    expect(kinds(agent({ agentClaygentId: undefined, tools: undefined }), factsOf())).toEqual(["unproven"]);
    expect(kinds(agent({ agentClaygentId: undefined, mcpServers: ["x"] }), factsOf())).toEqual(["unproven"]);
    expect(kinds(agent({ agentClaygentId: undefined, browserEnabled: true }), factsOf())).toEqual(["unproven"]);
    expect(kinds(agent({ agentClaygentId: undefined, browserEnabled: false }), factsOf())).toEqual([]);
  });
});

test("only a write to Audiences is known to stay in Clay; what Greenware can't tell counts as leaving it", () => {
  const g = draft({ Save: action("upsert-audiences-record"), set: action("update-audiences-record"), task: TASK, odd: { nodeType: "teleport" }, fn: { nodeType: "subworkflow_call", subworkflowId: "wf_x" }, get: action("http-api", { method: ref("{{m}}") }) });
  expect(whole(g).filter((w) => !leavesClay(w)).map((w) => w.name)).toEqual(["Save", "set"]);
  expect(whole(g)).toHaveLength(6);
});

/**
 * Before ORCHID-752 a test of a step and what follows it ran only when the go-live rule (nodeReach) said that each step
 * stays inside Clay. Whatever passes here beyond that is a decision, so each is named: a function read in Clay, and an
 * agent that can only search the web and read documents.
 */
test("a step the go-live rule keeps from a test still leaves Clay here, but for functions and agents that were read", () => {
  const act = (actionPackageId: string, actionKey: string) => ({ toolType: "clay_action", actionPackageId, actionKey });
  const passes = (body: Body) => stepWrites(draft({ n: body }), "n", true, factsOf())?.every((w) => !leavesClay(w)) === true;
  const inside = (nodeType: unknown, tools: string[]) => nodeReach(nodeType as string, tools).inside;
  const before = (body: Body) => inside(body.nodeType, nodeFacts(body).tools ?? []);
  /** An agent that has only its own tools, each of which the same rule keeps in Clay as a step. */
  const readAgent = (body: Body) => body.nodeType === "agent" && Array.isArray(body.tools) && (nodeFacts(body).tools ?? []).every((x) => x.startsWith("document_source:") || inside("tool", [x]));
  // One an ad platform could add tomorrow: "audience" in a name doesn't make it Clay's own Audiences.
  const unlisted = ["add-to-custom-audience", "linkedin-upload-audience", "upsert-audiences-record", "update-audience", "use-ai", "http-api"].map((key) => act("pkg_new", key));
  const tools = [...(catalog.actions as { package: string; key: string }[]).map((a) => act(a.package, a.key)), ...unlisted, { toolType: "mcp_server" }, { toolType: "document_source" }];
  const types = ["tool", "waterfall", "code", "map", "subworkflow_call", "teleport"];
  const bodies: Body[] = [...types, "agent"].flatMap((nodeType) => [
    // Clay keeps a waterfall's actions as the providers of its waterfallConfig.
    ...tools.map((x) => (nodeType === "waterfall" ? { nodeType, waterfallConfig: { providers: [{ id: "a", ...x }] } } : { nodeType, agentPrompt: "x", tools: [x] })), { nodeType }, { nodeType, tools: [] }, { nodeType, message: { text: "Hi" } }, { nodeType, repTask: { title: "Call" } },
  ]);
  expect(bodies.length).toBeGreaterThan(5_000);
  expect(bodies.filter((b) => passes(b) && !before(b) && !readAgent(b))).toEqual([]);
  expect(bodies.filter((b) => !passes(b) && before(b))).toEqual([]);
});

test("a function that only reads doesn't clear a step of a type Greenware doesn't know", () => {
  const read: DraftFacts["read"] = () => ({ data: [{ type: "basic", id: "f_1", name: "Domain" }] });
  const kinds = (nodeType: string) => whole(draft({ n: { nodeType, tools: [{ toolType: "clay_function", tableId: "t_1", functionName: "f" }] } }), factsOf({ read })).map((w) => w.kind);
  expect([kinds("tool"), kinds("teleport")]).toEqual([[], ["unsure"]]);
});

test("an agent in a published function is read wherever the version keeps its settings; two that differ settle nothing", () => {
  const inside = draft({ ask: { nodeType: "agent", tools: [], agentClaygentId: "c_1", agentClaygentVersionId: "v2" } }, "wf_fn");
  const shown = published("wf_fn", "s2", inside);
  const count = (version: unknown) => whole(draft({ call: { nodeType: "subworkflow_call", subworkflowId: "wf_fn" } }), factsOf({ read: (args) =>
    args[0] === "claygents" ? { id: args[2], version: { id: "v2", number: 2 }, tools: [], prompt: "Look it up" } : args[1] === "snapshots" ? version : { publishedSnapshotId: "s2" } })).length;
  expect(count(shown)).toBe(0);
  expect(count({ ...shown, nodes: shown.nodes.map((n) => ({ ...n, agentClaygentId: "c_1" })) })).toBe(0);
  expect(count({ ...shown, nodes: shown.nodes.map((n) => ({ ...n, agentClaygentId: "c_2" })) })).toBe(1);
});

test("everything live that starts from Audiences is named for Gate B, in one order, and a test stops at the first find", () => {
  const trigger = (id: string, wf: string, triggerType = "audience_segment") => ({ id, triggerType, status: "live", reactionSettings: { workflowId: wf } });
  const lists = (triggers: object[]): Record<string, unknown> => ({
    "workflows triggers list --scope live": { scope: "live", data: triggers }, "workflows triggers list": { data: triggers },
    "signals list": { data: [{ id: "td_1", name: "Role changes", runStatus: "Active", input: { audiences: { segmentIds: ["ALL"] } } }] },
    "sequences list --filter status=active --limit 100": { data: [{ id: "c_1", name: "Outreach", status: "active", audience: { id: "a" } }] },
    "ad-syncs list --limit 100": { data: [{ id: "as_1", name: "Customers", status: "ACTIVE", schedule: { scheduleType: "RECURRING" } }] },
  });
  const judge = (triggers: object[], whole: boolean) => {
    const asked: string[] = [];
    return { asked, why: audiencesStart((a) => (asked.push(a.join(" ")), lists(triggers)[a.join(" ")]), undefined, whole)!.why };
  };
  const two = [trigger("trg_2", "wf_b", "audience_signal"), trigger("trg_1", "wf_a")];
  const said = judge(two, true).why;
  for (const part of ["the live workflows wf_a (audience_segment trigger) and wf_b (audience_signal trigger) start from Audiences", 'the running signal "Role changes"', 'the active sequence "Outreach"', 'the ad sync "Customers"']) expect(said).toContain(part);
  expect(judge([...two].reverse(), true).why).toBe(said);
  expect(judge(two, false).asked).toEqual(["workflows triggers list --scope live", "workflows triggers list"]);
});

describe("a function an agent can call itself is judged for any inputs, not for the ones a caller fixed", () => {
  const routine = (id: string) => ({ type: "routine", routine: { id: `workflow:${id}` } });
  const agentOn = (id: string): Body => ({ nodeType: "agent", agentClaygentId: id, agentPrompt: "x", tools: [] });
  const call = (wf: string, inputMappingConfig: object = {}): Body => ({ nodeType: "subworkflow_call", subworkflowId: wf, inputMappingConfig });
  /** Slack behind run_mode = live, where run_mode is the function's own input, beside `more`. */
  const gated = (more: Record<string, Body>, start = "tn") => ({
    gate: { nodeType: "conditional", conditionalMode: "rules", inputSchema: { properties: { run_mode: { sourceNodeId: start, sourcePath: "$.run_mode" } } }, rulesConditionalConfig: when("run_mode", "live") },
    slack: { from: { sourceNode: "gate", ruleId: "go" }, ...action("slack-send-message") }, ...more,
  });
  const world = (functions: Record<string, Record<string, Body>>, agents: Record<string, object[]> = {}): DraftFacts => {
    const answers: Record<string, unknown> = {};
    for (const [wf, steps] of Object.entries(functions)) {
      answers[`workflows get ${wf}`] = { id: wf, publishedSnapshotId: "s_1" };
      answers[`workflows snapshots get ${wf} s_1`] = published(wf, "s_1", draft(steps, wf));
    }
    for (const [id, tools] of Object.entries(agents)) answers[`claygents get ${id}`] = { id, version: { id: "v_1", number: 1 }, tools };
    return factsOf({ read: (a) => answers[a.join(" ")] ?? null });
  };
  const test_ = { run_mode: lit("test") };
  const kindsOf = (steps: Record<string, Body>, f: DraftFacts) => whole(draft(steps), f).map((w) => w.kind);

  test("a caller fixes run_mode at test, and an agent beside the gate can call the same function: the message counts", () => {
    const f = world({ wf_fn: gated({ ask: agentOn("c_1") }) }, { c_1: [routine("wf_fn")] });
    expect(whole(draft({ call: call("wf_fn", test_) }), f)).toEqual([expect.objectContaining({ id: "call", kind: "sends", why: expect.stringContaining('is an agent (c_1) that calls a function that runs "slack"') })]);
    // Without that tool the gate holds, so a draft that is held off right still tests.
    expect(kindsOf({ call: call("wf_fn", test_) }, world({ wf_fn: gated({ ask: agentOn("c_1") }) }, { c_1: [] }))).toEqual([]);
  });

  test("one level deeper, behind a function whose own steps fix the input: Gate B lists it too", () => {
    const f = world({ wf_outer: { inner: call("wf_fn", test_) }, wf_fn: gated({ ask: agentOn("c_1") }) }, { c_1: [routine("wf_fn")] });
    const g = draft({ call: call("wf_outer") });
    expect(kindsOf({ call: call("wf_outer") }, f)).toEqual(["sends"]);
    expect(liveSteps(g, f, [])).toEqual([expect.objectContaining({ id: "call", writes: true, why: expect.stringContaining("slack-send-message") })]);
    expect(stepsNow(g, f)[0]!.writes.map((w) => w.kind)).toEqual(["sends"]);
  });

  test("two functions whose agents call each other, and an agent that calls itself through one: it ends, and what sends is found", () => {
    const two = (more: Record<string, Body>) => world({ wf_a: { ask: agentOn("c_a"), ...more }, wf_b: { ask: agentOn("c_b") } }, { c_a: [routine("wf_b")], c_b: [routine("wf_a")] });
    for (const inputs of [{}, test_]) {
      expect(kindsOf({ call: call("wf_a", inputs) }, two({}))).toEqual([]);
      expect(new Set(kindsOf({ call: call("wf_a", inputs) }, two(gated({}))))).toEqual(new Set(["sends"]));
    }
    // A function that calls itself as a step stays one nobody can read to its end.
    expect(kindsOf({ call: call("wf_a", test_) }, world({ wf_a: { again: call("wf_a", test_) } }))).toEqual(["unproven"]);
  });

  test("an agent that many of its own functions call back is read once, and each of them is named once", () => {
    const ids = Array.from({ length: 60 }, (_, i) => `wf_z${100 + i}`);
    const odd = { type: "mcp_server", key: "hubspot" };
    const f = world(Object.fromEntries(ids.map((id) => [id, { ask: agentOn("c_1"), other: agentOn("c_2") }])), { c_1: ids.map(routine), c_2: [odd] });
    let reads = 0;
    const g = draft({ ask: agentOn("c_1") });
    const found = whole(g, { ...f, read: (a) => (reads++, f.read(a)) });
    expect(reads).toBeLessThan(1000);
    expect(new Set(found.map((w) => w.kind))).toEqual(new Set(["unproven"]));
    const said = liveSteps(g, f, [])![0]!.why;
    expect(said).not.toContain("of them)");
    // An older version of itself, which only the call back may use, still counts.
    const older = world({ wf_a: { ask: agentOn("c_1") } }, { c_1: [routine("wf_a")] });
    const second: DraftFacts = { ...older, read: (a) => (a.join(" ") === "claygents get c_1" ? { ...(older.read(a) as object), version: { id: "v_2", number: 2 } } : older.read(a)) };
    expect(whole(draft({ ask: { ...agentOn("c_1"), agentClaygentVersionId: "v_2" } }), second)).toEqual([expect.objectContaining({ kind: "unproven", why: expect.stringContaining("only the current version") })]);
  });

  test("a lookup function an agent can call stays harmless, wherever it is called from", () => {
    const f = world({ wf_fn: { look: action("enrich-company"), ask: agentOn("c_1") } }, { c_1: [routine("wf_fn"), { type: "integration", key: "enrich-company" }] });
    for (const inputs of [{}, test_]) expect(kindsOf({ call: call("wf_fn", inputs), ask: agentOn("c_1") }, f)).toEqual([]);
  });
});

describe("Gate B's line of a step names everything that sends or that nobody can judge", () => {
  const MCP = (key: string) => ({ type: "mcp_server", key });
  const SLACK = { type: "integration", key: "slack-send-message-to-dm" };
  const CRM = { type: "integration", key: "salesforce-create-task" };
  const column = (name: string, settings: object) => ({ id: `f_${name}`, name, type: "action", settings });
  const why = (tools: object[], answers: Record<string, unknown> = {}, body: Body = { nodeType: "agent", agentClaygentId: "c_1", agentPrompt: "x", tools: [] }) => {
    const all: Record<string, unknown> = { "claygents get c_1": { id: "c_1", version: { id: "v_1", number: 1 }, tools }, ...answers };
    return liveSteps(draft({ research: body }), factsOf({ read: (a) => all[a.join(" ")] ?? null }), [])!.map((x) => x.why).join("\n");
  };

  test("an MCP server beside an unknown function, beside a known send, and a second known send", () => {
    const hidden = { type: "routine", routine: { id: "function:t_9" } };
    for (const order of [[MCP("hubspot"), hidden], [hidden, MCP("hubspot")]]) {
      const said = why(order);
      expect([said.includes('the MCP server "hubspot"'), said.includes("the table function t_9")]).toEqual([true, true]);
    }
    const beside = why([MCP("hubspot"), SLACK]);
    expect(beside).toStartWith('is an agent (c_1) that can use "slack-send-message-to-dm", which writes or sends outside Clay (slack-send-message-to-dm)');
    expect(beside).toContain('the MCP server "hubspot"');
    // A person's word about the agent wouldn't let it run, so nobody is asked for it.
    expect(beside).not.toContain("gw client read-only");
    const both = why([SLACK, CRM]);
    for (const name of ['"slack-send-message-to-dm"', '"salesforce-create-task"']) expect(both).toContain(name);
    expect(why([CRM, SLACK])).toBe(both);
    // Clay may list the tools in another order, and the review is still the one a person read.
    const more = { type: "routine", routine: { id: "function:t_8" } };
    expect(why([hidden, more])).toBe(why([more, hidden]));
  });

  test("an MCP server on an agent that a table function's column calls, with and without another column that sends", () => {
    const table: Body = { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "t_1", inputMappingConfig: {} }] };
    const calls = column("Research", { actionPackageId: "pkg_clay", actionKey: "use-claygent", claygentId: "c_team" });
    const runs = { ...calls, settings: { ...calls.settings, actionKey: "run-claygent" } };
    const agent = { "claygents get c_team": { id: "c_team", version: { id: "v_1", number: 1 }, tools: [MCP("hubspot")] } };
    const post = column("Post it", { actionPackageId: "pkg_clay", actionKey: "slack-send-message" });
    const odd = [column("New", { actionPackageId: "pkg_clay", actionKey: "some-new-thing" }), column("Other", { actionPackageId: "pkg_clay", actionKey: "another-new-thing" })];
    for (const data of [[calls], [runs], [post, calls], [calls, post]]) expect(why([], { ...agent, "tables columns get t_1": { data } }, table)).toContain('the MCP server "hubspot"');
    for (const more of [[], [post]]) {
      const said = why([], { "tables columns get t_1": { data: [...odd, ...more] } }, table);
      for (const name of ['"New"', '"Other"']) expect(said).toContain(name);
    }
    // A column that only saves to Audiences says nothing about one that Clay hides.
    const save = column("Save", { actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record" });
    const g = draft({ research: table });
    expect(whole(g, factsOf({ read: (a) => (a.join(" ") === "tables columns get t_1" ? { data: [save, odd[0]] } : null) })).map((w) => w.kind)).toEqual(["saves", "unproven"]);
  });

  test("what the step itself turns on doesn't hide its Claygent's tools, and an agent's own tools are named", () => {
    const own = why([SLACK, MCP("hubspot")], {}, { nodeType: "agent", agentClaygentId: "c_1", agentPrompt: "x", tools: [], mcpServers: ["notion"] });
    for (const name of ['mcpServers "notion"', '"slack-send-message-to-dm"', 'the MCP server "hubspot"']) expect(own).toContain(name);
    const bare = why([], {}, { nodeType: "agent", agentPrompt: "x", tools: [{ toolType: "mcp_server", name: "crm" }, { toolType: "new_kind", name: "other" }] });
    for (const name of ['the MCP server "crm"', '"other"']) expect(bare).toContain(name);
    // An entry that is no object names nothing, and still counts.
    expect(why([], {}, { nodeType: "agent", agentPrompt: "x", tools: ["mcp:crm"] as unknown as object[] })).toContain("Greenware can't tell what that does");
  });

  test("what is inside a function is named first and its place after it, so a line that is cut loses the place", () => {
    const ids = ["wf_z0", "wf_z1", "wf_z2", "wf_z3", "wf_z4", "wf_z5"];
    const answers = Object.assign({}, ...ids.map((id, i) => ({
      [`workflows get ${id}`]: { publishedSnapshotId: "s2" },
      [`workflows snapshots get ${id} s2`]: published(id, "s2", draft({ Research: { nodeType: "agent", agentClaygentId: `c_z${i}`, agentPrompt: "x", tools: [] } }, id)),
      [`claygents get c_z${i}`]: { id: `c_z${i}`, version: { id: "v_1", number: 1 }, tools: [MCP(`server-${i}`)] },
    }))) as Record<string, unknown>;
    const said = why(ids.map((id) => ({ type: "routine", routine: { id: `workflow:${id}` } })), answers);
    for (const i of ids.keys()) expect(said).toContain(`the MCP server "server-${i}"`);
    expect(said).toContain('It may also write or send through the MCP server "server-4" in "Research" in wf_z4 and the MCP server "server-5" in "Research" in wf_z5');
  });

  test("many of them: the line gives a few in full and every other one by name", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ type: "routine", routine: { id: `function:t_${100 + i}` } }));
    const said = why(many);
    for (let i = 0; i < 12; i++) expect(said).toContain(`t_${100 + i}`);
    expect(said).toContain("It may also write or send through");
    expect(said.match(/gw client read-only/g)).toHaveLength(4);
    const servers = Array.from({ length: 70 }, (_, i) => MCP(`s${100 + i}`));
    expect(why(servers)).toContain("and 10 more that aren't named here");
    // Two alike are two.
    expect(why([MCP("a"), MCP("a")])).toContain('the MCP server "a" (2 of them)');
    expect(why([MCP("x".repeat(100))])).toContain(`"${"x".repeat(80)}…"`);
  });
});

test("a tool only simulated Clay has is unknown on real Clay, and so is a lookup whose entry says more than its key", () => {
  const kinds = (tool: object, twin?: boolean) => {
    const read: DraftFacts["read"] = (a) => (a[0] === "claygents" ? { id: "c_1", version: { id: "v_1", number: 1 }, tools: [{ type: "integration", ...tool }] } : null);
    return whole(draft({ ask: { nodeType: "agent", agentClaygentId: "c_1", agentPrompt: "x", tools: [] } }), factsOf({ twin, read })).map((w) => w.kind);
  };
  for (const key of ["find-people", "find-similar-companies", "lookup-audiences-record"]) expect([key, kinds({ key }, true), kinds({ key }, false), kinds({ key })]).toEqual([key, [], ["unproven"], ["unproven"]]);
  const real = catalog.actions.find((a) => a.labels.length === 1 && a.labels[0] === "Enrich Data" && nodeReach("tool", [`clay_action:${a.package}/${a.key}`]).inside && catalog.actions.filter((b) => b.key === a.key).length === 1)!;
  expect(kinds({ key: real.key, appAccount: { id: "aa_1" }, usesClayKey: true, config: null })).toEqual([]);
  expect(kinds({ key: real.key, packageId: real.package, config: { limit: 5, country: "us-east" } })).toEqual([]);
  for (const more of [
    { packageId: "00000000-0000-0000-0000-000000000000" }, { config: { actionKey: "slack-send-message" } }, { config: { then: "slack-send-message" } }, { config: { method: "POST" } },
    { config: { tableId: "t_other" } }, { config: { webhookUrl: "https://x.example" } }, { config: { next: [{ toolType: "mcp_server", name: "crm" }] } },
  ]) expect([more, kinds({ key: real.key, ...more })]).toEqual([more, ["unproven"]]);
});

describe("what starts from Audiences, when Clay shows a list only in part", () => {
  const LIVE = "workflows triggers list --scope live", ALL = "workflows triggers list", SIGNALS = "signals list", SEQ = "sequences list --filter status=active --limit 100", ADS = "ad-syncs list --limit 100", TABLES = "tables list --limit 100";
  const quiet = { [LIVE]: { scope: "live", data: [] }, [ALL]: { data: [] }, [SIGNALS]: { data: [] }, [SEQ]: { data: [] }, [ADS]: { data: [] }, [TABLES]: { data: [] } };
  const trigger = (id: string, wf: string, triggerType = "audience_segment") => ({ id, triggerType, status: "live", reactionSettings: { workflowId: wf } });
  const signal = (id: string, name: string) => ({ id, name, runStatus: "Active", input: { audiences: { segmentIds: ["ALL"] } } });
  const seq = (id: string, name: string) => ({ id, name, status: "active", audience: { id: "a" } });
  const sync = (id: string, name: string) => ({ id, name, status: "ACTIVE", schedule: { scheduleType: "RECURRING" } });
  const start = (over: Record<string, unknown>, whole = true) => audiencesStart((a) => ({ ...quiet, ...over })[a.join(" ")], undefined, whole);

  test("what was read is kept, the lists after it are read, and it says which weren't read in full", () => {
    const cases: [Record<string, unknown>, string, string][] = [
      [{ [SIGNALS]: { data: [signal("td_1", "Role changes")], cursor: "p2" } }, 'the running signal "Role changes"', "every signal in"],
      [{ [SEQ]: { data: [seq("c_1", "Outreach")], cursor: "p2" } }, 'the active sequence "Outreach"', "every active sequence in"],
      [{ [ADS]: { data: [sync("as_1", "Customers")], hasMore: true } }, 'the ad sync "Customers"', "every ad sync in"],
      [{ [LIVE]: { scope: "live", data: [trigger("trg_1", "wf_a")] }, [ALL]: undefined }, "the live workflow wf_a starts from Audiences", "every published trigger in"],
      [{ [LIVE]: undefined, [ALL]: { data: [trigger("trg_1", "wf_a")] } }, "the live workflow wf_a starts from Audiences", "every published trigger in"],
      [{ [LIVE]: undefined, [SIGNALS]: { data: [signal("td_1", "Role changes")] } }, 'the running signal "Role changes"', "every published trigger in"],
      [{ [SIGNALS]: undefined, [SEQ]: undefined, [ADS]: { data: [sync("as_1", "Customers")] } }, 'the ad sync "Customers"', "every signal and active sequence in"],
    ];
    for (const [over, found, short] of cases) {
      const said = start(over)!;
      expect([over, said.why, said.failed]).toEqual([over, expect.stringContaining(found), undefined]);
      expect(said.why).toContain(short);
      expect(said.why).toContain("so something else live may start from Audiences");
      expect(said.why).toContain("Greenware didn't check whether a table takes its rows from Audiences too");
    }
    expect(start({ [SIGNALS]: undefined })).toMatchObject({ failed: true, why: "Clay didn't show every signal in this workspace, so something live may start from Audiences" });
    // A test is refused by either, and by what is known first.
    expect(start({ [LIVE]: undefined, [SIGNALS]: { data: [signal("td_1", "Role changes")] } }, false)!.why).toContain('"Role changes"');
  });

  test("two with one name are two, and a new one shows in what the review is compared by", () => {
    const one = start({ [SIGNALS]: { data: [signal("td_1", "Role changes")] } })!;
    const two = start({ [SIGNALS]: { data: [signal("td_1", "Role changes"), signal("td_2", "Role changes")] } })!;
    expect(two.why).toContain('the running signals "Role changes" (td_1) and "Role changes" (td_2) watch Audiences records');
    expect([one.ids, two.ids, start({ [SIGNALS]: { data: [signal("td_2", "Role changes")] } })!.ids]).toEqual([["td_1"], ["td_1", "td_2"], ["td_2"]]);
    expect(start({ [LIVE]: { scope: "live", data: [trigger("trg_1", "wf_a"), trigger("trg_2", "wf_a")] } })!.why).toContain("the live workflow wf_a starts from Audiences (2 audience_segment triggers)");
  });

  test("tables: every one that takes its rows from Audiences is named, past one whose source can't be read", () => {
    const from = (audience: boolean) => ({ data: [{ id: "f", type: "source", sources: [{ id: "s", sourceType: "x", ...(audience ? { audience: { id: "a" } } : {}) }] }] });
    const over = { [TABLES]: { data: [{ id: "t_1", name: "Leads" }, { id: "t_2", name: "Hidden" }, { id: "t_3", name: "Leads" }] }, "tables columns get t_1": from(true), "tables columns get t_2": null, "tables columns get t_3": from(true) };
    expect(start(over)!.why).toBe(`the tables "Leads" (t_1) and "Leads" (t_3) take their rows from an audience, and Clay didn't show every table's source in this workspace, so something else live may start from Audiences`);
    expect(start(over, false)!.why).toBe(`the table "Leads" takes its rows from an audience`);
    expect(start({ ...over, "tables columns get t_1": from(false), "tables columns get t_2": from(false), "tables columns get t_3": from(false) })).toBeNull();
  });
});
