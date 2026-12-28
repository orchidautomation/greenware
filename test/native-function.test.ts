import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { confirmedOpening, stopTexts, wholeErrors } from "../src/core/confirmed.ts";
import { advance, resetForRetry, runCurrentStage } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { sha256 } from "../src/core/fsutil.ts";
import { signRecord } from "../src/core/integrity.ts";
import { gateReplan, replanLines } from "../src/core/gate-replan.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents, refString, savePlay } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { setStandard } from "../src/core/standards.ts";
import { saveSuppressionList, suppressionListHash } from "../src/core/suppression.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import known from "../src/clay/commands.json" with { type: "json" };
import { decideConfirmed as decideGate, callRecord, decideShown, tempFactory, type TempFactory } from "./helpers.ts";
import { assumingNothing } from "./sample-play.ts";

let t: TempFactory;
const runner = new ScriptedRunner("function");
const previous = { GW_CLAY: process.env.GW_CLAY, GW_CLAY_BIN: process.env.GW_CLAY_BIN, GW_TWIN_PUBLISH_APPROVAL: process.env.GW_TWIN_PUBLISH_APPROVAL };
afterEach(() => {
  for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  t?.cleanup();
});

async function atBuild() {
  const ref = createPlay(t.f, "acme", "Normalize incoming domains as a reusable function", { id: "function-01" });
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_a");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  return ref;
}

const file = (ref: PlayRef, name: string) => join(playDir(t.f, ref), name);
const json = (ref: PlayRef, name: string) => JSON.parse(readFileSync(file(ref, name), "utf8"));

function ledger() {
  return readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((line) => JSON.parse(line));
}

test("Build rejects an ordinary workflow, an absent group, or a group from another play", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  const other = createPlay(t.f, "acme", "another workflow");
  const call = (...args: string[]) => clayx(args, { factory: t.f, play: other, stage: "build", client: loadClient(t.f, "acme"), mode: "twin" }).json as Record<string, string>;
  const wf = call("workflows", "create", "--name", "Another play").id!;
  const ids = ["First", "Second"].map((name) => call("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name, nodeType: "code" })).nodeId!);
  const group = call("workflows", "groups", "create", wf, "--node-ids", ids.join(",")).nodeGroup as unknown as { id: string };
  let count = 0;
  const bad: Runner = { name: "bad target", async runStage(ctx) {
    const built = await runner.runStage(ctx);
    expect(built.ok).toBe(true);
    const b = json(ref, "build.json");
    if (!count++) delete b.functionGroupId;
    else Object.assign(b, { workflowId: wf, functionGroupId: group.id });
    writeFileSync(file(ref, "build.json"), JSON.stringify(b));
    return { ok: true };
  } };
  const p = await advance(t.f, ref, { runner: bad });
  expect(p).toMatchObject({ stage: "build", status: "manual" });
  expect(p.attempts.slice(-2).every((a) => a.errors.some((e) => e.includes("created by this play")))).toBe(true);
  expect(existsSync(file(ref, "snapshot.json"))).toBe(false);
});

test("Gate B says what a function that sends uses for who gets it (ORCHID-772)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  const sends: Runner = { name: "sends", async runStage(ctx) {
    const built = await runner.runStage(ctx);
    const b = json(ref, "build.json");
    const call = (...args: string[]) => clayx(args, { factory: t.f, play: ref, stage: "build", client: loadClient(t.f, "acme"), mode: "twin" }).json as { nodes: { id: string; incomingEdges: { sourceNode: string }[] }[] };
    const graph = () => call("workflows", "graph", "get", b.workflowId, "--mode", "full");
    const [first, second] = b.nodes as { id: string; name: string }[];
    const trigger = graph().nodes.find((n) => n.id === first!.id)!.incomingEdges[0]!.sourceNode;
    call("workflows", "nodes", "update", b.workflowId, second!.id, "--input", JSON.stringify({
      nodeType: "tool", name: second!.name, inputSchema: { type: "object", properties: { to: { type: "string", sourceNodeId: trigger, sourcePath: "$.owner_email" } } }, incomingEdges: [{ sourceNode: first!.id }],
      tools: [{ toolType: "clay_action", actionKey: "slack-send-message-to-dm", actionPackageId: "ad402586-6ea0-418c-8f42-3eae964728e9", inputMappingConfig: { recipientType: { type: "static", value: "email" }, recipient: { type: "reference", expression: "{{to}}" }, summary: { type: "static", value: "An account to review" } } }],
    }));
    graph();
    return built;
  } };
  const p = await advance(t.f, ref, { runner: sends, maxSteps: 2 });
  expect(p.attempts.filter((x) => x.stage === "build").map((x) => x.outcome)).toEqual(["success"]);
  expect(gateReviewLines(t.f, p, "B")).toContainEqual(expect.objectContaining({ text: expect.stringMatching(/^ {2}.+ → `recipient` = the record's owner \(`\$\.owner_email` of "the trigger"\)\. The plan doesn't say who gets it, and Greenware didn't check it\.$/), tone: "warn" }));
});

test("Verify turns malformed build.json and agent-reported passes without a real run into flawed attempts", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  const original = readFileSync(file(ref, "build.json"), "utf8");
  let n = 0;
  const fake: Runner = { name: "claims only", async runStage() {
    writeFileSync(file(ref, "build.json"), n++ ? original : "{");
    writeFileSync(file(ref, "verification.json"), JSON.stringify({
      snapshotId: json(ref, "snapshot.json").snapshotId, realRecordsTested: 3,
      verdicts: ["A1", "A2", "A3"].map((id) => ({ id, status: "passed", evidence: "I tested it" })),
    }));
    writeFileSync(file(ref, "verification.md"), "## Summary\nx\n## Assertions\nx\n## Real records tested\nx\n## Cost observed\nx\n## Fix list\nnone\n");
    return { ok: true };
  } };
  const p = await advance(t.f, ref, { runner: fake });
  expect(p).toMatchObject({ stage: "verify", status: "manual" });
  expect(p.attempts.slice(-2).map((a) => a.outcome)).toEqual(["flawed", "flawed"]);
  expect(p.attempts.at(-2)?.errors.join(" ")).toContain("build.json");
  expect(p.attempts.at(-1)?.errors.join(" ")).toContain("No successful test-data run");
});

test("Build target edits before Gate B approval cannot retarget the signed test evidence", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  expect(json(ref, "snapshot.json").functionTarget.tested.runIds).toHaveLength(3);
  const before = readFileSync(file(ref, "build.json"), "utf8");
  writeFileSync(file(ref, "build.json"), JSON.stringify({ ...json(ref, "build.json"), functionGroupId: "wfg_other" }));
  const approve = () => decideShown(t!.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
  expect(approve).toThrow("changed after Verify tested the function");
  // Nor can an edit made after the approval: Publish asks again.
  writeFileSync(file(ref, "build.json"), before);
  approve();
  writeFileSync(file(ref, "build.json"), before.replace(json(ref, "build.json").functionGroupId, "wfg_other"));
  expect((await advance(t.f, ref, { runner })).status).toBe("blocked");
  expect(ledger().some((e) => e.args.includes("publish-as-function"))).toBe(false);
});

test("standards that changed since Gate A send a function at Gate B back to Gate A, with a command that works", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  setStandard(t.f, "acme", { key: "icp.company.default", rule: "Companies with 50–500 employees.", by: "dana" });
  const replan = gateReplan(t.f, loadPlay(t.f, ref))!;
  const { command, checks } = replan;
  // The board and the popup don't offer their reject key, which only goes back to Build.
  expect(replanLines(loadPlay(t.f, ref), replan, "Press x").join("\n")).toEndWith(command);
  expect(replanLines(loadPlay(t.f, ref), replan, "Press x").join("\n")).not.toContain("Press x");
  expect(checks[0]).toContain("the client's standards changed since Gate A was approved (icp.company.default)");
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" })).toThrow(command);
  Bun.spawnSync(["sh", "-c", command.replaceAll("gw ", `bun ${join(import.meta.dir, "..", "src", "cli", "main.ts")} `)], { cwd: t.f.root, env: { ...process.env, HOME: t.f.root, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } });
  // Both halves were taken: Gate A is open again and Spec writes the contract under the new standards.
  expect(readEvents(t.f, ref).filter((e) => e.type === "gate.reopened").map((e) => e.data.gate)).toEqual(["A"]);
  expect(loadPlay(t.f, ref).stage).toBe("spec");
}, 30_000);

