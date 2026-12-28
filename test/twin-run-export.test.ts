import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { statePath } from "../src/clay/twin-world/index.ts";
import { parseCsv } from "../src/core/suppression.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** `workflows runs export` on simulated Clay, as Clay CLI 1.39.0's own help describes it (ORCHID-744). */
setDefaultTimeout(60_000);

let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

type Json = Record<string, any>;
function call(...args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  return { code: r.exitCode, json: (r.stdout ? JSON.parse(r.stdout) : undefined) as Json, error: (r.stderr ? JSON.parse(r.stderr).error : undefined) as Json | undefined };
}
function clay(...args: string[]): Json {
  const r = call(...args);
  if (r.code !== 0) throw new Error(`clay ${args.join(" ")} → ${r.code}: ${r.error?.message}`);
  return r.json;
}
const EXPORT = ["workflows", "runs", "export"];

/** A workflow of one step, run on two rows: the first completes, the second fails. */
function twoRuns() {
  const wf = clay("workflows", "create", "--name", "Draft").id as string;
  const start = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: { type: "object", properties: { n: { type: "number" } } } })).workflowNodeId as string;
  const code = 'def handler(context):\n    n = context.get_input("n")\n    return {"text": "a, \\"b\\"", "deep": {"n": 10 / n}}\n';
  const node = clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Say it", code, inputSchema: { type: "object", properties: { n: { type: "number", sourceNodeId: start, sourcePath: "$.n" } } }, outputSchema: { type: "object", properties: { text: { type: "string" }, deep: { type: "object" } }, required: ["text", "deep"] }, incomingEdges: [{ sourceNode: start }] })).nodeId as string;
  const rows = clay("workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"n":5}},{"inputs":{"n":0}}]').data as { id: string }[];
  const [good, bad] = clay("workflows", "test-data", "run", wf, "--rows", rows.map((r) => r.id).join(",")).data.map((r: Json) => r.run.id) as [string, string];
  return { wf, node, good, bad };
}
const table = (name: string) => parseCsv(readFileSync(join(t.f.root, name), "utf8"));

test("a finished export has a row per run and each named step's whole output as JSON under its id, or one field of it", () => {
  const { wf, node, good, bad } = twoRuns();
  const done = clay(...EXPORT, "start", wf, "--node", node, "--node", `${node}:deep.n`, "--node", `${node}:text`, "--wait", "240", "--output", "runs.csv");
  expect(done).toMatchObject({ exportId: expect.stringMatching(/^ej_/), status: "finished", recordsExported: 2, totalRecords: 2, percentage: 100, downloadUrl: expect.stringContaining(".invalid/"), file: "runs.csv" });
  const [header, ...rows] = table("runs.csv");
  // What Clay calls its own columns isn't recorded, and nothing may read them by these names.
  expect(header).toEqual(["unrecorded:status", "unrecorded:credits", "unrecorded:inputs", node, `${node}:deep.n`, `${node}:text`]);
  expect(rows.map((r) => [r[0], r[3] && JSON.parse(r[3]), r[4], r[5]])).toEqual([["failed", "", "", ""], ["completed", { text: 'a, "b"', deep: { n: 2 } }, "2", 'a, "b"']]);
  // With no --node, every step of the graph, by name.
  clay(...EXPORT, "start", wf, "--run-id", good, "--wait", "--output", "named.csv");
  expect(table("named.csv").map((r) => r.length)).toEqual([4, 4]);
  expect(table("named.csv")[0]![3]).toBe("Say it");
  for (const [args, rows] of [[["--status", "failed"], 1], [["--status", "failed", "--status", "completed"], 2], [["--run-id", good, "--run-id", bad], 2], [["--query", 'select from runs where status = "failed"'], 1], [["--created-after", "2099-01-01"], 0], [["--created-before", "2099-01-01"], 2], [["--batch-id", `test_data:${good}`], 2]] as const) {
    expect(clay(...EXPORT, "start", wf, ...args, "--wait").recordsExported, args.join(" ")).toBe(rows);
  }
});

test("an export goes on after start answers, can be cancelled until it is done, and is there for 24 hours", () => {
  const { wf } = twoRuns();
  const begun = clay(...EXPORT, "start", wf);
  expect(begun).toMatchObject({ status: "active", recordsExported: 0 });
  expect(Object.keys(begun)).not.toContain("downloadUrl");
  expect(clay(...EXPORT, "get", begun.exportId, "--output", "later.csv")).toMatchObject({ status: "finished", file: "later.csv" });
  expect(clay(...EXPORT, "cancel", begun.exportId)).toMatchObject({ status: "finished", recordsExported: 2 });
  const stopped = clay(...EXPORT, "start", wf).exportId as string;
  expect(clay(...EXPORT, "cancel", stopped).status).toBe("cancelled");
  expect(clay(...EXPORT, "get", stopped, "--output", "none.csv").status).toBe("cancelled");
  expect(existsSync(join(t.f.root, "none.csv"))).toBe(false);

  const path = statePath(t.f.root, "ws_demo");
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.runExports[begun.exportId].createdAt = new Date(Date.now() - 25 * 3600_000).toISOString();
  writeFileSync(path, JSON.stringify(state));
  expect(Object.keys(clay(...EXPORT, "get", begun.exportId))).not.toContain("downloadUrl");
  expect(call(...EXPORT, "get", begun.exportId, "--output", "old.csv")).toMatchObject({ code: 6, error: { code: "not_found", details: { exportId: begun.exportId } } });
});

test("an export refuses what Clay's help says it refuses, and doesn't guess at what the help leaves open", () => {
  const { wf, node, good } = twoRuns();
  const refused: [string[], number, string][] = [
    [["start", wf, "--run-id", good, "--status", "completed"], 2, "validation_error"],
    [["start", wf, "--query", "select from runs", "--batch-id", "b"], 2, "validation_error"],
    [["start", wf, "--query", "count from runs"], 2, "validation_error"],
    [["start", wf, "--output", "x.csv"], 2, "validation_error"],
    [["start", wf, "--status", "done"], 2, "validation_error"],
    [["start", wf, "--created-after", "soon"], 2, "validation_error"],
    [["start", wf, "--wait", "3601"], 2, "validation_error"],
    [["start", wf, "--wait", "--output", "no-such-folder/x.csv"], 2, "validation_error"],
    [["start", "wf_none"], 6, "not_found"],
    [["get", "ej_none"], 6, "not_found"],
    [["cancel", "ej_none"], 6, "not_found"],
    [["start", wf, "--node", "nd_none"], 80, "twin_unsupported"],
    [["start", wf, "--node", node, "--run-id", "wfr_none"], 80, "twin_unsupported"],
  ];
  for (const [args, code, name] of refused) expect(call(...EXPORT, ...args), args.join(" ")).toMatchObject({ code, error: { code: name } });
});
