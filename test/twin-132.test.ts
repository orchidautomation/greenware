import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { classify } from "../src/clay/classes.ts";
import { loadTwinConfig, saveTwinConfig } from "../src/clay/twin-faults.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, type PlayRef, setStatus } from "../src/core/play.ts";
import { type TempFactory, tempFactory, wsFacts, metered } from "./helpers.ts";

// The function-play test runs gw in subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

// Clay CLI 1.32.0's new commands and flags on the twin (ORCHID 573, pinned by ORCHID 574). A twin answers them only
// when built for 1.32.0 or later (the pinned default since 574); expected shapes are each command's "Output (success, exit 0)" in
// 1.32.0's --help, and the refusals live 1.32.0 gives before any request (fixtures/twin/clay-1.32.0.json).

let t: TempFactory;
let twin: ClayTwin;
beforeEach(() => {
  t = tempFactory();
  twin = new ClayTwin(t.f.root, { cliVersion: "1.32.0" });
});
afterEach(() => t.cleanup());

function run(args: string[], on: ClayTwin = twin) {
  const r = on.exec(args, t.f.root);
  if (!r) return { code: null, json: null as any, error: null as any };
  return { code: r.exitCode, json: r.stdout ? JSON.parse(r.stdout) : null, error: r.stderr ? JSON.parse(r.stderr).error : null };
}

function draft() {
  const wf = run(["workflows", "create", "--name", "Lookalikes"]).json.id as string;
  const trigger = run(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}']).json;
  const tool = (name: string, from: string) => run(["workflows", "nodes", "create", wf, "--input", JSON.stringify({
    nodeType: "tool", name, tools: [{ toolType: "clay_action", actionKey: "enrich-company", actionPackageId: "pkg_clay", inputMappingConfig: { domain: { type: "reference", expression: "{{domain}}" } } }],
    incomingEdges: [{ sourceNode: from }],
  })]).json.nodeId as string;
  const enrich = tool("Enrich", trigger.workflowNodeId);
  const second = tool("Enrich again", enrich);
  return { wf, trigger: trigger.id as string, enrich, second };
}

const outputs = (properties: Record<string, unknown>, refs: Record<string, unknown>, required?: string[]) =>
  JSON.stringify({ outputSchema: { type: "object", properties, ...(required ? { required } : {}) }, outputRefs: refs });

test("get-outputs, set-outputs and upsert-outputs edit a draft's outputs in the documented shape", () => {
  const { wf, enrich } = draft();
  expect(run(["workflows", "get-outputs", wf]).json).toMatchObject({ workflowId: wf, outputSchema: { type: "object", properties: {} }, outputRefs: {} });

  const set = run(["workflows", "set-outputs", wf, "--input", outputs({ domain: { type: "string" }, size: { type: "number" } },
    { domain: { sourceNodeId: enrich, path: "$.domain" }, size: { sourceNodeId: enrich, path: "$.employees" } }, ["domain"])]);
  expect(set.code).toBe(0);
  expect(Object.keys(set.json).filter((k) => k !== "workspace").sort()).toEqual(["outputRefs", "outputSchema", "workflowId"]);

  // upsert changes only the named field and, given `required`, which of the named fields are required.
  const upsert = run(["workflows", "upsert-outputs", wf, "--input", outputs({ size: { type: "integer" } }, { size: { sourceNodeId: enrich, path: "$.size" } }, ["size"])]);
  expect(upsert.code).toBe(0);
  expect(upsert.json.outputSchema).toEqual({ type: "object", properties: { domain: { type: "string" }, size: { type: "integer" } }, required: ["domain", "size"] });
  expect(upsert.json.outputRefs.domain).toEqual({ sourceNodeId: enrich, path: "$.domain" });

  // set replaces every output: the ones left out are gone.
  run(["workflows", "set-outputs", wf, "--input", outputs({ name: { type: "string" } }, { name: { sourceNodeId: enrich, path: "$.name" } })]);
  expect(run(["workflows", "get-outputs", wf]).json).toMatchObject({ outputSchema: { properties: { name: { type: "string" } } }, outputRefs: { name: { sourceNodeId: enrich, path: "$.name" } } });
  expect(run(["workflows", "get-outputs", wf]).json.outputSchema.properties.domain).toBeUndefined();
  // Only the draft changed: nothing was published.
  expect(run(["workflows", "get", wf]).json.publishedSnapshotId).toBeNull();
});