test("a held conversion is read on retries; only the human decides it and the parent stays unpublished", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  const held = await advance(t.f, ref, { runner });
  expect(held).toMatchObject({ stage: "publish", status: "blocked" });
  const id = /approval (aar_[a-zA-Z0-9]+) is pending/.exec(held.statusMessage!)?.[1];
  expect(id).toBeTruthy();
  resetForRetry(t.f, ref);
  expect((await advance(t.f, ref, { runner })).statusMessage).toContain("is pending");
  expect(existsSync(file(ref, "published.json"))).toBe(false);
  const twin = new ClayTwin(t.f.root);
  expect(twin.exec(["approvals", "approve", id!], t.f.root)?.exitCode).toBe(0);
  resetForRetry(t.f, ref);
  expect((await advance(t.f, ref, { runner })).status).toBe("done");
  const out = json(ref, "published.json");
  expect(out.clayApprovalId).toBe(id);
  expect(out.functionId).not.toBe(out.sourceWorkflowId);
  expect(JSON.parse(twin.exec(["workflows", "get", out.sourceWorkflowId], t.f.root)!.stdout).publishedSnapshotId).toBeNull();
  expect(JSON.parse(twin.exec(["workflows", "get", out.functionId], t.f.root)!.stdout)).toMatchObject({ type: "subworkflow", publishedSnapshotId: out.publishedSnapshotId });
  expect(ledger().filter((e) => e.args.includes("publish-as-function"))).toHaveLength(1);
  expect(ledger().some((e) => e.args[0] === "approvals" && e.args[1] === "approve")).toBe(false);
});

/**
 * A `clay` that answers from the simulated workspace, or from responses.json beside it. gw starts it anew for every call
 * (about 100 in the longest test), so it is one file built once: reading the twin's 180 source files took most of each start.
 */
let built: string | undefined;
async function clayProgram(): Promise<string> {
  if (built) return built;
  const src = join(import.meta.dir, "..", "src");
  const entry = join(t.f.root, "fake-clay.ts");
  writeFileSync(entry, `import { ClayTwin } from ${JSON.stringify(join(src, "clay", "twin.ts"))};
import { dirname, join } from "node:path";
const root = dirname(process.argv[1]);
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(${JSON.stringify(known.version)}); process.exit(0); }
const responses = await Bun.file(join(root, "responses.json")).json();
const key = Object.keys(responses).find((k) => args.join(" ").startsWith(k));
if (key) { const r = responses[key]; console.log(JSON.stringify(r.out)); console.error(JSON.stringify(r.err)); process.exit(r.code || 0); }
if (args[0] === "whoami") { console.log('{"workspace":{"id":"ws_demo"}}'); process.exit(0); }
const r = new ClayTwin(root).exec(args, process.cwd());
if (!r) process.exit(80);
process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.exitCode);
`);
  // The package's own files are found from where factory.ts is, which the one file no longer says.
  const out = await Bun.build({ entrypoints: [entry], target: "bun", define: { "import.meta.url": JSON.stringify(pathToFileURL(join(src, "core", "factory.ts")).href) } });
  rmSync(entry);
  return (built = await out.outputs[0]!.text());
}

