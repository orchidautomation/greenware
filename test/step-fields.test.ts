/** A wrongly named field in a built step is caught at Build, and a test refused for one names it (ORCHID-796). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { confirmedOpening } from "../src/core/confirmed.ts";
import { type DraftFacts, draftWrites, leavesClay } from "../src/core/draft-reach.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import { nodeFacts, nodeReach } from "../src/core/golive.ts";
import { decideGate, gateReview } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents, savePlay } from "../src/core/play.ts";
import { testableCommand } from "../src/core/made-events.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { sendBackCommand } from "../src/core/untested.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { fieldProblems, stepFieldErrors, TOOL_TYPES } from "../src/core/step-fields.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

type Body = Record<string, unknown>;
const lit = (value: unknown) => ({ type: "static", value });
const SOQL = { actionKey: "enrich-company", actionPackageId: "pkg_clay" };
const tool = (entry: Body, over: Body = {}): Body => ({ id: "wfn_1", name: "Find account", nodeType: "tool", tools: [entry], ...over });
const problems = (body: Body) => stepFieldErrors({ nodes: [body] });

test("the names are the ones in Clay's own documentation", () => {
  const skills = join(PACKAGE_ROOT, "knowledge/clay-official/agent-plugins/clay/skills");
  const docs = (readdirSync(skills, { recursive: true }) as string[]).map((x) => join(skills, x)).filter((x) => x.endsWith(".md") && statSync(x).isFile()).map((x) => readFileSync(x, "utf8")).join("\n");
  expect([...new Set([...docs.matchAll(/"?toolType"?: ?"([^"]+)"/g)].map((m) => m[1]!))].sort()).toEqual(Object.keys(TOOL_TYPES).sort());
  for (const [type, { needs }] of Object.entries(TOOL_TYPES)) for (const field of needs) expect(docs).toMatch(new RegExp(`toolType"?: ?"${type}"[^}]*"?${field}"?|"?${field}"?[^}]*toolType"?: ?"${type}"`));
  for (const field of ["subworkflowId", "agentClaygentId", "agentPrompt", "inputMappingConfig"]) expect(docs).toContain(field);
  const help = readFileSync(join(PACKAGE_ROOT, "fixtures/clay-cli/cli-reference-1.39.0.md"), "utf8");
  for (const field of ["waterfallConfig", "providers", "actionPackageId", "actionKey"]) expect(help).toContain(field);
});

test("a wrong field is named with the step and what is there instead", () => {
  expect(problems(tool({ type: "clay_action", ...SOQL }))).toEqual([
    'the step "Find account" (wfn_1) has no "toolType" in its tools entry (it has "type": "clay_action" instead). "toolType" must be "clay_action" (a Clay action) or "clay_function" (a table function). Correct it with `nodes update` and read the step back',
  ]);
  for (const [body, says] of [
    [tool({ toolType: "action", ...SOQL }), 'has "toolType": "action" in its tools entry. "toolType" must be "clay_action"'],
    [tool({ ...SOQL }), 'has no "toolType" in its tools entry (it has only "actionKey", "actionPackageId")'],
    [tool({ tool_type: "clay_action", ...SOQL }), '(it has "tool_type": "clay_action" instead)'],
    [tool({ toolType: "clay_action", action: "enrich-company", actionPackageId: "pkg_clay" }), 'has no "actionKey" in its tools entry (it has "action": "enrich-company" instead)'],
    [tool({ toolType: "clay_action", actionKey: "enrich-company", packageId: "pkg_clay" }), 'has no "actionPackageId" in its tools entry (it has "packageId": "pkg_clay" instead)'],
    [tool({ toolType: "clay_function", functionId: "t_1" }), 'has no "tableId" in its tools entry (it has "functionId": "t_1" instead)'],
    [{ name: "Find account", nodeType: "tool", tool: SOQL }, 'has no "tools" (it has "tool" instead)'],
    [{ name: "Score", nodeType: "subworkflow_call", workflowId: "wf_fn" }, 'has no "subworkflowId" (it has "workflowId": "wf_fn" instead)'],
    [{ name: "Research", nodeType: "agent", claygentId: "c_1" }, 'has no "agentPrompt" and no "agentClaygentId" (it has "claygentId": "c_1" instead)'],
    [{ name: "Find account", type: "tool", tools: [] }, 'has no "nodeType" (it has "type": "tool" instead)'],
    [{ name: "Find email", nodeType: "waterfall", waterfallConfig: { providers: [{ id: "a", ...SOQL }, { id: "b", key: "find-email", actionPackageId: "p" }] } }, 'has no "actionKey" in provider 2 of its waterfallConfig (it has "key": "find-email" instead)'],
    [tool({ toolType: "clay_action", ...SOQL, inputMappingConfig: { domain: { kind: "static", value: "a.example" } } }), 'has no "type" for the input "domain" in its tools entry'],
  ] as [Body, string][]) expect(problems(body).join("\n")).toContain(says);
});

test("a value that could be a secret or a text is never repeated", () => {
  const key = `sk_live_${"51H8xYzAbCdEfGhIjKlMnOpQr"}`;
  for (const value of [key, "call Pat Doe at home"]) {
    const [said] = problems(tool({ toolType: value, ...SOQL }));
    expect(said).toContain('has a "toolType" that isn\'t one');
    expect(said).not.toContain(value);
  }
});

test("a step written as Clay documents it has nothing wrong", () => {
  for (const body of [
    tool({ toolType: "clay_action", ...SOQL, inputMappingConfig: { a: lit("x"), b: { type: "reference", expression: "{{a}}" }, c: { type: "skip" }, d: { type: "coalesce", candidates: [] }, e: null } }),
    tool({ toolType: "clay_function", tableId: "t_1" }),
    { name: "Tell", nodeType: "tool", message: { body: "Hi" } }, { name: "Task", nodeType: "tool", repTask: { title: "Call" } },
    { name: "Score", nodeType: "subworkflow_call", subworkflowId: "wf_fn" }, { name: "Score", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: "wf_fn" } },
    { name: "Research", nodeType: "agent", agentClaygentId: "c_1", tools: [] }, { name: "Write", nodeType: "agent", agentName: "w", agentPrompt: "Write" },
    { name: "Find email", nodeType: "waterfall", waterfallConfig: { providers: [{ id: "a", ...SOQL }], validation: null } },
    { name: "Check", nodeType: "conditional" }, { name: "Code", nodeType: "code", code: "x" }, { name: "Later", nodeType: "a_type_clay_added" },
  ] as Body[]) expect([body, fieldProblems(body)]).toEqual([body, []]);
});

describe("why a test is refused", () => {
  const facts: DraftFacts = { switches: [], readOnly: [], client: "acme", play: "p", twin: true, read: () => undefined };
  const why = (body: Body) => draftWrites({ summary: { workflowId: "wf_1", triggers: [{ id: "trg_1", nodeId: "tn" }], edges: [] }, nodes: [{ id: "n", name: "Look up", incomingEdges: [{ sourceNode: "tn" }], ...body }] }, null, facts);

  test("a step Greenware can't read says which field, never that it may write or send, and stays refused", () => {
    for (const entry of [{ type: "clay_action", ...SOQL }, { toolType: "clay_action", action: "enrich-company", actionPackageId: "pkg_clay" }, { toolType: "clay_function", functionId: "t_1" }]) {
      const [found, ...more] = why({ nodeType: "tool", tools: [entry] });
      expect(more).toEqual([]);
      expect([found!.kind, found!.field]).toEqual(["unsure", true]);
      expect(found!.why).toStartWith("is a step Greenware can't read, so it can't tell what it does: it has no ");
      expect(found!.why).not.toMatch(/may write or send/);
      expect(leavesClay(found!)).toBe(true);
    }
    expect(why({ nodeType: "tool", tools: [{ toolType: "clay_action", ...SOQL }] })).toEqual([]);
    const { nodeType, tools } = nodeFacts({ nodeType: "tool", tools: [{ type: "clay_action", ...SOQL }] });
    expect(nodeReach(nodeType!, tools)).toEqual({ inside: false, why: "holds a tool with no type or name that Greenware knows: Greenware can't tell what it reaches" });
  });

  test("one good provider doesn't clear a waterfall whose other one can't be read", () => {
    expect(why({ nodeType: "waterfall", waterfallConfig: { providers: [{ id: "a", ...SOQL }, { id: "b", key: "send-email", actionPackageId: "p" }] } })).toMatchObject([{ kind: "unsure", field: true }]);
  });

  test("an action Greenware hasn't read is said to be that, and only an AI step may write or send", () => {
    const [unknown] = why({ nodeType: "tool", tools: [{ toolType: "clay_action", actionKey: "acme-lookup", actionPackageId: "p" }] });
    expect(unknown).toMatchObject({ kind: "unsure", why: 'runs the action "acme-lookup", and Greenware can\'t tell whether it only reads: it isn\'t in the list of Clay actions Greenware has reviewed' });
    expect(unknown!.field).toBeUndefined();
    expect(why({ nodeType: "teleport" })).toMatchObject([{ kind: "unsure", why: 'is a "teleport" step, and Greenware can\'t tell what that does' }]);
    expect(why({ nodeType: "tool", tools: [{ toolType: "clay_action", actionKey: "use-ai", actionPackageId: "pkg_clay" }] })[0]!.why).toBe("may write or send (use-ai): Greenware can't prove it only reads");
  });
});

test("simulated Clay refuses a tool of no known type when it validates, and stops the step when it runs", () => {
  t = tempFactory();
  const call = (...args: string[]) => {
    const r = new ClayTwin(t!.f.root).exec(args, t!.f.root)!;
    return { code: r.exitCode, json: (r.stdout ? JSON.parse(r.stdout) : {}) as Record<string, any> };
  };
  const wf = call("workflows", "create", "--name", "Draft").json.id as string;
  const start = call("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "csv_upload" })).json.workflowNodeId as string;
  // Clay's documentation lets a step be written in outline first, so creating it is no error.
  const made = call("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Find account", tools: [{ type: "clay_action", ...SOQL, inputMappingConfig: { domain: lit("a.example") } }], incomingEdges: [{ sourceNode: start }] }));
  expect(made.code).toBe(0);
  const node = made.json.nodeId as string;
  const says = 'has no "toolType" in its tools entry (it has "type": "clay_action" instead)';
  const refused = call("workflows", "graph", "validate", wf);
  expect(refused.json.valid).toBe(false);
  expect(refused.json.errors).toEqual([{ code: "tool_not_configured", message: `Tool node "Find account" ${says}`, nodeId: node }]);
  const tested = () => {
    const run = call("workflows", "nodes", "test", wf, node, "--inputs", "{}").json;
    return JSON.stringify(call("workflows", "runs", "steps", wf, run.workflowRunId ?? run.runId ?? run.id).json);
  };
  expect(tested()).toContain("the tool node has no");
  expect(call("workflows", "nodes", "update", wf, node, "--input", JSON.stringify({ tools: [{ toolType: "clay_action", ...SOQL, inputMappingConfig: { domain: lit("a.example") } }] })).code).toBe(0);
  expect(call("workflows", "graph", "validate", wf).json.valid).toBe(true);
  expect(tested()).toContain('"completed"');
});

// ---------------------------------------------------------------------------------------------------------------------
// In a play

const REF: PlayRef = { client: "acme", id: "wrong-field" };
const scripted = new ScriptedRunner("lookalikes");
const clay = (stage: "build" | "verify" | "human", args: string[]) => clayx(args, { factory: t!.f, client: loadClient(t!.f, "acme"), stage, play: REF, mode: "twin" });
const builtIn = (dir: string) => JSON.parse(readFileSync(join(dir, "build.json"), "utf8")) as { workflowId: string };
const STEP = "Find similar companies";
const stepOf = (wf: string) => (clay("human", ["workflows", "graph", "get", wf, "--mode", "full"]).json as { nodes: (Body & { id: string; tools: Body[] })[] }).nodes.find((n) => n.name === STEP)!;
/** Names the tool type as a model did: `type`. Or puts it right. */
function rename(wf: string, right: boolean) {
  const { id, tools } = stepOf(wf);
  const { toolType, type, ...rest } = tools[0]!;
  const kind = toolType ?? type;
  expect(clay("build", ["workflows", "nodes", "update", wf, id, "--input", JSON.stringify({ tools: [right ? { toolType: kind, ...rest } : { type: kind, ...rest }] })]).exitCode).toBe(0);
  expect(clay("build", ["workflows", "nodes", "get", wf, id]).exitCode).toBe(0);
}
const runner = (build: (ctx: StageContext, attempt: number) => void): Runner => {
  let attempt = 0;
  return { name: "wrong-field", runStage: async (ctx) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "build") build(ctx, ++attempt);
    return r;
  } };
};
async function atGateA() {
  t = tempFactory({ gold: true });
  createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: REF.id });
  await advance(t.f, REF, { runner: scripted });
  acceptAllDefaults(t.f, REF);
  await advance(t.f, REF, { runner: scripted });
  decideGate(t.f, REF, { gate: "A", decision: "approved" });
}

