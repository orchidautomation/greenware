import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clientLogin } from "../src/cli/client-setup.ts";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import { workspaceMismatch } from "../src/core/onboard.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** The twin against what live @clay-run/cli 1.23.0 does (GREE-12, 13, 14, 16): state and shapes, not failures. */

let t: TempFactory;
const saved = { workspace: process.env.GW_TWIN_WORKSPACE, name: process.env.GW_TWIN_WORKSPACE_NAME };
beforeEach(() => {
  t = tempFactory();
  delete process.env.GW_TWIN_WORKSPACE;
  delete process.env.GW_TWIN_WORKSPACE_NAME;
});
afterEach(() => {
  t.cleanup();
  for (const [key, value] of [["GW_TWIN_WORKSPACE", saved.workspace], ["GW_TWIN_WORKSPACE_NAME", saved.name]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function twin(workspaceName?: string) {
  const clay = new ClayTwin(t.f.root, { workspaceName });
  return (...args: string[]) => {
    const r = clay.exec(args, t.f.root)!;
    return { code: r.exitCode, json: r.stdout ? JSON.parse(r.stdout) : undefined, error: r.stderr ? (JSON.parse(r.stderr).error as { code: string; message: string }) : undefined };
  };
}

function draft(c: ReturnType<typeof twin>, triggerType: string) {
  const wf = c("workflows", "create", "--name", "Draft").json.id as string;
  const trigger = c("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType })).json;
  return { wf, trigger: trigger.resourceId as string, triggerNode: trigger.workflowNodeId as string };
}

const snapshots = (c: ReturnType<typeof twin>, wf: string) => (c("workflows", "snapshots", "list", wf).json.data as { id: string }[]).map((s) => s.id);

test("a new twin workspace is empty, like a fresh live one: no saved audience and no ledger fields (13 #11, 15 #14)", () => {
  const c = twin();
  expect(c("audiences", "list", "--entity-type", "companies").json.data).toEqual([]);
  expect(c("audiences", "fields", "list", "--entity-type", "companies").json.data).toEqual([]);
  expect(c("audiences", "records", "search-count", "--entity-type", "companies").json.count).toBe(3);
});

test("GW_TWIN_WORKSPACE=seeded opts in to the saved audience, whose id has the live audseg_ shape (13 #20)", () => {
  process.env.GW_TWIN_WORKSPACE = "seeded";
  const c = twin();
  expect(c("audiences", "list", "--entity-type", "companies").json.data).toEqual([expect.objectContaining({ id: "audseg_closedwon45d" })]);
  expect(c("audiences", "fields", "list", "--entity-type", "companies").json.data).toContainEqual(expect.objectContaining({ id: "audf_customer" }));
});

test("audiences the twin creates get distinct audseg_ ids", () => {
  const c = twin();
  const filter = '{"type":"GroupOp","combinationMode":"And","items":[]}';
  const ids = ["A", "B"].map((name) => c("audiences", "create", "--entity-type", "companies", "--name", name, "--filter", filter).json.id as string);
  expect(ids.every((id) => /^audseg_[A-Za-z0-9]+$/.test(id))).toBe(true);
  expect(new Set(ids).size).toBe(2);
});

test("record counts follow the query and the filter: a cut that matches nothing counts 0 (13 #10)", () => {
  const c = twin();
  const count = (...args: string[]) => c("audiences", "records", "search-count", ...args).json.count as number;
  expect(count("--query", "count from companies where 1 = 2")).toBe(0);
  expect(count("--query", 'count from companies where industry = "Financial Services"')).toBe(2);
  const equal = (value: string) => JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "country", dataPath: ["account_entity_field_values", "field", "country"], operator: "Equal", value, entityType: "ACCOUNT" }] });
  expect(count("--entity-type", "companies", "--filter", equal("United States"))).toBe(2);
  expect(count("--entity-type", "companies", "--filter", equal("Nowhere"))).toBe(0);
  const ids = c("audiences", "records", "search-ids", "--entity-type", "companies", "--filter", equal("Canada")).json;
  expect(ids.data).toEqual([102]);
  expect(c("audiences", "records", "search-count", "--query", "count from companies where nonsense_field > 1").error?.code).toBe("validation_error");
});

test("triggers list nests settings and carries the fields triggers get does not (ORCHID-415)", () => {
  const c = twin();
  const { wf, trigger } = draft(c, "audience_scheduled");
  expect(c("workflows", "triggers", "update", trigger, "--input", '{"entityType":"CONTACT","scheduleConfig":{"recurrenceType":"simple","value":{"periodUnit":"weekly"}}}').code).toBe(0);
  const row = c("workflows", "triggers", "list", "--workflow-id", wf).json.data[0];
  expect(row).toMatchObject({
    id: trigger, triggerType: "audience_scheduled", status: "draft",
    settings: { entityType: "CONTACT", scheduleConfig: { recurrenceType: "simple", value: { periodUnit: "weekly" } } },
    reactionSettings: { workflowId: wf },
  });
  // The settings are nested, never spread onto the row.
  expect(row).not.toHaveProperty("scheduleConfig");
  expect(row).not.toHaveProperty("entityType");
  // The live row carries these; the twin used to omit them.
  expect(typeof row.scope).toBe("string");
  expect(typeof row.hasUnpublishedChanges).toBe("boolean");
  expect(row.liveVersionId === null || typeof row.liveVersionId === "string").toBe(true);
  expect(typeof row.isSystemGenerated).toBe("boolean");
  // triggers get stays flat.
  const flat = c("workflows", "triggers", "get", trigger).json;
  expect(flat).toMatchObject({ scheduleConfig: { recurrenceType: "simple" }, entityType: "CONTACT" });
  expect(flat).not.toHaveProperty("settings");
});

test("a repeated --input keeps the last one, as commander and parseClayArgs do (ORCHID-414)", () => {
  const c = twin();
  const { trigger } = draft(c, "audience_scheduled");
  expect(c("workflows", "triggers", "update", trigger, "--input", '{"skipWhileRunsActive":true}', "--input", '{"batchProcessing":null}').code).toBe(0);
  const got = c("workflows", "triggers", "get", trigger).json;
  expect(got).toHaveProperty("batchProcessing", null);
  expect(got).not.toHaveProperty("skipWhileRunsActive");
});

test("a settings-only trigger edit takes no snapshot; a graph edit does (16 #3)", () => {
  const c = twin();
  const { wf, trigger, triggerNode } = draft(c, "audience_scheduled");
  const before = snapshots(c, wf);
  expect(c("workflows", "triggers", "update", trigger, "--input", '{"batchProcessing":null,"scheduleConfig":{"type":"hourly"}}').code).toBe(0);
  expect(snapshots(c, wf)).toEqual(before);
  c("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Code", incomingEdges: [{ sourceNode: triggerNode }] }));
  expect(snapshots(c, wf)).toHaveLength(before.length + 1);
});

