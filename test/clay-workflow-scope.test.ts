import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_BUDGET, EXIT_DENIED } from "../src/clay/clayx.ts";
import { postBuildChecks } from "../src/core/checks.ts";
import { loadClient } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { acquireLease, newRunId } from "../src/core/lease.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { createPlay, loadPlay, playDir, refString } from "../src/core/play.ts";
import { manageTestData } from "../src/core/test-data.ts";
import { runPersonAction } from "../src/core/actions.ts";
import { fakeClayBin, tempFactory, type TempFactory, callRecord, metered } from "./helpers.ts";

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

function setup() {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Build a play");
  const other = createPlay(t.f, "acme", "Another play");
  const o = { factory: t.f, client, play, stage: "build" as const, mode: "twin" as const };
  const create = (p: typeof play) => (clayx(["workflows", "create", "--name", "Test workflow"], { ...o, play: p }).json as { id: string }).id;
  return { o, play, other, wf: create(play), foreign: create(other) };
}

test("workflow writes and spend use the actual positional workflow id, not flags or the agent's build claim", () => {
  const { o, play, wf, foreign } = setup();
  writeFileSync(join(playDir(t.f, play), "build.json"), JSON.stringify({ workflowId: foreign }));
  for (const [args, stage] of [
    [["workflows", "update", foreign, "--name", wf], "build"],
    [["workflows", "update", "--name", wf, foreign], "build"],
    [["workflows", "test-data", "run", foreign, "--rows", wf], "verify"],
    [["workflows", "actions", "test", wf, "action"], "verify"],
    [["routines", "runs", "start", wf], "verify"],
  ] as const) {
    const r = clayx([...args], { ...o, stage });
    expect(r.exitCode).toBe(EXIT_DENIED);
    expect(r.stderr).toContain("workflow_scope_denied");
  }
  expect(clayx(["workflows", "update", wf, "--name", "Own draft"], o).json).toMatchObject({ name: "Own draft" });
  expect(clayx(["workflows", "get", foreign], o).json).toMatchObject({ name: "Test workflow" });
});

