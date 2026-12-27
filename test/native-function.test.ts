import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { confirmedOpening } from "../src/core/confirmed.ts";
import { advance, resetForRetry, runCurrentStage } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import known from "../src/clay/commands.json" with { type: "json" };
import { tempFactory, type TempFactory, callRecord } from "./helpers.ts";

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
  writeFileSync(file(ref, "build.json"), JSON.stringify({ ...json(ref, "build.json"), functionGroupId: "wfg_other" }));
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
  expect((await advance(t.f, ref, { runner })).status).toBe("blocked");
  expect(ledger().some((e) => e.args.includes("publish-as-function"))).toBe(false);
});

test("a held conversion is read on retries; only the human decides it and the parent stays unpublished", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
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

function fakeClay() {
  const executable = join(t.f.root, "fake-clay");
  const override = join(t.f.root, "responses.json");
  writeFileSync(executable, `#!${process.execPath}
import { ClayTwin } from ${JSON.stringify(join(import.meta.dir, "../src/clay/twin.ts"))};
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(${JSON.stringify(known.version)}); process.exit(0); }
const responses = await Bun.file(${JSON.stringify(override)}).json();
const key = Object.keys(responses).find((k) => args.join(" ").startsWith(k));
if (key) { const r = responses[key]; console.log(JSON.stringify(r.out)); console.error(JSON.stringify(r.err)); process.exit(r.code || 0); }
if (args[0] === "whoami") { console.log('{"workspace":{"id":"ws_demo"}}'); process.exit(0); }
const r = new ClayTwin(${JSON.stringify(t.f.root)}).exec(args, process.cwd());
if (!r) process.exit(80);
process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.exitCode);
`);
  chmodSync(executable, 0o700);
  process.env.GW_CLAY_BIN = executable;
  process.env.GW_CLAY = "live";
  t.f.config.clay = "live";
  return (responses: object) => writeFileSync(override, JSON.stringify(responses));
}

test("malformed success never creates a receipt or triggers a second conversion", async () => {
  t = tempFactory({ gold: true });
  const respond = fakeClay();
  respond({ "workflows groups publish-as-function": { out: { ok: true } } });
  const ref = await atBuild();
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
  expect((await advance(t.f, ref, { runner })).statusMessage).toContain("did not confirm");
  resetForRetry(t.f, ref);
  expect((await advance(t.f, ref, { runner })).statusMessage).toContain("will not resubmit");
  expect(ledger().filter((e) => e.args.includes("publish-as-function"))).toHaveLength(1);
  expect(existsSync(file(ref, "published.json"))).toBe(false);
}, 30_000);

test("held bounded tests require the exact approved rows, completed member steps, and original snapshot; held publish rejects unrelated or ambiguous approvals", async () => {
  t = tempFactory({ gold: true });
  const respond = fakeClay();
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
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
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

test("a function's rows from a file nobody can vouch for aren't real records, and a failed run its report leaves out is said (ORCHID-782)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atBuild();
  expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
  const call = (...args: string[]) => {
    const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin", stage: "verify", play: ref });
    expect(r.stderr).toBe("");
    return r.json as any;
  };
  const exec = ClayTwin.prototype.exec;
  let failed = "";
  ClayTwin.prototype.exec = function (this: ClayTwin, ...a: Parameters<ClayTwin["exec"]>) {
    const r = exec.call(this, ...a);
    const command = a[0].slice(0, 3).join(" ");
    if (!r || r.exitCode || !(command === "workflows test-data list" || (command === "workflows runs get" && a[0].includes(failed)))) return r;
    const json = JSON.parse(r.stdout);
    if (command === "workflows test-data list") for (const row of json.data) row.origin = "csv";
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
      runs(rows);
      writeFileSync(file(ref, "verification.json"), JSON.stringify({ snapshotId: snap.snapshotId, realRecordsTested: 3, verdicts: [
        { id: "A1", status: "passed", nodeId: snap.functionTarget.nodeIds[0], rowIds: rows, evidence: "three rows" },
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
    expect(report).toMatchObject({ realRecordsTested: 0, csvRows: { rows: 3 }, stopped: { rows: 1, of: 3, kind: "other", error: "no owner" } });
    expect(report.verdicts[0]).toMatchObject({ id: "A1", status: "passed", confirmedBy: "file" });
    const [first, warning] = confirmedOpening(t.f, play);
    expect(first).toContain("1 check passed on a file Greenware can't show is the client's own");
    expect(warning).toContain("1 of the 3 test rows that were run failed there (no owner).");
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