describe("Build", () => {
  test("a draft with a wrongly named field fails, the next attempt is told which, and the play goes on by itself", async () => {
    await atGateA();
    const prompts: string[] = [];
    const run = runner((ctx, attempt) => {
      prompts.push(ctx.prompt);
      rename(builtIn(ctx.dir).workflowId, attempt > 1);
    });
    await advance(t!.f, REF, { runner: run, maxSteps: 1 });
    const flawed = loadPlay(t!.f, REF).attempts.at(-1)!;
    expect(flawed).toMatchObject({ stage: "build", outcome: "flawed" });
    expect(flawed.errors[0]).toMatch(new RegExp(`^the step "${STEP}" \\(\\S+\\) has no "toolType" in its tools entry \\(it has "type": "clay_action" instead\\)`));
    expect(loadPlay(t!.f, REF)).toMatchObject({ stage: "build", status: "ready" });
    await advance(t!.f, REF, { runner: run, maxSteps: 1 });
    expect(prompts[1]).toContain('has no "toolType" in its tools entry');
    expect(loadPlay(t!.f, REF)).toMatchObject({ stage: "verify", status: "ready" });
    expect(readEvents(t!.f, REF).filter((e) => e.type === "stage.retry")).toHaveLength(1);
    expect(playDir(t!.f, REF)).toContain(REF.id);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A play whose Build an older Greenware passed

/** Changes the draft where simulated Clay keeps it, with no command: what an older Greenware's Build left behind. */
function leftBehind(wf: string, name: string, change: (node: Body) => void) {
  const at = join(t!.f.root, ".greenware/twin/state.json");
  const state = JSON.parse(readFileSync(at, "utf8")) as { workflows: Record<string, { nodes: Body[] }> };
  change(state.workflows[wf]!.nodes.find((n) => n.name === name)!);
  writeFileSync(at, JSON.stringify(state));
}
const wrongTool = (node: Body) => { const [{ toolType, ...rest }] = node.tools as [Body]; node.tools = [{ type: toolType, ...rest }]; };
/** A waterfall whose one provider has `key` for `actionKey`: simulated Clay's validation says nothing of it. */
const wrongProvider = (node: Body) => { Object.assign(node, { nodeType: "waterfall", waterfallConfig: { providers: [{ id: "a", key: "enrich-company", actionPackageId: "pkg_clay" }] } }); delete node.tools; };
const rightTool = (node: Body) => { delete node.waterfallConfig; Object.assign(node, { nodeType: "tool", tools: [{ toolType: "clay_action", ...SOQL, inputMappingConfig: { domain: { type: "reference", expression: "{{domain}}" } } }] }); };
/** Verify with every test refused: it confirms nothing. */
function nothingTested(dir: string) {
  const { snapshotId } = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as { snapshotId: string };
  const { assertions } = JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")) as { assertions: { id: string }[] };
  writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId, realRecordsTested: 0, runs: [], verdicts: assertions.map(({ id }) => ({ id, status: "unverified", evidence: "every test was refused" })) }));
  writeFileSync(join(dir, "verification.md"), ["Summary", "Assertions", "Real records tested", "Cost observed", "Fix list"].map((h) => `## ${h}\n\nnone\n`).join("\n"));
  return { ok: true as const };
}
const lists = (dir: string) => readdirSync(join(dir, "feedback")).filter((x) => x.startsWith("verify-")).sort().map((x) => readFileSync(join(dir, "feedback", x), "utf8"));
/** The review as `gw show` opens it: its steps are read from Clay then. */
const review = () => gateReviewLines(t!.f, loadPlay(t!.f, REF), "B", { steps: gateReview(t!.f, REF, "B")!.steps }).map((l) => l.text).join("\n");

describe("a play already past Build", () => {
  test("at Verify, a draft simulated Clay now refuses goes to Build by itself, is corrected, and goes on", async () => {
    await atGateA();
    const run = runner((ctx, attempt) => { if (attempt > 1) rename(builtIn(ctx.dir).workflowId, true); });
    await advance(t!.f, REF, { runner: run, maxSteps: 1 });
    const dir = playDir(t!.f, REF);
    leftBehind(builtIn(dir).workflowId, STEP, wrongTool);
    await advance(t!.f, REF, { runner: run, maxSteps: 1 });
    expect(loadPlay(t!.f, REF)).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
    expect(lists(dir).at(-1)).toContain('has no "toolType" in its tools entry (it has "type": "clay_action" instead)');
    expect(await advance(t!.f, REF, { runner: run })).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 1 });
  });

  test("when a cause Build can fix kept every test off the real records, it goes back once for each plan, and Gate B then says nothing was tested and why", async () => {
    await atGateA();
    const seen: string[] = [];
    const run: Runner = { name: "refused", runStage: async (ctx) => {
      seen.push(ctx.stage);
      if (ctx.stage === "verify") return nothingTested(ctx.dir);
      if (ctx.stage === "build" && seen.filter((s) => s === "build").length > 1) leftBehind(builtIn(ctx.dir).workflowId, STEP, rightTool);
      return scripted.runStage(ctx);
    } };
    // Each Build leaves a sound draft, and each time Verify meets the wrong field.
    const spoiled = async () => {
      await advance(t!.f, REF, { runner: run, maxSteps: 1 });
      expect(loadPlay(t!.f, REF)).toMatchObject({ stage: "verify", status: "ready" });
      leftBehind(builtIn(playDir(t!.f, REF)).workflowId, STEP, wrongProvider);
      return advance(t!.f, REF, { runner: run, maxSteps: 1 });
    };
    expect(await spoiled()).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
    const [sent, ...more] = lists(playDir(t!.f, REF));
    expect(more).toEqual([]);
    expect(sent).toContain(`No test could run on a real record, because of this: the step "${STEP}"`);
    expect(sent).toContain('has no "actionKey" in provider 1 of its waterfallConfig (it has "key": "enrich-company" instead)');
    expect(sent).toContain("is sent once");
    // The second time it goes on.
    expect((await spoiled()).stage).toBe("audit");
    const play = await advance(t!.f, REF, { runner: run });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 1 });
    expect(seen.filter((s) => s === "build")).toHaveLength(2);
    const opening = confirmedOpening(t!.f, play).join("\n");
    expect(opening).toContain("Nothing was confirmed on real records");
    expect(opening).toMatch(new RegExp(`Greenware runs no test through the whole draft, because "${STEP}" is a step Greenware can't read, so it can't tell what it does: it has no "actionKey".* Build was sent this once, and it is still so\\.`));
    // The command it prints can work: it names what Build has to correct, and starts Build.
    const command = 'gw reject acme/wrong-field --gate B --to build --comment "Correct the wrongly named field of each step Greenware can\'t read"';
    expect(review()).toContain(command);
    expect(review()).not.toContain("put every write behind");
    decideGate(t!.f, REF, { gate: "B", decision: "rejected", to: "build", comment: "Correct the wrongly named field of each step Greenware can't read" });
    expect(loadPlay(t!.f, REF)).toMatchObject({ stage: "build", status: "ready" });
    // A play that says nothing of it (one an older Greenware brought here) opens as before.
    expect(confirmedOpening(t!.f, { ...play, untested: undefined }).join("\n")).not.toContain("runs no test");
  }, 90_000);

  test("with no build loop left, it goes on to Gate B, which says why", async () => {
    await atGateA();
    t!.f.config.maxBuildLoops = 0;
    const run: Runner = { name: "refused", runStage: async (ctx) => (ctx.stage === "verify" ? nothingTested(ctx.dir) : scripted.runStage(ctx)) };
    await advance(t!.f, REF, { runner: run, maxSteps: 1 });
    leftBehind(builtIn(playDir(t!.f, REF)).workflowId, STEP, wrongProvider);
    const play = await advance(t!.f, REF, { runner: run });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 0 });
    const opening = confirmedOpening(t!.f, play).join("\n");
    expect(opening).toContain("Greenware runs no test through the whole draft");
    expect(opening).not.toContain("Build was sent this");
  });

  test("at Gate B it stays there, and the review names the field and prints the way back; once published nothing touches it", async () => {
    await atGateA();
    const at = await advance(t!.f, REF, { runner: scripted });
    expect(at).toMatchObject({ stage: "gate_b", status: "gate" });
    const wf = builtIn(playDir(t!.f, REF)).workflowId;
    leftBehind(wf, STEP, wrongProvider);
    expect(await advance(t!.f, REF, { runner: scripted })).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(review()).toContain('has no "actionKey" in provider 1 of its waterfallConfig');
    expect(review()).toContain("--gate B --to build --comment \"Correct the wrongly named field");
    leftBehind(wf, STEP, rightTool);
    savePlay(t!.f, { ...loadPlay(t!.f, REF), stage: "document", status: "done" });
    leftBehind(wf, STEP, wrongTool);
    expect(await advance(t!.f, REF, { runner: scripted })).toMatchObject({ status: "done" });
  }, 90_000);
});

test("the command printed for a signal's untested events is one that can work, or none", () => {
  const ref = "acme/p";
  expect(testableCommand(ref, `The step "Look up" is a step Greenware can't read, so it can't tell what it does: it has no "toolType" in its tools entry`)).toBe(sendBackCommand(ref, ["field"]));
  expect(testableCommand(ref, 'The step "Tell sales" writes or sends outside Clay (slack-send), and the tested draft doesn\'t hold it off, so a test would really do it')).toBe(sendBackCommand(ref, ["gate"]));
  // Nobody can settle these, and a live-run check before one gets nothing tested.
  for (const why of ['runs the action "acme-lookup", and Greenware can\'t tell whether it only reads: it isn\'t in the list', "may write or send (use-ai): Greenware can't prove it only reads"]) expect(testableCommand(ref, `The step "X" ${why}`)).toBeUndefined();
});