async function fakeClay() {
  const executable = join(t.f.root, "fake-clay");
  const override = join(t.f.root, "responses.json");
  writeFileSync(executable, `#!${process.execPath}\n${await clayProgram()}`);
  chmodSync(executable, 0o700);
  process.env.GW_CLAY_BIN = executable;
  process.env.GW_CLAY = "live";
  t.f.config.clay = "live";
  return (responses: object) => writeFileSync(override, JSON.stringify(responses));
}

test("malformed success never creates a receipt or triggers a second conversion", async () => {
  t = tempFactory({ gold: true });
  const respond = await fakeClay();
  respond({ "workflows groups publish-as-function": { out: { ok: true } } });
  const ref = await atBuild();
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
  expect((await advance(t.f, ref, { runner })).statusMessage).toContain("never got a clear answer from Clay");
  resetForRetry(t.f, ref);
  expect((await advance(t.f, ref, { runner })).statusMessage).toContain("so it may still go live");
  expect(ledger().filter((e) => e.args.includes("publish-as-function"))).toHaveLength(1);
  expect(existsSync(file(ref, "published.json"))).toBe(false);
}, 120_000);

test("held bounded tests require the exact approved rows, completed member steps, and original snapshot; held publish rejects unrelated or ambiguous approvals", async () => {
  t = tempFactory({ gold: true });
  const respond = await fakeClay();
  respond({});
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  const b = json(ref, "build.json");
  const snap = json(ref, "snapshot.json");
  const trigger = b.triggerIds[0];
  const id = "aar_heldtest";
  const c = (...args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), mode: "live", stage: "verify", play: ref });
  let rowId: string;
  const reports: Runner = { name: "bounded test", async runStage() {
    if (!rowId) {
      rowId = (c("workflows", "test-data", "seed", b.workflowId).json as { data: { id: string }[] }).data[0]!.id;
      expect(c("workflows", "test-data", "run", b.workflowId, "--all").exitCode).toBe(77);
      expect(c("workflows", "test-data", "run", b.workflowId, "--trigger", trigger, "--rows", rowId).exitCode).toBe(1);
      expect(c("approvals", "approve", id).exitCode).toBe(77);
    }
    writeFileSync(file(ref, "verification.json"), JSON.stringify({
      snapshotId: snap.snapshotId, realRecordsTested: 1, verdicts: ["A1", "A2", "A3"].map((id) => ({ id, status: "unverified", evidence: "No output observation" })),
    }));
    writeFileSync(file(ref, "verification.md"), "## Summary\nx\n## Assertions\nx\n## Real records tested\nx\n## Cost observed\nx\n## Fix list\nnone\n");
    return { ok: true };
  } };
  respond({ "workflows test-data run": { code: 1, err: { error: { code: "approval_required", details: { actionApprovalRequestId: id } } } } });
  expect((await runCurrentStage(t.f, ref, { runner: reports })).status).toBe("ready");
  const request = { id, action: "workflows.test-data.run", input: { workflowId: b.workflowId, input: { triggerId: trigger, rowIds: [rowId!] } }, decision: "approved" };
  const twin = new ClayTwin(t.f.root);
  const started = JSON.parse(twin.exec(["workflows", "test-data", "run", b.workflowId, "--trigger", trigger, "--rows", rowId!], t.f.root)!.stdout);
  const startedRunId = started.data[0].run.id as string;
  const result = { status: 200, body: { failedRowIds: [], runs: [{ rowId: rowId!, workflowRunId: startedRunId }] } };
  respond({ ["approvals get " + id]: { out: { ...request, result, input: { workflowId: b.workflowId, input: { triggerId: trigger, rowIds: ["another"] } } } } });
  const refused = await runCurrentStage(t.f, ref, { runner: reports });
  expect(refused.statusMessage).toContain("Cannot confirm the bounded test rows");
  resetForRetry(t.f, ref);
  const runId = startedRunId;
  const base = { runId, workflow: { id: b.workflowId }, status: "completed" };
  for (const badRead of [
    { "workflows runs list": { out: { data: [{ ...base, workflowSnapshot: { id: "different-snapshot" } }] } } },
    { ["workflows runs get " + runId]: { out: { ...base, nodes: [{ nodeId: b.nodes[0].id, status: "skipped" }] } } },
    { "workflows test-data list": { out: { data: [{ id: rowId!, origin: "ai" }] } } },
  ]) {
    respond({ ["approvals get " + id]: { out: { ...request, result } }, ...badRead });
    const failed = await runCurrentStage(t.f, ref, { runner: reports });
    expect(failed.attempts.at(-1)!.errors.join(" ")).toContain("No completed real-source test coverage");
    if (failed.status === "manual") resetForRetry(t.f, ref);
  }
  respond({ ["approvals get " + id]: { out: { ...request, result } } });
  expect((await advance(t.f, ref, { runner: reports })).stage).toBe("gate_b");
  expect(json(ref, "snapshot.json").functionTarget.tested.runIds).toEqual([startedRunId]);
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  const held = await advance(t.f, ref, { runner });
  const publishId = /approval (aar_[a-zA-Z0-9]+) is pending/.exec(held.statusMessage!)![1]!;
  const pending = JSON.parse(twin.exec(["approvals", "get", publishId], t.f.root)!.stdout);
  for (const [changes, message] of [
    [{ action: "workflows.publish" }, "action and target"],
    [{ input: { input: { workflowId: b.workflowId, nodeGroupId: "other" } } }, "action and target"],
    [{ decision: "approved", result: {} }, "did not return a confirmed new function"],
  ] as const) {
    respond({ ["approvals get " + publishId]: { out: { ...pending, ...changes } } });
    resetForRetry(t.f, ref);
    expect((await advance(t.f, ref, { runner })).statusMessage).toContain(message);
    expect(existsSync(file(ref, "published.json"))).toBe(false);
  }
  const edit = twin.exec(["workflows", "nodes", "update", b.workflowId, b.nodes[0].id, "--input", '{"name":"Changed since review"}'], t.f.root);
  expect(edit?.exitCode).toBe(0);
  expect(twin.exec(["approvals", "approve", publishId], t.f.root)?.exitCode).toBe(0);
  respond({});
  resetForRetry(t.f, ref);
  expect((await advance(t.f, ref, { runner })).statusMessage).toContain("immediately followed source snapshot");
  expect(existsSync(file(ref, "published.json"))).toBe(false);
  expect(ledger().filter((e) => e.args.includes("publish-as-function"))).toHaveLength(1);
}, 60_000);

