/**
 * No invented fact on a real record (ORCHID-739): Greenware reads the draft itself before it makes a signal event and
 * again before Clay runs one, and a write it can't rule out keeps real people out of the test.
 */
import { afterEach, describe, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, extractTestRuns } from "../src/clay/clayx.ts";
import { ClayTwin, outsideCallsPath } from "../src/clay/twin.ts";
import { clearFaults, injectFault, loadTwinConfig, saveTwinConfig } from "../src/clay/twin-faults.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { reviewGate } from "../src/core/gates.ts";
import { type GoLiveEdit, parseGoLive } from "../src/core/golive.ts";
import { type DraftSteps, draftStepLines, staysOffLines, type GateStep, NO_STEPS } from "../src/core/gate-steps.ts";
import { addMadeEvents, testableCommand } from "../src/core/made-events.ts";
import { type DraftFacts, draftWrites } from "../src/core/draft-reach.ts";
import { eventRule, liveSteps, loadMadeEvents, madeEventRefusal, neverLiveErrors, newPlanCommand, onlyLive, stricter, ungatedWrites, withGoLive } from "../src/core/made-guard.ts";
import { createPlay, loadPlay, type PlayRef, playDir, refString } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import * as testGuard from "../src/core/test-guard.ts";
import { manageTestData, signalEventRows } from "../src/core/test-data.ts";
import { ledgerPath, readLedger } from "../src/core/ledger.ts";
import { readToDeclare } from "../src/core/declarations.ts";
import { declareReadOnly, loadReadOnly, whatClayShows } from "../src/core/read-only-functions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => {
  delete process.env.BUN_OPTIONS;
  mock.restore();
  t?.cleanup();
});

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
/** Clay names a table function and shows none of its columns. */
const hidden = (args: string[]) => (args[0] === "functions" ? { id: args[2] } : null);
const factsOf = (switches: DraftFacts["switches"] = [], read: (a: string[]) => unknown = none, readOnly: string[] = []): DraftFacts => ({ switches, read, readOnly: readOnly.map((id) => ({ id, by: "pat", at: "2026-01-01T00:00:00Z", play: "p", seen: whatClayShows(id, read).seen, showed: "none of its columns" })), client: "acme", play: "p" });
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

  test("only Clay's own Audiences stay in Clay, by package: an ad platform's audience, or an action with no package, gets no event", () => {
    const act = (actionKey: string, actionPackageId?: string) => draft({ add: { nodeType: "tool", tools: [{ toolType: "clay_action", ...(actionPackageId === undefined ? {} : { actionPackageId }), actionKey }] } });
    const CLAY = "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1";
    for (const g of [act("add-to-custom-audience", "pkg_ads"), act("update-custom-audience", "pkg_ads"), act("update-audiences-record", "pkg_ads"), act("update-audiences-record"), act("update-audiences-record", "")]) {
      expect(rule(g)).toMatchObject({ use: "none", why: expect.stringContaining("writes or sends outside Clay") });
      expect(ungatedWrites(g, factsOf(), false)).toHaveLength(1);
    }
    expect(rule(act("update-audiences-record", CLAY), [], quiet)).toMatchObject({ use: "sample", why: expect.stringContaining('"add" writes to Audiences') });
    expect(rule(act("upsert-audiences-record", CLAY))).toMatchObject({ use: "none", why: expect.stringContaining('"add" writes to Audiences') });
    expect(ungatedWrites(act("update-audiences-record", CLAY), factsOf(), false)).toEqual([]);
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
    expect(rule(table, [], hidden)).toEqual({ use: "none", say: "gw client read-only acme t_1 --play p", why: 'The step "table" calls the table function t_1, whose columns Greenware couldn\'t read in Clay, so it counts as a write. If it only reads, say so with gw client read-only acme t_1 --play p' });
    expect(eventRule(table, ["trg_1", "tn"], factsOf([], hidden, ["t_1"]))).toEqual({ use: "records" });
    expect(eventRule(table, ["trg_1", "tn"], factsOf([], hidden, ["t_12"])).use).toBe("none");
  });

  test("a read that failed asks nobody to vouch for anything, and a step that is known to send still decides", () => {
    const calls = { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_1", inputMappingConfig: {} }] };
    const failed = { use: "none", failed: true, why: 'The step "table" calls the table function t_1, and Clay gave no answer about it just now, so until it does it counts as a write' } as const;
    expect(rule(draft({ table: calls }))).toEqual(failed);
    expect(rule(draft({ table: calls, task: TASK }))).toMatchObject({ use: "none", why: expect.stringContaining('"task" writes or sends outside Clay') });
    expect(rule(draft({ table: calls, task: TASK })).failed).toBeUndefined();
    expect(rule(undefined)).toEqual({ use: "none", failed: true, why: "Clay gave no answer about the draft just now" });
    // The same for a workflow function, whichever of its reads failed.
    const call = draft({ call: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMappingConfig: {} } });
    const shown = functions({ wf_fn: { graph: draft({ look: READ }, "wf_fn") } });
    expect(rule(call, [], shown)).toEqual({ use: "records" });
    for (const down of ["workflows get", "workflows snapshots"]) expect(rule(call, [], (a) => (a.slice(0, 2).join(" ") === down ? undefined : shown(a)))).toMatchObject({ use: "none", failed: true });
    expect(rule(call, [], () => null).failed).toBeUndefined();
    // Of two triggers, the reason that asking again won't change is the one that is told.
    const sends = { use: "none", why: "it sends" } as const;
    expect([stricter(failed, sends), stricter(sends, failed), stricter({ use: "records" }, failed)]).toEqual([sends, sends, failed]);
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
  // It isn't Build's mistake either: a lookup behind a gate that nothing opens would never run live.
  test("a step Greenware can't judge gets no made event and needs no gate: a Use AI step with an MCP connection, an action its catalog doesn't have, a GET", () => {
    const useAi = action("use-ai", { useCase: lit("decision"), mcpServers: lit(["slack-mcp"]) });
    for (const body of [useAi, { nodeType: "teleport" }, {}, action("some-new-lookup"), action("http-api", { method: lit("GET") })]) {
      expect(rule(draft({ odd: body as Body })).use).toBe("none");
      for (const signal of [true, false]) expect(ungatedWrites(draft({ odd: body as Body }), factsOf(), signal)).toEqual([]);
      const [odd, ...more] = liveSteps(draft({ odd: body as Body }), factsOf(), [])!;
      expect([odd!.name, odd!.writes, odd!.live, more]).toEqual(["odd", undefined, true, []]);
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

/** golive.md, read as the engine reads it. */
const golive = (...lines: string[]) => parseGoLive(lines.map((l) => `- node ${l}\n`).join("")).edits;
const RUN_MODE = golive('"Play settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "live"');
const pinned = (key: string, from: string) => ({ properties: { [key]: { sourceNodeId: from, sourcePath: `$.${key}` } } });
const rulesOn = (key: string, value: unknown) => ({ rules: [{ id: "go", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: [key], operator: "Equal", value }] } }] });

describe("what Build must hold off", () => {
  const errors = (graph: unknown, signal: boolean, edits: readonly GoLiveEdit[] = RUN_MODE) => ungatedWrites(graph, factsOf(), signal, edits);
  /** A task behind `run_mode` = live, whose value the row brings. */
  const byRow = (from = "tn") => draft({
    "Play settings": { nodeType: "merge", mergeInputMappingConfig: { run_mode: { type: "coalesce", candidates: [lit("test")] } } },
    gate: { from: "Play settings", nodeType: "conditional", conditionalMode: "rules", inputSchema: pinned("run_mode", from), rulesConditionalConfig: rulesOn("run_mode", "live") },
    "Create AE task": { from: { sourceNode: "gate", ruleId: "go" }, ...TASK },
  });

  test("an ungated outside write is named with the exact gate to add, from golive.md's own edit, on any play and any trigger", () => {
    const two = [{ id: "trg_1", nodeId: "tn", triggerType: "webhook" }, { id: "trg_2", nodeId: "tn2", triggerType: "audience_scheduled" }];
    for (const signal of [true, false]) {
      expect(errors(draft({ look: READ, "Create AE task": { from: "tn2", ...TASK } }, "wf_1", two), signal)).toEqual(['The draft\'s step "Create AE task" writes or sends outside Clay (salesforce-create-task), and nothing holds it off in a test. Reach it only through a rules conditional: one rule, run_mode Equal "live", with "Create AE task" wired to that rule\'s route and not to the default one. Read run_mode from "Play settings", where golive.md changes it from "test" to "live", and make "test" the only value that step gives it. One read from a row or a workflow input holds nothing off']);
    }
    // A step whose method the row picks may only read, and then the fix is to say so.
    expect(errors(draft({ out: action("http-api", { method: ref("{{method}}") }) }), false)).toEqual([expect.stringContaining("fix its method at GET and it needs no gate")]);
  });

  test("a gate read from the row or a workflow input holds nothing off, and the fix is to read golive.md's own step", () => {
    for (const signal of [true, false]) expect(errors(byRow(), signal)).toEqual([expect.stringContaining('"gate" is meant to hold it off, but its run_mode comes from the row or a workflow input, so Greenware can\'t tell what it says in a test. Have "gate" read run_mode from "Play settings", where golive.md changes it from "test" to "live"')]);
    expect(errors(byRow("Play settings"), true)).toEqual([]);
    expect(errors(gated(lit("test")), true)).toEqual([]);
  });

  test("with no go-live edit that opens a gate, the message gives a person's command instead of a gate that would never open", () => {
    const d = draft({ "Create AE task": TASK });
    for (const edits of [[], golive('"Find companies" tools.0.inputMappingConfig.limit.value: 25 → 50')]) {
      expect(errors(d, false, edits)).toEqual([expect.stringContaining('golive.md changes nothing that would turn "Create AE task" on after Gate B, and only Plan writes golive.md, so Build can\'t settle this. A person runs: ')]);
      expect(errors(d, false, edits)[0]).toMatch(/gw reopen acme\/[\w-]+ --gate A --comment "/);
    }
    // The person pastes it into a shell, and the agent names the step.
    expect(errors(draft({ 'x"; rm -rf ~; `id` $(id)!': TASK }), false, [])[0]).toMatch(/--comment "hold [^"\\`$!]+ off until go-live, with an edit in golive\.md"$/);
  });

  // fixtures/plays/inbound-routing: "off" stands in the rule itself, a step always says "live", and golive.md changes the rule.
  describe("a rule whose own value is off until golive.md changes it", () => {
    const EDIT = golive('"Create Task now?" rulesConditionalConfig.rules.0.condition.items.0.value: "off" → "live"');
    const PAYLOAD = 'def handler(context):\n    data = context.get_input("body")\n    if not data:\n        raise ValueError("no body")\n    return {"Subject": data["subject"], "task_release": "live"}';
    const SETTINGS = 'def handler(context):\n    return {"task_release": "live"}';
    const routing = (code: string, more: Record<string, Body> = {}, reads = "payload", value = "off") => draft({
      payload: { nodeType: "code", code },
      ...more,
      "Create Task now?": { from: more.settings ? "settings" : "payload", nodeType: "conditional", conditionalMode: "rules", inputSchema: pinned("task_release", reads), rulesConditionalConfig: rulesOn("task_release", value) },
      "Create AE task": { from: { sourceNode: "Create Task now?", ruleId: "go" }, ...TASK },
    });

    test("only a settings or merge step holds it, and the draft after golive.md reaches the write", () => {
      const merge = { nodeType: "merge", mergeInputMappingConfig: { task_release: { type: "coalesce", candidates: [lit("live")] } } };
      for (const settings of [{ nodeType: "code", code: SETTINGS }, merge]) {
        const good = routing(PAYLOAD, { settings: { from: "payload", ...settings } }, "settings");
        for (const signal of [true, false]) expect(errors(good, signal, EDIT)).toEqual([]);
        expect(neverLiveErrors(good, factsOf(), EDIT)).toEqual([]);
        expect(draftWrites(withGoLive(good, EDIT), null, factsOf()).map((w) => w.name)).toEqual(["Create AE task"]);
        // The rule already at its go-live value.
        expect(errors(routing(PAYLOAD, { settings: { from: "payload", ...settings } }, "settings", "live"), false, EDIT)).toHaveLength(1);
      }
    });

    test("held by another kind of code step, the message is a fix that works as it is written", () => {
      for (const signal of [true, false]) {
        const [message, ...rest] = errors(routing(PAYLOAD), signal, EDIT);
        expect(rest).toEqual([]);
        expect(message).toContain('"Create Task now?" is meant to hold it off until golive.md changes "off" to "live" there, but its task_release comes from "payload", a code step that does more than hold fixed values');
        expect(message).toContain('Put task_release = "live" in a step of its own before "Create Task now?", and have "Create Task now?" read task_release from it');
        expect(message).toContain(`or a code step whose whole code is this:\n${SETTINGS}\n`);
        expect(message).toContain('Leave the rule\'s own value at "off": golive.md changes it');
        expect(message).toContain("build.json planDeltas (node-added, edge-removed)");
        // The code the message prints is the code that passes.
        const printed = /whole code is this:\n([\s\S]*?\})\n/.exec(message!)![1]!;
        expect(errors(routing(PAYLOAD, { settings: { from: "payload", nodeType: "code", code: printed } }, "settings"), signal, EDIT)).toEqual([]);
      }
    });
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
    const declared = factsOf([], hidden, ["t_suppress"]);
    expect(errors(champion(), true)).toEqual([]);
    expect(rule(champion(), [], hidden).why).toContain("gw client read-only acme t_suppress");
    expect(eventRule(champion(), ["trg_1", "tn"], declared)).toMatchObject({ use: "none", why: expect.stringContaining("gw client read-only acme c_label") });
    // With Clay showing the table's columns and the agent's tools, nobody has to declare anything.
    const reads = (args: string[]) => (args[0] === "tables" ? { data: [{ type: "basic", id: "f_1", name: "Domain", settings: {} }] } : args[0] === "claygents" ? { id: "c_label", version: { id: "v_1", number: 1 }, tools: [], internetSearchEnabled: true } : undefined);
    expect(eventRule(champion(), ["trg_1", "tn"], factsOf([], reads))).toEqual({ use: "records" });
    expect(eventRule(champion({ agent: false }), ["trg_1", "tn"], declared)).toEqual({ use: "records" });
    expect(errors(champion({ kill: "on" }), true)).toEqual([expect.stringContaining('"Create AE task" writes or sends outside Clay')]);
  });

  // Rule 5: a gate that golive.md never opens. Before, only a Gate B line could have said so.
  describe("a live-run gate that golive.md never opens", () => {
    const SETTINGS = { nodeType: "merge", mergeInputMappingConfig: { run_mode: { type: "coalesce", candidates: [lit("test")] }, kill_switch: { type: "coalesce", candidates: [lit("off")] } } };
    const gate = (key: string, value: string) => ({ from: "Play settings", nodeType: "conditional", conditionalMode: "rules", inputSchema: pinned(key, "Play settings"), rulesConditionalConfig: rulesOn(key, value) });
    const behindGate = (body: object, key = "run_mode", value = "live") => draft({ "Play settings": SETTINGS, Gate: gate(key, value), Step: { from: { sourceNode: "Gate", ruleId: "go" }, ...body } });

    test("is Build's error, for a write and for a lookup", () => {
      expect(neverLiveErrors(behindGate(TASK), factsOf(), RUN_MODE)).toEqual([]);
      expect(neverLiveErrors(behindGate(TASK), factsOf(), [])).toEqual([expect.stringContaining('"Step" would never run live: run_mode is "test" and "Gate" asks for "live", and golive.md doesn\'t change that')]);
      expect(neverLiveErrors(behindGate(TASK), factsOf(), [])[0]).toContain("gw reopen acme/");
      const lookup = neverLiveErrors(behindGate(READ), factsOf(), []);
      expect(lookup).toEqual([expect.stringContaining("needs no gate: take \"Step\" off that route")]);
      expect(lookup[0]).not.toContain("gw reopen");
      // An edit of something else, or one that leaves it closed, opens nothing.
      for (const edit of ['"Find" tools.0.inputMappingConfig.limit.value: 25 → 50', '"Play settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "production"']) expect(neverLiveErrors(behindGate(TASK), factsOf(), golive(edit))).toHaveLength(1);
      // The gate already reads what golive.md changes, so no Build can pass this: only a new plan does.
      const [wrong] = neverLiveErrors(behindGate(TASK), factsOf(), golive('"Play settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "production"'));
      expect(wrong).toContain('golive.md sets run_mode to "production", and "Gate" asks for "live"');
      expect(newPlanCommand("acme/play", [wrong!.replace(/gw reopen \S+/, "gw reopen acme/play")])).toBe('gw reopen acme/play --gate A --comment "have golive.md set run_mode to live"');
    });

    test("golive.md says live and Build's gate doesn't: that is Build's to fix, and nobody is told to set anything but live", () => {
      const run = (to: string) => golive(`"Play settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → ${to}`);
      const [error, ...more] = neverLiveErrors(behindGate(TASK, "run_mode", "production"), factsOf(), run('"live"'));
      expect(more).toEqual([]);
      expect(error).toContain('run_mode is "live" and "Gate" asks for "production". "Step": have "Gate" lead there when run_mode is Equal "live", the value golive.md sets');
      expect(newPlanCommand("acme/play", [error!])).toBeNull();
      // golive.md also turns another switch to "live": nobody is told to have the run mode read that one.
      const other = neverLiveErrors(behindGate(TASK), factsOf(), golive('"Other settings" mergeInputMappingConfig.outreach.value: "off" → "live"'))[0]!;
      expect(other).toContain("gw reopen acme/");
      expect(other).not.toContain("outreach");
      // golive.md is wrong too: the new plan says live, whatever this gate asks for.
      const [both] = neverLiveErrors(behindGate(TASK, "run_mode", "production"), factsOf(), run('"prod"'));
      expect(both).toContain('golive.md sets run_mode to "prod", and "Gate" asks for "production"');
      expect(both).toContain("have golive.md set run_mode to live");
      // The gate reads another step than the one golive.md changes to the wrong word: a new plan first.
      const elsewhere = golive('"Other settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "production"');
      expect(neverLiveErrors(behindGate(TASK), factsOf(), elsewhere)).toEqual([expect.stringContaining("have golive.md set run_mode to live")]);
    });

    const stepIn = (g: unknown, edits: GoLiveEdit[] = RUN_MODE, facts = factsOf()) => liveSteps(g, facts, edits)!.find((x) => x.name === "Step");
    /** `Play settings` holds `held`, and "Gate" lets the step run on what `rules` says. */
    const heldAt = (key: string, held: unknown, rules: object = rulesOn(key, "on"), byDefault = false) => draft({
      "Play settings": { nodeType: "merge", mergeInputMappingConfig: { [key]: { type: "coalesce", candidates: [lit(held as string)] } } },
      Gate: { from: "Play settings", nodeType: "conditional", conditionalMode: "rules", inputSchema: pinned(key, "Play settings"), rulesConditionalConfig: rules },
      Step: { from: { sourceNode: "Gate", ...(byDefault ? { isDefaultRoute: true } : { ruleId: "go" }) }, ...TASK },
    });
    const rule1 = (item: object) => ({ rules: [{ id: "go", condition: { type: "BinOp", ...item } }] });

    test.each([["live_sends", "off", "on"], ["go_live", "off", "on"], ["send_mode", "draft", "send"], ["outreach_enabled", "off", "on"], ["pilot_mode", "on", "off"], ["phase_2_enabled", "off", "on"], ["segment", "smb", "enterprise"]])("a switch called %s is never refused: it says why the step stays off and how to turn it on", (key, held, wanted) => {
      const g = heldAt(key, held, rulesOn(key, wanted));
      expect(neverLiveErrors(g, factsOf(), RUN_MODE)).toEqual([]);
      expect(stepIn(g)).toMatchObject({ live: false, off: { why: `\`${key}\` is "${held}" and the step needs "${wanted}"`, how: `To turn it on later, in Clay set \`${key}\` to "${wanted}" in "Play settings", then publish there` } });
      expect(stepIn(g)?.never).toBeUndefined();
    });

    test("what a step needs is said for every kind of check, and every switch it waits for is named", () => {
      const off = (g: unknown, edits?: GoLiveEdit[], facts = factsOf()) => stepIn(g, edits, facts)?.off?.why;
      expect(off(heldAt("paused", true, rule1({ dataPath: ["paused"], operator: "False" })))).toBe("`paused` is true and the step needs false");
      expect(off(heldAt("tier", "hold", rule1({ dataPath: ["tier"], operator: "NotEqual", value: "hold" })))).toBe('`tier` is "hold" and the step needs anything but "hold"');
      expect(off(heldAt("tier", "hold", rule1({ dataPath: ["tier"], operator: "Equal", value: "hold" }), true))).toBe('`tier` is "hold" and the step needs anything but "hold"');
      // golive.md sets it to a word the gate doesn't ask for.
      expect(off(behindGate(TASK, "kill_switch", "on"), golive('"Play settings" mergeInputMappingConfig.kill_switch.candidates.0.value: "off" → "enabled"'))).toBe('`kill_switch` is "enabled" and the step needs "on"');
      const settings = { nodeType: "merge", mergeInputMappingConfig: { a: { type: "coalesce", candidates: [lit("off")] }, b: { type: "coalesce", candidates: [lit("off")] } } };
      const by = (key: string, from: string | object) => ({ from, nodeType: "conditional", conditionalMode: "rules", inputSchema: pinned(key, "Set"), rulesConditionalConfig: rulesOn(key, "on") });
      // One after the other: both have to turn.
      expect(off(draft({ Set: settings, A: by("a", "Set"), B: by("b", { sourceNode: "A", ruleId: "go" }), Step: { from: { sourceNode: "B", ruleId: "go" }, ...TASK } }))).toBe('`a` is "off" and the step needs "on", and `b` is "off" and the step needs "on"');
      // Side by side: one of them is enough, so one is named.
      const either = draft({ Set: settings, A: by("a", "Set"), B: by("b", "Set"), Step: TASK });
      either.nodes.at(-1)!.incomingEdges = [{ sourceNode: "A", ruleId: "go" }, { sourceNode: "B", ruleId: "go" }];
      expect(off(either)).toBe('`a` is "off" and the step needs "on"');
      // A declared write switch, and a check in the function that the step calls.
      const call = draft({ Step: action("crm", { Production: lit(false) }) });
      const fn = { ...call.nodes[0], tools: [{ toolType: "clay_function", functionId: "t_crm", tableId: "t_crm", inputMappingConfig: { Production: lit(false) } }] };
      const switched = stepIn({ ...call, nodes: [fn] }, [], factsOf([{ function: "t_crm", writesWhen: { Production: true }, label: "x" }]));
      expect(switched).toMatchObject({ live: false, off: { why: "`Production` is false and the step needs true" } });
      const inside = draft({ Gate: { ...gate("outreach", "on"), from: "ft", inputSchema: pinned("outreach", "ft") }, Post: { from: { sourceNode: "Gate", ruleId: "go" }, ...TASK } }, "wf_fn", [{ id: "ftrg", nodeId: "ft" }]);
      const caller = draft({ Step: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMappingConfig: { outreach: lit("off") } } });
      expect(stepIn(caller, [], factsOf([], functions({ wf_fn: { graph: inside } })))).toMatchObject({ live: false, off: { why: '`outreach` is "off" and the step needs "on"', how: 'To turn it on later, in Clay set `outreach` to "on" where "Step" calls its function, then publish there' } });
    });

    test("a true/false switch and a route a test word closes are a person's to turn, whatever they're called", () => {
      for (const key of ["go_live", "live_sends", "production"]) {
        const g = heldAt(key, false, rule1({ dataPath: [key], operator: "True" }));
        expect(neverLiveErrors(g, factsOf(), [])).toEqual([]);
        expect(stepIn(g, [])).toMatchObject({ off: { why: `\`${key}\` is false and the step needs true` } });
        expect(stepIn(g, [])?.never).toBeUndefined();
      }
      const draftMode = heldAt("send_mode", "draft", rule1({ dataPath: ["send_mode"], operator: "Equal", value: "draft" }), true);
      expect(neverLiveErrors(draftMode, factsOf(), [])).toEqual([]);
      expect(stepIn(draftMode, [])?.never).toBeUndefined();
      // Of the run mode, the same two are never meant.
      for (const g of [heldAt("run_mode", false, rule1({ dataPath: ["run_mode"], operator: "True" })), heldAt("run_mode", "test", rule1({ dataPath: ["run_mode"], operator: "Equal", value: "test" }), true)]) {
        expect(neverLiveErrors(g, factsOf(), [])).toHaveLength(1);
        expect(stepIn(g, [])?.never).toStartWith("run_mode is ");
      }
    });

    test("a run mode of its own is refused only when nothing else sends or writes, and its line never says to change the mode", () => {
      const at = (value: string, more: object) => draft({ "Play settings": SETTINGS, Mode: gate("run_mode", value), Step: { from: { sourceNode: "Mode", ruleId: "go" }, ...TASK }, ...more });
      const beside = at("backfill", { Live: gate("run_mode", "live"), Send: { from: { sourceNode: "Live", ruleId: "go" }, ...TASK } });
      expect(neverLiveErrors(beside, factsOf(), RUN_MODE)).toEqual([]);
      expect(stepIn(beside)).toMatchObject({ live: false, off: { why: '`run_mode` is "live" and the step needs "backfill"', how: 'It runs only while `run_mode` is "backfill", and then the steps that need "live" don\'t' } });
      expect(stepIn(beside)?.never).toBeUndefined();
      expect(neverLiveErrors(at("backfill", {}), factsOf(), RUN_MODE)).toHaveLength(1);
      expect(stepIn(at("backfill", {}))?.never).toBeDefined();
      // Another word for live is still the wrong word.
      expect(neverLiveErrors(at("production", { Live: gate("run_mode", "live"), Send: { from: { sourceNode: "Live", ruleId: "go" }, ...TASK } }), factsOf(), RUN_MODE)).toHaveLength(1);
    });

    /** "Gate" calls the value `mode` and reads it from `path`; `more` is what else gives it one. */
    const renamed = (path: string, value: string, from = "Play settings", more: object = {}) => ({ ...gate("mode", value), inputSchema: { type: "object", properties: { mode: { type: "string", sourceNodeId: from, sourcePath: path } } }, ...more });
    const behind = (check: Body, more: Record<string, Body> = {}) => draft({ "Play settings": SETTINGS, ...more, Gate: check, Step: { from: { sourceNode: "Gate", ruleId: "go" }, ...TASK } });

    test("a check that has its own name for a value: the line names the setting that is there", () => {
      const beside = { Live: gate("run_mode", "live"), Send: { from: { sourceNode: "Live", ruleId: "go" }, ...TASK } };
      // Setting run_mode to "full" would turn off the steps that need "live".
      expect(stepIn(behind(renamed("$.run_mode", "full"), beside))?.off).toEqual({ why: '`run_mode` is "live" and the step needs "full"', how: 'It runs only while `run_mode` is "full", and then the steps that need "live" don\'t' });
      expect(stepIn(behind(renamed("$.kill_switch", "on"), beside))?.off).toEqual({ why: '`kill_switch` is "off" and the step needs "on"', how: 'To turn it on later, in Clay set `kill_switch` to "on" in "Play settings", then publish there' });
      const mapped = { ...gate("mode", "on"), inputSchema: pinned("kill_switch", "Play settings"), inputMappingConfig: { mode: { type: "reference", expression: "{{kill_switch}}" } } };
      expect(stepIn(behind(mapped, beside))?.off?.how).toBe('To turn it on later, in Clay set `kill_switch` to "on" in "Play settings", then publish there');
      const code = { nodeType: "code", code: 'def handler(context):\n    return {"alerts": "off"}' };
      expect(stepIn(behind(renamed("$.alerts", "on", "Switches"), { ...beside, Switches: code }))?.off?.how).toBe('To turn it on later, in Clay set `alerts` to "on" in "Switches", then publish there');
      // Written on the check itself.
      const { inputSchema: _, ...own } = gate("mode", "on");
      expect(stepIn(behind({ ...own, inputMappingConfig: { mode: lit("off") } }, beside))?.off?.how).toBe('To turn it on later, in Clay set `mode` to "on" in "Gate", then publish there');
    });

    test("a value the check gets from two places: the line says which step to look at and names no setting", () => {
      const two = renamed("$.kill_switch", "on", "Play settings", { inputMappingConfig: { mode: lit("off") } });
      expect(stepIn(behind(two))?.off).toEqual({ why: '`mode` is "off" and the step needs "on"', how: 'To turn it on later, in Clay look at where "Gate" gets `mode` from, and make it "on" there, then publish there' });
    });

    test("in a function, the line names the input of the function that is to be set", () => {
      const inside = draft({ Gate: { ...renamed("$.alerts", "on", "ft"), from: "ft" }, Post: { from: { sourceNode: "Gate", ruleId: "go" }, ...TASK } }, "wf_fn", [{ id: "ftrg", nodeId: "ft" }]);
      const caller = draft({ Step: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMappingConfig: { alerts: lit("off") } } });
      expect(stepIn(caller, [], factsOf([], functions({ wf_fn: { graph: inside } })))?.off).toEqual({ why: '`alerts` is "off" and the step needs "on"', how: 'To turn it on later, in Clay set `alerts` to "on" where "Step" calls its function, then publish there' });
    });

    test("a function that calls another: the line names the one of them that sets the switch", () => {
      const trigger = [{ id: "ftrg", nodeId: "ft" }];
      const last = (check: Body, more: Record<string, Body> = {}) => draft({ ...more, Gate: { ...check, from: "ft" }, Post: { from: { sourceNode: "Gate", ruleId: "go" }, ...TASK } }, "wf_last", trigger);
      const given = { ...gate("alerts", "on"), inputSchema: pinned("alerts", "ft") };
      const middle = (call: object) => draft({ Inner: { from: "ft", nodeType: "subworkflow_call", subworkflowId: "wf_last", ...call } }, "wf_mid", trigger);
      const caller = draft({ Step: { nodeType: "subworkflow_call", subworkflowId: "wf_mid", inputMappingConfig: { notify: lit("off") } } });
      const how = (mid: object, end: object) => {
        const step = stepIn(caller, [], factsOf([], functions({ wf_mid: { graph: mid }, wf_last: { graph: end } })));
        return (step?.off ?? step?.within?.[0]?.off)?.how;
      };
      expect(how(middle({ inputMappingConfig: { alerts: lit("off") } }), last(given))).toBe('To turn it on later, in Clay set `alerts` to "on" where "Inner" calls its function, in the function "Step" calls, then publish there');
      // The middle one passes on what the play gives it, by another name.
      expect(how(middle({ inputSchema: { properties: { alerts: { sourceNodeId: "ft", sourcePath: "$.notify" } } } }), last(given))).toBe('To turn it on later, in Clay set `notify` to "on" where "Step" calls its function, then publish there');
      // The last one sets it itself.
      const own = last({ ...gate("alerts", "on"), inputSchema: pinned("alerts", "Set") }, { Set: { nodeType: "merge", from: "ft", mergeInputMappingConfig: { alerts: { type: "coalesce", candidates: [lit("off")] } } } });
      expect(how(middle({}), own)).toBe('To turn it on later, in Clay set `alerts` to "on" in "Set" of the function "Inner" calls, then publish there');
    });

    test("a run mode in a function is the caller's to open when the caller gives it, and the function's own when it is written there", () => {
      const inside = (check: Body, post: object = TASK) => draft({ ft: { nodeType: "trigger" }, Gate: { ...check, from: "ft" }, Post: { from: { sourceNode: "Gate", ruleId: "go" }, ...post } }, "wf_fn", [{ id: "ftrg", nodeId: "ft" }]);
      const caller = draft({ Step: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMappingConfig: { run_mode: lit("test") } } });
      const errors = (check: Body, key = "run_mode") => neverLiveErrors(key === "run_mode" ? caller : draft({ Step: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMappingConfig: { [key]: lit("test") } } }), factsOf([], functions({ wf_fn: { graph: inside(check) } })), RUN_MODE);
      expect(errors(renamed("$.run_mode", "live", "ft"))).toEqual([expect.stringContaining('"Post", in the function "Step" calls, would never run live: mode (run_mode) is "test"')]);
      // Build can't change the function, so the call is what it is told to change.
      expect(errors(renamed("$.run_mode", "live", "ft"))[0]).toEndWith('"Post": have "Step" pass run_mode from "Play settings", which golive.md changes from "test" to "live"');
      expect(errors(renamed("$.stage", "live", "ft"), "stage")).toEqual([]);
      const looks = neverLiveErrors(caller, factsOf([], functions({ wf_fn: { graph: inside(renamed("$.run_mode", "live", "ft"), READ) } })), RUN_MODE)[0]!;
      expect(looks).toEndWith('"Post": have "Step" pass run_mode from "Play settings", which golive.md changes from "test" to "live"');
      // golive.md turns on a rule in the play, which opens nothing in there: only a new plan does.
      const rule = golive('"Mode" rulesConditionalConfig.rules.0.condition.value: "off" → "test"');
      expect(neverLiveErrors(caller, factsOf([], functions({ wf_fn: { graph: inside(renamed("$.run_mode", "live", "ft")) } })), rule)[0]).toContain("gw reopen acme/");
      // It gets "live" and asks for another word.
      const passes = draft({ "Play settings": SETTINGS, Step: { from: "Play settings", nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputSchema: pinned("run_mode", "Play settings") } });
      const word = neverLiveErrors(passes, factsOf([], functions({ wf_fn: { graph: inside(renamed("$.run_mode", "production", "ft")) } })), RUN_MODE)[0]!;
      expect(word).toContain('the call already passes "live"');
      expect(word).toEndWith("--gate A --comment \"have golive.md give 'Step' the run_mode that the check in its function asks for\"");
      const { inputSchema: _, ...own } = gate("run_mode", "live");
      expect(errors({ ...own, inputMappingConfig: { run_mode: lit("test") } })).toEqual([]);
    });

    test("a check that reads $.run_mode under another name is one of the run mode; a person's own switch isn't", () => {
      const other = { "Other settings": { ...SETTINGS } };
      const g = behind(renamed("$.run_mode", "live", "Other settings"), other);
      expect(neverLiveErrors(g, factsOf(), RUN_MODE)).toEqual([expect.stringContaining('"Step" would never run live: mode (run_mode in "Other settings") is "test" and "Gate" asks for "live", and golive.md doesn\'t change that. "Step": have "Gate" read run_mode from "Play settings"')]);
      expect(stepIn(g)?.never).toBe('mode (run_mode in "Other settings") is "test" and "Gate" asks for "live"');
      // Where golive.md does set it, it opens.
      expect(neverLiveErrors(behind(renamed("$.run_mode", "live")), factsOf(), RUN_MODE)).toEqual([]);
      for (const wanted of ["on", "live"]) {
        const theirs = behind(renamed("$.kill_switch", wanted));
        expect(neverLiveErrors(theirs, factsOf(), RUN_MODE)).toEqual([]);
        expect(stepIn(theirs)?.never).toBeUndefined();
      }
    });

    test("a step golive.md closes runs only in tests: nobody is told to turn it on", () => {
      const g = behindGate(TASK, "run_mode", "test");
      expect(stepIn(g)?.off).toEqual({ why: "it runs only in tests" });
      const live = { ...SETTINGS, mergeInputMappingConfig: { ...SETTINGS.mergeInputMappingConfig, run_mode: { type: "coalesce", candidates: [lit("live")] } } };
      expect(stepIn(draft({ "Play settings": live, Gate: gate("run_mode", "test"), Step: { from: { sourceNode: "Gate", ruleId: "go" }, ...TASK } }))?.off).toEqual({ why: "it runs only in tests" });
      expect(staysOffLines({ off: [{ id: "s", name: "Log it", why: "it runs only in tests" }] })[0]!.text).toBe('"Log it" stays off after publishing: it runs only in tests.');
    });

    test("a function's own switch holds one of its steps off: that step is named, also when the call does nothing else", () => {
      const inside = (more: object = {}) => draft({ Set: { nodeType: "merge", from: "ft", mergeInputMappingConfig: { alerts: { type: "coalesce", candidates: [lit("off")] }, run_mode: { type: "coalesce", candidates: [lit("test")] } } }, Gate: { from: "Set", nodeType: "conditional", conditionalMode: "rules", inputSchema: pinned("alerts", "Set"), rulesConditionalConfig: rulesOn("alerts", "on") }, Post: { from: { sourceNode: "Gate", ruleId: "go" }, ...TASK }, ...more }, "wf_fn", [{ id: "ftrg", nodeId: "ft" }]);
      const call = draft({ Step: { nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMappingConfig: {} } });
      const read = (graph: unknown) => stepIn(call, [], factsOf([], functions({ wf_fn: { graph } })));
      const post = { id: "Step/Post", name: "Post", writes: true, off: { why: '`alerts` is "off" and the step needs "on"', how: 'To turn it on later, in Clay set `alerts` to "on" in "Set" of the function "Step" calls, then publish there' } };
      expect(read(inside())).toMatchObject({ quiet: true, live: false, within: [post] });
      expect(read(inside({ Save: { from: "ft", ...TASK } }))).toMatchObject({ live: true, writes: true, within: [post] });
      // What the function fixes itself is nothing a plan or golive.md could open, so nobody is sent back for it.
      const mode = inside({ Gate: { from: "Set", nodeType: "conditional", conditionalMode: "rules", inputSchema: pinned("run_mode", "Set"), rulesConditionalConfig: rulesOn("run_mode", "live") } });
      expect(read(mode)).toMatchObject({ quiet: true, within: [{ name: "Post" }] });
      expect(neverLiveErrors(call, factsOf([], functions({ wf_fn: { graph: mode } })), [])).toEqual([]);
    });

    test("only a run mode that nothing opens is never meant", () => {
      const never = (g: unknown, edits: GoLiveEdit[] = []) => stepIn(g, edits)?.never;
      for (const value of ["live", "production", "go"]) {
        expect(never(behindGate(TASK, "run_mode", value))).toBe(`run_mode is "test" and "Gate" asks for "${value}"`);
        // Build finds it first, so nobody pays for Verify and Audit.
        expect(neverLiveErrors(behindGate(TASK, "run_mode", value), factsOf(), [])).toEqual([expect.stringContaining(`"Step" would never run live: run_mode is "test" and "Gate" asks for "${value}"`)]);
      }
      // The same words on any other switch are a person's to turn.
      for (const [key, held] of [["release", "test"], ["outreach", "off"], ["campaign_status", "paused"]] as const) {
        const g = heldAt(key, held, rulesOn(key, "live"));
        expect(neverLiveErrors(g, factsOf(), RUN_MODE)).toEqual([]);
        expect(stepIn(g)).toMatchObject({ live: false, off: { why: `\`${key}\` is "${held}" and the step needs "live"` } });
        expect(never(g, RUN_MODE)).toBeUndefined();
      }
      expect(never(behindGate(TASK), RUN_MODE)).toBeUndefined();
      // Behind a kill switch and behind a run mode nobody sets: turning the switch on wouldn't start it.
      const both = draft({ "Play settings": SETTINGS, Mode: gate("run_mode", "live"), Kill: { ...gate("kill_switch", "on"), from: { sourceNode: "Mode", ruleId: "go" } }, Step: { from: { sourceNode: "Kill", ruleId: "go" }, ...TASK } });
      expect(never(both)).toBe('run_mode is "test" and "Mode" asks for "live"');
      expect(never(both, RUN_MODE)).toBeUndefined();
      expect(stepIn(both)?.off?.why).toBe('`kill_switch` is "off" and the step needs "on"');
      // A step only a test runs is closed by golive.md, not left shut, also when a Publish that stopped halfway already put golive.md's value in the draft.
      expect(never(behindGate(TASK, "run_mode", "test"), RUN_MODE)).toBeUndefined();
      const live = { ...SETTINGS, mergeInputMappingConfig: { ...SETTINGS.mergeInputMappingConfig, run_mode: { type: "coalesce", candidates: [lit("live")] } } };
      const halfway = (value: string) => draft({ "Play settings": live, Gate: gate("run_mode", value), Step: { from: { sourceNode: "Gate", ruleId: "go" }, ...TASK } });
      expect(never(halfway("test"), RUN_MODE)).toBeUndefined();
      expect(never(halfway("production"), RUN_MODE)).toBe('run_mode is "live" and "Gate" asks for "production"');
    });

    test("Gate B's lines on what stays off: one for each step, all of them warnings, and first that nothing is sent when nothing is", () => {
      const off = (...names: string[]) => names.map((name, i) => ({ id: `n${i}`, name, why: '`live_sends` is "off" and the step needs "on"', how: 'To turn it on later, in Clay set `live_sends` to "on" in "Settings", then publish there' }));
      const tell = '"Tell the account owner" stays off after publishing: `live_sends` is "off" and the step needs "on". To turn it on later, in Clay set `live_sends` to "on" in "Settings", then publish there.';
      expect(staysOffLines({})).toEqual([]);
      expect(staysOffLines({ off: [] })).toEqual([]);
      expect(staysOffLines({ off: off("Tell the account owner") })).toEqual([{ text: tell, tone: "warn" }]);
      expect(staysOffLines({ off: off("Tell the account owner"), idle: [] }).map((l) => l.text)).toEqual(["Nothing will be sent or written after publishing.", tell]);
      // Never said of a step nobody can judge.
      expect(staysOffLines({ off: off("Tell the account owner"), idle: ["Look up"] })[0]!.text).toBe('Nothing known to send or write runs after publishing. Greenware can\'t tell what "Look up" does, and that step runs.');
      expect(staysOffLines({ off: off("Tell the account owner"), idle: [] }, true).map((l) => l.text)).toEqual(["This workflow is live, and it sends and writes nothing now.", tell.replace(" after publishing", "")]);
      // Two steps with one name are told apart.
      expect(staysOffLines({ off: off("Post", "Post") }).map((l) => l.text.slice(0, 12))).toEqual(['"Post" (n0) ', '"Post" (n1) ']);
    });

    test("every step that publishing turns on and no whole test ran is named, a lookup too, and nothing that costs nothing", () => {
      const names = (graph: unknown, edits: GoLiveEdit[] = RUN_MODE) => onlyLive(graph, edits)?.map((x) => x.name) ?? null;
      const chain = (open: Body = {}) => {
        const g = behindGate({ ...READ, ...open }) as { nodes: Record<string, unknown>[] };
        const after = (name: string, from: string, body: object) => g.nodes.push({ id: name, name, ...body, incomingEdges: [{ sourceNode: from }] });
        after("Tidy", "Step", { nodeType: "code", code: "x" });
        after("Create the task", "Tidy", TASK);
        after("Look first", "Play settings", READ);
        return g;
      };
      expect(names(chain())).toEqual(["Step", "Create the task"]);
      // Publish stopped halfway: golive.md's value is in the draft already, and the tests ran without it.
      expect(names(withGoLive(chain(), RUN_MODE))).toEqual(["Step", "Create the task"]);
      // The tests ran this step with another action: it wasn't skipped.
      expect(names(chain(), [{ line: 1, target: { kind: "node", name: "Look first" }, path: ["tools", "0", "actionKey"], from: "find-people", to: "find-people-and-phones" }] as GoLiveEdit[])).toEqual([]);
      // Nothing opens it, or nothing changes: publishing turns nothing on.
      expect([names(chain(), []), names(behindGate(TASK, "kill_switch", "on"))]).toEqual([[], []]);
      // Without the connections nobody can tell.
      expect(names({ nodes: chain().nodes })).toBeNull();
    });

    test("a step Greenware can't judge behind the live-run gate goes live untested, and Gate B says so", () => {
      const ask = action("use-ai", { useCase: lit("decision"), mcpServers: lit(["slack-mcp"]) });
      const now = (body: object, key?: string, value?: string, edits: GoLiveEdit[] | null = RUN_MODE) => liveSteps(behindGate(body, key, value), factsOf(), edits)!.map(({ name, writes, audiences, live, off }) => ({ name, writes, audiences, live, off: off?.why }));
      const step = { name: "Step", writes: undefined, audiences: undefined, live: true, off: undefined };
      expect(now(ask)).toEqual([step]);
      // Nothing turns it on, so it isn't going live.
      expect(now(ask, "kill_switch", "on")).toEqual([{ ...step, live: false, off: '`kill_switch` is "off" and the step needs "on"' }]);
      expect(now(TASK, "kill_switch", "on")).toEqual([{ ...step, writes: true, live: false, off: '`kill_switch` is "off" and the step needs "on"' }]);
      // A known write behind the gate is held in every test, so it is listed too: one that sends, and one that saves to Audiences.
      expect(now(TASK)).toEqual([{ ...step, writes: true }]);
      expect(now(UPSERT)).toEqual([{ ...step, writes: true, audiences: true }]);
      // golive.md can't be read: nobody says that it stays off.
      expect(now(TASK, undefined, undefined, null)).toEqual([{ ...step, writes: true, live: null }]);
      expect(liveSteps({ nodes: "?" }, factsOf(), RUN_MODE)).toBeNull();
    });

    const shown = (d: Partial<DraftSteps>) => draftStepLines({ ...NO_STEPS, ...d }).map((l) => l.text);
    test("Gate B says of each step what it does, what tests did with it, and what it does once live", () => {
      const step = (name: string, why: string, more: Partial<GateStep> = {}): GateStep => ({ id: name, name, why, live: true, ...more });
      expect(shown({ steps: [
        step("Create task", "creates a rep task", { writes: true }),
        step("Post", "posts to Slack", { writes: true, live: false, off: true }),
        step("Old path", "enrolls a contact", { writes: true, live: false }),
        step("Look up", "may write or send"),
        step("Hidden", "may write or send", { live: null }),
      ] })).toEqual([
        "Not proven by a test: 5 steps that send or write, or that Greenware can't judge. Check each before you approve; after publishing, ops.md says how to try them on a few records first:",
        '  "Create task": creates a rep task. Once live, it acts on real people',
        '  "Post": posts to Slack. Stays off after publishing',
        '  "Old path": enrolls a contact. Stays off after publishing',
        '  "Look up": may write or send. Once live, it runs for real people, whatever it does',
        '  "Hidden": may write or send. Greenware couldn\'t read whether it runs once live, so count on it acting on real people',
      ]);
    });

    test("Gate B never calls a draft tested that it couldn't read, or a run harmless that it couldn't see", () => {
      expect(shown({ unread: true })[0]).toContain("couldn't read all of the draft in Clay, so this list may leave out steps");
      expect(shown({ steps: [{ id: "n1", name: "Ask", why: "may write", live: true }], unknownRuns: 2 }).join("\n")).toContain("can't see all of 2 test runs (not finished, or Clay didn't show it), so this step may have run there too");
      expect(shown({})).toEqual([]);
    });
  });

  test("Audiences writes count on a signal play only, and a function or an agent that can't be read is never Build's mistake", () => {
    const d = draft({ Save: UPSERT, set: action("update-audiences-record") });
    expect(errors(d, true)).toHaveLength(2);
    expect(errors(d, false)).toEqual([]);
    const unread = draft({ agent: { nodeType: "agent" }, fn: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "t_1" }] } });
    for (const signal of [true, false]) expect(errors(unread, signal)).toEqual([]);
    // Nor is a lookup Greenware can't judge: no gate is asked for, though no test runs through it (ORCHID-752).
    for (const signal of [true, false]) expect(errors(draft({ get: action("http-api", { method: lit("GET") }) }), signal)).toEqual([]);
  });
});

