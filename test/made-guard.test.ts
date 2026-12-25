/**
 * No invented fact on a real record (ORCHID-739): Greenware reads the draft itself before it makes a signal event and
 * again before Clay runs one, and a write it can't rule out keeps real people out of the test.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin, outsideCallsPath } from "../src/clay/twin.ts";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { addMadeEvents } from "../src/core/made-events.ts";
import { type DraftFacts, draftWrites } from "../src/core/draft-reach.ts";
import { eventRule, loadMadeEvents, madeEventRefusal, ungatedWrites } from "../src/core/made-guard.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { manageTestData, signalEventRows } from "../src/core/test-data.ts";
import { declareReadOnly, whatClayShows } from "../src/core/read-only-functions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

const lit = (value: unknown) => ({ type: "static", value });
const ref = (expression: string) => ({ type: "reference", expression });
const action = (actionKey: string, inputMappingConfig: object = {}) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey, inputMappingConfig }] });
const UPSERT = action("upsert-audiences-record");
const READ = action("lookup-audiences-record");
const TASK = action("salesforce-create-task");
type Body = Record<string, unknown> & { from?: string | object };

/** A draft as `graph get --mode full` returns it: the trigger `trg_1` (node `tn`), then each step wired from `from`. */
const draft = (steps: Record<string, Body>, id = "wf_1", triggers: object[] = [{ id: "trg_1", nodeId: "tn", triggerType: "audience_signal" }]) => {
  const nodes = Object.entries(steps).map(([name, { from = "tn", ...body }]) => ({ id: name, name, ...body, incomingEdges: from === "" ? [] : [typeof from === "string" ? { sourceNode: from } : from] }));
  return { summary: { workflowId: id, triggers, edges: [] as object[] }, nodes };
};
/** Answers reads of published functions; anything else can't be read. */
const functions = (byId: Record<string, { graph: unknown; published?: string }>) => (args: string[]): unknown => {
  const fn = byId[args.includes("get") && args[1] === "graph" ? args[3]! : args[1] === "snapshots" ? args[3]! : args[2]!];
  if (!fn) return undefined;
  const nodes = (fn.graph as { nodes: Record<string, any>[] }).nodes;
  const edges = nodes.flatMap((n) => ((n.incomingEdges ?? []) as Record<string, any>[]).map((e) => ({ sourceNodeId: e.sourceNode ?? e.sourceNodeId, targetNodeId: n.id, metadata: e.ruleId ? { conditionalSourceHandle: e.ruleId } : null })));
  const version = fn.published ?? "s2";
  // A caller runs the published version: a graph of any other one is never an answer about it.
  return args[1] === "snapshots" ? (args[4] === "s2" ? { id: "s2", workflow: { id: args[3] }, nodes, edges } : undefined) : args[1] === "graph" ? fn.graph : { publishedSnapshotId: version };
};
const none = () => undefined;
/** Clay's answers in a workspace where nothing live starts from Audiences, so a write there sets nothing off. */
const quiet = (args: string[]) => (args.includes("list") ? { scope: "live", data: [] } : undefined);
/** The same as cases of `fakeClayBin`, with the draft's own trigger. */
const QUIET_BIN = [
  `"workflows triggers") if [ "$3" = "list" ]; then echo '{"scope":"live","data":[]}'; else echo '{"id":"trg_1","triggerType":"audience_signal","workflowNodeId":"tn"}'; fi;;`,
  `"signals list"|"sequences list"|"ad-syncs list"|"tables list") echo '{"data":[]}';;`,
];
const factsOf = (switches: DraftFacts["switches"] = [], read: (a: string[]) => unknown = none, readOnly: string[] = []): DraftFacts => ({ switches, read, readOnly: readOnly.map((id) => ({ id, by: "pat", at: "2026-01-01T00:00:00Z", play: "p", seen: whatClayShows(id, read).seen })), client: "acme", play: "p" });
const rule = (graph: unknown, switches: DraftFacts["switches"] = [], read: (a: string[]) => unknown = none) => eventRule(graph, ["trg_1", "tn"], factsOf(switches, read));