test("a denied conversion says that its opt-out list changed, and which command makes a new version", async () => {
  t = tempFactory({ gold: true });
  const respond = await fakeClay();
  respond({});
  const ref = await atBuild();
  const save = (value: string) => saveSuppressionList(t.f, "acme", { name: "customers", kind: "email", values: [value], skipped: 0, source: "c.csv" });
  save("a@old.example");
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  const { mac: _mac, ...snap } = json(ref, "snapshot.json");
  writeFileSync(file(ref, "snapshot.json"), JSON.stringify(signRecord(t.f.root, { ...snap, suppressionHashes: { customers: suppressionListHash(t.f, "acme", "customers") } })));
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  const id = /approval (aar_[a-zA-Z0-9]+) is pending/.exec((await advance(t.f, ref, { runner })).statusMessage!)![1]!;
  const pending = JSON.parse(new ClayTwin(t.f.root).exec(["approvals", "get", id], t.f.root)!.stdout);
  respond({ ["approvals get " + id]: { out: { ...pending, decision: "denied" } } });
  const retry = async () => {
    resetForRetry(t.f, ref);
    return (await advance(t.f, ref, { runner })).statusMessage!;
  };
  expect(await retry()).not.toContain("customers");
  save("b@optedout.example");
  const said = await retry();
  expect(said).toContain(`Clay approval ${id} was denied`);
  expect(said).toContain('suppression list "customers" changed after Build');
  expect(said).toContain("gw reopen acme/function-01 --gate B");
  expect(said).toContain("Build puts the lists in as they are saved now");
}, 60_000);

/** Re-sign Build's snapshot as a routine started by hand: no trigger of it can supply a real row. */
function startedByHand(ref: PlayRef) {
  const { mac: _mac, ...snap } = json(ref, "snapshot.json");
  const [id, settings] = Object.entries(snap.triggerSettings as Record<string, object>)[0]!;
  writeFileSync(file(ref, "snapshot.json"), JSON.stringify(signRecord(t.f.root, { ...snap, triggerSettings: { [id]: { ...settings, triggerType: "manual" } } })));
}

/** A Verify that runs one row (too few for a row-based pass) and passes its graph checks; `flags` is how it read the draft. */
function graphCheckVerify(ref: PlayRef, flags: string[], nodeId?: string): Runner {
  return { name: "graph checks", async runStage() {
    const call = (...args: string[]) => {
      const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin", stage: "verify", play: ref });
      expect(r.stderr).toBe("");
      return r.json as { data: Array<{ id: string }> };
    };
    const snap = json(ref, "snapshot.json");
    call("workflows", "graph", "get", snap.workflowId, ...flags);
    const row = call("workflows", "test-data", "seed", snap.workflowId).data[0]!;
    call("workflows", "test-data", "run", snap.workflowId, "--rows", row.id);
    const checked = nodeId ?? snap.functionTarget.nodeIds[0];
    writeFileSync(file(ref, "verification.json"), JSON.stringify({
      snapshotId: snap.snapshotId, realRecordsTested: 1, verdicts: [
        { id: "A1", status: "passed", nodeId: checked, evidence: "graph read-back" },
        { id: "A2", status: "passed", nodeId: checked, evidence: "graph read-back" },
        { id: "A3", status: "unverified", evidence: "No holdout" },
      ],
    }));
    writeFileSync(file(ref, "verification.md"), "## Summary\nx\n## Assertions\nx\n## Real records tested\nx\n## Cost observed\nx\n## Fix list\nnone\n");
    return { ok: true };
  } };
}

test("a routine started by hand passes its graph-check assertions on the check, not on three rows (ORCHID-604)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  startedByHand(ref);
  expect((await runCurrentStage(t.f, ref, { runner: graphCheckVerify(ref, ["--mode", "full"]) })).stage).toBe("gate_b");
  expect(json(ref, "snapshot.json").functionTarget.tested.runIds).toHaveLength(1);
}, 30_000);

test("a dataset-backed function passes a graph check on the graph, and any other assertion only on three rows (ORCHID-733)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  const verify = graphCheckVerify(ref, ["--mode", "full"]);
  const contract = readFileSync(file(ref, "contract.json"), "utf8");
  const other = JSON.parse(contract) as { assertions: Array<{ id: string; tool: string }> };
  other.assertions.find((a) => a.id === "A1")!.tool = "gw clay workflows runs entries";
  const onRows: Runner = { name: "rows needed", async runStage(ctx) {
    const r = await verify.runStage(ctx);
    writeFileSync(file(ref, "contract.json"), JSON.stringify(other));
    return r;
  } };
  const refused = await runCurrentStage(t.f, ref, { runner: onRows });
  expect(refused.stage).toBe("verify");
  const errors = refused.attempts.at(-1)!.errors.join(" ");
  expect(errors).toContain("A1 cites 0 distinct");
  expect(errors).not.toContain("A2");
  writeFileSync(file(ref, "contract.json"), contract);
  expect((await runCurrentStage(t.f, ref, { runner: verify })).stage).toBe("gate_b");
}, 60_000);