test("a stage may start a run export only for its own play's workflow", () => {
  const { o, wf, foreign } = setup();
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows runs")
    case "$3 $4" in
      "export start") echo '{"exportId":"rex_1"}';;
      *) echo '{"data":[]}';;
    esac;;
  `);
  const live = { ...o, mode: "live" as const };
  const args = (id: string) => ["workflows", "runs", "export", "start", id, "--node", "nd_1", "--status", "completed", "--output", "results.csv"];
  expect(clayx(args(wf), live).exitCode).toBe(0);
  expect(clayx(args(wf), { ...live, stage: "verify" as const }).exitCode).toBe(0);
  const denied = clayx(args(foreign), live);
  expect(denied.exitCode).toBe(EXIT_DENIED);
  expect(denied.stderr).toContain("workflow_scope_denied");
  expect(JSON.parse(denied.stderr).error.details.hint).toContain("workflows runs list");
  // Without a workflow id Clay exports every run in the workspace.
  expect(clayx(["workflows", "runs", "export", "start", "--output", "results.csv"], live).stderr).toContain("workflow_scope_denied");
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain(`export start ${foreign}`);
});

test("trigger-only commands resolve the actual Clay trigger and cannot touch another play's trigger", () => {
  const { o, other, wf, foreign } = setup();
  const create = (workflow: string, opts: typeof o) => (clayx(
    ["workflows", "triggers", "create", workflow, "--input", '{"triggerType":"csv_upload"}'], opts,
  ).json as { resourceId: string }).resourceId;
  const trg = create(wf, o);
  const alien = create(foreign, { ...o, play: other });
  const args = (id: string) => ["workflows", "triggers", "update", id, "--input", '{"skipWhileRunsActive":true}'];
  expect(clayx(args(trg), o).json).toMatchObject({ resourceId: trg, operation: "updated" });
  expect(clayx(args(alien), o).stderr).toContain("workflow_scope_denied");
  expect(clayx(["workflows", "triggers", "csv", "run", alien], { ...o, stage: "verify" }).stderr).toContain("workflow_scope_denied");
  expect(clayx(["workflows", "triggers", "delete", trg], o).stderr).toContain("person_confirmation_required");
  expect(clayx(["workflows", "nodes", "delete", wf, "nd_1"], o).stderr).toContain("person_confirmation_required");
  expect(clayx(["workflows", "snapshots", "restore", wf, "wfs_1"], o).stderr).toContain("person_confirmation_required");
});

/** Replace a trigger's id in the twin state with what live Clay returns (a UUID), so the scope check has one to find. */
function renameTwinTrigger(workflow: string, from: string, to: string): void {
  const path = join(t.f.root, ".greenware", "twin", "state.json");
  const state = JSON.parse(readFileSync(path, "utf8")) as { workflows: Record<string, { triggers: Array<{ id: string }> }> };
  state.workflows[workflow]!.triggers.find((x) => x.id === from)!.id = to;
  writeFileSync(path, JSON.stringify(state));
}

test("a live UUID trigger id is accepted when this play's workflow lists it", () => {
  const { o, wf } = setup();
  const trg = (clayx(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"csv_upload"}'], o).json as { resourceId: string }).resourceId;
  const uuid = randomUUID();
  renameTwinTrigger(wf, trg, uuid);
  const r = clayx(["workflows", "triggers", "update", uuid, "--input", '{"skipWhileRunsActive":true}'], o);
  expect(r.exitCode).toBe(0);
  expect(r.json).toMatchObject({ resourceId: uuid, operation: "updated" });
});

test("a well-formed but foreign UUID trigger id still fails closed", () => {
  const { o, other, foreign } = setup();
  const alien = (clayx(["workflows", "triggers", "create", foreign, "--input", '{"triggerType":"csv_upload"}'], { ...o, play: other }).json as { resourceId: string }).resourceId;
  const uuid = randomUUID();
  renameTwinTrigger(foreign, alien, uuid);
  const r = clayx(["workflows", "triggers", "update", uuid, "--input", '{"skipWhileRunsActive":true}'], o);
  expect(r.exitCode).toBe(EXIT_DENIED);
  expect(r.stderr).toContain("workflow_scope_denied");
});

test("no stage or terminal call can pause or resume a trigger through a status change", () => {
  const { o, play, wf } = setup();
  const trg = (clayx(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"csv_upload"}'], o).json as { resourceId: string }).resourceId;
  const denied = (args: string[], opts: Parameters<typeof clayx>[1]) => {
    const r = clayx(args, opts);
    expect(r.exitCode).toBe(EXIT_DENIED);
    expect(r.stderr).toContain("stage_permission_denied");
    expect(r.stderr).toContain("gw pause <client>/<play>");
    expect(r.stderr).toContain("Clay UI");
    return r;
  };
  const update = (input: string, extra: string[] = []) => ["workflows", "triggers", "update", trg, "--input", input, ...extra];
  denied(update('{"status":"live"}'), o);
  denied(update('{"status":"paused"}'), o);
  denied(update('{"status":"live"}', ["--resume-paused-runs"]), o);
  // Commander applies the last repeated option; every --input is inspected so a second one cannot hide a status.
  denied(update('{"skipWhileRunsActive":true}', ["--input", '{"status":"live"}']), o);
  denied(update('{"status":"live"}', ["--input", '{"skipWhileRunsActive":true}']), o);
  writeFileSync(join(playDir(t.f, play), "trigger.json"), JSON.stringify({ status: "live" }));
  denied(update("trigger.json"), o);
  denied(update('{"status":"live"}'), { ...o, stage: "human" });
  // A settings or graph edit is still a Build draft edit.
  expect(clayx(update('{"skipWhileRunsActive":true}'), o).exitCode).toBe(0);
});

test("Verify refuses synthetic test rows while Build can still add them", () => {
  const { o, play, wf } = setup();
  clayx(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}'], o);
  const verify = clayx(["workflows", "test-data", "add", wf, "--count", "2"], { ...o, stage: "verify" });
  expect(verify.stderr).toContain("synthetic_test_rows_denied");
  expect(verify.stderr).toContain("--rows");
  expect(JSON.parse(verify.stderr).error.details).toMatchObject({ retryable: false });
  const build = clayx(["workflows", "test-data", "add", wf, "--count", "2"], o);
  expect(build.exitCode).toBe(0);
  expect((build.json as { data: unknown[] }).data).toHaveLength(2);
});

test("a person-confirmed workflow node deletion goes through gw action; gw clay denials point there", () => {
  const { o, play, wf } = setup();
  const node = (clayx(["workflows", "nodes", "create", wf, "--input", '{"nodeType":"code","name":"Remove me"}'], o).json as { nodeId: string }).nodeId;
  const route = `gw action ${refString(play)} --confirm -- clay workflows nodes delete <workflowId> <nodeId>`;
  const build = clayx(["workflows", "nodes", "delete", wf, node], o);
  expect(build.stderr).toContain("person_confirmation_required");
  expect(JSON.parse(build.stderr).error.details.hint).toContain(route);
  expect(JSON.parse(build.stderr).error.details.hint).toContain("gw retry --from audit");
  const human = clayx(["workflows", "nodes", "delete", wf, node], { ...o, stage: "human" });
  expect(human.stderr).toContain("stage_permission_denied");
  expect(JSON.parse(human.stderr).error.details.hint).toContain(route);
  expect(JSON.parse(human.stderr).error.details.hint).toContain("gw retry --from audit");
  const action = runPersonAction(t.f, play, ["workflows", "nodes", "delete", wf, node], true);
  expect(action.exitCode).toBe(0);
  expect(action.json).toMatchObject({ nodeId: node, operation: "deleted" });
});

test("signed ownership works without a registry entry, but copied and tampered records do not confer ownership", () => {
  const { o, play, other, foreign } = setup();
  const dir = playDir(t.f, play);
  const update = ["workflows", "update", foreign, "--name", "Name"];
  const write = (file: string, body: Record<string, unknown>) => writeFileSync(join(dir, file), JSON.stringify(signRecord(t.f.root, body)));
  write("snapshot.json", { play: refString(other), workflowId: foreign });
  expect(clayx(update, o).stderr).toContain("workflow_scope_denied");
  write("build.json", { play: refString(play), workflowId: foreign });
  expect(clayx(update, o).exitCode).toBe(0);
  writeFileSync(join(dir, "build.json"), readFileSync(join(dir, "build.json"), "utf8").replace(foreign, "wf_tampered"));
  writeFileSync(join(dir, "snapshot.json"), "{");
  expect(clayx(update, o).stderr).toContain("workflow_scope_denied");
  write("snapshot.json", { play: refString(play), workflowId: foreign, snapshotId: "wfs_1", takenAt: play.createdAt, estimatedCredits: null });
  expect(clayx(update, o).exitCode).toBe(0);
});

test("an unrelated workflow in a valid Build claim is refused before the engine signs the snapshot", () => {
  const { play, foreign } = setup();
  const dir = playDir(t.f, play);
  writeFileSync(join(dir, "build.json"), JSON.stringify({
    workflowId: foreign, workflowName: "Someone else's draft", triggerIds: ["trg_1"],
    nodes: [{ id: "nd_1", name: "Node", nodeType: "tool" }],
  }));
  expect(postBuildChecks(t.f, play, play.createdAt)).toEqual([`workflow ${foreign} does not belong to this play; use the workflow created by this play`]);
  expect(existsSync(join(dir, "snapshot.json"))).toBe(false);
});

test("runs get counts action-only and mixed credits once, ignores foreign runs, and exhausts the play budget", () => {
  const { o, play, wf, foreign } = setup();
  t.f.config.maxCreditsPerPlay = 6;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows runs")
    case "$3 $4" in
      "get wfr_action") echo '{"runId":"wfr_action","workflow":{"id":"${wf}"},"status":"completed","dataCreditsUsed":0,"actionCreditsUsed":4}';;
      "get wfr_mix") echo '{"runId":"wfr_mix","workflow":{"id":"${wf}"},"status":"failed","dataCreditsUsed":1,"actionCreditsUsed":1}';;
      "get wfr_foreign") echo '{"runId":"wfr_foreign","workflow":{"id":"${foreign}"},"status":"completed","dataCreditsUsed":100}';;
      list*) echo '{"data":[]}';;
    esac;;
  `);
  const live = { ...o, stage: "verify" as const, mode: "live" as const };
  // A test call of the play started both: only its own calls' runs count against the limit.
  const call = { ts: new Date().toISOString(), callId: "c1", play: refString(play), mode: "live" };
  appendFileSync(ledgerPath(t.f, "acme"), [
    { phase: "started", ...call, starts: { workflowId: wf, runs: 2, kind: "full", shape: null } },
    { ...call, started: ["wfr_action", "wfr_mix"] },
  ].map((l) => `${JSON.stringify(l)}\n`).join(""));
  for (const id of ["wfr_action", "wfr_foreign", "wfr_action", "wfr_mix"]) {
    expect(clayx(["workflows", "runs", "get", id], live).exitCode).toBe(0);
  }
  expect(metered(t.f, play, "live")).toMatchObject({ credits: 6, runs: ["wfr_action", "wfr_mix"] });
  expect(clayx(["workflows", "runs", "test", wf, "--inputs", "{}"], live).exitCode).toBe(EXIT_BUDGET);
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain("workflows runs test");
});

