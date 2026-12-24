import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { clayx } from "../src/clay/clayx.ts";
import { clearFaults, injectFault, setRunTicks } from "../src/clay/twin-faults.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, type PlayRef } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
let play: PlayRef | undefined;
afterEach(() => {
  t?.cleanup();
  play = undefined;
});

function c(args: string[], stage: "build" | "verify" = "build") {
  const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage, mode: "twin", play: (play ??= createPlay(t.f, "acme", "lookalikes")) });
  return { code: r.exitCode, json: r.json as Record<string, any>, err: r.stderr ? (JSON.parse(r.stderr).error as { code: string; message: string; details?: Record<string, any> }) : undefined };
}
const names = () => (c(["workflows", "list"]).json.data as Array<{ name: string }>).map((w) => w.name);

/** A workflow with one manual trigger wired to a code node, and three test rows. */
function workflowWithRows() {
  const wf = c(["workflows", "create", "--name", "Probe"]).json.id as string;
  const trig = c(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}']).json;
  const node = c(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Score", incomingEdges: [{ sourceNode: trig.workflowNodeId }] })]).json.nodeId as string;
  const rows = c(["workflows", "test-data", "add", wf, "--rows", JSON.stringify(["a.io", "b.io", "c.io"].map((domain) => ({ inputs: { domain } })))]).json.data as Array<{ id: string }>;
  return { wf, node, rows: rows.map((r) => r.id) };
}

describe("injected failures", () => {
  test("an error rule fails the matching call with its exit code and writes nothing", () => {
    t = tempFactory();
    injectFault(t.f.root, { command: "workflows create", kind: "error", exitCode: 5, code: "network_error", message: "connection reset" });
    const failed = c(["workflows", "create", "--name", "Lost"]);
    expect([failed.code, failed.err?.code, failed.err?.message]).toEqual([5, "network_error", "connection reset"]);
    expect(names()).toEqual([]);
    expect(c(["workflows", "create", "--name", "Second try"]).code).toBe(0);
    expect(names()).toEqual(["Second try"]);
  });

  test("skip lets the first calls through and times bounds how many fail", () => {
    t = tempFactory();
    injectFault(t.f.root, { command: "workflows create", kind: "error", skip: 1, times: 2 });
    expect([1, 2, 3, 4].map((n) => c(["workflows", "create", "--name", "wf " + n]).code)).toEqual([0, 1, 1, 0]);
    expect(names()).toEqual(["wf 1", "wf 4"]);
  });

  test("match narrows a rule to calls whose arguments contain the text", () => {
    t = tempFactory();
    injectFault(t.f.root, { command: "workflows create", match: "Flaky", kind: "error" });
    expect(c(["workflows", "create", "--name", "Steady"]).code).toBe(0);
    expect(c(["workflows", "create", "--name", "Flaky one"]).code).toBe(1);
    expect(c(["workflows", "create", "--name", "Flaky two"]).code).toBe(0);
  });

  test("commit-then-fail: the create happens, the caller gets the error", () => {
    t = tempFactory();
    injectFault(t.f.root, { command: "workflows create", kind: "error", commit: true });
    const failed = c(["workflows", "create", "--name", "Committed"]);
    expect(failed.code).toBe(1);
    expect(failed.json).toBeUndefined();
    expect(names()).toEqual(["Committed"]);
  });

  test("a timeout is exit 81 and, like Clay's own, may have committed", () => {
    t = tempFactory();
    injectFault(t.f.root, { command: "workflows create", kind: "timeout" });
    const timedOut = c(["workflows", "create", "--name", "Maybe"]);
    expect([timedOut.code, timedOut.err?.code]).toEqual([81, "timeout"]);
    expect(names()).toEqual(["Maybe"]);
    injectFault(t.f.root, { command: "workflows create", kind: "timeout", commit: false });
    expect(c(["workflows", "create", "--name", "Never"]).code).toBe(81);
    expect(names()).toEqual(["Maybe"]);
  });

  test("clearFaults restores normal behaviour", () => {
    t = tempFactory();
    injectFault(t.f.root, { command: "workflows create", kind: "error", times: 99 });
    expect(c(["workflows", "create", "--name", "Again"]).code).toBe(1);
    clearFaults(t.f.root);
    expect(c(["workflows", "create", "--name", "Again"]).code).toBe(0);
  });

  test("approval_required holds a test run; approving it starts the runs", () => {
    t = tempFactory();
    const { wf, rows } = workflowWithRows();
    injectFault(t.f.root, { command: "workflows test-data run", kind: "approval_required" });
    const held = c(["workflows", "test-data", "run", wf, "--rows", rows[0]!], "verify");
    expect([held.code, held.err?.code]).toEqual([1, "approval_required"]);
    const id = held.err?.details?.actionApprovalRequestId as string;
    expect(c(["workflows", "runs", "list", wf]).json.data).toEqual([]);
    const twin = new ClayTwin(t.f.root);
    const request = JSON.parse(twin.exec(["approvals", "get", id], t.f.root)!.stdout);
    expect(request).toMatchObject({ id, action: "workflows.test-data.run", decision: null, input: { workflowId: wf } });
    const approved = twin.exec(["approvals", "approve", id], t.f.root)!;
    expect(approved.exitCode).toBe(0);
    expect(JSON.parse(twin.exec(["approvals", "get", id], t.f.root)!.stdout).decision).toBe("approved");
    expect((c(["workflows", "runs", "list", wf]).json.data as unknown[]).length).toBe(1);
    expect(JSON.parse(twin.exec(["approvals", "approve", id], t.f.root)!.stderr).error.code).toBe("validation_error");
  });

  test("failed_rows: the call exits 0 but starts no run for the failed rows", () => {
    t = tempFactory();
    const { wf, rows } = workflowWithRows();
    c(["workflows", "test-data", "run", wf, "--rows", rows[0]!], "verify"); // one row first: it sizes the next call
    injectFault(t.f.root, { command: "workflows test-data run", kind: "failed_rows", rows: [rows[1]!] });
    const r = c(["workflows", "test-data", "run", wf, "--rows", rows.join(",")], "verify");
    expect(r.code).toBe(0);
    expect(r.json.failedRows).toEqual([{ id: rows[1] }]);
    expect(r.json.data.map((d: { row: { id: string } }) => d.row.id)).toEqual([rows[0], rows[2]]);
    expect((c(["workflows", "runs", "list", wf]).json.data as unknown[]).length).toBe(3);
    injectFault(t.f.root, { command: "workflows test-data run", kind: "failed_rows", rows: 2 });
    const counted = c(["workflows", "test-data", "run", wf, "--rows", rows.join(",")], "verify");
    expect([counted.json.failedRows.length, counted.json.data.length]).toEqual([2, 1]);
  });

  test("faults are read from the factory, so another process sees them and their counters", () => {
    t = tempFactory();
    injectFault(t.f.root, { command: "workflows create", kind: "error", times: 1 });
    const create = Bun.spawnSync([process.execPath, "-e", `
      import { ClayTwin } from "${import.meta.dir}/../src/clay/twin.ts";
      const r = new ClayTwin(process.argv[1]).exec(["workflows", "create", "--name", "x"], process.cwd());
      console.log(r.exitCode);`, t.f.root]);
    expect(create.stdout.toString().trim()).toBe("1");
    expect(c(["workflows", "create", "--name", "Again"]).code).toBe(0);
  });
});

/** One call straight on the twin, so clayx's own metering reads (which also move the clock) stay out of the way. */
function twin(args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, process.cwd())!;
  return JSON.parse(r.stdout || "{}") as Record<string, any>;
}
const startRuns = (wf: string, rows: string[]) => twin(["workflows", "test-data", "run", wf, "--rows", rows.join(",")]).data.map((d: { run: { id: string } }) => d.run.id) as string[];

