/** A wrongly named field in a built step is caught at Build, and a test refused for one names it (ORCHID-796). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { confirmedOpening } from "../src/core/confirmed.ts";
import { type DraftFacts, draftWrites, leavesClay, wrongFields } from "../src/core/draft-reach.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import { nodeFacts, nodeReach } from "../src/core/golive.ts";
import { gateReview } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents, savePlay } from "../src/core/play.ts";
import { testableCommand } from "../src/core/made-events.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { sendBackCommand, untestedBecause } from "../src/core/untested.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { fieldProblems, stepFieldErrors, TOOL_TYPES } from "../src/core/step-fields.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideRead as decideGate, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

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
  // Clay's skills are downloaded by the installer and not in this repository, so the lines that name each field are kept in a fixture.
  const { toolTypes, lines } = JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures/clay-cli/step-fields.json"), "utf8")) as { toolTypes: string[]; lines: { file: string; line: string; names: string[] }[] };
  expect(Object.keys(TOOL_TYPES).sort()).toEqual(toolTypes);
  for (const [type, { needs }] of Object.entries(TOOL_TYPES)) expect(lines.some((x) => x.line.includes(`"toolType": "${type}"`) && needs.every((n) => x.names.includes(n)))).toBe(true);
  for (const { line, names } of lines) for (const name of names) expect(line).toContain(name);
  // Every field the check can name is in one of those lines.
  const bodies: Body[] = [{ nodeType: "" }, { nodeType: "tool" }, tool({}), tool({ toolType: "clay_action", inputMapping: { a: 1 } }), tool({ toolType: "clay_function" }), { nodeType: "subworkflow_call" }, { nodeType: "agent" }, { nodeType: "waterfall" }, { nodeType: "waterfall", waterfallConfig: {} }, tool({ toolType: "clay_action", ...SOQL, inputMappingConfig: { a: {} } })];
  const named = new Set(bodies.flatMap(fieldProblems).map((x) => x.field));
  expect([...named].sort()).toEqual(["actionKey", "actionPackageId", "agentPrompt", "inputMappingConfig", "nodeType", "providers", "subworkflowId", "tableId", "toolType", "tools", "type", "waterfallConfig"]);
  for (const name of named) expect([name, lines.some((x) => x.names.includes(name))]).toEqual([name, true]);
  const kept = (file: string) => join(PACKAGE_ROOT, file.startsWith("cli-") ? "fixtures/clay-cli" : "knowledge/clay-official/agent-plugins", file);
  for (const { file, line } of lines.filter((x) => existsSync(kept(x.file)))) expect(readFileSync(kept(file), "utf8")).toContain(line);
});

test("a wrong field is named with the step and what is there instead", () => {
  expect(problems(tool({ type: "clay_action", ...SOQL }))).toEqual([
    'the step "Find account" (wfn_1) has no "toolType" in its tools entry (it has "type": "clay_action" instead). "toolType" must be "clay_action" (a Clay action) or "clay_function" (a table function). Correct it with `nodes update` and read the step back',
  ]);
  for (const [body, says] of [
    [tool({ toolType: "action", ...SOQL }), 'has a "toolType" in its tools entry that isn\'t one Clay documents. "toolType" must be "clay_action"'],
    [tool({ ...SOQL }), 'has no "toolType" in its tools entry (it has only "actionKey", "actionPackageId")'],
    [tool({ tool_type: "clay_action", ...SOQL }), '(it has "tool_type": "clay_action" instead)'],
    [tool({ toolType: "clay_action", action: "enrich-company", actionPackageId: "pkg_clay" }), 'has no "actionKey" in its tools entry (it has "action" instead)'],
    [tool({ toolType: "clay_action", actionKey: "enrich-company", packageId: "pkg_clay" }), 'has no "actionPackageId" in its tools entry (it has "packageId" instead)'],
    [tool({ toolType: "clay_function", functionId: "t_1" }), 'has no "tableId" in its tools entry (it has "functionId" instead)'],
    [{ name: "Find account", nodeType: "tool", tool: SOQL }, 'has no "tools" (it has "tool" instead)'],
    [{ name: "Score", nodeType: "subworkflow_call", workflowId: "wf_fn" }, 'has no "subworkflowId" (it has "workflowId" instead)'],
    [{ name: "Research", nodeType: "agent", claygentId: "c_1" }, 'has no "agentPrompt" and no "agentClaygentId" (it has "claygentId" instead)'],
    [{ name: "Find account", type: "tool", tools: [] }, 'has no "nodeType" (it has "type" instead)'],
    [{ name: "Find email", nodeType: "waterfall", waterfallConfig: { providers: [{ id: "a", ...SOQL }, { id: "b", key: "find-email", actionPackageId: "p" }] } }, 'has no "actionKey" in provider 2 of its waterfallConfig (it has "key" instead)'],
    [{ name: "Find account", nodeType: "tool", tools: [] }, 'the step "Find account" has an empty "tools". Give it one "tools" entry'],
    [{ name: "Find email", nodeType: "waterfall", waterfallConfig: { providers: [] } }, 'has an empty "providers" in its waterfallConfig. List'],
    [{ name: "Find email", nodeType: "waterfall", waterfall: { providers: [{ id: "a", ...SOQL }] } }, 'the step "Find email" has "waterfall" where "waterfallConfig" belongs. Write what it holds under "waterfallConfig"'],
    [{ name: "Find email", nodeType: "waterfall" }, 'has no "waterfallConfig"'],
    [tool({ toolType: "clay_action", ...SOQL, inputMapping: { domain: lit("a.example") } }), 'has "inputMapping" in its tools entry where "inputMappingConfig" belongs'],
    [{ name: "Score", nodeType: "subworkflow_call", subworkflowId: "wf_fn", inputMapping: { a: lit("x") } }, 'has "inputMapping" where "inputMappingConfig" belongs'],
    [tool({ toolType: "clay_action", ...SOQL, inputMappingConfig: { domain: { kind: "static", value: "a.example" } } }), 'has no "type" for the input "domain" in its tools entry'],
  ] as [Body, string][]) expect(problems(body).join("\n")).toContain(says);
});

test("a value that could be a secret or a text is never repeated", () => {
  const key = `sk_live_${"51H8xYzAbCdEfGhIjKlMnOpQr"}`;
  for (const value of [key, "call Pat Doe at home"]) {
    const [said] = problems(tool({ toolType: value, ...SOQL }));
    expect(said).toContain('has a "toolType" in its tools entry that isn\'t one');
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
    // The right field is there, so another name beside it hides nothing.
    { name: "Find email", nodeType: "waterfall", waterfall: { providers: [] }, waterfallConfig: { providers: [{ id: "a", ...SOQL }] } }, { name: "Find email", nodeType: "waterfall", waterfall: { x: 1 }, nodeConfig: { waterfallConfig: { providers: [{ id: "a", ...SOQL }] } } },
    tool({ toolType: "clay_action", ...SOQL, inputMappings: [{ a: 1 }], inputMappingConfig: { a: lit("x") } }),
    // Clay keeps a published agent step's prompt here (`workflows snapshots get --help`).
    { name: "Research", nodeType: "agent", claygentSnapshot: { prompt: "Find it" } },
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

  test("a setting under a name Clay doesn't document is never read as a harmless lookup", () => {
    for (const body of [{ nodeType: "waterfall", waterfall: { providers: [{ id: "a", ...SOQL }] } }, { nodeType: "tool", tools: [{ toolType: "clay_action", ...SOQL, inputMapping: { domain: lit("a.example") } }] }]) {
      const found = why(body);
      expect(found).toMatchObject([{ kind: "unsure", field: true }]);
      expect(found[0]!.why).toContain(" belongs");
      expect(leavesClay(found[0]!)).toBe(true);
    }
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
    const told: string[] = [];
    const run = runner((ctx, attempt) => { told.push(ctx.prompt); if (attempt > 1) rename(builtIn(ctx.dir).workflowId, true); });
    await advance(t!.f, REF, { runner: run, maxSteps: 1 });
    const dir = playDir(t!.f, REF);
    leftBehind(builtIn(dir).workflowId, STEP, wrongTool);
    await advance(t!.f, REF, { runner: run, maxSteps: 1 });
    expect(loadPlay(t!.f, REF)).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
    // The list, which git takes, names the step and what is wrong. Clay's words, with the field in them, are in Build's prompt.
    const field = 'has no "toolType" in its tools entry (it has "type": "clay_action" instead)';
    expect(lists(dir).at(-1)).toContain(`"${STEP}": something it needs is missing (Clay's own words: gw show acme/${REF.id})`);
    expect(lists(dir).at(-1)).not.toContain(field);
    expect(await advance(t!.f, REF, { runner: run })).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 1 });
    expect(told.map((x) => x.includes(field))).toEqual([false, true]);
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
    expect(sent).toContain('has no "actionKey" in provider 1 of its waterfallConfig (it has "key" instead)');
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

  test("a key, a random token or a password under a wrong name is repeated nowhere: not in the refusal, the play's files, Build's list or Gate B", async () => {
    await atGateA();
    const header = "q7Zt2mK9vXbR4nLwP8sD1fGh";
    const key = "3f9c1e7ab24d4c0f9d5e6a7b8c9d0e1f";
    const login = "pat.doe:Passw0rd";
    const inWaterfall = (node: Body) => { Object.assign(node, { nodeType: "waterfall", waterfallConfig: { providers: [{ id: "a", actionPackageId: "pkg_clay", actionHeader: header }, { id: "b", actionPackageId: "pkg_clay", apiKey: key }] } }); delete node.tools; };
    const inPrompt = (node: Body) => { Object.assign(node, { nodeType: "agent", prompt: login }); for (const k of ["tools", "code", "inputSchema"]) delete node[k]; };
    const dir = playDir(t!.f, REF);
    let other = "";
    let builds = 0;
    const run: Runner = { name: "refused", runStage: async (ctx) => {
      if (ctx.stage === "verify") return nothingTested(ctx.dir);
      const r = await scripted.runStage(ctx);
      if (ctx.stage !== "build") return r;
      const wf = builtIn(dir).workflowId;
      const { nodes } = clay("human", ["workflows", "graph", "get", wf, "--mode", "full"]).json as { nodes: (Body & { name: string })[] };
      other ||= nodes.find((n) => n.nodeType === "code")!.name;
      // Simulated Clay refuses an agent with no prompt, so that one is met at Build, and again at Gate B.
      if (++builds === 1) leftBehind(wf, other, inPrompt);
      return r;
    } };
    const places: Record<string, string> = {};
    const refusal = (name: string) => {
      const wf = builtIn(dir).workflowId;
      const { nodes } = clay("human", ["workflows", "graph", "get", wf, "--mode", "full"]).json as { nodes: { id: string; name: string }[] };
      const r = clay("verify", ["workflows", "nodes", "test", wf, nodes.find((n) => n.name === name)!.id, "--inputs", "{}"]);
      expect(r.exitCode).not.toBe(0);
      return (r.stderr + r.stdout).replaceAll('\\"', '"');
    };
    /** What was said there names the field, so what is checked at the end is really the message. */
    const names = (place: string, said: string, ...fields: string[]) => {
      for (const field of fields) expect([place, said]).toEqual([place, expect.stringContaining(`it has "${field}" instead`)]);
      places[place] = said;
    };
    await advance(t!.f, REF, { runner: run, maxSteps: 1 });
    expect(loadPlay(t!.f, REF)).toMatchObject({ stage: "build", status: "ready" });
    names("Build's errors", loadPlay(t!.f, REF).attempts.at(-1)!.errors.join("\n"), "prompt");
    names("a refusal for the agent", refusal(other), "prompt");
    await advance(t!.f, REF, { runner: run, maxSteps: 1 });
    expect(loadPlay(t!.f, REF)).toMatchObject({ stage: "verify" });
    leftBehind(builtIn(dir).workflowId, STEP, inWaterfall);
    names("a refusal for the waterfall", refusal(STEP), "actionHeader", "apiKey");
    expect(await advance(t!.f, REF, { runner: run, maxSteps: 1 })).toMatchObject({ stage: "build", buildLoops: 1 });
    names("Build's list", lists(dir).join("\n"), "actionHeader", "apiKey");
    leftBehind(builtIn(dir).workflowId, STEP, rightTool);
    expect(await advance(t!.f, REF, { runner: run, maxSteps: 1 })).toMatchObject({ stage: "verify" });
    leftBehind(builtIn(dir).workflowId, STEP, inWaterfall);
    const play = await advance(t!.f, REF, { runner: run });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    names("state.json's steps", play.untested!.steps.join("\n"), "actionHeader", "apiKey");
    names("Gate B's opening", confirmedOpening(t!.f, play).join("\n"), "actionHeader", "apiKey");
    leftBehind(builtIn(dir).workflowId, other, inPrompt);
    names("Gate B's review", review(), "actionHeader", "apiKey", "prompt");
    names("Gate B's opening for the agent", confirmedOpening(t!.f, { ...play, untested: untestedBecause(t!.f, play)! }).join("\n"), "prompt");
    for (const x of readdirSync(dir, { recursive: true, withFileTypes: true })) if (x.isFile()) places[join(x.parentPath, x.name)] = readFileSync(join(x.parentPath, x.name), "utf8");
    expect(Object.keys(places)).toEqual(expect.arrayContaining([join(dir, "state.json"), join(dir, "events.jsonl")]));
    expect(places[join(dir, "events.jsonl")]).toContain("actionHeader");
    for (const [place, said] of Object.entries(places)) for (const secret of [header, key, login, "Passw0rd"]) expect([place, said.includes(secret)]).toEqual([place, false]);
  }, 90_000);

  test("when the wrong field is inside a function the play calls, Gate B prints a way on that Build isn't asked to take", async () => {
    await atGateA();
    await advance(t!.f, REF, { runner: scripted });
    const wf = builtIn(playDir(t!.f, REF)).workflowId;
    const at = join(t!.f.root, ".greenware/twin/state.json");
    const state = JSON.parse(readFileSync(at, "utf8")) as { workflows: Record<string, Body & { nodes: Body[]; snapshots: Body[] }> };
    const own = state.workflows[wf]!;
    const inner = [{ ...own.nodes[0], id: "nd_inner", name: "Look up owner", nodeType: "tool", tools: [{ type: "clay_action", ...SOQL }], incomingEdges: [] }];
    state.workflows.wf_fn = { ...structuredClone(own), id: "wf_fn", name: "Owner of", nodes: inner, triggers: [], snapshots: [{ ...own.snapshots[0], id: "snap_fn" }], publishedSnapshotId: "snap_fn", publishedGraphs: { snap_fn: { nodes: inner, triggers: [] } } };
    writeFileSync(at, JSON.stringify(state));
    leftBehind(wf, STEP, (node) => { Object.assign(node, { nodeType: "subworkflow_call", subworkflowId: "wf_fn" }); delete node.tools; });
    const text = review();
    expect(text).toContain('calls the function wf_fn, whose step "Look up owner" is a step Greenware can\'t read, so it can\'t tell what it does: it has no "toolType" in its tools entry');
    expect(text).toContain("Build can't change a function this play calls. Correct the wrongly named field in wf_fn in Clay, publish that function, then have its steps tested: gw reject acme/wrong-field --gate B --to verify --comment \"test it now\"");
    expect(text).not.toContain("--to build --comment \"Correct the wrongly named field");
    const refused = clay("verify", ["workflows", "nodes", "test", wf, stepOf(wf).id, "--inputs", "{}"]);
    expect(refused.stderr).toContain("Build can't correct a field inside a function (wf_fn)");
    expect(refused.stderr).not.toContain("is Build's to correct");
    // The way on works: Verify starts, and once the function is corrected and published nothing keeps a test off it.
    decideGate(t!.f, REF, { gate: "B", decision: "rejected", to: "verify", comment: "test it now" });
    expect(loadPlay(t!.f, REF)).toMatchObject({ stage: "verify", status: "ready" });
    const fixed = JSON.parse(readFileSync(at, "utf8")) as { workflows: Record<string, { nodes: Body[]; publishedSnapshotId: string; publishedGraphs: Record<string, unknown>; snapshots: Body[] }> };
    const fn = fixed.workflows.wf_fn!;
    const right = inner.map((n) => ({ ...n, tools: [{ toolType: "clay_action", ...SOQL }] }));
    Object.assign(fn, { nodes: right, publishedSnapshotId: "snap_fn2", snapshots: [{ ...fn.snapshots[0], id: "snap_fn2" }, ...fn.snapshots], publishedGraphs: { ...fn.publishedGraphs, snap_fn2: { nodes: right, triggers: [] } } });
    writeFileSync(at, JSON.stringify(fixed));
    expect(untestedBecause(t!.f, loadPlay(t!.f, REF))).toBeNull();
  }, 90_000);

  test("when Clay doesn't show the draft, Gate B says it can't tell why nothing was tested, never that nothing is wrong", async () => {
    await atGateA();
    const run: Runner = { name: "refused", runStage: async (ctx) => (ctx.stage === "verify" ? nothingTested(ctx.dir) : scripted.runStage(ctx)) };
    const play = await advance(t!.f, REF, { runner: run });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    // A read that Clay answers with an error, one that gets no answer, and one that throws, because the client's file can't be read.
    const settings = join(t!.f.root, "clients/acme/client.yaml");
    const sound = readFileSync(settings, "utf8");
    for (const answer of ["exit 1", "echo 'fetch failed' >&2; exit 5", null]) {
      process.env.GW_CLAY_BIN = fakeClayBin(t!.f.root, `"workflows graph") ${answer ?? "exit 1"};;`);
      if (answer === null) writeFileSync(settings, "{");
      t!.f.config.clay = "live";
      const why = untestedBecause(t!.f, play);
      t!.f.config.clay = "twin";
      delete process.env.GW_CLAY_BIN;
      writeFileSync(settings, sound);
      expect(why).toMatchObject({ unread: true, steps: [], fixes: [] });
      expect(confirmedOpening(t!.f, { ...play, untested: why! }).join("\n")).toContain("Greenware couldn't read the draft in Clay after its tests, so it can't tell whether a step in it kept every test off the real records.");
    }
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
  // One inside a function isn't Build's, and a step's own name decides nothing.
  const inside = (name: string) => `The step "Owner" calls the function wf_fn, whose step "${name}" is a step Greenware can't read, so it can't tell what it does: it has an empty "tools"`;
  expect(testableCommand(ref, inside("Look up"))).toBe('Build can\'t change a function this play calls. Correct the wrongly named field in wf_fn in Clay, publish that function, then: gw reject acme/p --gate B --to verify --comment "test it now"');
  expect(wrongFields(`${inside("Look up")}\n${inside("X").replace("wf_fn", "wf_b")}\nis a step Greenware can't read`)).toEqual({ own: true, functions: ["wf_fn", "wf_b"] });
  expect(wrongFields('runs "x is a step Greenware can\'t read", which only reads')).toEqual({ own: false, functions: [] });
  // Nobody can settle these, and a live-run check before one gets nothing tested.
  for (const why of ['runs the action "acme-lookup", and Greenware can\'t tell whether it only reads: it isn\'t in the list', "may write or send (use-ai): Greenware can't prove it only reads"]) expect(testableCommand(ref, `The step "X" ${why}`)).toBeUndefined();
});