test("Build can test one persisted node or sandbox code, but spends only within its per-play allowance", () => {
  const { o, play, wf, foreign } = setup();
  const n = (clayx(["workflows", "nodes", "create", wf, "--input", '{"name":"Code","nodeType":"code"}'], o).json as { nodeId: string }).nodeId;
  const nodeTest = ["workflows", "nodes", "test", wf, n, "--inputs", "{}"];
  const r = clayx(nodeTest, o);
  expect(r.exitCode).toBe(0);
  expect(metered(t.f, play)).toMatchObject({ credits: 1, buildTestCredits: 1 });
  expect(clayx(["workflows", "nodes", "test", foreign, n, "--inputs", "{}"], o).stderr).toContain("workflow_scope_denied");
  expect(clayx(["workflows", "runs", "test", wf], o).stderr).toContain("stage_permission_denied");
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"workflows code") echo '{"success":true,"output":{"ok":true}}';;
  "workflows runs") echo '{"data":[]}';;`);
  writeFileSync(join(playDir(t.f, play), "handler.py"), "def handler(context):\n    return {'ok': True}\n");
  const live = { ...o, mode: "live" as const };
  const active = acquireLease(t.f, { ...play, id: `${play.id}.build-test` }, newRunId());
  if ("busy" in active) throw new Error("unexpected Build lease");
  try {
    expect(clayx(["workflows", "code", "test", "--file", "handler.py"], live).stderr).toContain("another Build test call is in flight");
  } finally {
    active.release();
  }
  for (let i = 0; i < 9; i++) expect(clayx(["workflows", "code", "test", "--file", "handler.py"], live).exitCode).toBe(0);
  expect(clayx(nodeTest, o).stderr).toContain("build_test_allowance");
  expect(metered(t.f, play)).toMatchObject({ credits: 1, buildTestCredits: 10 });
});

test("a pending Build node test blocks more Build spending until Clay settles it; only partial approvals are accepted", () => {
  const { o, play, wf } = setup();
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows get") echo '{"id":"${wf}","publishedSnapshotId":null}';;
  "workflows graph") echo '{"summary":{"workflowId":"${wf}","triggers":[],"edges":[]},"nodes":[{"id":"nd_1","name":"Score","nodeType":"code"}]}';;
  "workflows runs")
    if [[ "$3" = get ]]; then
      echo '{"runId":"wfr_partial","workflow":{"id":"${wf}"},"status":"running","dataCreditsUsed":0,"actionCreditsUsed":0}'
    else echo '{"data":[]}'; fi;;
  "workflows nodes") echo '{"runId":"wfr_partial"}';;
  "approvals get")
    if [[ "$3" = aar_partial ]]; then
      echo '{"action":"workflows.run","decision":null,"input":{"workflowId":"${wf}","input":{"startingNodeId":"nd_1","inputs":{}}}}'
    elif [[ "$3" = aar_odd ]]; then
      echo '{"action":"constructor","decision":null,"input":{"workflowId":"${wf}","input":{"undefined":"nd_1"}}}'
    else echo '{"action":"workflows.run","decision":null,"input":{"workflowId":"${wf}","input":{"inputs":{}}}}'; fi;;
  "approvals approve") echo '{"result":{"workflowRun":{"id":"wfr_partial"}}}';;
`);
  const live = { ...o, mode: "live" as const };
  expect(clayx(["approvals", "approve", "aar_full"], live).stderr).toContain("only a pending single-node test");
  // An action named like a built-in property is refused like any other unknown one.
  expect(clayx(["approvals", "approve", "aar_odd"], live).stderr).toContain("only a pending single-node test");
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain("approvals approve");
  expect(clayx(["approvals", "approve", "aar_partial"], live).exitCode).toBe(0);
  expect(metered(t.f, play, "live").buildTestPending).toBe("wfr_partial");
  expect(clayx(["workflows", "nodes", "test", wf, "nd_1", "--inputs", "{}"], live).stderr).toContain("has not settled");
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain("workflows nodes test");
});