describe("the run clock", () => {
  test("a run is pending, then running, then shows its outcome and credits on a later read", () => {
    t = tempFactory();
    const { wf, rows } = workflowWithRows();
    setRunTicks(t.f.root, 2);
    const [runId] = startRuns(wf, [rows[0]!]);
    const read = () => twin(["workflows", "runs", "get", runId!]);
    const first = read();
    expect([first.status, first.dataCreditsUsed, first.progress.completed]).toEqual(["pending", 0, 0]);
    expect(read().status).toBe("running");
    const done = read();
    expect([done.status, done.progress.percentage]).toEqual(["completed", 100]);
  });

  test("runs list shows unfinished runs too, and each read moves the clock", () => {
    t = tempFactory();
    const { wf, rows } = workflowWithRows();
    setRunTicks(t.f.root, 1);
    startRuns(wf, rows);
    const statuses = () => (twin(["workflows", "runs", "list", wf]).data as Array<{ status: string }>).map((r) => r.status);
    expect(statuses()).toEqual(["pending", "pending", "pending"]);
    expect(statuses()).toEqual(["completed", "completed", "completed"]);
  });

  test("--wait runs the clock to the end of that run", () => {
    t = tempFactory();
    const { wf, rows } = workflowWithRows();
    setRunTicks(t.f.root, 5);
    const [id] = startRuns(wf, [rows[0]!]);
    expect(twin(["workflows", "runs", "get", id!, "--wait"]).status).toBe("completed");
  });

  test("a run that fails shows its error only once it settles", () => {
    t = tempFactory();
    const wf = c(["workflows", "create", "--name", "Broken"]).json.id as string;
    const trig = c(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}']).json;
    c(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "conditional", name: "Fit?", conditionalMode: "rules", defaultTargetNodeId: "x", incomingEdges: [{ sourceNode: trig.workflowNodeId }] })]);
    const row = (c(["workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"domain":"a.io"}}]']).json.data as Array<{ id: string }>)[0]!.id;
    setRunTicks(t.f.root, 1);
    const [runId] = startRuns(wf, [row]);
    const early = twin(["workflows", "runs", "get", runId!]);
    expect([early.status, early.error]).toEqual(["pending", undefined]);
    const late = twin(["workflows", "runs", "get", runId!]);
    expect([late.status, late.error]).toEqual(["failed", "no default route connected"]);
  });

  test("through clayx, a Verify run is still unfinished when the call returns (its own metering read is the first tick)", () => {
    t = tempFactory();
    const { wf, rows } = workflowWithRows();
    setRunTicks(t.f.root, 3);
    const started = c(["workflows", "test-data", "run", wf, "--rows", rows[0]!], "verify");
    expect(started.code).toBe(0);
    const run = c(["workflows", "runs", "get", started.json.data[0].run.id as string], "verify").json;
    expect(run.status).toBe("running");
    expect(run.dataCreditsUsed).toBe(0);
  });

  test("a Build node test is unfinished on the clock too, so clayx has not metered it yet", () => {
    t = tempFactory();
    const { wf, node } = workflowWithRows();
    setRunTicks(t.f.root, 3);
    const runId = c(["workflows", "nodes", "test", wf, node, "--inputs", "{}"]).json.runId as string;
    expect(c(["workflows", "runs", "get", runId], "verify").json).toMatchObject({ status: "running", dataCreditsUsed: 0 });
    expect(loadPlay(t.f, play!).spend.actualCredits).toBe(0);
  });

  test("GW_TWIN_RUN_TICKS sets the default, the config file overrides it, and zero is synchronous", () => {
    t = tempFactory();
    const { wf, rows } = workflowWithRows();
    process.env.GW_TWIN_RUN_TICKS = "1";
    try {
      const [id] = startRuns(wf, [rows[0]!]);
      expect(twin(["workflows", "runs", "get", id!]).status).toBe("pending");
      setRunTicks(t.f.root, 0);
      const [sync] = startRuns(wf, [rows[1]!]);
      expect(twin(["workflows", "runs", "get", sync!]).status).toBe("completed");
    } finally {
      delete process.env.GW_TWIN_RUN_TICKS;
    }
  });
});