test("set-outputs refuses outputs whose bindings don't match, and a workflow that doesn't exist", () => {
  const { wf, enrich } = draft();
  const refused = (input: string) => run(["workflows", "set-outputs", wf, "--input", input]);
  expect(refused(outputs({ domain: { type: "string" } }, {})).error).toEqual({ code: "validation_error", message: 'outputRefs has no binding for output "domain"' });
  expect(refused(outputs({}, { domain: { sourceNodeId: enrich, path: "$.domain" } })).error.message).toContain("outputRefs.domain");
  expect(refused(outputs({ domain: {} }, { domain: { sourceNodeId: "wfn_nope", path: "$.domain" } })).error.message).toBe(`outputRefs.domain: no node wfn_nope in workflow ${wf}`);
  expect(refused(outputs({ domain: {} }, { domain: { sourceNodeId: enrich, path: "domain" } })).code).toBe(2);
  expect(refused(outputs({ domain: {} }, { domain: { sourceNodeId: enrich, path: "$.d" } }, ["other"])).code).toBe(2);
  // None of those changed the draft.
  expect(run(["workflows", "get-outputs", wf]).json.outputSchema.properties).toEqual({});
  const missing = run(["workflows", "set-outputs", "wf_missing", "--input", outputs({}, {})]);
  expect([missing.code, missing.error.code]).toEqual([6, "not_found"]);
});

test("workflows usage, sequences usage and approvals tier get answer the documented shapes", () => {
  const { wf } = draft();
  expect(run(["workflows", "usage", wf]).json).toMatchObject({ runs: null });
  expect(run(["workflows", "usage", "wf_missing"]).code).toBe(6);
  expect(run(["sequences", "usage"]).json).toMatchObject({ usage: null });
  expect(run(["approvals", "tier", "get"]).json).toMatchObject({ tier: "tier_2" });
});

test("audiences records search returns rows or a count from the DSL, and pages by cursor", () => {
  const rows = run(["audiences", "records", "search", "--query", 'select from companies where industry = "Financial Services"']);
  expect(rows.code).toBe(0);
  expect(rows.json.cursor).toBeNull();
  expect(rows.json.data.map((r: { recordId: number }) => r.recordId)).toEqual([101, 103]);
  // Field values are strings or null.
  expect(rows.json.data[0].fields.employees).toBe("180");
  expect(run(["audiences", "records", "search", "--query", "select from people limit 2"]).json.data).toHaveLength(2);
  expect(run(["audiences", "records", "search", "--query", "count from people"]).json).toMatchObject({ data: [{ count: 3 }], cursor: null });
  expect(run(["audiences", "records", "search", "--query", "select from people", "--cursor", "1"]).json.data.map((r: { recordId: number }) => r.recordId)).toEqual([102, 103]);
  // Beyond the twin: an honest exit 80, never a guessed answer; a malformed query is a validation error.
  expect(run(["audiences", "records", "search", "--query", "count from people group by job_title"]).code).toBe(80);
  expect(run(["audiences", "records", "search", "--query", "select from deals"]).code).toBe(2);
});

test("audiences export start returns an active job that export get reports finished with its records", () => {
  const audience = run(["audiences", "create", "--entity-type", "companies", "--name", "Fintech",
    "--filter", JSON.stringify({ type: "BinOp", key: "industry", operator: "Equal", value: "Financial Services" })]).json.id as string;
  const started = run(["audiences", "export", "start", audience, "--fields", "org_name,domain"]);
  const exportId = started.json.exportId as string;
  expect(started.json).toMatchObject({ exportId: expect.stringMatching(/^ej_/), status: "active" });
  const got = run(["audiences", "export", "get", exportId]).json;
  expect(got).toMatchObject({ exportId, status: "finished", recordsExported: 2, totalRecords: 2, downloadUrl: expect.any(String), expiresAt: expect.any(String) });
  expect(run(["audiences", "export", "start", "audseg_missing", "--fields", "org_name"]).code).toBe(6);
  expect(run(["audiences", "export", "get", "ej_missing"]).code).toBe(6);
});