/** A write behind a rules route on `run_mode` = live, whose value comes from `mode`. */
const gated = (mode: object, over: { from?: object; condition?: object } = {}) => draft({
  settings: { nodeType: "merge", mergeInputMappingConfig: { run_mode: mode } },
  gate: { from: "settings", nodeType: "conditional", conditionalMode: "rules", inputSchema: { properties: { run_mode: { sourceNodeId: "settings", sourcePath: "$.run_mode" } } },
    rulesConditionalConfig: { rules: [{ id: "live", condition: over.condition ?? { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" }] } }] } },
  save: { from: over.from ?? { sourceNode: "gate", ruleId: "live" }, ...UPSERT },
});

describe("what a signal event may be made from", () => {
  test("only steps proven to read allow a real record", () => {
    expect(rule(draft({ look: READ, code: { from: "look", nodeType: "code", code: "x" }, end: { from: "code", nodeType: "conditional", conditionalMode: "rules" } }))).toEqual({ use: "records" });
  });

  test("a direct write to Audiences: no event at all, with the step named", () => {
    expect(rule(draft({ look: READ, "Write status": { from: "look", ...UPSERT } }))).toEqual({ use: "none", why: 'The step "Write status" writes to Audiences, and the tested draft doesn\'t hold it off, so a test would save a made-up person or company' });
  });

  test("an update can't add the made-up record, so the sample may run and no real record may", () => {
    const set = draft({ set: action("update-audiences-record") });
    expect(rule(set, [], quiet)).toMatchObject({ use: "sample", why: expect.stringContaining('"set" writes to Audiences') });
    // Something live could take the update on to a real person, so it leaves Clay like any other write (ORCHID-752).
    const live = { id: "trg_9", triggerType: "audience_segment", status: "live", reactionSettings: { workflowId: "wf_other" } };
    expect(rule(set, [], (args) => (args.includes("triggers") ? { scope: "live", data: [live] } : quiet(args)))).toMatchObject({ use: "none", why: expect.stringContaining("the live workflow wf_other starts from Audiences") });
    expect(rule(set)).toMatchObject({ use: "none", why: expect.stringContaining("Clay didn't show every published trigger") });
  });

  test("a write inside a Repeat, on a branch, and after either", () => {
    expect(rule(draft({ each: { ...UPSERT, listMode: true, listEntriesRef: { sourceNodeId: "tn", path: "$.x" } } })).use).toBe("none");
    expect(rule(draft({ loop: { nodeType: "repeat", body: { steps: [UPSERT] } } })).use).toBe("none");
    const branch = { cond: { nodeType: "conditional", conditionalMode: "rules", rulesConditionalConfig: { rules: [{ id: "a", condition: { type: "BinOp", dataPath: ["tier"], operator: "Equal", value: "1" } }] } } };
    expect(rule(draft({ ...branch, save: { from: { sourceNode: "cond", ruleId: "a" }, ...UPSERT } })).use).toBe("none");
    expect(rule(draft({ ...branch, save: { from: { sourceNode: "cond", isDefaultRoute: true }, ...UPSERT } })).use).toBe("none");
  });

  test("a function is read to its end; one that can't be read, or whose draft isn't what runs, may write", () => {
    const call = (id: string) => draft({ call: { nodeType: "subworkflow_call", subworkflowId: id } });
    const reads = { graph: draft({ look: READ }, "wf_fn") };
    expect(rule(call("wf_fn"), [], functions({ wf_fn: reads }))).toEqual({ use: "records" });
    expect(rule(call("wf_fn"), [], functions({ wf_fn: { graph: draft({ Save: UPSERT }, "wf_fn") } }))).toMatchObject({ use: "none", why: expect.stringContaining('"call" calls a function that runs "Save", which writes to Audiences') });
    const nested = { wf_a: { graph: draft({ inner: { nodeType: "subworkflow_call", subworkflowId: "wf_b" } }, "wf_a") }, wf_b: { graph: draft({ Save: UPSERT }, "wf_b") } };
    expect(rule(call("wf_a"), [], functions(nested)).use).toBe("none");
    expect(rule(call("wf_fn"), [], functions({ wf_fn: { ...reads, published: "s1" } })).use).toBe("none");
    expect(rule(call("wf_fn")).use).toBe("none");
    expect(rule(call("wf_a"), [], functions({ wf_a: { graph: draft({ again: { nodeType: "subworkflow_call", subworkflowId: "wf_a" } }, "wf_a") } })).use).toBe("none");
  });

  test("a table function counts as a write until a person says it only reads", () => {
    const table = draft({ table: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_1", inputMappingConfig: {} }] } });
    expect(rule(table)).toEqual({ use: "none", why: 'The step "table" calls the table function t_1, whose columns Greenware couldn\'t read in Clay, so it counts as a write. If it only reads, say so with gw client read-only acme t_1 --play p' });
    expect(eventRule(table, ["trg_1", "tn"], factsOf([], none, ["t_1"]))).toEqual({ use: "records" });
    expect(eventRule(table, ["trg_1", "tn"], factsOf([], none, ["t_12"])).use).toBe("none");
  });

  test("a function sees the values its caller fixes, so a gate inside it holds", () => {
    const inside = draft({
      gate: { from: "ft", nodeType: "conditional", conditionalMode: "rules", inputSchema: { properties: { run_mode: { sourceNodeId: "ft", sourcePath: "$.run_mode" } } }, rulesConditionalConfig: { rules: [{ id: "live", condition: { type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" } }] } },
      task: { from: { sourceNode: "gate", ruleId: "live" }, ...TASK },
    }, "wf_fn", [{ id: "ftrg", nodeId: "ft" }]);
    const call = (run_mode?: object) => draft({ call: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMappingConfig: run_mode ? { run_mode } : {} } });
    expect(rule(call(lit("test")), [], functions({ wf_fn: { graph: inside } }))).toEqual({ use: "records" });
    for (const v of [lit("live"), ref("{{run_mode}}"), undefined]) expect(rule(call(v), [], functions({ wf_fn: { graph: inside } }))).toMatchObject({ use: "none", why: expect.stringContaining('runs "task", which writes or sends outside Clay') });
  });

  // What Greenware can't tell counts as leaving Clay, for a made-up sample as for a real record.
  test("a step Greenware can't judge gets no made event: a Use AI step with an MCP connection, an action its catalog doesn't have", () => {
    const useAi = action("use-ai", { useCase: lit("decision"), mcpServers: lit(["slack-mcp"]) });
    for (const body of [useAi, { nodeType: "teleport" }, {}, action("some-new-lookup"), action("http-api", { method: lit("GET") })]) {
      expect(rule(draft({ odd: body as Body })).use).toBe("none");
      for (const signal of [true, false]) expect(ungatedWrites(draft({ odd: body as Body }), factsOf(), signal)).toEqual([expect.stringContaining("nothing holds it off in a test")]);
    }
  });

  // Review scene 1: 9 samples were made and run through an ungated Salesforce step.
  test("a step known to send or write outside Clay gets no made event, sample or not", () => {
    expect(rule(draft({ look: READ, "Create AE task": { from: "look", ...TASK } }))).toEqual({ use: "none", why: 'The step "Create AE task" writes or sends outside Clay (salesforce-create-task), and the tested draft doesn\'t hold it off, so a test would really do it' });
    const sends: Body[] = [{ nodeType: "tool", message: { to: "x" } }, { nodeType: "tool", repTask: { title: "x" } }, action("http-api"), action("http-api", { method: lit("POST") }), action("http-api", { method: ref("{{method}}") }), action("slack-send-message"), { nodeType: "agent", tools: TASK.tools as unknown[] }, { nodeType: "waterfall", providers: [{ actionKey: "hubspot-create-contact", actionPackageId: "x" }] }];
    for (const body of sends) expect(rule(draft({ out: body })).use).toBe("none");
    // Clay's own label says it, though no word of the name does.
    expect(rule(draft({ out: { nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "6626f86e-dd0d-4d45-8992-0ce58bb5745f", actionKey: "ads-smart-match", inputMappingConfig: {} }] } })).use).toBe("none");
  });

  test("every step in the way is named, so one rebuild can fix them all", () => {
    expect(rule(draft({ "Create AE task": TASK, "Tell the AE": { nodeType: "tool", message: { to: "x" } }, Save: UPSERT })).why).toContain('The same goes for "Tell the AE", "Save"');
  });

  test("a declared write switch: off allows a real record; on, missing or read from the row doesn't", () => {
    const switches = [{ function: "t_crm", writesWhen: { Production: true }, label: "x" }];
    const call = (value?: object) => draft({ crm: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_crm", inputMappingConfig: value ? { Production: value } : {} }] } });
    expect(rule(call(lit(false)), switches)).toEqual({ use: "records" });
    for (const v of [lit(true), lit("false"), ref("{{production}}"), undefined]) expect(rule(call(v), switches).use).toBe("none");
    expect(rule(call(lit(false))).use).toBe("none"); // nobody declared it
  });

  test("a rules route on run_mode = live holds a write off only while the draft fixes another value", () => {
    expect(rule(gated({ type: "coalesce", candidates: [lit("test")] }))).toEqual({ use: "records" });
    expect(rule(gated(lit("test")))).toEqual({ use: "records" });
    for (const mode of [lit("live"), lit(" LIVE "), lit(""), ref("{{run_mode}}"), { type: "coalesce", candidates: [ref("{{run_mode}}"), lit("test")] }, { type: "coalesce", candidates: [lit(null), ref("{{run_mode}}")] }]) expect(rule(gated(mode)).use).toBe("none");
    const live = { type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" };
    const other = { type: "BinOp", dataPath: ["tier"], operator: "Equal", value: "1" };
    expect(rule(gated(lit("test"), { condition: { type: "GroupOp", combinationMode: "And", items: [other, live] } })).use).toBe("records");
    expect(rule(gated(lit("test"), { condition: { type: "GroupOp", combinationMode: "Or", items: [other, live] } })).use).toBe("none");
    expect(rule(gated(lit("test"), { condition: { ...live, operator: "NotEqual" } })).use).toBe("none");
    // The default route runs whatever the mode says.
    expect(rule(gated(lit("test"), { from: { sourceNode: "gate", ruleId: "live", isDefaultRoute: true } })).use).toBe("none");
    expect(rule(gated(lit("test"), { from: { sourceNode: "gate", isDefaultRoute: true } })).use).toBe("none");
  });

  test("a kill switch fixed at off holds a write off as run_mode does, whatever it is called", () => {
    const on = { type: "BinOp", dataPath: ["kill_switch"], operator: "Equal", value: "on" };
    const g = (value: object, condition: object = on, from?: object) => {
      const d = gated(lit("live"), { condition, ...(from ? { from } : {}) });
      Object.assign(d.nodes[1]!, { inputMappingConfig: { kill_switch: value } });
      Object.assign(d.nodes[2]!, TASK);
      return d;
    };
    expect(rule(g(lit("off")))).toEqual({ use: "records" });
    for (const v of [lit("on"), lit("ON "), lit(""), ref("{{kill_switch}}")]) expect(rule(g(v)).use).toBe("none");
    // Written the other way round: `off` holds, anything else sends.
    const other = { sourceNode: "gate", isDefaultRoute: true };
    expect(rule(g(lit("off"), { ...on, value: "off" }, other))).toEqual({ use: "records" });
    for (const v of [lit("on"), lit("OFF"), ref("{{kill_switch}}")]) expect(rule(g(v, { ...on, value: "off" }, other)).use).toBe("none");
    expect(rule(g(lit("off"), { ...on, operator: "Contains" })).use).toBe("none"); // a comparison Greenware can't settle
    expect(rule(g(lit(0), { ...on, value: "1" })).use).toBe("records");
    expect(rule(g(lit(1), { ...on, value: "1.0" })).use).toBe("none");
  });

  test("a rules route on a declared switch reads the switch's value in the draft, not its name", () => {
    const switches = [{ function: "t_crm", writesWhen: { sends_enabled: true }, label: "x" }];
    const g = (value: object) => {
      const d = gated(lit("live"), { condition: { type: "BinOp", dataPath: ["sends_enabled"], operator: "True" } });
      Object.assign(d.nodes[1]!, { inputMappingConfig: { sends_enabled: value } });
      return d;
    };
    expect(rule(g(lit(false)), switches).use).toBe("records");
    for (const v of [lit(true), lit("false"), ref("{{sends_enabled}}")]) expect(rule(g(v), switches).use).toBe("none");
  });

  test("a second way in to a held-off write opens it", () => {
    const g = gated(lit("test"));
    g.nodes.find((n) => n.id === "save")!.incomingEdges.push({ sourceNode: "settings" });
    expect(rule(g).use).toBe("none");
  });

  test("wiring that can't be followed hides nothing: loose steps count, another trigger's steps don't", () => {
    expect(rule(draft({ look: READ, loose: { from: "", ...UPSERT } })).use).toBe("none");
    const two = [{ id: "trg_1", nodeId: "tn", triggerType: "audience_signal" }, { id: "trg_2", nodeId: "tn2", triggerType: "webhook" }];
    expect(rule(draft({ look: READ, save: { from: "tn2", ...UPSERT } }, "wf_1", two)).use).toBe("records");
    // An entry nobody can name may be this trigger under another id.
    expect(rule(draft({ look: READ, save: { from: "tn9", ...UPSERT } })).use).toBe("none");
    const lost = draft({ look: READ });
    lost.summary.edges.push({ sourceNodeId: "look" });
    expect(rule(lost).use).toBe("none");
    for (const g of [undefined, {}, { nodes: [] }, { summary: { edges: [] }, nodes: [null] }, { summary: {}, nodes: [] }]) {
      expect(rule(g).use).toBe("none");
      expect(draftWrites(g, null, factsOf())).not.toEqual([]);
    }
  });
});

describe("what Build must hold off", () => {
  const errors = (graph: unknown, signal: boolean, facts = factsOf()) => ungatedWrites(graph, facts, signal);
  /** A task behind `run_mode` = live, whose value the row brings. */
  const byRow = (over: object = {}) => draft({
    gate: { nodeType: "conditional", conditionalMode: "rules", inputSchema: { properties: { run_mode: { sourceNodeId: "tn", sourcePath: "$.run_mode" } } }, rulesConditionalConfig: { rules: [{ id: "live", condition: { type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" } }] } },
    "Create AE task": { from: { sourceNode: "gate", ruleId: "live" }, ...TASK, ...over },
  });

  test("an ungated outside write is named with the exact gate to add, on any play and any trigger", () => {
    const two = [{ id: "trg_1", nodeId: "tn", triggerType: "webhook" }, { id: "trg_2", nodeId: "tn2", triggerType: "audience_scheduled" }];
    for (const signal of [true, false]) {
      expect(errors(draft({ look: READ, "Create AE task": { from: "tn2", ...TASK } }, "wf_1", two), signal)).toEqual(['The draft\'s step "Create AE task" writes or sends outside Clay (salesforce-create-task), and nothing holds it off in a test. Reach it only through a rules conditional: one rule, run_mode Equal "live", with "Create AE task" wired to that rule\'s route and not to the default one. Set run_mode to the fixed value "test" in a merge step before it, and let golive.md change that to live. A run_mode read from a row or a workflow input holds nothing off']);
    }
  });

  test("a gate read from the row or a workflow input holds nothing off, on any play", () => {
    for (const signal of [true, false]) expect(errors(byRow(), signal)).toHaveLength(1);
    expect(errors(gated(lit("test")), true)).toEqual([]);
  });

  // fixtures/plays/inbound-routing: "off" stands in the rule itself, its code step always says "live", and golive.md
  // changes the rule.
  test("a rule whose own value is off holds a write off, on any play, while nothing in the draft can match it", () => {
    const d = (code: string, value = "off") => draft({
      payload: { nodeType: "code", code },
      "Create Task now?": { from: "payload", nodeType: "conditional", conditionalMode: "rules", inputSchema: { properties: { task_release: { sourceNodeId: "payload", sourcePath: "$.task_release" } } },
        rulesConditionalConfig: { rules: [{ id: "go", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["task_release"], operator: "Equal", value }] } }] } },
      "Create AE task": { from: { sourceNode: "Create Task now?", ruleId: "go" }, ...TASK },
    });
    const always = 'def main(context):\n    return {"Subject": context.get_input("subject"), "task_release": "live"}';
    for (const signal of [true, false]) {
      expect(errors(d(always), signal)).toEqual([]);
      expect(errors(d(always, "live"), signal)).toHaveLength(1);
      expect(errors(d('def main(context):\n    return {"task_release": context.get_input("task_release")}'), signal)).toHaveLength(1);
    }
  });

  // fixtures/plays/champion-change: settings in a merge step, a kill switch at "off", status writes behind run_mode.
  test("the champion play as planned: every write is held off, so its events may stand on real records once its table and its agent are known to read", () => {
    const pinned = (key: string, path = `$.${key}`, from = "Play settings") => ({ properties: { [key]: { sourceNodeId: from, sourcePath: path } } });
    const when = (id: string, key: string, value: string) => ({ rules: [{ id, condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: [key], operator: "Equal", value }] } }] });
    const champion = (over: { kill?: string; agent?: boolean } = {}) => draft({
      "Play settings": { nodeType: "merge", mergeInputMappingConfig: { run_mode: { type: "coalesce", candidates: [lit("test")] }, kill_switch: { type: "coalesce", candidates: [lit(over.kill ?? "off")] } } },
      "Look up new company": { from: "Play settings", ...READ },
      suppression_check: { from: "Look up new company", nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "t_suppress" }] },
      "Label field service": { from: "suppression_check", ...(over.agent === false ? { nodeType: "code" } : { nodeType: "agent", agentClaygentId: "c_label" }) },
      "Kill switch": { from: "Label field service", nodeType: "conditional", conditionalMode: "rules", inputSchema: pinned("kill_switch"), rulesConditionalConfig: when("on", "kill_switch", "on") },
      "Create AE task": { from: { sourceNode: "Kill switch", ruleId: "on" }, ...TASK },
      "Hold handoff": { from: { sourceNode: "Kill switch", isDefaultRoute: true }, nodeType: "code" },
      "Emit result": { from: "Hold handoff", nodeType: "code" },
      "Mode gate": { from: "Emit result", nodeType: "conditional", conditionalMode: "rules", inputSchema: pinned("run_mode"), rulesConditionalConfig: when("live", "run_mode", "live") },
      "Write status": { from: { sourceNode: "Mode gate", ruleId: "live" }, ...UPSERT },
    });
    const declared = factsOf([], none, ["t_suppress"]);
    expect(errors(champion(), true)).toEqual([]);
    expect(rule(champion()).why).toContain("gw client read-only acme t_suppress");
    expect(eventRule(champion(), ["trg_1", "tn"], declared)).toMatchObject({ use: "none", why: expect.stringContaining("gw client read-only acme c_label") });
    // With Clay showing the table's columns and the agent's tools, nobody has to declare anything.
    const reads = (args: string[]) => (args[0] === "tables" ? { data: [{ type: "basic", id: "f_1", name: "Domain", settings: {} }] } : args[0] === "claygents" ? { id: "c_label", version: { id: "v_1", number: 1 }, tools: [], internetSearchEnabled: true } : undefined);
    expect(eventRule(champion(), ["trg_1", "tn"], factsOf([], reads))).toEqual({ use: "records" });
    expect(eventRule(champion({ agent: false }), ["trg_1", "tn"], declared)).toEqual({ use: "records" });
    expect(errors(champion({ kill: "on" }), true)).toEqual([expect.stringContaining('"Create AE task" writes or sends outside Clay')]);
  });

  test("Audiences writes count on a signal play only, and what Clay doesn't show is never Build's mistake", () => {
    const d = draft({ Save: UPSERT, set: action("update-audiences-record") });
    expect(errors(d, true)).toHaveLength(2);
    expect(errors(d, false)).toEqual([]);
    const unread = draft({ agent: { nodeType: "agent" }, fn: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "t_1" }] } });
    for (const signal of [true, false]) expect(errors(unread, signal)).toEqual([]);
    // A step the test guard would refuse and Build can hold off is (ORCHID-752).
    for (const signal of [true, false]) expect(errors(draft({ get: action("http-api", { method: lit("GET") }) }), signal)).toEqual([expect.stringContaining('"get" calls a web address')]);
  });
});

const twin = (args: string[]) => {
  const r = new ClayTwin(t.f.root, { workspaceName: "Acme (twin)", configHome: join(t.f.root, "clients/acme/.clay") }).exec(args, t.f.root, "signal")!;
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};
const verifyCall = (play: PlayRef, args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "verify", mode: "twin" });
/** What Clay shows a person, as `gw client read-only` reads it. */
const asPerson = (args: string[]): unknown => {
  const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" });
  return r.exitCode === 0 ? r.json : undefined;
};
const refused = (r: { stderr: string }) => (JSON.parse(r.stderr) as { error: { code: string; message: string } }).error;
const WRITE = (from: string) => JSON.stringify({ nodeType: "tool", name: "Save the new employer", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record", inputMappingConfig: {
  entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": ref("{{domain}}"), "recordFields|selectedRecordFields": lit(["domain"]), "recordFields|domain": ref("{{domain}}"),
} }], incomingEdges: [{ sourceNode: from }] });

const TABLE = (from: string) => JSON.stringify({ nodeType: "tool", name: "Partner check", tools: [{ toolType: "clay_function", tableId: "function:t_suppress", inputMappingConfig: { domain: ref("{{domain}}") } }], incomingEdges: [{ sourceNode: from }] });
const CRM = (from: string) => JSON.stringify({ nodeType: "tool", name: "Create AE task", repTask: { title: "Call the champion" }, incomingEdges: [{ sourceNode: from }] });

/** The signal play, built; `extra` is a step Build adds to it. A Build the engine refuses runs again, without `extra` when `fixes`. */
async function built(id: string, extra?: { name: string; body: (from: string) => string; fixes?: boolean; unread?: true }) {
  t = tempFactory();
  // Clay never shows this table's columns, as with a table the login can't open.
  if (extra?.unread) injectFault(t.f.root, { command: "tables columns get", kind: "error", exitCode: 4, code: "forbidden", message: "no access", times: 1000 });
  const scripted = new ScriptedRunner("signal");
  const prompts: Record<string, string> = {};
  let builds = 0;
  const runner: Runner = { name: "scripted", runStage: async (ctx: StageContext) => {
    prompts[ctx.stage] = [ctx.prompt, ...(ctx.previousErrors ?? [])].join("\n");
    if (ctx.stage === "verify" && ctx.prompt.includes("## No signal events to test on")) {
      const contract = JSON.parse(readFileSync(join(ctx.dir, "contract.json"), "utf8")) as { assertions: { id: string }[] };
      writeFileSync(join(ctx.dir, "verification.json"), JSON.stringify({ snapshotId: snapshotOf(t.f, loadPlay(t.f, ctx.play))!.snapshotId, runs: [], realRecordsTested: 0, verdicts: contract.assertions.map((a) => ({ id: a.id, status: "unverified", evidence: "no made-up event was run" })) }));
      writeFileSync(join(ctx.dir, "verification.md"), "# V\n\n## Summary\nx\n\n## Assertions\nx\n\n## Real records tested\n0\n\n## Cost observed\n0\n\n## Fix list\nNone.\n");
      return { ok: true };
    }
    const r = await scripted.runStage(ctx);
    builds += ctx.stage === "build" ? 1 : 0;
    if (ctx.stage === "build" && extra && !(extra.fixes && builds > 1)) {
      const file = join(ctx.dir, "build.json");
      const b = JSON.parse(readFileSync(file, "utf8"));
      const node = twin(["workflows", "nodes", "create", b.workflowId, "--input", extra.body(b.nodes[0].id)]).nodeId;
      b.nodes.push({ id: node, name: extra.name, nodeType: "tool" });
      b.planDeltas.push({ kind: "node-added", node: extra.name, reason: "the test adds it" });
      writeFileSync(file, JSON.stringify(b));
    }
    return r;
  } };
  const play = createPlay(t.f, "acme", "lookalikes", { id });
  await advance(t.f, play, { runner });
  acceptAllDefaults(t.f, play);
  await advance(t.f, play, { runner });
  decideGate(t.f, play, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history" });
  let s = await advance(t.f, play, { runner, maxSteps: 1 });
  if (extra?.fixes) {
    expect(s).toMatchObject({ stage: "build", status: "ready" });
    s = await advance(t.f, play, { runner, maxSteps: 1 });
  }
  expect(s).toMatchObject({ stage: "verify" });
  return { play, runner, prompts, wf: snapshotOf(t.f, s)!.workflowId, first: () => twin(["workflows", "graph", "get", snapshotOf(t.f, s)!.workflowId]).summary.nodes[0].id as string };
}

describe("on simulated Clay", () => {
  test("an ungated outside write is Build's to fix: it gets its normal retry with the error, and nobody is asked", async () => {
    const { play, runner, prompts } = await built("fixed", { name: "Create AE task", body: CRM, fixes: true });
    expect(prompts.build).toContain('The draft\'s step "Create AE task" creates a rep task, and nothing holds it off in a test. Reach it only through a rules conditional');
    const b = await advance(t.f, play, { runner });
    expect(b).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(loadMadeEvents(t.f, b)!.source).toBe("records");
  });

  test("a function nobody can read: no event is sent, the play goes on, and one command from a person gets it tested", async () => {
    const { play, runner, prompts, wf } = await built("open", { name: "Partner check", body: TABLE, unread: true });
    const b = await advance(t.f, play, { runner });
    expect(b).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(twin(["workflows", "test-data", "list", wf]).data).toEqual([]);
    const why = 'The step "Partner check" calls the table function t_suppress, whose columns Greenware couldn\'t read in Clay, so it counts as a write. If it only reads, say so with gw client read-only acme t_suppress --play open';
    expect(prompts.verify).toContain(why);
    const note = `Greenware sent no made-up signal event: ${why}. What only such an event can show is not proven.`;
    const report = readFileSync(join(playDir(t.f, play), "verification.md"), "utf8");
    expect(report).toContain(note);
    expect(report).toContain("No test row was run.");
    const lines = gateReviewLines(t.f, b, "B").map((l) => l.text).join("\n");
    expect(lines).toContain(note);
    expect(lines).toContain('only if it changes nothing: gw client read-only acme t_suppress --play open && gw reject acme/open --gate B --to verify --comment "test it now"');

    declareReadOnly(t.f, "acme", "t_suppress", { note: "a lookup in our partner list", play: "open", read: asPerson });
    decideGate(t.f, play, { gate: "B", decision: "rejected", to: "verify", comment: "test it now" });
    const again = await advance(t.f, play, { runner });
    expect(again).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(loadMadeEvents(t.f, again)!.source).toBe("records");
  });

  test("a draft that gains a write after its events were made: Clay is never asked to run them, by an agent or a person", async () => {
    const { play, runner, wf } = await built("changed");
    expect(addMadeEvents(t.f, loadPlay(t.f, play))).toBeNull();
    const made = loadMadeEvents(t.f, play)!;
    expect(made.source).toBe("records");
    const row = made.events[0]!.rowId!;
    expect(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row]).exitCode).toBe(0);
    const run = twin(["workflows", "runs", "list", wf]).data[0].runId;
    verifyCall(play, ["workflows", "runs", "get", run, "--wait", "5"]);

    const node = twin(["workflows", "nodes", "create", wf, "--input", WRITE(twin(["workflows", "graph", "get", wf]).summary.nodes[0].id)]).nodeId;
    const denied = verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row]);
    expect(refused(denied)).toMatchObject({ code: "made_event_write", message: expect.stringContaining('"Save the new employer" writes to Audiences') });
    const person = manageTestData(t.f, play, { operation: "run", rows: row, confirmed: true });
    expect(refused(person).code).toBe("made_event_write");
    // Testing the write alone would skip every route in front of it.
    for (const how of [["--source-run", run], ["--inputs", '{"domain":"northwind.example"}']]) expect(refused(verifyCall(play, ["workflows", "nodes", "test", wf, node, ...how])).code).toBe("made_event_write");
    expect(twin(["workflows", "runs", "list", wf]).data).toHaveLength(1);

    // It stays known by its row id when the label is gone.
    const file = join(t.f.root, ".greenware", "twin", "state.json");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll(made.events[0]!.label, "renamed"));
    expect(refused(manageTestData(t.f, play, { operation: "run", rows: row, confirmed: true })).code).toBe("made_event_write");

    // A run Clay held while the draft was clean is read again when the person approves it.
    twin(["workflows", "nodes", "delete", wf, node]);
    injectFault(t.f.root, { command: "workflows test-data run", kind: "approval_required" });
    const held = verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row]);
    const id = /aar_\w+/.exec(held.stderr)![0];
    twin(["workflows", "nodes", "create", wf, "--input", WRITE(twin(["workflows", "graph", "get", wf]).summary.nodes[0].id)]);
    expect(refused(manageTestData(t.f, play, { operation: "run", approvalId: id, confirmed: true })).code).toBe("made_event_write");
    expect(twin(["workflows", "runs", "list", wf]).data).toHaveLength(1);

    // The next pass makes none, and still knows whose records the old rows stand on.
    expect(addMadeEvents(t.f, loadPlay(t.f, play))).toBeNull();
    expect(loadMadeEvents(t.f, play)).toMatchObject({ source: "none", events: [] });
    expect(loadMadeEvents(t.f, play)!.earlier.map((e) => e.rowId)).toContain(row);
    expect(refused(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row])).code).toBe("made_event_write");
    void runner;
  });

  test("a row an agent types onto the signal counts as an invented event, whatever its label says", async () => {
    const { play, wf, first } = await built("typed");
    twin(["workflows", "nodes", "create", wf, "--input", WRITE(first())]);
    const add = verifyCall(play, ["workflows", "test-data", "add", wf, "--rows", JSON.stringify([{ inputs: { fields: { recordId: 101 }, signal: { type: "News" } }, label: "Greenware made aaaaaa-1: sample" }])]);
    const id = (add.json as { data: { id: string }[] }).data[0]!.id;
    expect(refused(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", id])).code).toBe("made_event_write");
  });

  test("the draft is read again last: a write added while its rows were being read still stops the run", async () => {
    const { play, wf, first } = await built("late");
    const add = verifyCall(play, ["workflows", "test-data", "add", wf, "--rows", JSON.stringify([{ inputs: { fields: { recordId: 101 }, signal: { type: "News" } } }])]);
    const id = (add.json as { data: { id: string }[] }).data[0]!.id;
    const start = first();
    const asked: string[] = [];
    const refusal = madeEventRefusal(t.f, play, { command: "workflows test-data run", workflowId: wf, rows: [id], human: false }, (args) => {
      const answer = twin(args);
      if (args[1] === "test-data") twin(["workflows", "nodes", "create", wf, "--input", CRM(start)]);
      asked.push(`${args[1]} ${args[2]}`);
      return answer;
    });
    expect(refusal).toMatchObject({ code: "made_event_write", message: expect.stringContaining('The step "Create AE task" creates a rep task') });
    expect(asked.lastIndexOf("graph get")).toBeGreaterThan(asked.lastIndexOf("test-data list"));
  });

  // Review scene 2: allowed in Build and Verify until made-events.json existed.
  test("a writing step's own test is refused in Build and in Verify, before Greenware has made any event", async () => {
    const { play, wf, first } = await built("own");
    expect(loadMadeEvents(t.f, play)).toBeNull();
    const save = twin(["workflows", "nodes", "create", wf, "--input", WRITE(first())]).nodeId;
    const task = twin(["workflows", "nodes", "create", wf, "--input", CRM(first())]).nodeId;
    const table = twin(["workflows", "nodes", "create", wf, "--input", TABLE(first())]).nodeId;
    // Its columns can be read and only look something up, so nothing holds it back. Unread, it counts as a write.
    expect(verifyCall(play, ["workflows", "nodes", "test", wf, table, "--inputs", '{"domain":"northwind.example"}']).exitCode).toBe(0);
    injectFault(t.f.root, { command: "tables columns get", kind: "error", exitCode: 4, code: "forbidden", message: "no access", times: 1000 });
    // The CRM task and the unread table could write outside Clay, and that rule answers first. The save stays in
    // Audiences, so only the rule about invented events refuses it.
    for (const stage of ["build", "verify"] as const) {
      for (const node of [save, task, table]) {
        const r = clayx(["workflows", "nodes", "test", wf, node, "--inputs", '{"domain":"northwind.example","employer":"Invented Co"}'], { factory: t.f, client: loadClient(t.f, "acme"), play, stage, mode: "twin" });
        const e = refused(r);
        if (node === save) expect(e).toMatchObject({ code: "made_event_write", message: expect.stringContaining("The inputs were typed for this test") });
        else expect(e.code).toBe("test_writes_outside");
      }
      expect(clayx(["workflows", "nodes", "test", wf, first(), "--inputs", '{"domain":"northwind.example"}'], { factory: t.f, client: loadClient(t.f, "acme"), play, stage, mode: "twin" }).exitCode).toBe(0);
    }
    expect(loadMadeEvents(t.f, play)).toBeNull();
  });

  // Review scene 3: `--source-run` with a person's own event let any typed inputs through.
  test("typed inputs are invented whichever run they are sent with", async () => {
    const { play, wf, first } = await built("cited");
    expect(manageTestData(t.f, play, { operation: "add", rows: signalEventRows(JSON.stringify([{ fields: { recordId: 101, domain: "northwind.example" }, signal: { type: "News" } }])), confirmed: false, signalEvents: true }).exitCode).toBe(0);
    const row = twin(["workflows", "test-data", "list", wf]).data[0].id;
    expect(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row]).exitCode).toBe(0);
    const run = twin(["workflows", "runs", "list", wf]).data[0].runId;
    verifyCall(play, ["workflows", "runs", "get", run, "--wait", "5"]);
    const node = twin(["workflows", "nodes", "create", wf, "--input", WRITE(first())]).nodeId;
    expect(refused(verifyCall(play, ["workflows", "nodes", "test", wf, node, "--source-run", run, "--inputs", '{"employer":"Invented Co"}'])).code).toBe("made_event_write");
    // The run's own results are the person's event, which did happen.
    expect(verifyCall(play, ["workflows", "nodes", "test", wf, node, "--source-run", run]).stderr).not.toContain("made_event_write");
  });

  // The security review of #340: nothing here is invented, so only the test guard can refuse it (ORCHID-752).
  test("a person's own event doesn't clear a write that nothing holds off: its run is no source for the step's own test, nor for a path to it", async () => {
    const { play, wf, first } = await built("theirs");
    expect(manageTestData(t.f, play, { operation: "add", rows: signalEventRows(JSON.stringify([{ fields: { recordId: 101, domain: "northwind.example" }, signal: { type: "News" } }])), confirmed: false, signalEvents: true }).exitCode).toBe(0);
    const row = twin(["workflows", "test-data", "list", wf]).data[0].id;
    expect(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row]).exitCode).toBe(0);
    const run = twin(["workflows", "runs", "list", wf]).data[0].runId;
    verifyCall(play, ["workflows", "runs", "get", run, "--wait", "5"]);
    const before = first();
    const task = twin(["workflows", "nodes", "create", wf, "--input", CRM(before)]).nodeId;
    const calls = () => (existsSync(outsideCallsPath(t.f.root)) ? readFileSync(outsideCallsPath(t.f.root), "utf8").trim().split("\n").filter(Boolean) : []);
    for (const stage of ["build", "verify"] as const) {
      for (const how of [[task], [task, "--from-here"], [before, "--from-here"]]) {
        const [node, ...rest] = how as [string, ...string[]];
        const e = refused(clayx(["workflows", "nodes", "test", wf, node, "--source-run", run, ...rest], { factory: t.f, client: loadClient(t.f, "acme"), play, stage, mode: "twin" }));
        expect({ stage, how, code: e.code, message: e.message }).toMatchObject({ code: "test_writes_outside", message: expect.stringContaining('the step "Create AE task"') });
      }
    }
    expect(refused(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row])).code).toBe("test_writes_outside");
    expect(calls()).toEqual([]);
    expect(twin(["workflows", "runs", "list", wf]).data).toHaveLength(1);
    // The step before it still tests on that same run.
    expect(verifyCall(play, ["workflows", "nodes", "test", wf, before, "--source-run", run]).exitCode).toBe(0);
    // Without the guard the step would really write, and the simulator's record of it would show that.
    twin(["workflows", "nodes", "test", wf, task, "--source-run", run]);
    expect(calls()).toHaveLength(1);
  });

  // Review scene 4: only the signal trigger was checked.
  test("a row an agent types onto a second trigger is invented too; one a person added is theirs", async () => {
    const { play, wf } = await built("second");
    const hook = twin(["workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "webhook" })]);
    twin(["workflows", "nodes", "create", wf, "--input", WRITE(hook.workflowNodeId)]);
    const rows = JSON.stringify([{ inputs: { recordId: 101, employer: "Invented Co" }, label: "from the CRM" }]);
    const add = verifyCall(play, ["workflows", "test-data", "add", wf, "--trigger", hook.resourceId, "--rows", rows]);
    const id = (add.json as { data: { id: string }[] }).data[0]!.id;
    const denied = refused(verifyCall(play, ["workflows", "test-data", "run", wf, "--trigger", hook.resourceId, "--rows", id]));
    expect(denied).toMatchObject({ code: "made_event_write", message: expect.stringContaining("This test holds a row that an agent typed") });
    expect(twin(["workflows", "runs", "list", wf]).data).toEqual([]);

    const theirs = manageTestData(t.f, play, { operation: "add", rows, trigger: hook.resourceId, confirmed: false });
    const mine = (theirs.json as { data: { id: string }[] }).data[0]!.id;
    expect(verifyCall(play, ["workflows", "test-data", "run", wf, "--trigger", hook.resourceId, "--rows", mine]).stderr).not.toContain("made_event_write");
  });

  test("a graph that can't be read: nothing is added before Verify, and nothing runs after", async () => {
    const { play, runner, wf } = await built("blind");
    injectFault(t.f.root, { command: "workflows graph get", kind: "error", exitCode: 2, code: "bad", message: "no", times: 1 });
    const held = await advance(t.f, play, { runner });
    expect(held).toMatchObject({ stage: "verify", status: "blocked" });
    expect(twin(["workflows", "test-data", "list", wf]).data).toEqual([]);
    resetForRetry(t.f, play);
    expect(addMadeEvents(t.f, loadPlay(t.f, play))).toBeNull();
    const row = loadMadeEvents(t.f, play)!.events[0]!.rowId!;
    injectFault(t.f.root, { command: "workflows graph get", kind: "error", exitCode: 2, code: "bad", message: "no", times: 5 });
    expect(refused(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row])).code).toBe("test_unverifiable");
    clearFaults(t.f.root);
    injectFault(t.f.root, { command: "workflows test-data list", kind: "error", exitCode: 2, code: "bad", message: "no", times: 5 });
    expect(refused(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row])).message).toContain("the draft's test rows can't be read");
    clearFaults(t.f.root);
    expect(twin(["workflows", "runs", "list", wf]).data).toEqual([]);
  });

  test("real-record events are never kept once the draft may write, even with no room for new ones", async () => {
    const { play, wf } = await built("full");
    expect(addMadeEvents(t.f, loadPlay(t.f, play))).toBeNull();
    twin(["workflows", "test-data", "add", wf, "--rows", JSON.stringify(Array.from({ length: 41 }, (_, i) => ({ inputs: { i } })))]);
    twin(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ ...action("update-audiences-record"), name: "Set the title", incomingEdges: [{ sourceNode: twin(["workflows", "graph", "get", wf]).summary.nodes[0].id }] })]);
    expect(addMadeEvents(t.f, loadPlay(t.f, play))).toBeNull();
    expect(loadMadeEvents(t.f, play)).toMatchObject({ source: "none", why: "The draft's test data is full (50 rows)", events: [] });
  });

  test("a draft that changes between the check and the add: the real records are dropped before anything is sent", async () => {
    const { play, wf } = await built("race");
    const clean = draft({ look: READ }, wf);
    const seen = join(t.f.root, "seen");
    // From the second read on, the draft holds an update to the record.
    const changed = draft({ look: READ, set: action("update-audiences-record") }, wf);
    const before = process.env.GW_CLAY_BIN;
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
      `"workflows graph") if [ -e "${seen}" ]; then echo '${JSON.stringify(changed)}'; else touch "${seen}"; echo '${JSON.stringify(clean)}'; fi;;`,
      ...QUIET_BIN,
      `"workflows get") echo '{"id":"${wf}","publishedSnapshotId":null}';;`,
      `"audiences get") echo '{"id":"aud","entityType":"companies"}';;`,
      `"audiences records") if [ "$3" = "get" ]; then echo '{"data":[{"recordId":555,"fields":{"domain":"real-client.example","org_name":"Real Client"}}]}'; else echo '{"data":[555]}'; fi;;`,
      `"workflows test-data") if [ "$3" = "add" ]; then echo "$*" >> "${t.f.root}/added.txt"; fi; echo '{"data":[]}';;`,
    ].join("\n"));
    t.f.config.clay = "live";
    try {
      addMadeEvents(t.f, loadPlay(t.f, play));
      const added = readFileSync(join(t.f.root, "added.txt"), "utf8");
      expect(added).toContain("sample.example");
      expect(added).not.toMatch(/555|real-client/);
      expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).toContain("audiences records get"); // the first pass had read it
      expect(loadMadeEvents(t.f, play)).toMatchObject({ source: "sample", why: expect.stringContaining('"set" writes to Audiences') });
    } finally {
      if (before === undefined) delete process.env.GW_CLAY_BIN;
      else process.env.GW_CLAY_BIN = before;
    }
    expect(existsSync(seen)).toBe(true);
  });

  test("a held run that carries its own inputs names no row, so a person's approval of one counts as an invented event", async () => {
    const { play, wf } = await built("held");
    expect(addMadeEvents(t.f, loadPlay(t.f, play))).toBeNull();
    const before = process.env.GW_CLAY_BIN;
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
      `"workflows graph") echo '${JSON.stringify(draft({ set: UPSERT }, wf))}';;`,
      ...QUIET_BIN,
      `"workflows get") echo '{"id":"${wf}","publishedSnapshotId":null}';;`,
      `"workflows test-data"|"workflows runs") echo '{"data":[]}';;`,
      `"approvals get") echo '{"id":"aar_1","action":"workflows.runs.test","decision":null,"input":{"workflowId":"${wf}","input":{"inputs":[{"domain":"northwind.example"}]}}}';;`,
    ].join("\n"));
    t.f.config.clay = "live";
    try {
      expect(refused(manageTestData(t.f, play, { operation: "run", approvalId: "aar_1", confirmed: true })).code).toBe("made_event_write");
      expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain("approvals approve");
    } finally {
      if (before === undefined) delete process.env.GW_CLAY_BIN;
      else process.env.GW_CLAY_BIN = before;
    }
  });
});

