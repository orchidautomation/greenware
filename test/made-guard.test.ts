/**
 * No invented fact on a real record (ORCHID-739): Greenware reads the draft itself before it makes a signal event and
 * again before Clay runs one, and a write it can't rule out keeps real people out of the test.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { addMadeEvents } from "../src/core/made-events.ts";
import { draftWrites, eventRule, loadMadeEvents } from "../src/core/made-guard.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { manageTestData } from "../src/core/test-data.ts";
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
  return args[1] === "graph" ? fn.graph : args[1] === "snapshots" ? { data: [{ id: "s2" }] } : { publishedSnapshotId: fn.published ?? "s2" };
};
const none = () => undefined;
const rule = (graph: unknown, switches: Parameters<typeof eventRule>[2] = [], read: (a: string[]) => unknown = none) => eventRule(graph, ["trg_1", "tn"], switches, read);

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
    expect(rule(draft({ set: action("update-audiences-record") }))).toMatchObject({ use: "sample", why: expect.stringContaining('"set" writes to Audiences') });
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
    expect(rule(call("wf_fn"), [], functions({ wf_fn: { ...reads, published: "s1" } })).use).toBe("sample");
    expect(rule(call("wf_fn")).use).toBe("sample");
    expect(rule(call("wf_a"), [], functions({ wf_a: { graph: draft({ again: { nodeType: "subworkflow_call", subworkflowId: "wf_a" } }, "wf_a") } })).use).toBe("sample");
    expect(rule(draft({ table: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_1", inputMappingConfig: {} }] } }))).toMatchObject({ use: "sample", why: expect.stringContaining("calls a function that Greenware can't read") });
  });

  test("an unknown step, an agent and a send count as writes", () => {
    for (const body of [{ nodeType: "teleport" }, {}, { nodeType: "agent" }, { nodeType: "tool", message: { to: "x" } }, action("http-api")]) expect(rule(draft({ odd: body as Body })).use).toBe("sample");
  });

  test("a declared write switch: off allows a real record; on, missing or read from the row doesn't", () => {
    const switches = [{ function: "t_crm", writesWhen: { Production: true }, label: "x" }];
    const call = (value?: object) => draft({ crm: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_crm", inputMappingConfig: value ? { Production: value } : {} }] } });
    expect(rule(call(lit(false)), switches)).toEqual({ use: "records" });
    for (const v of [lit(true), lit("false"), ref("{{production}}"), undefined]) expect(rule(call(v), switches).use).toBe("sample");
    expect(rule(call(lit(false))).use).toBe("sample"); // nobody declared it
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

  test("a rules route on a declared switch reads the switch's value in the draft, not its name", () => {
    const switches = [{ function: "t_crm", writesWhen: { sends_enabled: true }, label: "x" }];
    const g = (value: object) => {
      const d = gated(lit("live"), { condition: { type: "BinOp", dataPath: ["sends_enabled"], operator: "True" } });
      Object.assign(d.nodes[1]!, { inputMappingConfig: { sends_enabled: value } });
      return d;
    };
    expect(rule(g(lit(false)), switches).use).toBe("records");
    for (const v of [lit(true), lit("false"), ref("{{sends_enabled}}")]) expect(rule(g(v), switches).use).toBe("none");
    expect(rule(g(lit(false))).use).toBe("none");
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
    expect(rule(lost).use).toBe("sample");
    for (const g of [undefined, {}, { nodes: [] }, { summary: { edges: [] }, nodes: [null] }, { summary: {}, nodes: [] }]) {
      expect(rule(g).use).toBe("sample");
      expect(draftWrites(g, null, [], none)).not.toEqual([]);
    }
  });
});

const twin = (args: string[]) => {
  const r = new ClayTwin(t.f.root, { workspaceName: "Acme (twin)", configHome: join(t.f.root, "clients/acme/.clay") }).exec(args, t.f.root, "signal")!;
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};
const verifyCall = (play: PlayRef, args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "verify", mode: "twin" });
const refused = (r: { stderr: string }) => (JSON.parse(r.stderr) as { error: { code: string; message: string } }).error;
const WRITE = (from: string) => JSON.stringify({ nodeType: "tool", name: "Save the new employer", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record", inputMappingConfig: {
  entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": ref("{{domain}}"), "recordFields|selectedRecordFields": lit(["domain"]), "recordFields|domain": ref("{{domain}}"),
} }], incomingEdges: [{ sourceNode: from }] });

/** The signal play, built; `ungated` has Build leave a write nothing holds off. */
async function built(id: string, ungated = false) {
  t = tempFactory();
  const scripted = new ScriptedRunner("signal");
  const prompts: Record<string, string> = {};
  const runner: Runner = { name: "scripted", runStage: async (ctx: StageContext) => {
    prompts[ctx.stage] = ctx.prompt;
    if (ctx.stage === "verify" && ctx.prompt.includes("## No signal events to test on")) {
      const contract = JSON.parse(readFileSync(join(ctx.dir, "contract.json"), "utf8")) as { assertions: { id: string }[] };
      writeFileSync(join(ctx.dir, "verification.json"), JSON.stringify({ snapshotId: snapshotOf(t.f, loadPlay(t.f, ctx.play))!.snapshotId, runs: [], realRecordsTested: 0, verdicts: contract.assertions.map((a) => ({ id: a.id, status: "unverified", evidence: "no made-up event was run" })) }));
      writeFileSync(join(ctx.dir, "verification.md"), "# V\n\n## Summary\nx\n\n## Assertions\nx\n\n## Real records tested\n0\n\n## Cost observed\n0\n\n## Fix list\nNone.\n");
      return { ok: true };
    }
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "build" && ungated) {
      const file = join(ctx.dir, "build.json");
      const b = JSON.parse(readFileSync(file, "utf8"));
      const node = twin(["workflows", "nodes", "create", b.workflowId, "--input", WRITE(b.nodes[0].id)]).nodeId;
      b.nodes.push({ id: node, name: "Save the new employer", nodeType: "tool" });
      b.planDeltas.push({ kind: "node-added", node: "Save the new employer", reason: "saves what the signal reported to the record" });
      writeFileSync(file, JSON.stringify(b));
    }
    return r;
  } };
  const play = createPlay(t.f, "acme", "lookalikes", { id });
  await advance(t.f, play, { runner });
  acceptAllDefaults(t.f, play);
  await advance(t.f, play, { runner });
  decideGate(t.f, play, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history to hold out" });
  const s = await advance(t.f, play, { runner, maxSteps: 1 });
  expect(s).toMatchObject({ stage: "verify" });
  return { play, runner, prompts, wf: snapshotOf(t.f, s)!.workflowId };
}