test("a person can approve only their draft's pending test-data operation and the resulting run is billed", () => {
  const { play, wf, foreign } = setup();
  t.f.config.clay = "live";
  t.f.config.maxCreditsPerPlay = 5;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows get") echo '{"id":"${wf}","publishedSnapshotId":null}';;
  "workflows graph") echo '{"summary":{"workflowId":"${wf}","triggers":[],"edges":[]},"nodes":[{"id":"nd_1","name":"Score","nodeType":"code"}]}';;
  "workflows runs")
    if [[ "$3" = get ]]; then echo '{"runId":"wfr_human","workflow":{"id":"${wf}"},"status":"completed","dataCreditsUsed":0,"actionCreditsUsed":5}';
    else echo '{"data":[]}'; fi;;
  "approvals get")
    case "$3" in
      aar_delete) echo '{"action":"workflows.test-data.delete","decision":null,"input":{"workflowId":"${wf}"}}';;
      aar_foreign) echo '{"action":"workflows.test-data.run","decision":null,"input":{"workflowId":"${foreign}"}}';;
      *) echo '{"action":"workflows.test-data.run","decision":null,"input":{"workflowId":"${wf}","input":{"rowIds":["wfts_1"]}},"result":{"status":200,"body":{"runs":[{"rowId":"wfts_1","workflowRunId":"wfr_human"}],"failedRowIds":[]}}}';;
    esac;;
  "approvals approve") echo '{"result":{"runs":[{"rowId":"wfts_1","workflowRunId":"wfr_human"}]}}';;