test("runs get carries no snapshotId; runs list names the snapshot (14 #9)", () => {
  const c = twin();
  const { wf, trigger, triggerNode } = draft(c, "csv_upload");
  c("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Code", incomingEdges: [{ sourceNode: triggerNode }] }));
  const rows = c("workflows", "test-data", "seed", wf).json.data as { id: string }[];
  const run = c("workflows", "test-data", "run", wf, "--rows", rows[0]!.id).json.data[0].run.id as string;
  const got = c("workflows", "runs", "get", run).json;
  expect(got).not.toHaveProperty("snapshotId");
  expect(got).not.toHaveProperty("workflowSnapshot");
  const listed = c("workflows", "runs", "list", wf).json.data[0];
  expect(listed.workflowSnapshot.id).toBe(snapshots(c, wf)[0]!);
  const triggered = c("workflows", "test-data", "run", wf, "--rows", rows[0]!.id, "--trigger", trigger).json;
  expect(triggered).toMatchObject({ data: [{ row: { id: rows[0]!.id } }] });
  // An audience trigger answers with workflow run ids, the shape an approved workflow test run records.
  const audience = draft(c, "audience_signal");
  const audienceRows = c("workflows", "test-data", "add", audience.wf, "--count", "2").json.data as { id: string }[];
  const audienceRun = c("workflows", "test-data", "run", audience.wf, "--rows", audienceRows[0]!.id, "--trigger", audience.trigger).json;
  expect(audienceRun).toMatchObject({ runs: [{ rowId: audienceRows[0]!.id, workflowRunId: expect.any(String) }], failedRowIds: [] });
  expect(audienceRun).not.toHaveProperty("data");
});