const twin = (args: string[]) => {
  const r = new ClayTwin(t.f.root, { workspaceName: "Acme (twin)", configHome: join(t.f.root, "clients/acme/.clay") }).exec(args, t.f.root, "signal")!;
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};
const verifyCall = (play: PlayRef, args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "verify", mode: "twin" });
/** What Clay shows a person, as `gw client read-only` reads it. */
const asPerson = (args: string[]): unknown => readToDeclare(t.f, "acme", "t_suppress")(args);
const refused = (r: { stderr: string }) => (JSON.parse(r.stderr) as { error: { code: string; message: string } }).error;
const WRITE = (from: string) => JSON.stringify({ nodeType: "tool", name: "Save the new employer", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record", inputMappingConfig: {
  entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": ref("{{domain}}"), "recordFields|selectedRecordFields": lit(["domain"]), "recordFields|domain": ref("{{domain}}"),
} }], incomingEdges: [{ sourceNode: from }] });

const TABLE = (from: string) => JSON.stringify({ nodeType: "tool", name: "Partner check", tools: [{ toolType: "clay_function", tableId: "function:t_suppress", inputMappingConfig: { domain: ref("{{domain}}") } }], incomingEdges: [{ sourceNode: from }] });
const ASK = (from: string) => JSON.stringify({ nodeType: "tool", name: "Ask the wiki", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "use-ai", inputMappingConfig: { useCase: lit("decision"), decisionConfig: lit("{}"), prompt: lit("Is it a partner?"), mcpServers: lit(["wiki"]) } }], incomingEdges: [{ sourceNode: from }] });
const CRM = (from: string) => JSON.stringify({ nodeType: "tool", name: "Create AE task", repTask: { title: "Call the champion" }, incomingEdges: [{ sourceNode: from }] });