for (const [how, clears] of Object.entries({ "none cited": false, "rows of a file": false, "one row cited three times": false, "runs from before the failure": false, "two of three runs that stop before the step": false, "three real rows": true })) test(`an earlier failure of a function's check goes only with new runs that got real rows through its step: ${how} (ORCHID-796)`, async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  const call = (...args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin", stage: "verify", play: ref }).json as any;
  const onRows: Runner = { name: "graph and rows", async runStage() {
    const snap = json(ref, "snapshot.json");
    const wf = snap.workflowId;
    call("workflows", "graph", "get", wf, "--mode", "full");
    const held = call("workflows", "test-data", "list", wf).data as { id: string }[];
    const rows = (held.length ? held : call("workflows", "test-data", "seed", wf).data as { id: string }[]).slice(0, 3).map((r) => r.id);
    for (const row of rows) call("workflows", "test-data", "run", wf, "--rows", row);
    const nodeId = snap.functionTarget.nodeIds[0];
    writeFileSync(file(ref, "verification.json"), JSON.stringify({ snapshotId: snap.snapshotId, realRecordsTested: 3, verdicts: [
      { id: "A1", status: "unverified", evidence: "not judged" },
      // What it says of itself counts for nothing.
      { id: "A2", status: "passed", nodeId, rowIds: how === "none cited" ? [] : how.startsWith("one row") ? [rows[0]!, rows[0]!, rows[0]!] : rows, evidence: "graph read-back", onRecords: true },
      { id: "A3", status: "unverified", evidence: "No holdout" },
    ] }));
    writeFileSync(file(ref, "verification.md"), "## Summary\nx\n## Assertions\nx\n## Real records tested\nx\n## Cost observed\nx\n## Fix list\nnone\n");
    return { ok: true };
  } };
  const step = json(ref, "snapshot.json").functionTarget.nodeIds[0];
  // The failure as Verify's last report left it: before these runs, or after them.
  const words = json(ref, "contract.json").assertions.find((a: { id: string }) => a.id === "A2").statement;
  savePlay(t.f, { ...loadPlay(t.f, ref), failedChecks: [{ id: "A2", asks: sha256([words]), at: new Date(Date.now() + (how.startsWith("runs from before") ? 3_600_000 : 0)).toISOString() }] });
  let through = "";
  const exec = ClayTwin.prototype.exec;
  ClayTwin.prototype.exec = function (this: ClayTwin, ...a: Parameters<ClayTwin["exec"]>) {
    const r = exec.call(this, ...a);
    const command = a[0].slice(0, 3).join(" ");
    if (!r || r.exitCode || !(command === "workflows test-data list" || (command === "workflows runs get" && how.endsWith("before the step")))) return r;
    const json = JSON.parse(r.stdout);
    for (const row of json.data ?? []) row.origin = how === "rows of a file" ? "csv" : "record";
    if (json.nodes && json.runId !== (through ||= json.runId)) for (const n of json.nodes) if (n.nodeId === step) n.status = "skipped";
    return { ...r, stdout: JSON.stringify(json) };
  } as typeof exec;
  const play = await assumingNothing(() => runCurrentStage(t.f, ref, { runner: onRows })).finally(() => { ClayTwin.prototype.exec = exec; });
  expect([play.stage, play.attempts.at(-1)!.errors]).toEqual(["gate_b", []]);
  const { confirmedBy, onRecords } = json(ref, "verification.json").verdicts[1];
  expect([confirmedBy, onRecords, play.failedChecks!.map((x) => x.id)]).toEqual(["graph", clears ? true : undefined, clears ? [] : ["A2"]]);
  // A function has no more tests on the same draft: the command Gate B prints is a rejection, and it is taken.
  const said = confirmedOpening(t.f, play).filter((l) => l.startsWith("A2 failed in an earlier test"));
  expect(said).toEqual(clears ? [] : [`A2 failed in an earlier test, and no test on real records has shown it working since. To test again: gw reject ${refString(ref)} --gate B --comment '<what to test again>'`]);
  if (!clears) expect(() => decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "test the second check on three accounts" })).not.toThrow();
}, 60_000);

