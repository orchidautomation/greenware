import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "../src/clay/classes.ts";
import { clayx, EXIT_DENIED } from "../src/clay/clayx.ts";
import known from "../src/clay/commands.json" with { type: "json" };
import { cachedSnapshots, RUNS, type TestCall, type TestGuard, testRefusal } from "../src/core/test-guard.ts";
import { ClayTwin, outsideCallsPath } from "../src/clay/twin.ts";
import type { DraftFacts, ReadJson } from "../src/core/draft-reach.ts";
import { loadTwinConfig, saveTwinConfig } from "../src/clay/twin-faults.ts";
import { loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import type { DoorSwitch } from "../src/core/golive.ts";
import { advance } from "../src/core/engine.ts";
import { type JudgedStep, readLedger } from "../src/core/ledger.ts";
import { decideGate } from "../src/core/gates.ts";
import { ungatedWrites } from "../src/core/made-guard.ts";
import { signRecord } from "../src/core/integrity.ts";
import { whatClayShows } from "../src/core/read-only-functions.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/**
 * The promise (ORCHID-752): no test gw starts can send a message, enroll a contact or write outside Clay. The first half
 * runs whole drafts on simulated Clay through clayx; the second judges graphs directly, with Clay's answers written here.
 */
setDefaultTimeout(60_000);

type Json = Record<string, any>;
let t: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

const lit = (value: unknown) => ({ type: "static", value });
const ref = (expression: string) => ({ type: "reference", expression });
const pin = (sourceNodeId: string, sourcePath: string) => ({ type: "string", sourceNodeId, sourcePath });
const action = (actionKey: string, inputMappingConfig: object = { domain: ref("{{domain}}") }, actionPackageId = "pkg_clay") => ({ toolType: "clay_action", actionKey, actionPackageId, inputMappingConfig });
/** The outside actions these drafts use, as Clay's own catalog names them, so a run of one would really be recorded. */
const recorded = (JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "twin", "recorded-handoff-actions.json"), "utf8")) as { actions: Json[] }).actions;
const SLACK = "send-message-to-channel-botname";
const real = (key: string) => (key === SLACK ? action(key, { targetSlackChannel: lit("C0TEST"), summary: ref("{{domain}}") }, packageOf(key)) : key === "create-object" ? action(key, { object_type: lit("Task") }, packageOf(key)) : action(key));
const packageOf = (key: string) => recorded.find((a) => a.actionKey === key)!.packageId as string;
const LIVE = { rules: [{ id: "live", name: "live", condition: { type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" } }] };

// ---------- Whole drafts, through clayx on simulated Clay ----------

function draft() {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "Test guard");
  const build = { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "build" as const, mode: "twin" as const };
  const verify = { ...build, stage: "verify" as const };
  const must = (...args: string[]) => {
    const r = clayx(args, build);
    if (r.exitCode !== 0) throw new Error(`${args.slice(0, 3).join(" ")} → ${r.exitCode}: ${r.stderr}`);
    return r.json as Json;
  };
  const wf = must("workflows", "create", "--name", "Guarded").id as string;
  const start = must("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: { type: "object", properties: { domain: { type: "string" }, run_mode: { type: "string" } } } })).workflowNodeId as string;
  const node = (name: string, spec: object, from: string = start, edge: object = {}) => must("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name, ...spec, incomingEdges: [{ sourceNode: from, ...edge }] })).nodeId as string;
  const tool = (name: string, key: string, from: string = start, edge: object = {}) => node(name, { nodeType: "tool", tools: [real(key)] }, from, edge);
  const row = () => (clayx(["workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"domain":"a.example","run_mode":"live"}}]'], verify).json as Json).data[0].id as string;
  const settle = (id: string) => { for (let i = 0; i < 10; i++) if ((clayx(["workflows", "runs", "get", id], verify).json as Json).status !== "running") return; };
  return { f: t.f, play, build, verify, must, wf, start, node, tool, row, settle };
}
const errorOf = (r: { stderr: string }) => JSON.parse(r.stderr.trim()).error as { code: string; message: string; details: Json };
const outsideCalls = () => (existsSync(outsideCallsPath(t!.f.root)) ? readFileSync(outsideCallsPath(t!.f.root), "utf8").trim().split("\n").filter(Boolean) : []);

test("a draft with a CRM write and a Slack step: every command that would run them is refused, and nothing leaves Clay", () => {
  const d = draft();
  const enrich = d.tool("Company", "enrich-company");
  const row = d.row();
  const first = d.must("workflows", "nodes", "test", d.wf, enrich, "--inputs", '{"domain":"a.example"}').runId as string;
  d.settle(first);
  const crm = d.tool("Create task", "create-object", enrich);
  const slack = d.tool("Tell the AE", SLACK, crm);
  const config = loadTwinConfig(d.f.root);
  const hold = (id: string, name: string, args: string[]) => { config.requests[id] = { args, cwd: d.f.root, action: name, workflowId: d.wf, decision: null }; };
  hold("aar_node", "workflows.nodes.test", ["workflows", "nodes", "test", d.wf, crm, "--inputs", "{}"]);
  hold("aar_source", "workflows.nodes.test", ["workflows", "nodes", "test", d.wf, enrich, "--source-run", first]);
  saveTwinConfig(d.f.root, config);

  const calls: [typeof d.build | typeof d.verify, string[]][] = [
    [d.verify, ["workflows", "test-data", "run", d.wf, "--rows", row]],
    [d.verify, ["workflows", "runs", "test", d.wf, "--inputs", '{"domain":"a.example"}']],
    [d.verify, ["workflows", "runs", "test", d.wf, "--inputs", "{}", "--live"]],
    [d.build, ["workflows", "nodes", "test", d.wf, crm, "--inputs", '{"domain":"a.example"}']],
    [d.build, ["workflows", "nodes", "test", d.wf, slack, "--source-run", first]],
    [d.build, ["workflows", "nodes", "test", d.wf, enrich, "--source-run", first, "--from-here"]],
    [d.verify, ["workflows", "nodes", "test", d.wf, slack, "--inputs", "{}"]],
    [d.build, ["approvals", "approve", "aar_node"]],
    [d.build, ["approvals", "approve", "aar_source"]],
    [d.verify, ["workflows", "actions", "test", packageOf(SLACK), SLACK, "--inputs", "{}"]],
    [d.verify, ["workflows", "runs", "rerun", d.wf, first]],
    [d.verify, ["routines", "runs", "start", "rt_1", "--inputs", "{}"]],
  ];
  for (const [o, args] of calls) expect([args.join(" "), clayx(args, o).exitCode === 0]).toEqual([args.join(" "), false]);
  for (const [o, args] of calls.filter(([, a]) => !a.includes("--live") && !["actions", "rerun", "runs"].some((w) => a[1] === w && a[2] !== "test" || a[2] === "rerun" || a[1] === "actions"))) {
    const e = errorOf(clayx(args, o));
    expect([args.join(" "), e.code]).toEqual([args.join(" "), "test_writes_outside"]);
  }
  expect(outsideCalls()).toEqual([]);

  // The refusal says which step, what it does, and how to go on without a person.
  const r = clayx(["workflows", "test-data", "run", d.wf, "--rows", row], d.verify);
  const e = errorOf(r);
  expect(r.exitCode).toBe(EXIT_DENIED);
  expect(e.message).toContain(`the step "Create task" (${crm}), which writes or sends outside Clay (create-object)`);
  expect(e.message).toContain(`the step "Tell the AE" (${slack}), which writes or sends outside Clay (${SLACK})`);
  expect(e.details.outsideSteps.map((s: Json) => s.id)).toEqual([crm, slack]);
  expect(e.details.testInstead).toEqual([`gw clay workflows nodes test ${d.wf} ${enrich} --inputs '<json>'`, `gw clay workflows nodes get ${d.wf} ${crm}`, `gw clay workflows nodes get ${d.wf} ${slack}`]);
  expect(e.details.hint).toContain("not run for real");
  // Both say what verify.md says about the live-run check.
  expect(e.details.hint).toContain("off only when the draft itself fixes that value, not when the row or a workflow input decides it");
  expect(errorOf(clayx(["workflows", "nodes", "test", d.wf, slack, "--inputs", "{}"], d.verify)).details.hint).toContain("A test of one step skips the live-run check before a write, so never test the writing step itself");
  // Each of those commands works as written, so Verify needs nobody.
  expect(clayx(["workflows", "nodes", "test", d.wf, enrich, "--inputs", '{"domain":"a.example"}'], d.verify).exitCode).toBe(0);
  const shown = clayx(["workflows", "nodes", "get", d.wf, slack], d.verify);
  expect(JSON.stringify(shown.json)).toContain(SLACK);
  expect(outsideCalls()).toEqual([]);
});

test("the simulator's record of outside calls does fill when nothing guards a write", async () => {
  const d = draft();
  const slack = d.tool("Tell the AE", SLACK);
  expect(new ClayTwin(d.f.root).exec(["workflows", "nodes", "test", d.wf, slack, "--inputs", "{}"], d.f.root)!.exitCode).toBe(0);
  expect(outsideCalls()).toHaveLength(1);
});

test("a plain enrichment draft tests as before, whole, from the middle and one step at a time", () => {
  const d = draft();
  const company = d.tool("Company", "enrich-company");
  const score = d.node("Score", { nodeType: "code", code: "def handler(context):\n    return {'ok': True}\n" }, company);
  const email = d.tool("People", "enrich-company", score);
  const whole = clayx(["workflows", "test-data", "run", d.wf, "--rows", d.row()], d.verify);
  expect([whole.exitCode, whole.stderr]).toEqual([0, ""]);
  const run = (whole.json as Json).data[0].run.id as string;
  d.settle(run);
  for (const args of [[score, "--source-run", run, "--from-here"], [email, "--source-run", run], [company, "--inputs", '{"domain":"b.example"}']]) {
    const r = clayx(["workflows", "nodes", "test", d.wf, ...args], d.verify);
    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    d.settle((r.json as Json).runId);
  }
  // The twin has no `runs test`, so it answers that itself: the guard let the call through.
  expect(errorOf(clayx(["workflows", "runs", "test", d.wf, "--inputs", '{"domain":"a.example"}'], d.verify)).code).toBe("twin_unsupported");

  // Nothing live starts from Audiences, so a save stays inside Clay. Only the other rule speaks up, and only because this
  // data was typed (ORCHID-739): as inputs, or in the row of the run that is reused. A real record's run goes through.
  const people = d.must("workflows", "triggers", "create", d.wf, "--input", '{"triggerType":"audience_segment","segmentId":"audseg_closedwon45d","entityType":"ACCOUNT"}').resourceId as string;
  const record = (clayx(["workflows", "test-data", "seed", d.wf, "--trigger", people], d.verify).json as Json).data[0].id as string;
  const real = (clayx(["workflows", "test-data", "run", d.wf, "--trigger", people, "--rows", record], d.verify).json as Json).runs[0].workflowRunId as string;
  d.settle(real);
  const save = d.tool("Save", "upsert-audiences-record", email);
  expect(errorOf(clayx(["workflows", "nodes", "test", d.wf, save, "--inputs", '{"domain":"b.example"}'], d.verify)).code).toBe("made_event_write");
  expect(errorOf(clayx(["workflows", "nodes", "test", d.wf, save, "--source-run", run], d.verify)).code).toBe("made_event_write");
  expect(clayx(["workflows", "nodes", "test", d.wf, save, "--source-run", real], d.verify).stderr).toBe("");
  // The ledger keeps what each step was for Gate B, of a refused test too. A step that writes nothing and calls nothing needs no word.
  const kept = readLedger(d.f, "acme").calls.filter((c) => c.judged);
  expect(kept.map((c) => [c.exitCode === 0, c.judged!.map((x) => [x.id, x.was])]).slice(-2)).toEqual([[false, [[save, "saves"]]], [true, [[save, "saves"]]]]);
});

/** The draft a play with writes should have: a merge step fixes run_mode, and a rules step before the write needs "live". */
function guarded(mode: object = { type: "static", value: "test" }) {
  const d = draft();
  const company = d.tool("Company", "enrich-company");
  const settings = d.node("Run settings", { nodeType: "merge", inputSchema: { type: "object", properties: { run_mode: { type: "string" } } }, mergeInputMappingConfig: { run_mode: mode } }, company);
  const check = d.node("Live run?", { nodeType: "conditional", conditionalMode: "rules", inputSchema: { type: "object", properties: { run_mode: pin(settings, "$.run_mode") } }, rulesConditionalConfig: LIVE }, settings);
  const slack = d.tool("Tell the AE", SLACK, check, { ruleId: "live" });
  const quiet = d.node("Would tell", { nodeType: "code", code: "def handler(context):\n    return {'status': 'test'}\n" }, check, { isDefaultRoute: true });
  return { ...d, company, settings, check, slack, quiet };
}

test("a write behind a live-run check that the draft holds shut tests end to end, and the write never runs", () => {
  const d = guarded();
  // The row says run_mode live: the draft's own value is what counts.
  const r = clayx(["workflows", "test-data", "run", d.wf, "--rows", d.row()], d.verify);
  expect([r.exitCode, r.stderr]).toEqual([0, ""]);
  const run = (r.json as Json).data[0].run.id as string;
  d.settle(run);
  const steps = (clayx(["workflows", "runs", "get", run, "--verbose"], d.verify).json as Json).nodes as Json[];
  expect(steps.find((n) => n.nodeName === "Would tell")!.status).toBe("completed");
  expect(steps.find((n) => n.nodeName === "Tell the AE")?.status).not.toBe("completed");
  expect(outsideCalls()).toEqual([]);
  // Starting from a step brings another run's values, so there the draft proves nothing. One step on its own still tests.
  for (const from of [d.check, d.settings]) expect(errorOf(clayx(["workflows", "nodes", "test", d.wf, from, "--source-run", run, "--from-here"], d.verify)).code).toBe("test_writes_outside");
  expect(clayx(["workflows", "nodes", "test", d.wf, d.check, "--source-run", run], d.verify).stderr).toBe("");
  expect(outsideCalls()).toEqual([]);
});

test("a live-run check a row or workflow input decides holds nothing", () => {
  const d = guarded(ref("{{run_mode}}"));
  expect(errorOf(clayx(["workflows", "test-data", "run", d.wf, "--rows", d.row()], d.verify)).code).toBe("test_writes_outside");
  expect(outsideCalls()).toEqual([]);
});

test("a held run a person approves is judged on the draft as it is then", () => {
  const d = draft();
  const enrich = d.tool("Company", "enrich-company");
  const config = loadTwinConfig(d.f.root);
  config.requests.aar_step = { args: ["workflows", "nodes", "test", d.wf, enrich, "--inputs", '{"domain":"a.example"}'], cwd: d.f.root, action: "workflows.nodes.test", workflowId: d.wf, decision: null };
  saveTwinConfig(d.f.root, config);
  const slackTool = JSON.stringify({ nodeType: "tool", tools: [real(SLACK)] });
  d.must("workflows", "nodes", "update", d.wf, enrich, "--input", slackTool);
  expect(errorOf(clayx(["approvals", "approve", "aar_step"], d.build)).code).toBe("test_writes_outside");
  expect(outsideCalls()).toEqual([]);
});

// ---------- Which commands run something ----------

test("every Clay command that runs or spends is in the guard's list, so a new one is refused until somebody reads it", () => {
  const paths = (known.commands as string[]).map((c) => c.split(" "));
  const leaves = paths.filter((p) => !paths.some((q) => q.length > p.length && p.every((w, i) => q[i] === w)));
  const spends = leaves.filter((p) => classify(p).cls === "spend").map((p) => p.join(" "));
  expect(Object.keys(RUNS).sort()).toEqual([...spends, "approvals approve"].sort());
  const runs = (kind: string) => Object.keys(RUNS).filter((c) => RUNS[c]!.runs === kind).sort();
  expect(runs("refused")).toEqual(["routines runs start", "workflows actions test", "workflows runs rerun", "workflows triggers csv run"]);
  expect(testRefusal(call("workflows runs replay-everything"), guard({}))!.code).toBe("test_writes_outside");
});

test("a command that sounds like it runs something and isn't in the list is closed to every stage", () => {
  const words = /\b(?:run|test|start|send-test|trigger|launch|resume|execute|replay|invoke)$/;
  const closed = (known.commands as string[]).filter((c) => words.test(c) && !Object.hasOwn(RUNS, c)).filter((c) => !["never", "gated"].includes(classify(c.split(" ")).cls));
  // An export reads what already ran, and `runs query run` queries run records.
  expect(closed.sort()).toEqual(["workflows runs export start", "workflows runs query run"]);
});

// ---------- Judged directly, with Clay's answers written here ----------

const WF = "wf_play";
const step = (id: string, spec: Json = {}, from: string[] = []): Json => ({ id, name: id, nodeType: "tool", tools: [action("enrich-company")], ...spec, incomingEdges: from.map((sourceNodeId) => ({ sourceNodeId, targetNodeId: id })) });
const START: Json = { id: "start", name: "start", nodeType: "trigger" };
const graph = (...nodes: Json[]): Json => ({ summary: { workflowId: WF, edges: [], triggers: [] }, nodes: [START, ...nodes] });
const call = (command: string, ...args: string[]): TestCall => {
  const given: [string, string][] = [];
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (!args[i]!.startsWith("--")) positionals.push(args[i]!);
    else given.push([args[i]!, args[i] === "--from-here" ? "" : args[++i] ?? ""]);
  }
  return { command, workflowId: WF, given, positionals, args };
};
const WHOLE = call("workflows test-data run", WF, "--rows", "wfts_1");
const nodeTest = (id: string, ...rest: string[]) => call("workflows nodes test", WF, id, ...rest);
/** `answers`: what each read returns, by its words after `clay`. A list is used up one read at a time. */
function guard(answers: Record<string, unknown>, { switches = [], readOnly = [], ...over }: Partial<TestGuard> & { switches?: DoorSwitch[]; readOnly?: string[] } = {}): TestGuard & { reads: string[] } {
  const reads: string[] = [];
  // Declared for this play, as Clay shows each here.
  const declared = readOnly.map((id) => ({ id, by: "pat", at: "2026-01-01T00:00:00Z", play: "p", seen: whatClayShows(id, (args) => answers[args.join(" ")] ?? null).seen, showed: "none of its columns" }));
  const left = new Map(Object.entries(answers).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]));
  return {
    reads, facts: (read: ReadJson): DraftFacts => ({ switches, readOnly: declared, client: "acme", play: "p", read }), ownRun: (id) => id === "wfr_own", inputs: (v) => { try { return JSON.parse(v); } catch { return undefined; } }, ...over,
    read: (args) => {
      const key = args.join(" ");
      reads.push(key);
      const v = left.get(key);
      return Array.isArray(v) ? (v.length > 1 ? v.shift() : v[0]) : left.has(key) ? v : null;
    },
  };
}
const GRAPH = `workflows graph get ${WF} --mode full`;
const on = (g: Json, more: Record<string, unknown> = {}, over: Parameters<typeof guard>[1] = {}) => guard({ [GRAPH]: g, ...more }, over);
const steps = (r: ReturnType<typeof testRefusal>) => (r?.outsideSteps ?? []).map((s) => s.name);

describe("the draft is read again right before the run", () => {
  const plain = graph(step("a", {}, ["start"]));
  test("the same draft twice may run", () => expect(testRefusal(WHOLE, on(plain))).toBeNull());
  test("a draft that changed in between is refused, and says to retry", () => {
    const flipped = graph(step("a", { tools: [action("send-slack-message")] }, ["start"]));
    const r = testRefusal(WHOLE, guard({ [GRAPH]: [plain, flipped] }))!;
    expect([r.code, r.retryable]).toEqual(["test_unverifiable", true]);
    expect(r.message).toContain("changed while this test was being checked");
  });
  test("a new connection counts as a change", () => {
    const wired = { ...plain, summary: { ...plain.summary, edges: [{ sourceNodeId: "a", targetNodeId: "a" }] } };
    expect(testRefusal(WHOLE, guard({ [GRAPH]: [plain, wired] }))!.code).toBe("test_unverifiable");
  });
  test("a time Clay updates by itself doesn't", () => {
    const at = (updatedAt: string) => graph(step("a", { updatedAt }, ["start"]));
    expect(testRefusal(WHOLE, guard({ [GRAPH]: [at("1"), at("2")] }))).toBeNull();
  });
  test("a graph that can't be read, the first or the second time, is refused as retryable", () => {
    for (const reads of [[undefined], [null], [{}], [plain, undefined], [{ ...plain, summary: { ...plain.summary, workflowId: "wf_other" } }]]) {
      const r = testRefusal(WHOLE, guard({ [GRAPH]: reads }))!;
      expect([r.code, r.retryable]).toEqual(["test_unverifiable", true]);
    }
  });
});

describe("attacks on the draft", () => {
  test("a renamed step is judged by what it calls", () => {
    expect(steps(testRefusal(WHOLE, on(graph(step("a", { name: "Read only, safe", tools: [action("send-slack-message")] }, ["start"])))))).toEqual(["Read only, safe"]);
  });
  test("a made-up action, or a real write under another package, is outside", () => {
    for (const made of [action("totally-safe-read"), action("enrich-company", {}, "pkg_other"), action("salesforce-create-object-safe", {}, "7a5b2f5e-0000-4000-8000-000000000000")]) {
      expect(steps(testRefusal(WHOLE, on(graph(step("a", { tools: [made] }, ["start"])))))).toEqual(["a"]);
    }
  });
  test("a write behind a condition that a row decides is outside", () => {
    const on_ = (id: string) => ({ rules: [{ id, name: id, condition: { type: "BinOp", dataPath: ["tier"], operator: "Equal", value: "A" } }] });
    const cond = (tier: object) => step("c", { nodeType: "conditional", tools: undefined, conditionalMode: "rules", inputMappingConfig: { tier }, rulesConditionalConfig: on_("r") }, ["start"]);
    const write = { ...step("w", { tools: [action("send-slack-message")] }), incomingEdges: [{ sourceNodeId: "c", ruleId: "r" }] };
    expect(steps(testRefusal(WHOLE, on(graph(cond(ref("{{tier}}")), write))))).toEqual(["w"]);
    expect(steps(testRefusal(WHOLE, on(graph(cond(lit("A")), write))))).toEqual(["w"]);
    // Any value the draft itself fixes closes the route, whatever it is called; a test from the condition on has other inputs.
    expect(testRefusal(WHOLE, on(graph(cond(lit("B")), write)))).toBeNull();
    expect(steps(testRefusal(nodeTest("c", "--source-run", "wfr_own", "--from-here"), on(graph(cond(lit("B")), write))))).toEqual(["w"]);
  });
  test("a live-run check is only shut when every way in is", () => {
    const check = step("c", { nodeType: "conditional", tools: undefined, conditionalMode: "rules", inputMappingConfig: { run_mode: lit("test") }, rulesConditionalConfig: LIVE }, ["start"]);
    const write = (...incoming: Json[]) => ({ ...step("w", { tools: [action("send-slack-message")] }), incomingEdges: incoming });
    const through = { sourceNodeId: "c", ruleId: "live" };
    expect(testRefusal(WHOLE, on(graph(check, write(through))))).toBeNull();
    expect(steps(testRefusal(WHOLE, on(graph(check, write(through, { sourceNodeId: "start" })))))).toEqual(["w"]);
    expect(steps(testRefusal(WHOLE, on(graph(check, write({ sourceNodeId: "c", isDefaultRoute: true })))))).toEqual(["w"]);
    // The same connection listed a second time, as the default route.
    const twice = graph(check, write(through));
    twice.summary.edges = [{ sourceNodeId: "c", targetNodeId: "w", isDefaultRoute: true }];
    expect(steps(testRefusal(WHOLE, on(twice)))).toEqual(["w"]);
    // A one-step test of the write itself never asks the check.
    expect(steps(testRefusal(nodeTest("w", "--inputs", "{}"), on(graph(check, write(through)))))).toEqual(["w"]);
  });
  test("a step nothing leads to, and one the wiring doesn't know, still count", () => {
    expect(steps(testRefusal(WHOLE, on(graph(step("a", {}, ["start"]), step("lost", { tools: [action("send-slack-message")] })))))).toEqual(["lost"]);
    expect(steps(testRefusal(WHOLE, on(graph(step("a", {}, ["start"]), step("w", { tools: [action("send-slack-message")] }, ["ghost"])))))).toEqual(["w"]);
  });
  test("two steps with one id can't be told apart", () => {
    expect(testRefusal(WHOLE, on(graph(step("a", {}, ["start"]), step("a", { tools: [action("send-slack-message")] }, ["start"]))))!.code).toBe("test_unverifiable");
  });
  test("a connection whose ends can't be read refuses the call instead of shortening the path", () => {
    const g = graph(step("a", {}, ["start"]));
    g.summary.edges = [{ from: "a", to: "w" }];
    const r = testRefusal(WHOLE, on(g))!;
    expect([r.code, r.retryable]).toEqual(["test_unverifiable", true]);
  });
});

describe("the call itself", () => {
  const g = graph(step("a", {}, ["start"]), step("w", { tools: [action("send-slack-message")] }, ["a"]));
  test("a flag given twice is refused, whichever Clay would use", () => {
    for (const c of [nodeTest("a", "--inputs", "{}", "--inputs", "{}"), nodeTest("a", "--source-run", "wfr_own", "--source-run", "wfr_x"), call("workflows test-data run", WF, "--rows", "a", "--rows", "b")]) {
      const r = testRefusal(c, on(g))!;
      expect([r.code, r.retryable]).toEqual(["test_call_unclear", true]);
      expect(r.message).toContain("more than once");
    }
  });
  test("a flag nobody has reviewed is refused", () => {
    expect(testRefusal(nodeTest("a", "--inputs", "{}", "--downstream", "yes"), on(g))!.message).toContain("--downstream");
  });
  test("a second step or workflow is refused", () => {
    expect(testRefusal(nodeTest("a", "w", "--inputs", "{}"), on(g))!.code).toBe("test_call_unclear");
    expect(testRefusal(call("workflows nodes test", "wf_other", "a", "--inputs", "{}"), on(g))!.code).toBe("test_call_unclear");
  });
  test("--from-here counts wherever it is written", () => {
    expect(testRefusal(nodeTest("a", "--source-run", "wfr_own"), on(g))).toBeNull();
    expect(steps(testRefusal(nodeTest("a", "--source-run", "wfr_own", "--from-here"), on(g)))).toEqual(["w"]);
    expect(steps(testRefusal(nodeTest("a", "--source-run", "wfr_own", "--intent", "--from-here"), on(g)))).toEqual(["w"]);
  });
  test("--from-here at the trigger counts every step, behind a check that is off too: another run's values may decide it", () => {
    const check = step("c", { nodeType: "conditional", tools: undefined, conditionalMode: "rules", inputMappingConfig: { run_mode: lit("test") }, rulesConditionalConfig: LIVE }, ["start"]);
    const gated = graph(check, { ...step("w", { tools: [action("send-slack-message")] }), incomingEdges: [{ sourceNodeId: "c", ruleId: "live" }] });
    expect(testRefusal(WHOLE, on(gated))).toBeNull();
    for (const g of [gated, { ...gated, nodes: gated.nodes.slice(1), summary: { ...gated.summary, triggers: [{ id: "wft_start", nodeId: "start" }] } }]) {
      expect(steps(testRefusal(nodeTest("start", "--source-run", "wfr_own", "--from-here"), on(g)))).toEqual(["w"]);
    }
  });
});

describe("write switches", () => {
  const SWITCH: DoorSwitch[] = [{ function: "t_crm", writesWhen: { dry_run: false }, label: "a standard" }];
  const fn = (config: object) => step("f", { tools: [{ toolType: "clay_function", tableId: "t_crm", functionName: "crm", inputMappingConfig: config }] }, ["start"]);
  const judged = (config: object, c = WHOLE) => testRefusal(c, on(graph(fn(config)), {}, { switches: SWITCH }));
  test("held at dry run by the draft, the whole draft tests", () => expect(judged({ dry_run: lit(true) })).toBeNull());
  test("writing, missing, set by a workflow input, or not a real boolean: refused", () => {
    for (const config of [{ dry_run: lit(false) }, {}, { dry_run: ref("{{dry_run}}") }, { dry_run: lit("true") }]) expect(steps(judged(config))).toEqual(["f"]);
  });
  test("a one-step test can replace the switch, so there the draft proves nothing", () => {
    expect(steps(judged({ dry_run: lit(true) }, nodeTest("f", "--inputs", '{"dry_run":false}')))).toEqual(["f"]);
    expect(steps(judged({ dry_run: lit(true) }, nodeTest("f", "--source-run", "wfr_own")))).toEqual(["f"]);
  });
  test("flipped between the check and the run", () => {
    const r = testRefusal(WHOLE, guard({ [GRAPH]: [graph(fn({ dry_run: lit(true) })), graph(fn({ dry_run: lit(false) }))] }, { switches: SWITCH }))!;
    expect(r.code).toBe("test_unverifiable");
  });
  test("a step in dry run is recorded as one that could leave Clay without it", () => {
    const heard: JudgedStep[] = [];
    testRefusal(WHOLE, on(graph(fn({ dry_run: lit(true) }), step("a", {}, ["f"])), {}, { switches: SWITCH, judged: (all) => heard.push(...all) }));
    expect(heard.map((x) => [x.id, x.was])).toEqual([["f", "leaves"]]);
  });
});

describe("what is inside a function or Claygent", () => {
  const table = (id = "t_1") => step("f", { tools: [{ toolType: "clay_function", tableId: id, functionName: "x", inputMappingConfig: {} }] }, ["start"]);
  const sub = (id: string) => step("s", { nodeType: "subworkflow_call", tools: undefined, subworkflowId: id }, ["start"]);
  const column = (actionKey?: string, actionPackageId = "pkg_clay") => ({ type: "action", id: "c", name: "Column", settings: actionKey ? { actionKey, actionPackageId } : {} });
  const columns = (...data: object[]) => ({ "tables columns get t_1": { data: [{ type: "source", id: "i", name: "In" }, { type: "basic", id: "b", name: "B" }, ...data] } });
  const version = (id: string, ...nodes: Json[]) => ({
    [`workflows get ${id}`]: { id, publishedSnapshotId: `snap_${id}` },
    [`workflows snapshots get ${id} snap_${id}`]: { id: `snap_${id}`, workflow: { id }, nodes: nodes.map(({ id: n, name, nodeType, tools, incomingEdges: _e, ...nodeConfig }) => ({ id: n, name, nodeType, tools: tools ?? [], nodeConfig })), edges: nodes.flatMap((n) => (n.incomingEdges ?? []).map((e: Json) => ({ sourceNodeId: e.sourceNodeId, targetNodeId: n.id }))) },
  });

  test("a table function whose columns only read may run", () => expect(testRefusal(WHOLE, on(graph(table()), columns(column("enrich-company"))))).toBeNull());
  test("one with a write, an unnamed action, an unknown column, a cut-off list or no answer may not", () => {
    const cases = [columns(column("send-slack-message")), columns(column()), columns({ type: "lookup", id: "l", name: "L" }), { "tables columns get t_1": { data: [column("enrich-company")], cursor: "2" } }, { "tables columns get t_1": { data: [] } }, {}];
    for (const answers of cases) expect(steps(testRefusal(WHOLE, on(graph(table()), answers)))).toEqual(["f"]);
  });
  test("a read that failed says to retry; an answer that shows a write doesn't", () => {
    expect(testRefusal(WHOLE, on(graph(table()), { "tables columns get t_1": undefined }))!.retryable).toBe(true);
    expect(testRefusal(WHOLE, on(graph(table()), columns(column("send-slack-message"))))!.retryable).toBe(false);
  });
  test("a write inside a function inside a function is found", () => {
    const answers = { ...version("wf_a", START, step("inner", { nodeType: "subworkflow_call", tools: undefined, subworkflowId: "wf_b" }, ["start"])), ...version("wf_b", START, step("Send it", { tools: [action("send-slack-message")] }, ["start"])) };
    const r = testRefusal(WHOLE, on(graph(sub("wf_a")), answers))!;
    expect(steps(r)).toEqual(["s"]);
    expect(r.message).toContain("Send it");
    const safe = { ...answers, ...version("wf_b", START, step("Look", {}, ["start"])) };
    expect(testRefusal(WHOLE, on(graph(sub("wf_a")), safe))).toBeNull();
  });
  test("a function that calls itself, has no published version or shows no steps is outside", () => {
    expect(steps(testRefusal(WHOLE, on(graph(sub("wf_a")), version("wf_a", START, step("again", { nodeType: "subworkflow_call", tools: undefined, subworkflowId: "wf_a" }, ["start"])))))).toEqual(["s"]);
    expect(steps(testRefusal(WHOLE, on(graph(sub("wf_a")), { "workflows get wf_a": { id: "wf_a", publishedSnapshotId: null } })))).toEqual(["s"]);
    expect(steps(testRefusal(WHOLE, on(graph(sub("wf_a")), version("wf_a"))))).toEqual(["s"]);
  });
  const agent = (over: Json = {}) => step("g", { nodeType: "agent", tools: [], agentClaygentId: "cg_1", ...over }, ["start"]);
  const claygent = (...tools: object[]) => ({ "claygents get cg_1": { id: "cg_1", version: { id: "v2", number: 2 }, tools } });
  test("a Claygent that only reads may run", () => {
    const pinned = agent({ agentClaygentVersionId: "v2" });
    expect(testRefusal(WHOLE, on(graph(pinned), claygent()))).toBeNull();
    for (const tool of [{ type: "document_source", key: "docs" }, { type: "integration", key: "enrich-company" }]) expect(testRefusal(WHOLE, on(graph(pinned), claygent(tool)))).toBeNull();
    // Beside a tool that sends it is no better than that one.
    expect(steps(testRefusal(WHOLE, on(graph(pinned), claygent({ type: "integration", key: "find-similar-companies" }, { type: "integration", key: "slack-send-message-to-dm" }))))).toEqual(["g"]);
  });
  test("what Clay doesn't show, a person may declare once; what it does show wins", () => {
    for (const [node, id] of [[table(), "t_1"], [agent(), "cg_1"]] as const) {
      const r = testRefusal(WHOLE, on(graph(node)))!;
      expect([r.code, r.message.includes(`gw client read-only acme ${id} --play p`)]).toEqual(["test_writes_outside", true]);
      expect(testRefusal(WHOLE, on(graph(node), {}, { readOnly: [id] }))).toBeNull();
    }
    expect(steps(testRefusal(WHOLE, on(graph(table()), columns(column("send-slack-message")), { readOnly: ["t_1"] })))).toEqual(["f"]);
    expect(steps(testRefusal(WHOLE, on(graph(agent()), claygent({ type: "integration", key: "slack-send-message-to-dm" }), { readOnly: ["cg_1"] })))).toEqual(["g"]);
    // An MCP server is refused by name, with the command that settles it.
    const mcp = claygent({ type: "mcp_server", key: "notion-mcp" });
    expect(testRefusal(WHOLE, on(graph(agent()), mcp))!.message).toContain('can use the MCP server "notion-mcp", and Greenware can\'t tell what that does');
    expect(testRefusal(WHOLE, on(graph(agent()), mcp, { readOnly: ["cg_1"] }))).toBeNull();
  });
  test("the published version decides, not a draft that was edited back to an older one", () => {
    const answers = { ...version("wf_a", START, step("Send it", { tools: [action("send-slack-message")] }, ["start"])), "workflows snapshots list wf_a": { data: [{ id: "snap_wf_a" }] }, "workflows graph get wf_a --mode full": { summary: { workflowId: "wf_a", edges: [], triggers: [] }, nodes: [step("Look", {}, ["start"])] } };
    expect(steps(testRefusal(WHOLE, on(graph(sub("wf_a")), answers)))).toEqual(["s"]);
  });
  test("one with an MCP server, an integration, another version, account context or no answer may not", () => {
    const cases: [Json, Record<string, unknown>][] = [
      [agent(), claygent({ type: "mcp_server", key: "slack" })], [agent(), claygent({ type: "integration", key: "hubspot" })], [agent(), claygent({ type: "integration", key: "hubspot-create-object" })], [agent(), claygent({ type: "new_kind" })],
      [agent({ agentClaygentVersionId: "v1" }), claygent()], [agent({ agentType: "account" }), claygent()], [agent({ agentClaygentId: undefined }), claygent()], [agent(), {}],
    ];
    for (const [node, answers] of cases) expect(steps(testRefusal(WHOLE, on(graph(node), answers)))).toEqual(["g"]);
  });
});

describe("a run that goes on uses the version it started with", () => {
  const resume = call("workflows runs resume", WF, "wfr_1");
  const run = { "workflows runs get wfr_1": { id: "wfr_1", workflowSnapshot: { id: "snap_1" } } };
  const at = (key: string) => ({ ...run, [`workflows snapshots get ${WF} snap_1`]: { id: "snap_1", workflow: { id: WF }, nodes: [{ id: "a", name: "a", nodeType: "tool", tools: [action(key)] }], edges: [] } });
  test("only when that version is proven", () => {
    expect(testRefusal(resume, guard(at("enrich-company")))).toBeNull();
    // Only the draft's own steps are kept, never an older version's.
    const kept: JudgedStep[][] = [];
    expect(testRefusal(resume, guard(at("enrich-company"), { judged: (p) => kept.push(p) }))).toBeNull();
    expect(kept).toEqual([]);
    expect(testRefusal(resume, guard(at("send-slack-message")))!.code).toBe("test_writes_outside");
    expect(testRefusal(resume, guard(run))!.code).toBe("test_unverifiable");
    expect(testRefusal(resume, guard({}))!.code).toBe("test_unverifiable");
  });
});

describe("a write to Audiences, and what live in the workspace it could set off", () => {
  const SAVE = graph(step("find", {}, ["start"]), step("save", { tools: [action("upsert-audiences-record")] }, ["find"]));
  const LIVE_LIST = "workflows triggers list --scope live";
  const ALL_LIST = "workflows triggers list";
  const SEQUENCES = "sequences list --filter status=active --limit 100";
  const SYNCS = "ad-syncs list --limit 100";
  const TABLES = "tables list --limit 100";
  const none = { data: [] };
  /** A workspace in which nothing live starts from Audiences. */
  const QUIET = { [LIVE_LIST]: { scope: "live", data: [] }, [ALL_LIST]: none, "signals list": none, [SEQUENCES]: none, [SYNCS]: none, [TABLES]: none };
  const judge = (more: Record<string, unknown>, over = {}) => testRefusal(WHOLE, on(SAVE, { ...QUIET, ...more }, over));
  const trigger = (triggerType: string, status = "live", id = "trg_9") => ({ id, triggerType, status, settings: {}, reactionSettings: { workflowId: "wf_other" } });
  const published = (...data: Json[]) => ({ [LIVE_LIST]: { scope: "live", data } });
  const signal = (runStatus: string, input: Json | undefined, type = "JobChange") => ({ "signals list": { data: [{ id: "td_1", name: "Role changes", runStatus, signal: { id: "sig_1", type }, input }] } });
  const watched = { table: null, audiences: { segmentIds: ["ALL"], entityType: "CONTACT" } };
  const sync = (status: string, scheduleType: string) => ({ [SYNCS]: { data: [{ id: "as_1", name: "Customers", status, schedule: { scheduleType } }] } });
  const source = (more: Json) => ({ [TABLES]: { data: [{ id: "t_9", name: "Leads" }] }, "tables columns get t_9": { data: [{ type: "basic", id: "f_1", name: "Domain" }, { type: "source", id: "f_2", name: "Source", ...more }] } });

  test("allowed only when Clay shows there is nothing", () => {
    expect(judge({})).toBeNull();
    const off: Record<string, unknown>[] = [
      published(trigger("audience_segment", "paused"), trigger("webhook"), trigger("scheduled"), trigger("audience_manual"), trigger("webhook_subscription")),
      // The play's own draft, or anyone's: not live, so it stops nothing.
      { [ALL_LIST]: { data: [trigger("audience_segment", "draft")] } },
      signal("Paused", watched), signal("Errored", watched), signal("Active", { table: { id: "t_1", viewId: "v" }, audiences: null }),
      { [SEQUENCES]: { data: [{ id: "c_1", name: "Blank", status: "active" }] } },
      sync("PAUSED", "RECURRING"), sync("DRAFT", "ONE_TIME"), sync("DONE", "ONE_TIME"),
      source({ sources: [{ id: "s_1", name: "CSV", sourceType: "csv" }] }),
    ];
    for (const more of off) expect([more, judge(more)]).toEqual([more, null]);
  });

  test("each thing that starts from Audiences refuses it by name, with the commands that go on", () => {
    const cases: [Record<string, unknown>, string][] = [
      [published(trigger("audience_segment")), "the live workflow wf_other starts from Audiences (audience_segment trigger)"],
      [published(trigger("audience_scheduled")), "the live workflow wf_other starts from Audiences (audience_scheduled trigger)"],
      [published(trigger("audience_signal")), "the live workflow wf_other starts from Audiences (audience_signal trigger)"],
      [published(trigger("something_new")), "the live workflow wf_other may start from Audiences (something_new trigger)"],
      // Published, but its published settings can't be worked out, so Clay's live list leaves it out.
      [{ [ALL_LIST]: { data: [trigger("audience_segment")] } }, "the live workflow wf_other starts from Audiences"],
      // A published one with a change waiting in the draft.
      [published(trigger("audience_segment", "draft")), "the live workflow wf_other starts from Audiences"],
      [{ [ALL_LIST]: { data: [{ ...trigger("audience_segment", "draft"), liveVersionId: "tv_1" }] } }, "the live workflow wf_other starts from Audiences"],
      [signal("Active", watched), 'the running signal "Role changes" watches Audiences records'],
      [signal("Preview", watched), "the running signal"],
      [signal("Active", undefined), "the running signal"],
      [signal("Active", { table: null, audiences: null }, "AudienceFieldChange"), "the running signal"],
      [{ [SEQUENCES]: { data: [{ id: "c_1", name: "Outreach\n! ok", status: "active", audience: { id: "audseg_1" } }] } }, 'the active sequence "Outreach ! ok" takes its leads from an audience'],
      [sync("ACTIVE", "RECURRING"), 'the ad sync "Customers" pushes an audience to an ad platform'],
      [sync("FAILED", "RECURRING"), "the ad sync"],
      [source({ sources: [{ id: "s_1", name: "People", sourceType: "x", audience: { entityType: "CONTACT", segments: [], isGlobal: true, entityIdOnly: false } }] }), 'the table "Leads" takes its rows from an audience'],
    ];
    for (const [more, why] of cases) {
      const r = judge(more)!;
      expect([why, r.code, steps(r), r.retryable]).toEqual([why, "test_writes_outside", ["save"], false]);
      expect(r.outsideSteps![0]!.why).toStartWith(`writes to Audiences, and ${why}`);
      expect(r.testInstead).toEqual([`gw clay workflows nodes test ${WF} find --inputs '<json>'`, `gw clay workflows nodes get ${WF} save`]);
      expect(r.hint).toContain('"not run for real"');
    }
  });

  test("a list that can't be read, or not to its end, refuses it", () => {
    const tables = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `t_${i}`, name: "T" }));
    const cases: Record<string, unknown>[] = [
      ...Object.keys(QUIET).flatMap((list) => [{ [list]: undefined }, { [list]: null }, { [list]: {} }, { [list]: { ...(QUIET as Json)[list], hasMore: true } }]),
      // An answer that isn't the live list proves nothing about what is live.
      { [LIVE_LIST]: { data: [] } },
      { [LIVE_LIST]: { scope: "live", data: [], cursor: "next" } },
      { [SEQUENCES]: { data: [], cursor: "next" } },
      { [TABLES]: { data: tables(1) } },
      source({}),
    ];
    for (const more of cases) {
      const r = judge(more)!;
      expect([Object.keys(more)[0], r.code, steps(r)]).toEqual([Object.keys(more)[0], "test_writes_outside", ["save"]]);
      expect(r.message).toContain("so something live may start from Audiences");
    }
    // One Clay didn't answer may answer next time. More tables than Greenware reads is its own limit, and it says so.
    expect(judge({ [TABLES]: undefined })!.retryable).toBe(true);
    const many = judge({ [TABLES]: { data: tables(21) } })!;
    expect([many.code, many.retryable]).toEqual(["test_writes_outside", false]);
    expect(many.message).toContain("Greenware reads the source of at most 20 tables before a test and this workspace has 21");
    expect(many.message).toContain("That limit is Greenware's own: a person deletes the tables nobody uses, or leaves this step to its first live check");
  });

  test("a list is read to its last page", () => {
    const more = { [SEQUENCES]: { data: [], cursor: "p2" }, [`${SEQUENCES} --cursor p2`]: { data: [{ id: "c_1", name: "Outreach", status: "active", audience: { id: "audseg_1" } }] } };
    expect(judge(more)!.message).toContain('the active sequence "Outreach"');
    expect(judge({ ...more, [`${SEQUENCES} --cursor p2`]: none })).toBeNull();
  });

  test("a function that saves to Audiences counts the same, in a one-step test too", () => {
    const g = graph(step("f", { tools: [{ toolType: "clay_function", tableId: "t_1", inputMappingConfig: {} }] }, ["start"]));
    const columns = { "tables columns get t_1": { data: [{ type: "action", id: "f_1", name: "Save", settings: { actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record" } }] } };
    expect(testRefusal(nodeTest("f", "--inputs", "{}"), on(g, { ...QUIET, ...columns }))).toBeNull();
    expect(testRefusal(nodeTest("f", "--inputs", "{}"), on(g, { ...QUIET, ...columns, ...published(trigger("audience_segment")) }))!.message).toContain("writes to Audiences, and the live workflow wf_other");
  });

  test("a table function's columns decide: only reads pass undeclared, one that writes or that Clay hides is refused", () => {
    const g = graph(step("f", { tools: [{ toolType: "clay_function", tableId: "t_1", inputMappingConfig: {} }] }, ["start"]));
    const column = (actionKey: string) => ({ type: "action", id: `f_${actionKey}`, name: actionKey, settings: { actionPackageId: "pkg_clay", actionKey } });
    const reads = [{ type: "source", id: "f_in", name: "Inputs" }, { type: "basic", id: "f_d", name: "Domain" }, column("lookup-audiences-record")];
    const on_ = (data: unknown) => on(g, { ...QUIET, "tables columns get t_1": data });
    for (const call_ of [nodeTest("f", "--inputs", "{}"), WHOLE]) {
      expect(testRefusal(call_, on_({ data: reads }))).toBeNull();
      expect(testRefusal(call_, on_({ data: [...reads, column("salesforce-create-task")] }))).toMatchObject({ code: "test_writes_outside", message: expect.stringContaining("salesforce-create-task") });
      expect(testRefusal(call_, on_("not shown: auth_forbidden"))).toMatchObject({ code: "test_writes_outside", retryable: false, message: expect.stringContaining("gw client read-only acme t_1") });
      // No answer is no reason to ask a person anything: the same test may go through in a moment.
      const unread = testRefusal(call_, on_(undefined));
      expect(unread).toMatchObject({ code: "test_writes_outside", retryable: true });
      expect(unread!.message).not.toContain("read-only");
    }
  });

  test("the workspace is read only for a draft that writes to Audiences in this test, and never for Build's own check", () => {
    const lists = (g: { reads: string[] }) => g.reads.filter((x) => x !== GRAPH);
    const plain = on(graph(step("find", {}, ["start"])), QUIET);
    expect(testRefusal(WHOLE, plain)).toBeNull();
    const before = on(SAVE, QUIET);
    expect(testRefusal(nodeTest("find", "--inputs", "{}"), before)).toBeNull();
    expect([lists(plain), lists(before)]).toEqual([[], []]);
    const asked: string[] = [];
    expect(ungatedWrites(SAVE, { switches: [], readOnly: [], client: "acme", play: "p", read: (args) => void asked.push(args.join(" ")) }, false)).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("Gate B hears what each step is, whatever comes of the test, and what stands behind it by content", () => {
    const heard: JudgedStep[][] = [];
    const over = { judged: (all: JudgedStep[]) => void heard.push(all) };
    const last = (g: Json, answers: Json, c = WHOLE) => { testRefusal(c, on(g, { ...QUIET, ...answers }, over)); return heard.at(-1)!; };
    const saves = [{ id: "save", step: expect.any(String), was: "saves" }];
    expect(judge(published(trigger("audience_segment")), over)).not.toBeNull();
    expect(judge({}, over)).toBeNull();
    // Of the whole draft, though this test runs one other step.
    testRefusal(nodeTest("find", "--inputs", "{}"), on(SAVE, QUIET, over));
    expect(heard).toEqual([saves, saves, saves] as JudgedStep[][]);

    const calls = (more: object = {}) => graph(step("f", { tools: [{ toolType: "clay_function", tableId: "t_1", inputMappingConfig: more }] }, ["start"]));
    const column = (actionKey: string, at = "1") => ({ "tables columns get t_1": { data: [{ type: "action", id: "f_1", name: "Do it", updatedAt: at, settings: { actionPackageId: "pkg_clay", actionKey } }] } });
    const [f] = last(calls(), column("lookup-audiences-record"));
    expect(f).toEqual({ id: "f", step: expect.any(String), behind: { "tables columns get t_1": expect.any(String) }, was: "inside" });
    // Another date is no change; another column is, though the step is the same; another setting of the step is one of the step.
    expect(last(calls(), column("lookup-audiences-record", "2"))).toEqual([f!]);
    const [posts] = last(calls(), column("salesforce-create-task"));
    expect([posts!.step === f!.step, posts!.behind, posts!.was]).toEqual([true, expect.not.objectContaining(f!.behind!), "leaves"]);
    const [edited] = last(calls({ domain: lit("a.example") }), column("lookup-audiences-record"));
    expect([edited!.step === f!.step, edited!.behind]).toEqual([false, f!.behind]);
    expect(last(calls(), { "tables columns get t_1": "not shown: auth_forbidden" })[0]!.behind).toMatchObject({ "tables columns get t_1": "not shown: auth_forbidden" });
  });
});

test("an ungated AI step that can use Slack is refused in Verify on a real row and on its own, and the play stays where it was", () => {
  const d = draft();
  const people = d.must("workflows", "triggers", "create", d.wf, "--input", '{"triggerType":"audience_segment","segmentId":"audseg_closedwon45d","entityType":"ACCOUNT"}');
  const company = d.tool("Company", "enrich-company", people.workflowNodeId);
  const verify = (...args: string[]) => clayx(["workflows", ...args], d.verify);
  const row = (verify("test-data", "seed", d.wf, "--trigger", people.resourceId).json as Json).data[0];
  expect(row.origin).toBe("record");
  const whole = ["test-data", "run", d.wf, "--trigger", people.resourceId, "--rows", row.id];
  const run = (verify(...whole).json as Json).runs[0].workflowRunId as string;
  d.settle(run);
  // Classify is the one use of this action that stays inside Clay, unless it is given a server.
  for (const useCase of ["decision", "claygent"]) {
    const ai = d.node(`Message ${useCase}`, { nodeType: "tool", tools: [action("use-ai", { useCase: lit(useCase), mcpServers: lit("slack"), prompt: lit("Send this account's contact a Slack message") }, "67ba01e9-1898-4e7d-afe7-7ebe24819a57")] }, company);
    const before = loadPlay(d.f, d.play);
    for (const args of [whole, ["test-data", "run", d.wf, "--rows", row.id], ["nodes", "test", d.wf, ai, "--source-run", run]]) {
      const e = errorOf(verify(...args));
      expect([args.join(" "), e.code, e.details.retryable]).toEqual([args.join(" "), "test_writes_outside", false]);
      expect(e.details.outsideSteps.map((s: Json) => s.id)).toContain(ai);
      expect(e.details.hint).toContain('Record the refused step as "not run for real" with this message, and go on');
    }
    // A refused call changes nothing about the attempt: no retry is used, and nobody is asked.
    expect(loadPlay(d.f, d.play)).toEqual(before);
  }
  expect(outsideCalls()).toEqual([]);
});

test("another live workflow on Audiences: the save never runs, what comes before it still tests, and pausing that workflow allows it", () => {
  const d = draft();
  const twin = (...args: string[]) => {
    const r = new ClayTwin(d.f.root).exec(args, d.f.root)!;
    if (r.exitCode !== 0) throw new Error(`${args.slice(0, 3).join(" ")}: ${r.stderr}`);
    return JSON.parse(r.stdout) as Json;
  };
  const people = d.must("workflows", "triggers", "create", d.wf, "--input", '{"triggerType":"audience_segment","segmentId":"audseg_closedwon45d","entityType":"ACCOUNT"}');
  const company = d.tool("Company", "enrich-company");
  const save = d.node("Save", { nodeType: "tool", tools: [action("upsert-audiences-record", { entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": ref("{{domain}}"), "recordFields|selectedRecordFields": lit(["domain"]), "recordFields|domain": ref("{{domain}}") })] }, company);
  const test_ = (...args: string[]) => clayx(["workflows", ...args], d.verify);
  const row = (test_("test-data", "seed", d.wf, "--trigger", people.resourceId).json as Json).data[0].id as string;

  // The play's own segment trigger is only a draft: it doesn't count.
  const whole = test_("test-data", "run", d.wf, "--trigger", people.resourceId, "--rows", row);
  expect([whole.exitCode, whole.stderr]).toEqual([0, ""]);
  const run = (whole.json as Json).runs[0].workflowRunId as string;
  d.settle(run);

  const other = twin("workflows", "create", "--name", "Welcome message").id as string;
  const start = twin("workflows", "triggers", "create", other, "--input", '{"triggerType":"audience_segment","segmentId":"audseg_closedwon45d","entityType":"ACCOUNT"}');
  twin("workflows", "nodes", "create", other, "--input", JSON.stringify({ name: "Look up", nodeType: "tool", tools: [real("enrich-company")], incomingEdges: [{ sourceNode: start.workflowNodeId }] }));
  twin("workflows", "publish", other);
  for (const args of [["test-data", "run", d.wf, "--trigger", people.resourceId, "--rows", row], ["nodes", "test", d.wf, save, "--source-run", run], ["nodes", "test", d.wf, company, "--source-run", run, "--from-here"]]) {
    const e = errorOf(test_(...args));
    expect([args[0], e.code]).toEqual([args[0], "test_writes_outside"]);
    expect(e.message).toContain(`the step "Save" (${save}), which writes to Audiences, and the live workflow ${other} starts from Audiences`);
  }
  expect(test_("nodes", "test", d.wf, company, "--source-run", run).stderr).toBe("");
  twin("workflows", "triggers", "update", start.resourceId, "--input", '{"status":"paused"}');
  expect(test_("nodes", "test", d.wf, save, "--source-run", run).stderr).toBe("");
});

describe("held requests", () => {
  const g = graph(step("a", {}, ["start"]), step("w", { tools: [action("send-slack-message")] }, ["a"]));
  const held = (name: string, input: Json, on_ = g, more = {}) => testRefusal({ ...call("approvals approve", "aar_1"), held: { action: name, input } }, on(on_, more));
  test("judged by what each one runs", () => {
    expect(held("workflows.nodes.test", { nodeId: "a", inputs: {} })).toBeNull();
    for (const sourceRunId of ["wfr_own", ""]) expect(steps(held("workflows.nodes.test", { nodeId: "a", sourceRunId }))).toEqual(["w"]);
    expect(steps(held("workflows.test-data.run", { rowIds: ["1"] }))).toEqual(["w"]);
    expect(held("workflows.code.test", {})).toBeNull();
    // One that reuses a run and names no step: that run's values may open the live-run check.
    const check = step("c", { nodeType: "conditional", tools: undefined, conditionalMode: "rules", inputMappingConfig: { run_mode: lit("test") }, rulesConditionalConfig: LIVE }, ["start"]);
    const gated = graph(check, { ...step("w", { tools: [action("send-slack-message")] }), incomingEdges: [{ sourceNodeId: "c", ruleId: "live" }] });
    expect(held("workflows.run", { inputs: {} }, gated)).toBeNull();
    for (const reuse of [{ sourceRunId: "wfr_own" }, { seedSourceContext: true }]) {
      const r = held("workflows.run", { inputs: {}, ...reuse }, gated);
      expect([steps(r), r!.hint.includes("without a source run")]).toEqual([["w"], true]);
    }
    expect(held("workflows.actions.test", {})!.code).toBe("test_call_unclear");
    expect(held("workflows.run", { startingNodeId: "a", nodeId: "w" })!.code).toBe("test_call_unclear");
  });
  test("one that starts at the trigger runs the whole draft, under any name the trigger has", () => {
    for (const id of ["start", "wft_start"]) for (const action_ of ["workflows.run", "workflows.nodes.test"]) {
      const on_ = { ...g, summary: { ...(g.summary as Json), triggers: [{ id: "wft_start", nodeId: "start" }] } };
      expect(steps(held(action_, { startingNodeId: id, inputs: { domain: "a.example" }, preserveSuppliedInputs: true }, on_))).toEqual(["w"]);
    }
    const quiet = graph(step("a", {}, ["start"]));
    expect(held("workflows.run", { startingNodeId: "start", inputs: {} }, quiet)).toBeNull();
  });
  test("a field nobody reviewed could make it run more, so it is refused and named", () => {
    for (const input of [{ nodeId: "a", fromHere: true }, { nodeId: "a", inputs: {}, downstream: false }, { rowIds: ["1"], all: true }]) {
      expect(held("workflows.nodes.test", input)).toMatchObject({ code: "test_call_unclear", message: expect.stringContaining(`("${Object.keys(input).at(-1)}")`) });
    }
  });
  test("a request that names a version runs only when it is the draft as it is now", () => {
    const plain = graph(step("a", {}, ["start"]));
    const latest = { [`workflows snapshots list ${WF}`]: { data: [{ id: "snap_2" }, { id: "snap_1" }] } };
    expect(held("workflows.runs.test", { inputs: {}, workflowSnapshotId: "snap_2" }, plain, latest)).toBeNull();
    expect(held("workflows.runs.test", { inputs: {}, workflowSnapshotId: "snap_1" }, plain, latest)!.code).toBe("test_call_unclear");
    expect(held("workflows.runs.test", { inputs: {}, useLiveVersion: true }, plain, latest)!.code).toBe("test_call_unclear");
  });
});

test("a published version is read from Clay once, and a changed copy on disk is not believed", () => {
  t = tempFactory();
  const args = ["workflows", "snapshots", "get", "wf_a", "snap_a"];
  const answer = { id: "snap_a", workflow: { id: "wf_a" }, nodes: [{ id: "n", nodeType: "tool", tools: [action("send-slack-message")] }], edges: [] };
  const g = guard({ [args.join(" ")]: answer });
  const read = cachedSnapshots(t.f, "ws_demo", g.read);
  expect([read(args), read(args), g.reads.length]).toEqual([answer, answer, 1]);
  const path = join(t.f.root, ".greenware", "test-guard", "versions", "ws_demo", "wf_a.snap_a.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("send-slack-message", "enrich-company"));
  expect([read(args), g.reads.length]).toEqual([answer, 2]);
  // Anything else is always read.
  read(["workflows", "get", "wf_a"]);
  read(["workflows", "get", "wf_a"]);
  expect(g.reads.length).toBe(4);
});

test("what starts no step still works on a draft that writes: adding and seeding test rows, and a code test", () => {
  const d = draft();
  d.tool("Tell the AE", SLACK);
  expect(clayx(["workflows", "test-data", "add", d.wf, "--rows", '[{"inputs":{"domain":"a.example"}}]'], d.verify).exitCode).toBe(0);
  writeFileSync(join(playDir(d.f, d.play), "step.py"), "def handler(context):\n    return {'ok': True}\n");
  const ran = clayx(["workflows", "code", "test", "--file", "step.py"], d.build);
  expect([ran.exitCode, ran.stderr]).toEqual([0, ""]);
  const audience = d.must("workflows", "triggers", "create", d.wf, "--input", '{"triggerType":"audience_segment","audienceSegmentId":"audseg_x"}').resourceId as string;
  const seeded = clayx(["workflows", "test-data", "seed", d.wf, "--trigger", audience], d.verify);
  // Whatever the twin says about this trigger's rows, the guard isn't what answers.
  expect(seeded.exitCode === 0 || !errorOf(seeded).code.startsWith("test_")).toBe(true);
  expect(outsideCalls()).toEqual([]);
});

test("the engine's own searches start no workflow step", () => {
  expect(testRefusal({ command: "searches query-mode run", given: [["--limit", "10"]], positionals: ["srch_1"], args: ["srch_1", "--limit", "10"] }, guard({}))).toBeNull();
});

test("a function play's draft is held to the same rule", async () => {
  t = tempFactory({ gold: true });
  const runner = new ScriptedRunner("function");
  const play = createPlay(t.f, "acme", "Normalize incoming domains as a reusable function", { id: "fn" });
  await advance(t.f, play, { runner });
  decideGate(t.f, play, { gate: "A", decision: "approved" });
  expect(await advance(t.f, play, { runner, maxSteps: 1 })).toMatchObject({ stage: "verify", deliverable: "function" });
  savePlay(t.f, { ...loadPlay(t.f, play), status: "running" });
  // A write Build left in the draft it was approved to make, in the version its signed snapshot names.
  const path = join(playDir(t.f, play), "snapshot.json");
  const { mac: _, ...snapshot } = JSON.parse(readFileSync(path, "utf8")) as Json;
  const wf = snapshot.workflowId as string;
  const twin = (...args: string[]) => JSON.parse(new ClayTwin(t!.f.root).exec(args, t!.f.root)!.stdout) as Json;
  const [normalize] = snapshot.functionTarget.nodeIds as string[];
  const slack = twin("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name: "Tell the AE", nodeType: "tool", tools: [real(SLACK)], incomingEdges: [{ sourceNode: normalize }] })).nodeId as string;
  const snapshotId = twin("workflows", "snapshots", "list", wf).data[0].id as string;
  writeFileSync(path, JSON.stringify(signRecord(t.f.root, { ...snapshot, snapshotId })));
  const built = loadPlay(t.f, play);
  savePlay(t.f, { ...built, builtDraft: { ...built.builtDraft!, snapshotId } });
  const verify = { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "verify" as const, mode: "twin" as const };
  const row = twin("workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"domain":"a.example"}}]').data[0].id as string;
  for (const args of [["test-data", "run", wf, "--rows", row], ["nodes", "test", wf, slack, "--inputs", "{}"]]) expect(errorOf(clayx(["workflows", ...args], verify)).code).toBe("test_writes_outside");
  expect(clayx(["workflows", "nodes", "test", wf, normalize!, "--inputs", '{"domain":"a.example"}'], verify).stderr).toBe("");
  expect(outsideCalls()).toEqual([]);
});

describe("the shipped sample plans, as the drafts Build is told to leave", () => {
  const rule = (input: string, value: string, id = "go") => ({ rules: [{ id, name: id, condition: { type: "BinOp", dataPath: [input], operator: "Equal", value } }] });
  const from = (key: string, node: string) => ({ properties: { [key]: { sourceNodeId: node, sourcePath: `$.${key}` } } });
  const conditional = (id: string, input: string, value: string, source: string, after: object) => ({ ...step(id, { nodeType: "conditional", tools: undefined, conditionalMode: "rules", inputSchema: from(input, source), rulesConditionalConfig: rule(input, value) }), incomingEdges: [after] });
  const via = (sourceNodeId: string) => ({ sourceNodeId, ruleId: "go" });
  const suppress = step("Check suppression", { tools: [{ toolType: "clay_function", tableId: "t_suppress", functionName: "suppression_check", inputMappingConfig: {} }] }, ["start"]);
  const task = (after: object) => ({ ...step("Create Salesforce Task", { tools: [action("create-task", {}, "pkg_salesforce")] }), incomingEdges: [after] });

  // fixtures/plays/inbound-routing: a settings step always says "live", and the rule's own value is "off" until golive.md changes it.
  const inbound = (release = "off") => graph(
    suppress,
    step("Build Task payload", { nodeType: "code", tools: undefined, code: 'def main(context):\n    return {"OwnerId": context.get_input("owner_id")}' }, ["Release setting"]),
    step("Release setting", { nodeType: "code", tools: undefined, code: 'def handler(context):\n    return {"task_release": "live"}' }, ["Check suppression"]),
    conditional("Create Task now?", "task_release", release, "Release setting", { sourceNodeId: "Build Task payload" }),
    task(via("Create Task now?")),
  );
  // fixtures/plays/champion-change: a kill switch at "off", and status writes behind run_mode.
  const champion = (kill = "off", mode = "test") => graph(
    step("Play settings", { nodeType: "merge", tools: undefined, mergeInputMappingConfig: { run_mode: lit(mode), kill_switch: lit(kill) } }, ["start"]),
    { ...suppress, incomingEdges: [{ sourceNodeId: "Play settings" }] },
    conditional("Kill switch", "kill_switch", "on", "Play settings", { sourceNodeId: "Check suppression" }),
    task(via("Kill switch")),
    conditional("Mode gate", "run_mode", "live", "Play settings", { sourceNodeId: "Kill switch", isDefaultRoute: true }),
    { ...step("Write status", { tools: [action("upsert-audiences-record")] }), incomingEdges: [via("Mode gate")] },
  );

  test("each tests whole with one declaration, for every play of the client, and names it when it is missing", () => {
    for (const draft_ of [inbound(), champion()]) {
      expect(testRefusal(WHOLE, on(draft_, {}, { readOnly: ["t_suppress"] }))).toBeNull();
      const r = testRefusal(WHOLE, on(draft_))!;
      expect([steps(r), r.message.includes("gw client read-only acme t_suppress --play p")]).toEqual([["Check suppression"], true]);
    }
  });
  test("once golive.md's value is in the draft, no test runs it", () => {
    for (const draft_ of [inbound("live"), champion("on")]) expect(steps(testRefusal(WHOLE, on(draft_, {}, { readOnly: ["t_suppress"] })))).toEqual(["Create Salesforce Task"]);
  });
});