`);
  expect(manageTestData(t.f, play, { operation: "run", approvalId: "aar_foreign", confirmed: false }).stderr).toContain("not this play's draft");
  expect(manageTestData(t.f, play, { operation: "run", approvalId: "aar_delete", confirmed: false }).stderr).toContain("not test-data run");
  expect(manageTestData(t.f, play, { operation: "delete", approvalId: "aar_delete", confirmed: false }).stderr).toContain("person_confirmation_required");
  // The person started this one, and Clay held it.
  appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ ts: "2026-11-27T00:00:00Z", play: `acme/${play.id}`, stage: "human", mode: "live", args: ["workflows", "test-data", "run", wf, "--rows=wfts_1"], class: "spend", exitCode: 1, denied: null, started: [], heldRequest: "aar_own" })}\n`);
  expect(manageTestData(t.f, play, { operation: "run", approvalId: "aar_own", confirmed: false }).exitCode).toBe(0);
  const ledger = readFileSync(join(t.f.root, "clients", "acme", "ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((line) => JSON.parse(line));
  expect(ledger.find((entry) => entry.args?.[1] === "approve" && entry.args?.[2] === "aar_own")?.testRuns)
    .toEqual([{ rowId: "wfts_1", runId: "wfr_human" }]);
  expect(metered(t.f, play, "live").credits).toBe(5);
  expect(manageTestData(t.f, play, { operation: "run", approvalId: "aar_over", confirmed: false }).exitCode).toBe(EXIT_BUDGET);
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").match(/^approvals approve .+$/gm)).toEqual(["approvals approve aar_own"]);
});