for (const skips of [false, true]) test(`a function's rows from a file nobody can vouch for aren't real records, and a failed run its report leaves out is said${skips ? ", also when the row's later run skipped that step" : ""} (ORCHID-782)`, async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  const call = (...args: string[]) => {
    const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin", stage: "verify", play: ref });
    expect(r.stderr).toBe("");
    return r.json as any;
  };
  const exec = ClayTwin.prototype.exec;
  let failed = "", skipped = "";
  ClayTwin.prototype.exec = function (this: ClayTwin, ...a: Parameters<ClayTwin["exec"]>) {
    const r = exec.call(this, ...a);
    const command = a[0].slice(0, 3).join(" ");
    if (!r || r.exitCode || !(command === "workflows test-data list" || (command === "workflows runs get" && (a[0].includes(failed) || a[0].includes(skipped))))) return r;
    const json = JSON.parse(r.stdout);
    if (command === "workflows test-data list") for (const row of json.data) row.origin = "csv";
    else if (a[0].includes(skipped)) json.nodes[0].status = "skipped";
    else {
      Object.assign(json, { status: "failed", error: "no owner" });
      Object.assign(json.nodes[0], { status: "failed", errors: ["no owner"] });
    }
    return { ...r, stdout: JSON.stringify(json) };
  } as typeof exec;
  try {
    const onRows: Runner = { name: "three rows", async runStage() {
      const snap = json(ref, "snapshot.json");
      call("workflows", "graph", "get", snap.workflowId, "--mode", "full");
      const held = call("workflows", "test-data", "list", snap.workflowId).data as { id: string }[];
      const rows = (held.length ? held : call("workflows", "test-data", "seed", snap.workflowId).data as { id: string }[]).slice(0, 3).map((r) => r.id);
      const runs = (ids: string[]) => call("workflows", "test-data", "run", snap.workflowId, "--rows", ids.join(","));
      failed = JSON.stringify(runs([rows[0]!])).match(/wfr_\w+/)![0];
      const [later] = JSON.stringify(runs(rows)).match(/wfr_\w+/)!; // the first row's
      if (skips) skipped = later!;
      writeFileSync(file(ref, "verification.json"), JSON.stringify({ snapshotId: snap.snapshotId, realRecordsTested: 3, verdicts: [
        { id: "A1", status: skips ? "unverified" : "passed", nodeId: snap.functionTarget.nodeIds[0], rowIds: rows, evidence: "three rows" },
        { id: "A2", status: "passed", nodeId: snap.functionTarget.nodeIds[0], evidence: "graph read-back" },
        { id: "A3", status: "unverified", evidence: "No holdout" },
      ] }));
      writeFileSync(file(ref, "verification.md"), "## Summary\nx\n## Assertions\nx\n## Real records tested\nx\n## Cost observed\nx\n## Fix list\nnone\n");
      const contract = json(ref, "contract.json");
      contract.assertions.find((a: { id: string }) => a.id === "A1").tool = "gw clay workflows runs entries";
      writeFileSync(file(ref, "contract.json"), JSON.stringify(contract));
      return { ok: true };
    } };
    const play = await runCurrentStage(t.f, ref, { runner: onRows });
    expect(play.attempts.at(-1)!.errors).toEqual([]);
    expect(play.stage).toBe("gate_b");
    const report = json(ref, "verification.json");
    expect(report).toMatchObject({ realRecordsTested: 0, csvRows: { rows: 3 }, stopped: { rows: 1, of: 3, kind: "other", errorKind: "error" } });
    const [first, warning] = confirmedOpening(t.f, play);
    if (skips) {
      expect(warning).toMatch(/^It stopped at ("[^"]+").*: 1 of the 3 test rows that were run failed there \(run \S+: gw show \S+ has the whole error\)\. In a later run it didn't reach \1\.$/);
      return;
    }
    expect(report.verdicts[0]).toMatchObject({ id: "A1", status: "passed", confirmedBy: "file" });
    expect(first).toContain("1 check passed on a file Greenware can't show is the client's own");
    expect(warning).toMatch(/1 of the 3 test rows that were run failed there \(run \S+: gw show \S+ has the whole error\)\. It passed in a later run\.$/);
  } finally {
    ClayTwin.prototype.exec = exec;
  }
}, 60_000);

for (const [name, byHand, flags, nodeId, error] of [
  // ORCHID-733: the graph alone proves a graph check there too, so without the full read the rows have to.
  ["a dataset-backed function whose draft Verify never read in full keeps the three-row rule", false, [], undefined, "distinct"],
  ["a graph pass needs a full read of the draft in Verify", true, [], undefined, "ran no successful"],
  ["a graph pass names the group member it checked", true, ["--mode", "full"], "nd_elsewhere", "must name the function group member"],
] as const) {
  test(`${name} (ORCHID-604)`, async () => {
    t = tempFactory({ gold: true });
    const ref = await atBuild();
    expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
    if (byHand) startedByHand(ref);
    const play = await runCurrentStage(t.f, ref, { runner: graphCheckVerify(ref, [...flags], nodeId) });
    expect(play.stage).toBe("verify");
    expect(play.attempts.at(-1)!.errors.join(" ")).toContain(error);
  }, 30_000);
}

test("function-verify allows workflows nodes test and workflows code test on the reviewed unpublished draft, and refuses drifted or foreign targets (ORCHID-606)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  const b = json(ref, "build.json");
  const snap = json(ref, "snapshot.json");
  const client = loadClient(t.f, "acme");
  const nodeId = b.nodes[0].id as string;

  let ran = false;
  const probe: Runner = {
    name: "probe",
    async runStage() {
      ran = true;
      const nodeTest = clayx(
        ["workflows", "nodes", "test", b.workflowId, nodeId, "--inputs", '{"domain":"acme.com"}'],
        { factory: t.f, client, stage: "verify", play: ref, mode: "twin" },
      );
      expect(nodeTest.denied).toBeUndefined();
      expect(nodeTest.exitCode).toBe(0);

      const codeTest = clayx(
        ["workflows", "code", "test", "--code", "return { ok: true };", "--input", '{"domain":"acme.com"}'],
        { factory: t.f, client, stage: "verify", play: ref, mode: "twin" },
      );
      expect(codeTest.denied).toBeUndefined();
      expect(codeTest.exitCode).not.toBe(77);

      // Foreign workflow is still refused.
      const foreign = clayx(
        ["workflows", "nodes", "test", "wf_other", nodeId, "--inputs", '{"domain":"acme.com"}'],
        { factory: t.f, client, stage: "verify", play: ref, mode: "twin" },
      );
      expect(foreign.exitCode).toBe(77);
      expect(foreign.denied).toBeDefined();

      // Drifting the draft after snapshot causes both nodes test and code test to be refused with function_target_denied.
      const twin = new ClayTwin(t.f.root);
      expect(twin.exec(["workflows", "nodes", "update", b.workflowId, nodeId, "--input", '{"name":"Drifted"}'], t.f.root)?.exitCode).toBe(0);
      expect(snap.snapshotId).toBeTruthy();

      const driftedNode = clayx(
        ["workflows", "nodes", "test", b.workflowId, nodeId, "--inputs", '{"domain":"acme.com"}'],
        { factory: t.f, client, stage: "verify", play: ref, mode: "twin" },
      );
      expect(driftedNode.exitCode).toBe(77);
      expect(JSON.parse(driftedNode.stderr).error.code).toBe("function_target_denied");

      const driftedCode = clayx(
        ["workflows", "code", "test", "--code", "return { ok: true };", "--input", '{"domain":"acme.com"}'],
        { factory: t.f, client, stage: "verify", play: ref, mode: "twin" },
      );
      expect(driftedCode.exitCode).toBe(77);
      expect(JSON.parse(driftedCode.stderr).error.code).toBe("function_target_denied");
      return { ok: false, error: "probe done" };
    },
  };
  await runCurrentStage(t.f, ref, { runner: probe });
  expect(ran).toBe(true);
}, 60_000);