test("sequences events export answers not_found: the twin's workspace has no sequences", () => {
  expect(run(["sequences", "events", "export", "get", "seq_1", "sevx_1"]).error.code).toBe("not_found");
  expect(run(["sequences", "events", "export", "start", "seq_1"]).error.code).toBe("not_found");
  // --output needs --wait, before any request.
  expect(run(["sequences", "events", "export", "get", "seq_1", "sevx_1", "--output", "x.csv"]).error.message).toBe("--output needs --wait");
});

test("test-data run --wait adds each run's waitStatus and result, with the detail flags selecting nodes", () => {
  const { wf, enrich } = draft();
  const rows = run(["workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"domain":"a.example"}}]']).json.data;
  const started = run(["workflows", "test-data", "run", wf, "--rows", rows[0].id, "--wait", "20", "--node-id", enrich]);
  expect(started.code).toBe(0);
  const [entry] = started.json.data;
  const runId = entry.run.id as string;
  expect(entry).toMatchObject({ row: { id: rows[0].id }, run: { id: expect.stringMatching(/^wfr_/) }, waitStatus: "stopped", result: { runId, status: "completed" } });
  expect(entry.result.nodes.map((n: { nodeId: string }) => n.nodeId)).toEqual([enrich]);
  // Without --wait: run ids only, as before.
  expect(run(["workflows", "test-data", "run", wf, "--rows", rows[0].id]).json.data[0].waitStatus).toBeUndefined();
  expect(run(["workflows", "test-data", "run", wf, "--rows", rows[0].id, "--nodes"]).error.message).toBe("--nodes, --verbose, and --node-id require --wait");
});

test("nodes test --from-here runs the node and its downstream path from a source run", () => {
  const { wf, enrich, second } = draft();
  const one = run(["workflows", "nodes", "test", wf, second, "--inputs", '{"domain":"a.example"}']).json;
  const fromHere = run(["workflows", "nodes", "test", wf, enrich, "--from-here", "--source-run", one.runId]);
  const fromHereRun = fromHere.json.runId as string;
  expect(fromHere.json).toMatchObject({ runId: expect.stringMatching(/^wfr_/), workflow: { id: wf }, status: "completed", workflowSnapshot: { id: expect.any(String) } });
  // Two enrich nodes downstream cost twice one node's credits.
  const credits = (id: string) => run(["workflows", "runs", "get", id]).json.dataCreditsUsed as number;
  expect(credits(fromHereRun)).toBe(2 * credits(one.runId));
  expect(run(["workflows", "nodes", "test", wf, enrich, "--from-here", "--source-run", "wfr_missing"]).code).toBe(6);
});

test("publish --notes lands on the published version", () => {
  const { wf } = draft();
  const published = run(["workflows", "publish", wf, "--notes", "Raised the threshold"]);
  expect(published.json.publishedVersion).toMatchObject({ notes: "Raised the threshold" });
  expect(run(["workflows", "publish", wf]).json.publishedVersion.notes).toBeNull();
});

test("workflows create --preset is checked like the CLI, then refused as unmodelled rather than invented", () => {
  const preset = run(["workflows", "create", "--name", "People", "--preset", '{"kind":"people-onboarding","searchId":"sscp_1","enrichments":[]}']);
  expect(preset.code).toBe(80);
  expect(run(["workflows", "list"]).json.data).toEqual([]);
});

test("1.32 reads a saved audience's entity type from the audience: --audience-id needs no --entity-type", () => {
  const audience = run(["audiences", "create", "--entity-type", "people", "--name", "Everyone", "--filter", '{"type":"GroupOp","combinationMode":"And","items":[]}']).json.id as string;
  expect(run(["audiences", "records", "search-count", "--audience-id", audience]).json).toMatchObject({ count: 3 });
  const older = new ClayTwin(t.f.root, { cliVersion: "1.23.0" });
  expect(run(["audiences", "records", "search-count", "--audience-id", audience], older).error.message).toBe("--entity-type is required without --query");
});

test("a twin of the 1.23.0 CLI refuses what 1.32.0 added, as that CLI does", () => {
  const older = new ClayTwin(t.f.root, { cliVersion: "1.23.0" });
  const { wf, enrich } = draft();
  expect(run(["workflows", "publish", wf, "--notes", "x"], older).error.message).toBe("unknown option '--notes'");
  expect(run(["workflows", "nodes", "test", wf, enrich, "--from-here", "--source-run", "wfr_1"], older).error.message).toBe("unknown option '--from-here'");
  // A new command is not answered by the older twin (clayx falls back as for any unmodelled command).
  expect(run(["workflows", "get-outputs", wf], older).code).toBeNull();
  expect(run(["approvals", "tier", "get"], older).code).toBeNull();
});

test("a 1.32 command the twin still doesn't model returns null, so clayx falls back as for any unmodelled command", () => {
  expect(run(["sequences", "get", "seq_1"]).code).toBeNull();
  expect(run(["sequences", "pause", "seq_1"]).code).toBeNull();
  // Its neighbour is modelled: the test guard asks for it before a test writes to Audiences (ORCHID-752).
  expect(run(["sequences", "list"])).toMatchObject({ code: 0, json: { data: [] } });
});

// Through clayx, now that the pinned catalog knows the outputs commands (ORCHID 574): they are build commands, scoped
// to a workflow the play owns, and a function play's Build may edit its own unpublished draft's outputs.
function gw(...args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_SCENARIO: "function", GW_NO_UPDATE_CHECK: "1" },
  });
  expect(r.exitCode, `${r.stdout.toString()}\n${r.stderr.toString()}`).toBe(0);
}