describe("on simulated Clay", () => {
  test("a write the draft doesn't hold off: no event is sent, the play goes on, and Gate B says why and what to do", async () => {
    const { play, runner, prompts, wf } = await built("open", true);
    const b = await advance(t.f, play, { runner });
    expect(b).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(twin(["workflows", "test-data", "list", wf]).data).toEqual([]);
    expect(prompts.verify).toContain('The step "Save the new employer" writes to Audiences');
    const note = 'Greenware sent no made-up signal event: The step "Save the new employer" writes to Audiences, and the tested draft doesn\'t hold it off, so a test would save a made-up person or company. What only such an event can show is not proven.';
    expect(readFileSync(join(playDir(t.f, play), "verification.md"), "utf8")).toContain(note);
    const lines = gateReviewLines(t.f, b, "B").map((l) => l.text).join("\n");
    expect(lines).toContain(note);
    expect(lines).toContain("gw reject acme/open --gate B --to build --comment");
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
    const { play, wf } = await built("typed", true);
    const add = verifyCall(play, ["workflows", "test-data", "add", wf, "--rows", JSON.stringify([{ inputs: { fields: { recordId: 101 }, signal: { type: "News" } }, label: "Greenware made aaaaaa-1: sample" }])]);
    const id = (add.json as { data: { id: string }[] }).data[0]!.id;
    expect(refused(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", id])).code).toBe("made_event_write");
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
    expect(refused(verifyCall(play, ["workflows", "test-data", "run", wf, "--rows", row])).code).toBe("made_event_unverifiable");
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
    twin(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "agent", name: "Research", agentPrompt: "x", incomingEdges: [{ sourceNode: twin(["workflows", "graph", "get", wf]).summary.nodes[0].id }] })]);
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
      `"workflows triggers") echo '{"id":"trg_1","triggerType":"audience_signal","workflowNodeId":"tn"}';;`,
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
      `"workflows triggers") echo '{"id":"trg_1","triggerType":"audience_signal","workflowNodeId":"tn"}';;`,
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