test("a function's Verify can't pass on a member real Clay would fail, by its rows or by its node test (ORCHID-782)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  // The first member no longer declares the input it reads, so its required output is empty.
  const blind: Runner = { name: "blind member", async runStage(ctx) {
    const built = await runner.runStage(ctx);
    const b = json(ref, "build.json");
    const o = { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin" as const, stage: "build" as const, play: ref };
    const code = 'def handler(context):\n    return {"domain": (context.get_input("domain") or "").strip().lower() or None}';
    expect(clayx(["workflows", "nodes", "update", b.workflowId, b.nodes[0].id, "--input", JSON.stringify({ code, inputSchema: null })], o)).toMatchObject({ exitCode: 0 });
    expect(clayx(["workflows", "nodes", "get", b.workflowId, b.nodes[0].id], o).exitCode).toBe(0);
    return built;
  } };
  expect((await runCurrentStage(t.f, ref, { runner: blind })).stage).toBe("verify");
  const refused = await runCurrentStage(t.f, ref, { runner });
  expect(refused.stage).toBe("verify");
  expect(refused.attempts.at(-1)!.errors.join(" ")).toMatch(/only simulated Clay completed "Normalize domain"\. REAL CLAY WOULD FAIL THIS STEP/);

  // Started by hand, node tests alone count its members as tested, and the graph check itself would pass.
  startedByHand(ref);
  const byNodeTest: Runner = { name: "node tests", async runStage(ctx) {
    const done = await graphCheckVerify(ref, ["--mode", "full"]).runStage(ctx);
    const b = json(ref, "build.json");
    for (const n of b.nodes) expect(clayx(["workflows", "nodes", "test", b.workflowId, n.id, "--inputs", "{}"], { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin", stage: "verify", play: ref }).exitCode).toBe(0);
    return done;
  } };
  const again = await runCurrentStage(t.f, ref, { runner: byNodeTest });
  expect(again.stage).toBe("verify");
  expect(again.attempts.at(-1)!.errors.join(" ")).toMatch(/^Verify can't count a function group member as tested: .*REAL CLAY WOULD FAIL THIS STEP/);
}, 60_000);

test("a function can't leave Build with a record's link on Salesforce's sign-in address (ORCHID-782)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  const links: Runner = { name: "sign-in links", async runStage(ctx) {
    const built = await runner.runStage(ctx);
    const b = json(ref, "build.json");
    const code = 'def handler(context):\n    return {"domain": (context.get_input("crm") or "https://login.salesforce.com") + "/" + context.get_input("domain")}';
    for (const args of [["update", b.workflowId, b.nodes[0].id, "--input", JSON.stringify({ code })], ["get", b.workflowId, b.nodes[0].id]]) expect(clayx(["workflows", "nodes", ...args], { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin", stage: "build", play: ref }).exitCode).toBe(0);
    return built;
  } };
  const p = await runCurrentStage(t.f, ref, { runner: links });
  expect(p.stage).toBe("build");
  expect(p.attempts.at(-1)!.errors).toEqual([expect.stringMatching(/^"Normalize domain" makes a record's link on Salesforce's sign-in address/)]);
}, 60_000);

test("a function member that stopped as the plan asks, in a test Verify declared, still counts as tested by the one it worked in (ORCHID-796)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  startedByHand(ref);
  const declares = (says?: string): Runner => ({ name: "declared stop", async runStage() {
    const b = json(ref, "build.json");
    const call = (...args: string[]) => {
      const r = clayx(["workflows", ...args], { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin", stage: "verify", play: ref });
      expect(r.stderr).toBe("");
      return r.json as any;
    };
    const [member, other] = b.nodes;
    call("graph", "get", b.workflowId, "--mode", "full");
    call("nodes", "test", b.workflowId, other.id, "--inputs", '{"domain":"acme.com"}');
    call("nodes", "test", b.workflowId, member.id, "--inputs", '{"domain":"acme.com"}');
    const { runId } = call("nodes", "test", b.workflowId, member.id, "--inputs", '{"domain":5}');
    const { errors } = call("runs", "get", runId, "--nodes").nodes.find((n: any) => n.nodeId === member.id);
    const said = [errors].flat().map((e: any) => e.message ?? e)[0] as string;
    writeFileSync(file(ref, "plan.md"), `1. Code: \`${member.name}\`. A domain that isn't text stops the step.\n      - Not in the pilot.\n`);
    const verdict = { status: "passed", nodeId: member.id, evidence: "graph read-back" };
    writeFileSync(file(ref, "verification.json"), JSON.stringify({ snapshotId: json(ref, "snapshot.json").snapshotId, realRecordsTested: 0, verdicts: [{ id: "A1", ...verdict }, { id: "A2", ...verdict }, { id: "A3", status: "unverified", evidence: "No holdout" }],
      expectedStops: [{ nodeId: member.id, runId, says: says ?? said.slice(0, 40), line: "A domain that isn't text stops the step" }] }));
    writeFileSync(file(ref, "verification.md"), "## Summary\nx\n## Assertions\nx\n## Real records tested\nx\n## Cost observed\nx\n## Fix list\nnone\n");
    return { ok: true };
  } });
  const refused = await runCurrentStage(t.f, ref, { runner: declares("another error altogether") });
  expect(refused.attempts.at(-1)!.errors.join(" ")).toContain("stopped with another error than");
  expect(refused.stage).toBe("verify");
  rmSync(file(ref, "plan.md"));
  expect((await runCurrentStage(t.f, ref, { runner: declares() })).attempts.at(-1)).toMatchObject({ stage: "verify", outcome: "success" });
  // The engine keeps the real error, for the person at Gate B to hold beside the line.
  const [stop] = json(ref, "verification.json").expectedStops;
  // The words Verify gave are the error's own, so they are checked and not kept.
  expect(Object.keys(stop).sort()).toEqual(["errorKind", "line", "nodeId", "runId"]);
  expect(wholeErrors(t.f, loadPlay(t.f, ref)).join("\n")).toContain(`stopped in run ${stop.runId} with: `);
  expect(confirmedOpening(t.f, loadPlay(t.f, ref)).join("\n")).toMatch(/Does the plan ask for this stop\? .* It stopped with .+ in run \S+: gw show \S+ has the whole error\. Verify quotes plan\.md line \d+/);
  expect(stopTexts(t.f, loadPlay(t.f, ref), 40).map((l) => l.text).join("\n")).toMatch(/> \d+ \| .*Code: `[^`]+`\. A domain that isn't text stops the step\./);
  // A line under it stays indented on the way to the screen: in the review every view prints, and in gw show.
  const nested = "  2 |       - Not in the pilot.";
  expect(gateReviewLines(t.f, { ...loadPlay(t.f, ref), stage: "gate_b", status: "gate" }, "B").map((l) => l.text)).toContain(`  ${nested}`);
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_b", status: "gate" });
  const shown = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "show", "acme/function-01"], { env: { ...process.env, GW_STAGE: "", GW_STAGE_PROOF: "", GW_HOME: t.f.root, GW_CLAY: "twin", NO_COLOR: "1" } });
  expect(shown.stdout.toString()).toContain(`\n  ${nested}\n`);
}, 60_000);

test("a function member whose latest node test failed isn't tested, though an earlier one passed (ORCHID-782)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  startedByHand(ref);
  const tests = (...domains: unknown[]): Runner => ({ name: "node tests", async runStage() {
    const b = json(ref, "build.json");
    const call = (...args: string[]) => expect(clayx(["workflows", ...args], { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin", stage: "verify", play: ref }).exitCode).toBe(0);
    call("graph", "get", b.workflowId, "--mode", "full");
    call("nodes", "test", b.workflowId, b.nodes[1].id, "--inputs", '{"domain":"acme.com"}');
    for (const domain of domains) call("nodes", "test", b.workflowId, b.nodes[0].id, "--inputs", JSON.stringify({ domain }));
    const verdict = { status: "passed", nodeId: b.nodes[0].id, evidence: "graph read-back" };
    writeFileSync(file(ref, "verification.json"), JSON.stringify({ snapshotId: json(ref, "snapshot.json").snapshotId, realRecordsTested: 0, verdicts: [{ id: "A1", ...verdict }, { id: "A2", ...verdict }, { id: "A3", status: "unverified", evidence: "No holdout" }] }));
    writeFileSync(file(ref, "verification.md"), "## Summary\nx\n## Assertions\nx\n## Real records tested\nx\n## Cost observed\nx\n## Fix list\nnone\n");
    return { ok: true };
  } });
  const refused = await runCurrentStage(t.f, ref, { runner: tests("acme.com", 5) });
  expect(refused.stage).toBe("verify");
  expect(refused.attempts.at(-1)!.errors.join(" ")).toMatch(/^Verify can't count a function group member as tested: its latest node test on this draft failed/);
  // The failed test is on the second page of the snapshot's runs.
  const b = json(ref, "build.json");
  const crowded: Runner = { name: "many tests", async runStage(ctx) {
    const done = await tests("acme.com", 5).runStage(ctx);
    // A hundred newer runs of the draft that never reach the member, written as simulated Clay keeps them.
    const at = join(t.f.root, ".greenware/twin/state.json");
    const state = JSON.parse(readFileSync(at, "utf8"));
    const last = Object.values(state.runs as Record<string, { workflowId: string }>).filter((r) => r.workflowId === b.workflowId).at(-1)!;
    for (let i = 0; i < 100; i++) state.runs[`wfr_later${i}`] = { ...last, id: `wfr_later${i}`, startedAt: new Date(Date.now() + i).toISOString() };
    writeFileSync(at, JSON.stringify(state));
    return done;
  } };
  expect((await runCurrentStage(t.f, ref, { runner: crowded })).attempts.at(-1)!.errors.join(" ")).toContain("its latest node test on this draft failed");
  resetForRetry(t.f, ref);
  // A run that can't be read may hold the failed test, so it is never taken for one that reached nothing.
  const unreadable: Runner = { name: "unreadable run", async runStage(ctx) {
    const done = await tests(5, "acme.com").runStage(ctx);
    injectFault(t.f.root, { command: "workflows runs get", kind: "error", exitCode: 6, code: "not_found", message: "No run", times: 99 });
    return done;
  } };
  const unread = await runCurrentStage(t.f, ref, { runner: unreadable });
  expect(unread.stage).toBe("verify");
  expect(unread.attempts.at(-1)!.errors.join(" ")).toMatch(/Cannot read run wfr_\w+: gw clay workflows runs get wfr_\w+ --nodes \(exit 6\)/);
  clearFaults(t.f.root);
  expect((await runCurrentStage(t.f, ref, { runner: tests(5, "acme.com") })).stage).toBe("gate_b");
}, 60_000);