test("clayx scopes set-outputs to a workflow the play owns: another play's workflow is workflow_scope_denied", () => {
  const client = loadClient(t.f, "acme");
  const mine = createPlay(t.f, "acme", "lookalikes", { id: "mine-01" });
  const theirs = createPlay(t.f, "acme", "another play", { id: "theirs-01" });
  const call = (args: string[], play: PlayRef) => clayx(args, { factory: t.f, client, stage: "build", mode: "twin", play });
  const other = call(["workflows", "create", "--name", "Theirs"], theirs).json as { id: string };
  expect(classify(["workflows", "set-outputs", other.id]).cls).toBe("build");
  for (const key of ["set-outputs", "upsert-outputs"]) {
    const denied = call(["workflows", key, other.id, "--input", outputs({}, {})], mine);
    expect([key, denied.exitCode, JSON.parse(denied.stderr).error.code]).toEqual([key, 77, "workflow_scope_denied"]);
  }
  // Nothing reached the other play's draft.
  expect(call(["workflows", "get-outputs", other.id], mine).json).toMatchObject({ outputSchema: { properties: {} } });
});

test("a function play's Build may set its own unpublished draft's outputs through clayx", () => {
  t.cleanup();
  t = tempFactory({ gold: true });
  writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  const ref = createPlay(t.f, "acme", "Create a reusable domain-normalization function", { id: "function-01" });
  gw("run", "acme/function-01");
  gw("approve", "acme/function-01", "--gate", "A", "--no-run");
  // Build is the running stage, as when the engine runs its agent; the agent's calls go through clayx.
  const play = loadPlay(t.f, ref);
  expect(play).toMatchObject({ deliverable: "function", stage: "build" });
  setStatus(t.f, play, "running");
  const client = loadClient(t.f, "acme");
  const build = (args: string[]) => clayx(args, { factory: t.f, client, stage: "build", mode: "twin", play: ref });
  const draftId = (build(["workflows", "create", "--name", "Normalize domains"]).json as { id: string }).id;
  const trigger = build(["workflows", "triggers", "create", draftId, "--input", '{"triggerType":"manual"}']).json as { workflowNodeId: string };
  const node = build(["workflows", "nodes", "create", draftId, "--input", JSON.stringify({
    nodeType: "tool", name: "Normalize", tools: [{ toolType: "clay_action", actionKey: "enrich-company", actionPackageId: "pkg_clay" }], incomingEdges: [{ sourceNode: trigger.workflowNodeId }],
  })]).json as { nodeId: string };
  const input = outputs({ domain: { type: "string" } }, { domain: { sourceNodeId: node.nodeId, path: "$.domain" } });
  for (const key of ["set-outputs", "upsert-outputs"]) {
    const r = build(["workflows", key, draftId, "--input", input]);
    expect([key, r.exitCode, r.stderr]).toEqual([key, 0, ""]);
  }
  expect((build(["workflows", "get-outputs", draftId]).json as { outputRefs: object }).outputRefs).toEqual({ domain: { sourceNodeId: node.nodeId, path: "$.domain" } });
  // A function play's Build edits only its own draft: the client's other workflows stay out of reach.
  const other = clayx(["workflows", "create", "--name", "Someone else's"], { factory: t.f, client, stage: "build", mode: "twin", play: createPlay(t.f, "acme", "other", { id: "other-01" }) }).json as { id: string };
  expect(build(["workflows", "set-outputs", other.id, "--input", outputs({}, {})]).exitCode).toBe(77);
});