// Review scene 4, on a play without a signal: its tests run on real records, and a row an agent types isn't one.
describe("a play that listens to no signal", () => {
  /** From now on Clay doesn't say what any table function does. */
  const hideColumns = () => injectFault(t.f.root, { command: "tables columns get", kind: "error", exitCode: 4, code: "forbidden", message: "no access", times: 1000 });
  async function lookalikes(id: string) {
    t?.cleanup();
    t = tempFactory();
    const runner = new ScriptedRunner("lookalikes");
    const play = createPlay(t.f, "acme", "lookalikes", { id });
    await advance(t.f, play, { runner });
    acceptAllDefaults(t.f, play);
    await advance(t.f, play, { runner });
    decideGate(t.f, play, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history" });
    const s = await advance(t.f, play, { runner, maxSteps: 1 });
    const wf = snapshotOf(t.f, s)!.workflowId;
    const type = (inputs: object) => (verifyCall(play, ["workflows", "test-data", "add", wf, "--rows", JSON.stringify([{ inputs }])]).json as { data: { id: string }[] }).data[0]!.id;
    return { play, runner, wf, type, first: () => twin(["workflows", "graph", "get", wf]).summary.nodes[0].id as string, run: (row: string) => verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row]) };
  }

  test("a gated draft tests as before: seeded rows, any typed row, and the report says what they were", async () => {
    // Its table function is declared by nobody, and its gate reads the run_mode a merge step fixes at test.
    const { play, runner } = await lookalikes("gated");
    expect(await advance(t.f, play, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(readFileSync(join(playDir(t.f, play), "verification.md"), "utf8")).toContain("3 test rows were run: 3 real records. Greenware counted this itself");
    const other = await lookalikes("typed-test");
    // Clay shows the table's columns: inputs, plain ones and a record lookup. That proves it only reads, so a typed row may run.
    expect(other.run(other.type({ domain: "bare.example" })).stderr).toBe("");
    // The same draft while Clay doesn't show them: what the function does, nobody can tell, until a person says so.
    hideColumns();
    expect(refused(other.run(other.type({ domain: "bare.example" }))).message).toContain("--play typed-test");
    declareReadOnly(t.f, "acme", "t_suppress", { play: "typed-test", read: asPerson });
    // What the row says about the mode changes nothing: the draft fixes it.
    for (const inputs of [{ domain: "bare.example" }, { domain: "typed.example", run_mode: "live" }]) expect(other.run(other.type(inputs)).stderr).toBe("");
  });

  test("a typed row in a draft with a write that nothing holds off: refused, whatever it says, while a seeded row isn't", async () => {
    const { wf, type, run, first } = await lookalikes("typed");
    const seeded = (twin(["workflows", "test-data", "seed", wf]).data as { id: string; origin: string }[]).find((r) => r.origin === "record")!.id;
    twin(["workflows", "nodes", "create", wf, "--input", WRITE(first())]);
    expect(refused(run(type({ domain: "typed.example", run_mode: "test" }))).message).toContain('"Save the new employer" writes to Audiences');
    expect(run(seeded).stderr).toBe("");
  });

  test("typed inputs never reach a step that writes or may, and test one that Clay or a person says only looks something up", async () => {
    const { play, wf, first } = await lookalikes("step");
    const node = twin(["workflows", "nodes", "create", wf, "--input", WRITE(first())]).nodeId;
    const table = twin(["workflows", "nodes", "create", wf, "--input", TABLE(first())]).nodeId;
    const step = (id: string) => verifyCall(play, ["workflows", "nodes", "test", wf, id, "--inputs", '{"domain":"typed.example"}']);
    expect(refused(step(node)).code).toBe("made_event_write");
    expect(step(table).stderr).toBe("");
    hideColumns();
    expect(refused(step(table))).toMatchObject({ code: "test_writes_outside", message: expect.stringContaining("--play step") });
    declareReadOnly(t.f, "acme", "t_suppress", { play: "step", read: asPerson });
    expect(step(table).exitCode).toBe(0);
  });
});