/** Puts a step in the plan, so its approval says who gets what it sends. */
function planRow(ctx: StageContext, name: string, gets: string) {
  const file = join(ctx.dir, "plan.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/(\| Node \| Type \| Goes to \| Who gets it \|\n\|[-|]+\|\n)/, (head) => `${head}| ${name} | tool | — | ${gets} |\n`));
}

/** The signal play, built; `extra` is a step the plan has, and Build wires in. A Build the engine refuses runs again, without `extra` when `fixes`. */
async function built(id: string, extra?: { name: string; body: (from: string) => string; fixes?: boolean; unread?: true }) {
  t = tempFactory();
  // Clay never shows this table's columns, as with a table the login can't open.
  if (extra?.unread) injectFault(t.f.root, { command: "tables columns get", kind: "error", exitCode: 3, code: "auth_forbidden", message: "no access", times: 1000 });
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
    if (ctx.stage === "plan" && extra) {
      planRow(ctx, extra.name, extra.body === CRM ? "a Clay user" : extra.body === ASK ? "a system: the wiki" : extra.unread ? "a system: the partner table" : "nobody");
    }
    builds += ctx.stage === "build" ? 1 : 0;
    if (ctx.stage === "build" && extra && !(extra.fixes && builds > 1)) {
      const file = join(ctx.dir, "build.json");
      const b = JSON.parse(readFileSync(file, "utf8"));
      const node = twin(["workflows", "nodes", "create", b.workflowId, "--input", extra.body(b.nodes[0].id)]).nodeId;
      b.nodes.push({ id: node, name: extra.name, nodeType: "tool" });
      b.planDeltas.push({ kind: "edge-added", from: b.nodes[0].name, to: extra.name, reason: "the test wires it here" });
      writeFileSync(file, JSON.stringify(b));
    } else if (ctx.stage === "build" && extra) {
      const file = join(ctx.dir, "build.json");
      const b = JSON.parse(readFileSync(file, "utf8"));
      b.planDeltas.push({ kind: "node-dropped", node: extra.name, reason: "the test takes it out" });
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

  test("a step Greenware can't judge, with no gate, is no mistake: Build passes once, nothing invented runs through it, and Gate B lists it as not tested", async () => {
    const { play, runner } = await built("lookup", { name: "Ask the wiki", body: ASK });
    const b = await advance(t.f, play, { runner });
    expect(b).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(b.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["success"]);
    expect(loadMadeEvents(t.f, b)!.source).toBe("none");
    const lines = gateReviewLines(t.f, b, "B").map((l) => l.text).join("\n");
    expect(lines).toContain("Not proven by a test: 1 step that sends or writes, or that Greenware can't judge. Check it before you approve");
    expect(lines).not.toContain("Already ran in tests");
    expect(lines).toContain('  "Ask the wiki": may write or send (use-ai): Greenware can\'t prove it only reads. Once live, it runs for real people, whatever it does');
  });

  test("a real row that ran through a step Greenware can't judge: Gate B says so for each step, on a play an older gw brought there too, and again after another test", async () => {
    t = tempFactory();
    // As a gw from before the test guard (ORCHID-752) ran them, here and in the stage's own `gw`: only the rule about invented events was asked.
    const old = spyOn(testGuard, "testRefusal").mockImplementation((_, guard) => guard.also?.(guard.read) ?? null);
    process.env.BUN_OPTIONS = `--preload ${join(import.meta.dir, "helpers-before-guard.ts")}`;
    const scripted = new ScriptedRunner("lookalikes");
    const NAME = "DM the account's contact";
    const dm = (from: string) => JSON.stringify({ nodeType: "tool", name: NAME, tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "use-ai", inputMappingConfig: { useCase: lit("decision"), decisionConfig: lit('{"categories":[{"id":"sent"},{"id":"not_sent"}]}'), prompt: lit("Send this account's contact a Slack message"), mcpServers: lit(["slack"]) } }], incomingEdges: [{ sourceNode: from }] });
    const ids: string[] = [];
    const runner: Runner = { name: "scripted", runStage: async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "plan") planRow(ctx, NAME, "a system: Slack");
      if (ctx.stage === "build") {
        const file = join(ctx.dir, "build.json");
        const b = JSON.parse(readFileSync(file, "utf8"));
        // The first runs for every row; the second hangs off the first, so both do. The third is behind the live-run gate.
        const held = "Write to Audiences: held:pending_ae_review";
        for (const [name, from] of [[b.nodes[0].name, () => b.nodes[0].id], [NAME, () => ids[0]!], [held, () => b.nodes.find((n: { name: string }) => n.name === held).id]] as const) {
          ids.push(twin(["workflows", "nodes", "create", b.workflowId, "--input", dm(from())]).nodeId);
          b.nodes.push({ id: ids.at(-1), name: NAME, nodeType: "tool" });
          b.planDeltas.push({ kind: "edge-added", from: name, to: NAME, reason: "the test wires it here" });
        }
        writeFileSync(file, JSON.stringify(b));
      }
      return r;
    } };
    const play = createPlay(t.f, "acme", "lookalikes", { id: "dm" });
    await advance(t.f, play, { runner });
    acceptAllDefaults(t.f, play);
    await advance(t.f, play, { runner });
    decideGate(t.f, play, { gate: "A", decision: "approved", waiveGold: "No labelled history" });
    const b = await advance(t.f, play, { runner });
    expect(b).toMatchObject({ stage: "gate_b", status: "gate" });
    const shown = () => gateReviewLines(t.f, loadPlay(t.f, play), "B").map((l) => l.text.trim());
    const tested = new Set((JSON.parse(readFileSync(join(playDir(t.f, play), "verification.json"), "utf8")) as { runs: { rowId: string }[] }).runs.map((r) => r.rowId));
    const RUNS_LIVE = "Once live, it runs for real people, whatever it does";
    const WHY = "may write or send (use-ai): Greenware can't prove it only reads";
    const said = (rows: string) => `"${NAME}" (${ids[0]}): ${WHY}. Already ran in tests, for ${rows}: if it sends or changes anything, that has already happened. ${RUNS_LIVE}`;
    expect(tested.size).toBeGreaterThan(1);
    expect(shown()).toEqual(expect.arrayContaining([expect.stringMatching(/^Not proven by a test: \d steps that send or write, or that Greenware can't judge\. Check each before you approve/), said(`${tested.size} test rows`), said(`${tested.size} test rows`).replace(ids[0]!, ids[1]!)]));
    // Clay's record of each run lists the gated one as skipped, so nobody says that it ran.
    expect(shown()).toContain(`"${NAME}" (${ids[2]}): ${WHY}. ${RUNS_LIVE}`);

    // Brought here by a gw that kept no such list: it is read when a person opens the review.
    const forget = () => rmSync(join(playDir(t.f, play), ".greenware", "gate-review.json"));
    const opened = () => (reviewGate(t.f, play, "B"), shown());
    forget();
    expect(shown().join("\n")).toContain("Greenware hasn't read this draft's steps for Gate B yet");
    expect(opened()).toContain(said(`${tested.size} test rows`));

    // One of them is tested on its own while the play waits: the next review counts it.
    const wf = snapshotOf(t.f, b)!.workflowId;
    const run = twin(["workflows", "runs", "list", wf]).data[0].runId;
    expect(verifyCall(play, ["workflows", "nodes", "test", wf, ids[0]!, "--source-run", run]).exitCode).toBe(0);
    expect(opened()).toContain(said(`${tested.size} test rows and 1 test without a row`));

    // What ran stays said when it is no longer in the draft: a step that sends, and one Greenware couldn't judge.
    const task = twin(["workflows", "nodes", "create", wf, "--input", CRM(ids[0]!)]).nodeId;
    expect(verifyCall(play, ["workflows", "nodes", "test", wf, task, "--source-run", run]).exitCode).toBe(0);
    for (const id of [task, ids[1]!]) twin(["workflows", "nodes", "delete", wf, id]);
    forget();
    const gone = "It isn't in the draft any more";
    const listed = opened();
    const TASK_RAN = `"Create AE task": Already ran in tests, for 1 test without a row: whatever it sent has already gone out. As it was then, it creates a rep task. ${gone}`;
    expect(listed).toContain(TASK_RAN);
    // It is known to send, so it comes before the ones Greenware can't judge.
    expect(listed.indexOf(TASK_RAN)).toBeLessThan(listed.findIndex((l) => l.includes(ids[0]!)));

    // Clay no longer shows that one run: Gate B still names the step.
    const state = join(t.f.root, ".greenware", "twin", "state.json");
    const calls = () => readLedger(t.f, "acme").calls;
    const lost = calls().find((c) => c.leaves?.some((x) => x.id === task))!;
    expect(lost.leaves).toEqual([{ id: task, name: "Create AE task", why: "creates a rep task", sends: true }]);
    writeFileSync(state, readFileSync(state, "utf8").replaceAll(lost.started![0]!, "wfr_gone"));
    forget();
    expect(opened()).toEqual(expect.arrayContaining([
      `"Create AE task": May have run in a test Greenware can't see. As it was then, it creates a rep task. ${gone}`,
      "Greenware can't see all of 1 test run (not finished, or Clay didn't show it), so these steps may have run there too",
    ]));
    // This gw starts none of them again.
    old.mockRestore();
    delete process.env.BUN_OPTIONS;
    expect(refused(verifyCall(play, ["workflows", "nodes", "test", wf, ids[0]!, "--source-run", run])).code).toBe("test_writes_outside");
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
    injectFault(t.f.root, { command: "tables columns get", kind: "error", exitCode: 3, code: "auth_forbidden", message: "no access", times: 1000 });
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

  test("a table whose columns the client's plan doesn't show is asked for once, not again after a wait", async () => {
    const { play, wf } = await built("columns");
    const table = draft({ check: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_1", inputMappingConfig: {} }] } }, wf);
    const before = process.env.GW_CLAY_BIN;
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
      `"workflows graph") echo '${JSON.stringify(table)}';;`,
      `"workflows triggers") echo '{"id":"trg_1","triggerType":"audience_signal","workflowNodeId":"tn"}';;`,
      `"workflows get") echo '{"id":"${wf}","publishedSnapshotId":null}';;`,
      `"tables columns") echo '{"error":{"code":"plan_upgrade_required","message":"Enterprise only"}}' >&2; exit 1;;`,
      `"functions get") echo '{"id":"t_1"}';;`,
      `"workflows test-data"|"workflows runs") echo '{"data":[]}';;`,
      `"approvals get") echo '{"id":"aar_1","action":"workflows.runs.test","decision":null,"input":{"workflowId":"${wf}","input":{"inputs":[{"domain":"northwind.example"}]}}}';;`,
    ].join("\n"));
    t.f.config.clay = "live";
    try {
      expect(refused(manageTestData(t.f, play, { operation: "run", approvalId: "aar_1", confirmed: true })).message).toContain("whose columns Greenware couldn't read in Clay");
      expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n").filter((l) => l.startsWith("tables columns get"))).toHaveLength(1);
    } finally {
      if (before === undefined) delete process.env.GW_CLAY_BIN;
      else process.env.GW_CLAY_BIN = before;
    }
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

// The word a person gives fits what Clay answered then, and a read that failed is no answer (review of #340).
describe("a declaration while Clay changes its answer, or gives none", () => {
  const before = process.env.GW_CLAY_BIN;
  afterEach(() => {
    spy?.mockRestore();
    spy = undefined;
    if (before === undefined) delete process.env.GW_CLAY_BIN;
    else process.env.GW_CLAY_BIN = before;
  });
  let spy: ReturnType<typeof spyOn> | undefined;
  const NO = `echo '{"error":{"code":"auth_forbidden","message":"Enterprise only"}}' >&2; exit 3`;
  const shows = (...names: string[]) => `echo '${JSON.stringify({ data: names.map((name, i) => ({ type: "action", id: `f_${i}`, name, settings: { actionPackageId: "pkg_slack", actionKey: "slack-send-message" } })) })}'`;
  const FAILS = {
    "a timeout": "exit 81", "no connection": `echo '{"error":{"code":"network_error"}}' >&2; exit 5`, "a rate limit": `echo '{"error":{"code":"rate_limited"}}' >&2; exit 4`,
    "an expired login": `echo '{"error":{"code":"auth_expired"}}' >&2; exit 3`, "an answer that isn't one": "echo Bad gateway",
  };
  const calls = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n").filter(Boolean);
  const tests = () => calls().filter((l) => l.startsWith("workflows test-data run"));

  /** A play on a signal in live Clay whose draft calls these table functions; `clay` says how Clay answers for t_score. */
  async function scored(...first: string[]) {
    const { play, wf } = await built("score");
    const tables = [...first, "t_score"];
    const step = (id: string, from: string) => ({ from, nodeType: "tool", tools: [{ toolType: "clay_function", tableId: `function:${id}`, inputMappingConfig: {} }] });
    const graph = draft(Object.fromEntries(tables.map((id, i) => [`step_${id}`, step(id, i ? `step_${tables[i - 1]}` : "tn")])), wf);
    const now = (part: string) => join(t.f.root, `clay-${part}.sh`);
    const clay = (o: { columns?: string; function?: string }) => {
      if (o.columns) writeFileSync(now("columns"), o.columns);
      if (o.function) writeFileSync(now("function"), o.function);
    };
    clay({ columns: NO, function: `echo '{"id":"t_score","name":"Score"}'` });
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
      `"workflows graph") echo '${JSON.stringify(graph)}';;`,
      `"workflows triggers") echo '{"id":"trg_1","triggerType":"audience_signal","workflowNodeId":"tn"}';;`,
      `"workflows get") echo '{"id":"${wf}","publishedSnapshotId":null}';;`,
      `"tables columns") case "$4" in t_score) . "${now("columns")}";; *) ${NO};; esac;;`,
      `"functions get") case "$3" in t_score) . "${now("function")}";; *) echo '{"id":"'$3'"}';; esac;;`,
      `"workflows test-data") if [ "$3" = "run" ]; then n=$(grep -c "test-data run" "${t.f.root}/clay-calls.txt"); echo '{"data":[{"row":{"id":"tdi_1"},"run":{"id":"wfr_'$n'"}}]}'; elif [ "$3" = "list" ]; then echo '{"data":[{"id":"tdi_1","inputs":{"domain":"typed.example"},"origin":"manual"}]}'; else echo '{"data":[]}'; fi;;`,
      `"workflows runs") if [ "$3" = "get" ]; then echo '{"runId":"'$4'","workflow":{"id":"${wf}"},"status":"completed","dataCreditsUsed":0,"actionCreditsUsed":0,"nodes":[]}'; else echo '{"data":[]}'; fi;;`,
    ].join("\n"));
    t.f.config.clay = "live";
    const vouch = (id = "t_score") => declareReadOnly(t.f, "acme", id, { by: "pat", play: play.id, read: readToDeclare(t.f, "acme", id) });
    const run = () => clayx(["workflows", "test-data", "run", wf, "--rows", "tdi_1"], { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "verify", mode: "live" });
    return { play, wf, clay, vouch, run };
  }
  const errorOf = (r: { stderr: string }) => {
    const { code, message, details } = (JSON.parse(r.stderr) as { error: { code: string; message: string; details: { retryable: boolean; hint: string } } }).error;
    return { code, message, retryable: details.retryable, hint: details.hint };
  };

  test("what Clay says it doesn't show may be tested on a person's word, again and again; while a read fails it may not, and asking again is all it takes", async () => {
    const { clay, vouch, run } = await scored();
    expect(errorOf(run())).toMatchObject({ code: "test_writes_outside", retryable: false });
    vouch();
    for (let i = 0; i < 2; i++) expect(run().stderr).toBe("");
    expect(tests()).toHaveLength(2);
    const shown = { columns: NO, function: `echo '{"id":"t_score","name":"Score"}'` };
    for (const [part, fails] of [...Object.values(FAILS).map((x) => ["columns", x] as const), ["function", FAILS["an answer that isn't one"]] as const]) {
      clay({ ...shown, [part]: fails });
      const no = errorOf(run());
      expect(no).toMatchObject({ code: "test_writes_outside", retryable: true, hint: expect.stringContaining("Clay didn't answer one of the reads: retry once") });
      expect(no.message).toContain("Clay gave no answer about it just now");
      expect(no.message).not.toContain("gw client read-only");
      expect(vouch).toThrow("Clay gave no answer about t_score");
    }
    expect(tests()).toHaveLength(2);
    // The same answer as then: nobody is asked again.
    clay(shown);
    expect(run().stderr).toBe("");
    // Another no isn't that answer.
    clay({ columns: `echo '{"error":{"code":"not_found"}}' >&2; exit 6` });
    expect(errorOf(run())).toMatchObject({ code: "test_writes_outside", retryable: false });
  }, 40_000);

  test("once Clay has shown a Slack column, the word given before is over: when the read fails, and when Clay hides it again", async () => {
    const { play, clay, vouch, run } = await scored();
    vouch();
    expect(run().stderr).toBe("");
    clay({ columns: shows('Post to "Slack"') });
    expect(errorOf(run())).toMatchObject({ code: "test_writes_outside", message: expect.stringContaining("writes or sends outside Clay (slack-send-message)") });
    clay({ columns: FAILS["a timeout"] });
    expect(errorOf(run())).toMatchObject({ code: "test_writes_outside", retryable: true });
    clay({ columns: NO });
    const today = new Date().toISOString().slice(0, 10);
    const over = `A person said on ${today} that it only reads, when Clay showed none of its columns. Clay has since shown the column "Post to 'Slack'" (slack-send-message), so that answer is over`;
    expect(errorOf(run())).toMatchObject({ code: "test_writes_outside", message: expect.stringContaining(`${over}. If it only reads, say so with gw client read-only acme t_score --play ${play.id}`) });
    expect(tests()).toHaveLength(1);
    // Said again, knowing that, it counts again, until the next change.
    expect(vouch().changed).toBe(true);
    expect(run().stderr).toBe("");
    clay({ function: `echo '{"id":"t_score","name":"Score","updatedAt":"2026-12-25"}'` });
    expect(errorOf(run()).message).toContain("Clay has since shown an edit to the function itself");
    clay({ function: `echo '{"id":"t_score","name":"Score"}'` });
    expect(errorOf(run())).toMatchObject({ code: "test_writes_outside", retryable: false });
    expect(tests()).toHaveLength(2);
  }, 20_000);

  test("a change seen in one read ends the word although another read fails, and a step that sends decides anyway", async () => {
    const { play, clay, vouch, run } = await scored();
    vouch();
    clay({ columns: FAILS["a timeout"], function: `echo '{"id":"t_score","name":"Score and post"}'` });
    expect(errorOf(run())).toMatchObject({ code: "test_writes_outside", retryable: true });
    clay({ columns: NO, function: `echo '{"id":"t_score","name":"Score"}'` });
    expect(errorOf(run())).toMatchObject({ code: "test_writes_outside", retryable: false });
    expect(loadReadOnly(t.f, "acme").functions).toMatchObject([{ id: "t_score", play: play.id, ended: { shown: "an edit to the function itself" } }]);
  }, 20_000);

  test("six slow functions before it use up the test's 30 seconds: it was never read, so the word doesn't count", async () => {
    const slow = ["t_a1", "t_a2", "t_a3", "t_a4", "t_a5", "t_a6"];
    const { clay, vouch, run } = await scored(...slow);
    for (const id of [...slow, "t_score"]) vouch(id);
    expect(run().stderr).toBe("");
    // Since then somebody has put a Slack column in it.
    clay({ columns: shows("Tell sales") });
    const from = calls().length;
    const real = Date.now.bind(Date);
    // Each read of a function takes three seconds.
    spy = spyOn(Date, "now").mockImplementation(() => real() + 3_000 * calls().slice(from).filter((l) => /^(?:tables columns|functions) get/.test(l)).length);
    const no = errorOf(run());
    expect(no).toMatchObject({ code: "test_writes_outside", retryable: true });
    expect(no.message).toContain("Clay gave no answer about it just now");
    expect(calls().slice(from).some((l) => l.includes("t_score"))).toBe(false);
    expect(tests()).toHaveLength(1);
    // Read in time, it is refused for what it is.
    spy.mockRestore();
    expect(errorOf(run())).toMatchObject({ code: "test_writes_outside", message: expect.stringContaining("Tell sales") });
  }, 20_000);

  test("Verify's own events: a moment's trouble costs nothing, and a longer one leaves them out with the reason instead of stopping the play", async () => {
    const { play, clay, vouch } = await scored();
    vouch();
    const flag = join(t.f.root, "failed-once");
    clay({ columns: `if [ -e "${flag}" ]; then ${NO}; else touch "${flag}"; exit 5; fi` });
    addMadeEvents(t.f, loadPlay(t.f, play));
    expect(existsSync(flag)).toBe(true);
    expect(loadMadeEvents(t.f, play)!).toMatchObject({ source: "sample" });
    clay({ columns: "exit 5" });
    expect(addMadeEvents(t.f, loadPlay(t.f, play))).toBeNull();
    const { source, why } = loadMadeEvents(t.f, play)!;
    expect([source, why]).toEqual(["none", expect.stringContaining("Clay gave no answer about it just now")]);
    expect(testableCommand("acme/score", why)).toBe('gw reject acme/score --gate B --to verify --comment "test it now"');
  }, 20_000);
});

// Review scene 4, on a play without a signal: its tests run on real records, and a row an agent types isn't one.
describe("a play that listens to no signal", () => {
  /** From now on Clay doesn't say what any table function does. */
  const hideColumns = () => injectFault(t.f.root, { command: "tables columns get", kind: "error", exitCode: 3, code: "auth_forbidden", message: "no access", times: 1000 });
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

  // Security review of #340: a step test that reused a run of a typed row was never looked at.
  describe("a step test on a finished run holds that run's data", () => {
    const started = (r: { stderr: string; json?: unknown }) => {
      expect(r.stderr).toBe("");
      return (r.json as { runId?: string }).runId ?? extractTestRuns(r.json)[0]!.runId;
    };
    /** A draft that writes nothing, a run on it, and only then the two steps that write. */
    async function reused(id: string) {
      const x = await lookalikes(id);
      declareReadOnly(t.f, "acme", "t_suppress", { play: id, read: asPerson });
      const add = (body: (from: string) => string) => twin(["workflows", "nodes", "create", x.wf, "--input", body(x.first())]).nodeId as string;
      const settle = (run: string) => (verifyCall(x.play, ["workflows", "runs", "get", run, "--wait", "5"]), run);
      const step = (node: string, ...how: string[]) => verifyCall(x.play, ["workflows", "nodes", "test", x.wf, node, ...how]);
      return { ...x, add, step, ran: (row: string) => settle(started(x.run(row))), again: (...how: string[]) => settle(started(step(x.first(), ...how))) };
    }

    test("a row an agent typed: the task isn't created and nothing is saved to Audiences, as with the row itself", async () => {
      const x = await reused("reused");
      const row = x.type({ domain: "typed.example" });
      const run = x.ran(row);
      const save = x.add(WRITE);
      expect(refused(x.run(row)).code).toBe("made_event_write");
      // Nothing live starts from Audiences here, so only whose data it is keeps the save out.
      expect(refused(x.step(save, "--inputs", '{"domain":"typed.example"}')).message).toContain("The inputs were typed for this test");
      for (const more of [[], ["--from-here"]]) expect(refused(x.step(save, "--source-run", run, ...more))).toMatchObject({ code: "made_event_write", message: expect.stringContaining(`The run it reuses (${run}) holds a row that an agent typed`) });
      // A step that acts outside Clay is never tested alone, whatever it would run on.
      const task = x.add(CRM);
      expect(refused(x.step(task, "--source-run", run)).code).toBe("test_writes_outside");
      // A step that only reads goes on testing on it.
      expect(x.step(x.first(), "--source-run", run).stderr).toBe("");
    });

    test("a run started with typed inputs, and one that reused such a run, however far back", async () => {
      const x = await reused("chain");
      const typed = x.again("--inputs", '{"domain":"typed.example"}');
      const second = x.again("--source-run", typed);
      const third = x.again(`--source-run=${second}`);
      const fromRow = x.again("--source-run", x.ran(x.type({ domain: "typed.example" })));
      const save = x.add(WRITE);
      for (const run of [typed, second, third]) expect(refused(x.step(save, "--source-run", run))).toMatchObject({ code: "made_event_write", message: expect.stringContaining(`The run it reuses (${typed}) was started with typed inputs`) });
      expect(refused(x.step(save, "--source-run", fromRow)).message).toContain("holds a row that an agent typed");
    });

    test("a run Greenware has no record of: started in Clay, or by another play", async () => {
      const x = await reused("unknown");
      const row = x.type({ domain: "typed.example" });
      const id = extractTestRuns(twin(["workflows", "test-data", "run", x.wf, "--rows", row]))[0]!.runId;
      // Reading it isn't a record of who started it.
      verifyCall(x.play, ["workflows", "runs", "get", id, "--wait", "5"]);
      verifyCall(x.play, ["workflows", "runs", "list", x.wf]);
      expect(refused(x.step(x.add(WRITE), "--source-run", id))).toMatchObject({ code: "made_event_write", message: expect.stringContaining(`Greenware has no record of what the run it reuses (${id}) ran on`) });
    });

    test("a real record's run and a person's own row go on as before, also through a run that reused one; a failed read of the rows is asked again", async () => {
      const x = await reused("real");
      const seeded = (twin(["workflows", "test-data", "seed", x.wf]).data as { id: string; origin: string }[]).find((r) => r.origin === "record")!.id;
      const mine = (manageTestData(t.f, x.play, { operation: "add", rows: JSON.stringify([{ inputs: { domain: "mine.example" } }]), confirmed: false }).json as { data: { id: string }[] }).data[0]!.id;
      const runs = [seeded, mine].map(x.ran);
      runs.push(x.again("--source-run", runs[0]!));
      const save = x.add(WRITE);
      const task = x.add(CRM);
      for (const run of runs) {
        expect(x.step(save, "--source-run", run).stderr).toBe("");
        // Whatever else refuses it, it isn't that the data was invented.
        expect(x.step(task, "--source-run", run).stderr).not.toContain("made_event_write");
      }
      // The typed inputs win over the real run they are sent with.
      expect(refused(x.step(save, "--source-run", runs[0]!, "--inputs", '{"domain":"typed.example"}')).message).toContain("The inputs were typed for this test");
      injectFault(t.f.root, { command: "workflows test-data list", kind: "error", exitCode: 2, code: "bad", message: "no", times: 1 });
      expect(refused(x.step(save, "--source-run", runs[0]!)).code).toBe("made_event_unverifiable");
      clearFaults(t.f.root);
      expect(x.step(save, "--source-run", runs[0]!).stderr).toBe("");
    });

    test("a run that a held request started is known by what the request held: a real record's goes on, and an agent's row or inputs stay refused", async () => {
      const x = await reused("held-run");
      const real = (twin(["workflows", "test-data", "seed", x.wf]).data as { id: string; origin: string }[]).find((r) => r.origin === "record")!.id;
      const realRun = x.ran(real);
      const newest = () => (twin(["workflows", "runs", "list", x.wf]).data as { runId: string }[]).map((r) => r.runId);
      /** Starts a run by approving a request Clay held it on, and returns its id. */
      const approved = (id: string, command: string[], how: "person" | "build") => {
        const config = loadTwinConfig(t.f.root);
        config.requests[id] = { args: ["workflows", ...command], cwd: t.f.root, action: command[0] === "nodes" ? "workflows.nodes.test" : "workflows.test-data.run", workflowId: x.wf, decision: null };
        saveTwinConfig(t.f.root, config);
        // The receipt gw writes when Clay holds a call: what an approval runs is read from it, never from Clay's request.
        appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ ts: new Date().toISOString(), play: refString(x.play), stage: how === "person" ? "human" : "build", mode: "twin", args: ["workflows", ...command], class: "spend", exitCode: 1, denied: null, started: [], heldRequest: id })}\n`);
        const before = newest();
        const r = how === "person" ? manageTestData(t.f, x.play, { operation: "run", approvalId: id, confirmed: true }) : clayx(["approvals", "approve", id], { factory: t.f, client: loadClient(t.f, "acme"), play: x.play, stage: "build", mode: "twin" });
        expect(r.stderr).toBe("");
        const run = newest().find((n) => !before.includes(n))!;
        verifyCall(x.play, ["workflows", "runs", "get", run, "--wait", "5"]);
        return run;
      };
      const step = (...how: string[]) => ["nodes", "test", x.wf, x.first(), ...how];
      const row = (id: string) => ["test-data", "run", x.wf, "--rows", id];
      const fine = [approved("aar_step", step("--source-run", realRun), "build"), approved("aar_row", row(real), "person")];
      const typed = approved("aar_rowtyped", row(x.type({ domain: "typed.example" })), "person");
      const inputs = approved("aar_inputs", step("--inputs", '{"domain":"typed.example"}'), "build");
      const save = x.add(WRITE);
      for (const run of fine) expect(x.step(save, "--source-run", run).stderr).toBe("");
      expect(refused(x.step(save, "--source-run", typed)).message).toContain("holds a row that an agent typed");
      expect(refused(x.step(save, "--source-run", inputs)).code).toBe("made_event_write");
    });

    // Security review of #347: the request showed the reused run and not what was typed beside it, so typed data was saved.
    describe("what a held test runs on is what its own command said, not what Clay's request shows", () => {
      /** Build's own tests of one step, held by Clay, on a run of a real record. */
      async function holding(id: string) {
        const x = await reused(id);
        // A last step that only reads: a held test that reuses a run is judged with everything after its step.
        const look = x.add((from) => JSON.stringify({ name: "Read the domain", nodeType: "code", code: "return {}", incomingEdges: [{ sourceNode: from }] }));
        const real = x.ran((twin(["workflows", "test-data", "seed", x.wf]).data as { id: string; origin: string }[]).find((r) => r.origin === "record")!.id);
        const build = { factory: t.f, client: loadClient(t.f, "acme"), play: x.play, stage: "build" as const, mode: "twin" as const };
        const hold = (how: string[], node = look) => {
          injectFault(t.f.root, { command: "workflows nodes test", kind: "approval_required" });
          const r = clayx(["workflows", "nodes", "test", x.wf, node, ...how], build);
          clearFaults(t.f.root);
          return /aar_[A-Za-z0-9]+/.exec(r.stderr)![0];
        };
        const approve = (request: string) => clayx(["approvals", "approve", request], build);
        /** Approves it and returns the run it started. */
        const ran = (request: string) => {
          const runs = () => (twin(["workflows", "runs", "list", x.wf]).data as { runId: string }[]).map((r) => r.runId);
          const before = runs();
          expect(approve(request).stderr).toBe("");
          const run = runs().find((r) => !before.includes(r))!;
          verifyCall(x.play, ["workflows", "runs", "get", run, "--wait", "5"]);
          return run;
        };
        /** Changes Greenware's own line of a held call. */
        const change = (request: string, edit: (line: Record<string, unknown>) => object) => {
          const path = ledgerPath(t.f, "acme");
          const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
          writeFileSync(path, `${lines.map((l) => (l.heldRequest === request ? edit(l) : l)).map((l) => JSON.stringify(l)).join("\n")}\n`);
        };
        return { ...x, look, real, hold, approve, ran, change };
      }

      test("typed inputs beside a real run: nothing that reuses the run is saved, and the same test without them still is", async () => {
        const x = await holding("held-typed");
        writeFileSync(join(playDir(t.f, x.play), "typed.json"), '{"domain":"typed.example"}');
        const request = x.hold(["--source-run", x.real, "--inputs", '{"domain":"typed.example"}']);
        // This is the hole: Clay's request doesn't say that anything was typed.
        expect(JSON.stringify(twin(["approvals", "get", request]))).not.toContain("inputs");
        const typed = [request, x.hold(["--source-run", x.real, "--inputs", "typed.json"])].map(x.ran);
        const fine = x.ran(x.hold(["--source-run", x.real]));
        const save = x.add(WRITE);
        for (const run of typed) expect(refused(x.step(save, "--source-run", run))).toMatchObject({ code: "made_event_write", message: expect.stringContaining(`The run it reuses (${run}) was started with typed inputs`) });
        expect(x.step(save, "--source-run", fine).stderr).toBe("");
      });

      test("a line of an older gw, and one that says something else: what was typed is unknown, so it counts as typed", async () => {
        const x = await holding("held-unknown");
        const lost = x.hold(["--source-run", x.real]);
        x.change(lost, ({ heldRequest: _, ...l }) => l);
        const other = x.hold(["--source-run", x.real]);
        x.change(other, (l) => ({ ...l, args: ["workflows", "nodes", "test", x.wf, x.look, "--source-run", "wfr_other"] }));
        const nobody = [lost, other].map(x.ran);
        const save = x.add(WRITE);
        for (const run of nobody) expect(refused(x.step(save, "--source-run", run))).toMatchObject({ code: "made_event_write", message: expect.stringContaining("was started with typed inputs") });
      });
    });

    test("a step test Clay held: approving it is judged the same, by an agent and by a person", async () => {
      const x = await reused("held-step");
      const real = x.ran((twin(["workflows", "test-data", "seed", x.wf]).data as { id: string; origin: string }[]).find((r) => r.origin === "record")!.id);
      const typed = x.ran(x.type({ domain: "typed.example" }));
      const save = x.add(WRITE);
      const read = (args: string[]) => verifyCall(x.play, args).json;
      const judge = (sourceRun: string | undefined, human: boolean, command = "approvals approve") => madeEventRefusal(t.f, x.play, { command, workflowId: x.wf, nodeId: save, ...(sourceRun ? { sourceRun } : {}), fromHere: true, human }, read);
      for (const human of [false, true]) {
        expect(judge(typed, human)).toMatchObject({ code: "made_event_write", retryable: false });
        expect(judge("wfr_elsewhere", human)).toMatchObject({ code: "made_event_write" });
        // Clay's request says neither what was typed nor which run it reuses.
        expect(judge(undefined, human)).toMatchObject({ code: "made_event_write" });
      }
      // A person's own test of a step is their call.
      expect(judge(typed, true, "workflows nodes test")).toBeNull();
      // Through Clay itself: the request was made while the step only read, and the draft has changed since.
      const hold = (id: string, run: string) => {
        const config = loadTwinConfig(t.f.root);
        config.requests[id] = { args: ["workflows", "nodes", "test", x.wf, save, "--source-run", run], cwd: t.f.root, action: "workflows.nodes.test", workflowId: x.wf, decision: null };
        saveTwinConfig(t.f.root, config);
        // What gw keeps when Clay holds a call: an approval runs that one.
        appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ ts: new Date().toISOString(), play: `acme/${x.play.id}`, stage: "build", mode: "twin", args: config.requests[id]!.args, class: "spend", exitCode: 1, denied: null, heldRequest: id })}\n`);
        return id;
      };
      const approve = (id: string) => clayx(["approvals", "approve", id], { factory: t.f, client: loadClient(t.f, "acme"), play: x.play, stage: "build", mode: "twin" });
      expect(refused(approve(hold("aar_typed", typed)))).toMatchObject({ code: "made_event_write", message: expect.stringContaining("holds a row that an agent typed") });
      expect(loadTwinConfig(t.f.root).requests.aar_typed!.decision).toBeNull();
      expect(approve(hold("aar_real", real)).stderr).toBe("");
      // A held run of the whole draft that reuses another run names no row.
      expect(madeEventRefusal(t.f, x.play, { command: "approvals approve", workflowId: x.wf, sourceRun: typed, fromHere: true, human: false }, read)).toMatchObject({ code: "made_event_write" });
    });
  });
});