// Review fix on the pin (ORCHID 574): the 1.32 flags that change how much one call runs or builds.
function buildPlay() {
  const play = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  const client = loadClient(t.f, "acme");
  const call = (args: string[]) => clayx(args, { factory: t.f, client, stage: "build", mode: "twin", play });
  const errorCode = (r: ReturnType<typeof call>) => (r.stderr ? JSON.parse(r.stderr).error.code : null);
  const wf = (call(["workflows", "create", "--name", "Lookalikes"]).json as { id: string }).id;
  const trigger = call(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}']).json as { workflowNodeId: string };
  const tool = (name: string, from: string) => (call(["workflows", "nodes", "create", wf, "--input", JSON.stringify({
    nodeType: "tool", name, tools: [{ toolType: "clay_action", actionKey: "enrich-company", actionPackageId: "pkg_clay", inputMappingConfig: { domain: { type: "reference", expression: "{{domain}}" } } }],
    incomingEdges: [{ sourceNode: from }],
  })]).json as { nodeId: string }).nodeId;
  const first = tool("Enrich", trigger.workflowNodeId);
  const second = tool("Enrich again", first);
  return { play, client, call, errorCode, wf, first, second };
}

test("workflows create --preset is gated: Build creates an empty draft and adds nodes itself", () => {
  const { call, errorCode } = buildPlay();
  expect(classify(["workflows", "create", "--name", "x", "--preset", "{}"]).cls).toBe("gated");
  expect(classify(["workflows", "create", "--name", "x", "--preset={}"]).cls).toBe("gated");
  expect(classify(["workflows", "create", "--name", "x"]).cls).toBe("build");
  const r = call(["workflows", "create", "--name", "People", "--preset", '{"kind":"people-onboarding","searchId":"sscp_1","enrichments":[]}']);
  expect([r.exitCode, errorCode(r)]).toEqual([77, "stage_permission_denied"]);
});

test("test-data run --wait only observes: a one-row run is metered as one run, not two", () => {
  const { play, call, wf } = buildPlay();
  const rows = (call(["workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"domain":"a.example"}}]']).json as { data: { id: string }[] }).data;
  const r = clayx(["workflows", "test-data", "run", wf, "--rows", rows[0]!.id, "--wait", "20", "--nodes"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "verify", mode: "twin", play });
  expect(r.exitCode).toBe(0);
  expect((r.json as { data: { waitStatus: string }[] }).data[0]!.waitStatus).toBe("stopped");
  expect(metered(t.f, play).runs).toHaveLength(1);
});

test("Build approves only a held single-node test: a held downstream test (--from-here) is refused", () => {
  const { call, wf, first } = buildPlay();
  const source = (call(["workflows", "nodes", "test", wf, first, "--inputs", '{"domain":"a.example"}']).json as { runId: string }).runId;
  // A person started a downstream test outside the factory, and Clay holds it for approval.
  const config = loadTwinConfig(t.f.root);
  const hold = (id: string, args: string[]) => {
    config.requests[id] = { args, cwd: t.f.root, action: "workflows.nodes.test", workflowId: wf, decision: null };
  };
  hold("aar_downstream", ["workflows", "nodes", "test", wf, first, "--source-run", source, "--from-here"]);
  hold("aar_single", ["workflows", "nodes", "test", wf, first, "--source-run", source]);
  saveTwinConfig(t.f.root, config);
  const downstream = call(["approvals", "approve", "aar_downstream"]);
  expect(downstream.exitCode).toBe(77);
  expect(downstream.stderr).toContain("Build may approve only a pending single-node test");
  expect(call(["approvals", "approve", "aar_single"]).exitCode).toBe(0);
});