test("seeded rows carry the origin live Clay gives them, never \"source\", and are not the client's gold rows (16 #11, 14 #15)", () => {
  process.env.GW_TWIN_WORKSPACE = "seeded";
  const c = twin();
  const origins = Object.fromEntries(
    ["csv_upload", "audience_scheduled", "manual"].map((type) => {
      const { wf } = draft(c, type);
      const rows = c("workflows", "test-data", "seed", wf).json.data as { origin: string; inputs: Record<string, unknown> }[];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => typeof r.inputs === "object" && !("data" in r))).toBe(true);
      return [type, [...new Set(rows.map((r) => r.origin))]];
    }),
  );
  expect(origins).toEqual({ csv_upload: ["csv"], audience_scheduled: ["record"], manual: ["ai"] });
  const { wf } = draft(c, "manual");
  c("workflows", "test-data", "seed", wf);
  const added = c("workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"domain":"gold.example"},"label":"Gold"}]').json.data;
  expect(added).toEqual([expect.objectContaining({ origin: "manual", inputs: { domain: "gold.example" } })]);
  expect(c("workflows", "test-data", "add", wf, "--rows", '[{"domain":"flat.example"}]').error?.code).toBe("validation_error");
  const csv = draft(c, "csv_upload");
  const domains = (c("workflows", "test-data", "seed", csv.wf).json.data as { inputs: { domain: string } }[]).map((r) => r.inputs.domain);
  expect(domains).not.toContain("northwind.example");
});

test("only segment triggers take record rows: an audience_signal refuses one with Clay's message (GitHub #161)", () => {
  const c = twin();
  const record = '[{"recordId":101}]';
  for (const type of ["audience_signal", "webhook", "manual"]) {
    const r = c("workflows", "test-data", "add", draft(c, type).wf, "--rows", record);
    expect([type, r.code, r.error?.code, r.error?.message]).toEqual([type, 2, "validation_error", "Only audience triggers hold record test samples"]);
  }
  for (const type of ["audience_segment", "audience_scheduled"]) {
    const added = c("workflows", "test-data", "add", draft(c, type).wf, "--rows", record).json.data;
    expect(added).toEqual([expect.objectContaining({ origin: "record", record: { id: 101 } })]);
  }
});

test("test-data run needs exactly one of --rows or --all; add needs exactly one of --rows or --count (16 #12)", () => {
  const c = twin();
  const { wf } = draft(c, "manual");
  c("workflows", "test-data", "seed", wf);
  const row = (c("workflows", "test-data", "list", wf).json.data as { id: string }[])[0]!.id;
  for (const args of [[], ["--rows", row, "--all"]]) {
    const r = c("workflows", "test-data", "run", wf, ...args);
    expect([r.code, r.error?.code, r.error?.message]).toEqual([2, "validation_error", "Pass exactly one of --rows or --all"]);
  }
  expect(c("workflows", "test-data", "add", wf).code).toBe(2);
  expect(c("workflows", "test-data", "add", wf, "--count", "1", "--rows", "[]").code).toBe(2);
});

test("nodes test needs --source-run or --inputs (16 #12)", () => {
  const c = twin();
  const { wf, triggerNode } = draft(c, "manual");
  const node = c("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Code", incomingEdges: [{ sourceNode: triggerNode }] })).json.nodeId as string;
  const r = c("workflows", "nodes", "test", wf, node);
  expect([r.code, r.error?.code]).toEqual([2, "validation_error"]);
  expect(c("workflows", "nodes", "test", wf, node, "--inputs", '{"domain":"clay.com"}').code).toBe(0);
});

test("the twin names its workspace after the client, so the onboarding name check applies to it (12 #3)", async () => {
  const client = loadClient(t.f, "acme");
  const whoami = clayx(["whoami"], { factory: t.f, client, stage: "human", mode: "twin" });
  const workspace = (whoami.json as { workspace: { id: string; name: string } }).workspace;
  // The workspace field is the login's, not a constant only the name changes (ORCHID-443).
  expect(workspace.id).toBe("ws_demo");
  expect(workspace.name).toBe("Acme (twin)");
  expect(workspaceMismatch(client, workspace.name)).toBeNull();

  process.env.GW_TWIN_WORKSPACE_NAME = "Orchid Automation";
  const other = (clayx(["whoami"], { factory: t.f, client, stage: "human", mode: "twin" }).json as { workspace: { name: string } }).workspace.name;
  expect(other).toBe("Orchid Automation");
  expect(workspaceMismatch(client, other)).toContain("shares no name");
  const asked: string[] = [];
  const login = clientLogin(t.f, "acme", { log: () => {}, ask: async (q: string) => (asked.push(q), null) });
  await login.catch(() => {});
  expect(loadClient(t.f, "acme").clayWorkspaceName).not.toBe("Orchid Automation");
});

test("the Verify prompt names the flags Clay requires (16 #12)", () => {
  const verify = readFileSync(join(PACKAGE_ROOT, "prompts", "stages", "verify.md"), "utf8");
  expect(verify).toMatch(/nodes test <wf> <node> --source-run <runId>`.*--inputs/);
  expect(verify).toContain("exactly one of `--rows` or `--all`");
});
