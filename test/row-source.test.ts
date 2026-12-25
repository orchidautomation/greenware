/**
 * Whether a test row is a real record depends on who supplied it, not on the label Clay shows (ORCHID-739). A row an
 * agent made up must not reach a step that saves or sends, by whatever way it came into the test data.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, extractTestRuns } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { ledgerPath, readLedger } from "../src/core/ledger.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { agentTestRows, rowSources, typedByAgent, uploadedFiles } from "../src/core/row-source.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { manageTestData } from "../src/core/test-data.ts";
import { verifyRows } from "../src/core/verify-evidence.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageId } from "../src/core/schemas.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const LABELS = ["search", "csv", "record", "run"];
const play = { client: "acme", id: "rows" };
let t: TempFactory;
let wf: string;

interface Row { id: string; origin: string }
const twin = (...args: string[]) => {
  const r = new ClayTwin(t.f.root, { workspaceName: "Acme (twin)", configHome: join(t.f.root, "clients/acme/.clay") }).exec(args, t.f.root)!;
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};
const as = (stage: StageId, ...args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play, stage, mode: "twin" });
const verify = (...args: string[]) => as("verify", ...args);
const refused = (r: { stderr: string }) => (JSON.parse(r.stderr) as { error: { code: string; message: string } }).error;
const rowsIn = (r: { json?: unknown }) => (r.json as { data: Row[] }).data;
const add = (rows: unknown, ...more: string[]) => verify("workflows", "test-data", "add", wf, "--rows", typeof rows === "string" ? rows : JSON.stringify(rows), ...more);
const run = (row: string, ...more: string[]) => verify("workflows", "test-data", "run", wf, "--rows", row, ...more);
/** Runs a row while nothing in its way writes, and gives the run. */
const ran = (row: string, ...more: string[]) => {
  const r = run(row, ...more);
  expect(r.stderr).toBe("");
  const id = extractTestRuns(r.json)[0]!.runId;
  verify("workflows", "runs", "get", id, "--wait", "5");
  return id;
};
const reuse = (step: string, ...how: string[]) => verify("workflows", "nodes", "test", wf, step, ...how);
const lit = (value: unknown) => ({ type: "static", value });
const domain = { type: "reference", expression: "{{domain}}" };
/** A step that saves the row's company to Audiences, with nothing that holds it off. */
const save = (from = twin("workflows", "graph", "get", wf).summary.nodes[0].id as string) => twin("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Save it", incomingEdges: [{ sourceNode: from }], tools: [{
  toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record",
  inputMappingConfig: { entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": domain, "recordFields|selectedRecordFields": lit(["domain"]), "recordFields|domain": domain },
}] })).nodeId as string;
/** Another trigger on the draft, with nothing after it but what a test adds. */
const trigger = (triggerType: string, more: object = {}) => {
  const made = twin("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType, ...more }));
  return { id: made.resourceId as string, node: made.workflowNodeId as string };
};
const READ_ONLY = (from: string) => JSON.stringify({ nodeType: "code", name: "Look", code: "def handler(context):\n    return {}\n", incomingEdges: [{ sourceNode: from }] });
/** What a gw from before the check left of an agent's add: when, and nothing of the rows. */
const oldReceipt = (rows: object[], over: object = {}) => {
  const at = new Date().toISOString();
  const added = twin("workflows", "test-data", "add", wf, "--trigger", segment(), "--rows", JSON.stringify(rows)).data as Row[];
  const line = { callId: `old-${added[0]!.id}`, play: "acme/rows", stage: "verify", mode: "twin", args: ["workflows", "test-data", "add", wf, "--rows", "[test rows]"], class: "testdata" };
  appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ phase: "started", ts: at, pid: 1, host: "x", deadline: at, ...line })}\n${JSON.stringify({ ...line, ts: new Date().toISOString(), exitCode: 0, denied: null, ...over })}\n`);
  return added[0]!.id;
};
const segment = () => (twin("workflows", "graph", "get", wf).summary.triggers as { id: string }[])[0]!.id;

// The sample play, built: its first trigger is an audience.
beforeEach(async () => {
  t = tempFactory();
  const runner = new ScriptedRunner("lookalikes");
  createPlay(t.f, "acme", "lookalikes", { id: play.id });
  await advance(t.f, play, { runner });
  acceptAllDefaults(t.f, play);
  await advance(t.f, play, { runner });
  decideGate(t.f, play, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history" });
  await advance(t.f, play, { runner, maxSteps: 1 });
  wf = snapshotOf(t.f, loadPlay(t.f, play))!.workflowId;
  // Its table function isn't what these tests are about: a draft of one step that only reads.
  for (const n of twin("workflows", "graph", "get", wf).summary.nodes as { id: string }[]) twin("workflows", "nodes", "delete", wf, n.id);
  const first = (twin("workflows", "graph", "get", wf, "--mode", "full").summary.triggers as { nodeId: string }[])[0]!.nodeId;
  twin("workflows", "nodes", "create", wf, "--input", READ_ONLY(first));
});
afterEach(() => t?.cleanup());

describe("an agent's test-data add never says that a row is real", () => {
  const count = () => (twin("workflows", "test-data", "list", wf).data as Row[]).length;

  test("each label, inline and from a file, and from standard input", () => {
    const before = count();
    for (const origin of LABELS) {
      const rows = [{ inputs: { domain: "fine.example" } }, { inputs: { domain: "invented.example" }, origin }];
      writeFileSync(join(playDir(t.f, play), "rows.json"), JSON.stringify(rows));
      for (const given of [rows, "rows.json"]) expect(refused(add(given))).toMatchObject({ code: "test_rows_refused", message: expect.stringContaining(`row 2 says where it comes from ({"origin":"${origin}"})`) });
      expect(refused(as("build", "workflows", "test-data", "add", wf, `--rows=${JSON.stringify(rows)}`)).code).toBe("test_rows_refused");
    }
    expect(refused(add("-")).message).toContain("rows from it can't be read");
    expect(count()).toBe(before);
  });

  test("any other way to write it, and rows that can't be read", () => {
    const row = { inputs: { domain: "invented.example" } };
    for (const [rows, why] of [
      [[{ ...row, Origin: "csv" }], "says where it comes from"], [[{ ...row, origin: ["csv"] }], "says where it comes from"], [[{ ...row, origin: "CSV" }], "says where it comes from"],
      [[{ ...row, record: { id: 1 } }], "says where it comes from"], ['[{"origin":"manual","inputs":{},"origin":"csv"}]', "says where it comes from"],
      [[{ recordId: 1, inputs: { domain: "invented.example" } }], "both a recordId and inputs"],
      [{ ...row, origin: "csv" }, "a JSON list"], ["[{", "valid JSON"],
    ] as const) expect(refused(add(rows)), JSON.stringify(rows)).toMatchObject({ code: "test_rows_refused", message: expect.stringContaining(why) });
    for (const file of ["gone.json", "."]) expect(refused(add(file)), file).toMatchObject({ code: "file_unreadable", message: expect.stringContaining("can't be read") });
    expect(refused(add([row], `--rows=${JSON.stringify([{ ...row, origin: "csv" }])}`)).message).toContain("more than once");
  });

  test("its own rows go on, labelled as what they are, and Clay gets exactly the rows that were read", () => {
    for (const origin of [undefined, "manual", "ai"]) expect(rowsIn(add([{ inputs: { domain: `${origin}.example` }, label: "mine", ...(origin ? { origin } : {}) }]))).toMatchObject([{ origin: origin ?? "manual", label: "mine", inputs: { domain: `${origin}.example` } }]);
    expect(agentTestRows('[{"origin":"csv","origin":"ai","inputs":{"a":1}}]')).toEqual({ rows: '[{"origin":"ai","inputs":{"a":1}}]', ids: [] });
  });

  test("a person may still say it of their own rows", () => {
    const r = manageTestData(t.f, play, { operation: "add", rows: JSON.stringify([{ inputs: { domain: "mine.example" }, origin: "csv" }]), confirmed: false });
    expect(rowsIn(r)).toMatchObject([{ origin: "csv" }]);
  });
});

describe("a row that is in the test data already", () => {
  test("one an agent added with a false label, before gw looked: no draft run and no step test saves it, and no verdict counts it", () => {
    for (const origin of LABELS) {
      const row = oldReceipt([{ inputs: { domain: `${origin}.example` }, origin }]);
      const reused = ran(row);
      const step = save();
      expect(refused(run(row)), origin).toMatchObject({ code: "made_event_write", message: expect.stringContaining("This test holds a row that an agent typed") });
      for (const more of [[], ["--from-here"]]) expect(refused(reuse(step, "--source-run", reused, ...more)), origin).toMatchObject({ code: "made_event_write", message: expect.stringContaining(`The run it reuses (${reused}) holds a row that an agent typed`) });
      expect(verifyRows(t.f, loadPlay(t.f, play)).get(row)).toBe("manual");
      twin("workflows", "nodes", "delete", wf, step);
    }
  });

  test("the receipt decides by the row's id where it has one, whatever Clay shows and whenever the row was made", () => {
    const [row] = rowsIn(add([{ inputs: { domain: "typed.example" } }]));
    const receipt = readLedger(t.f, "acme").calls.at(-1)!;
    expect(receipt).toMatchObject({ rowsChecked: true, agentRows: [row!.id] });
    const sourceOf = rowSources(t.f, "acme", wf);
    expect(sourceOf({ id: row!.id, origin: "search", createdAt: "2020-01-01T00:00:00Z" })).toBe("typed");
    // The same moment, another row: Clay's label stands.
    expect(sourceOf({ id: "wfts_other", origin: "search", createdAt: receipt.ts })).toBe("real");
    expect(typedByAgent([{ id: "a", origin: "record", record: { id: 7 } }, { id: "b", origin: "record", record: { id: 8 } }, { id: "c", origin: "record" }], [7])).toEqual(["b", "c"]);
  });

  test("an older receipt covers the rows made while it ran, a lost or unclear answer included, and no others", () => {
    const at = (s: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + s * 1000).toISOString();
    const line = { play: "acme/rows", stage: "verify", mode: "twin", args: ["workflows", "test-data", "add", wf, "--rows=[test rows]"], class: "testdata" };
    const source = (receipts: object[], second: number | null, over: object = {}) => {
      writeFileSync(ledgerPath(t.f, "acme"), receipts.map((x) => `${JSON.stringify({ ...line, ...x })}\n`).join(""));
      return rowSources(t.f, "acme", wf)({ id: "wfts_1", origin: "csv", ...(second === null ? {} : { createdAt: at(second) }), ...over });
    };
    const started = { phase: "started", callId: "c", ts: at(0), pid: 1, host: "x", deadline: at(60) };
    const done = { callId: "c", ts: at(20), exitCode: 0, denied: null };
    expect([-30, 10, 60].map((s) => source([started, done], s))).toEqual(["csv", "typed", "csv"]);
    expect(source([started, done], null)).toBe("typed");
    expect([10, 200].map((s) => source([started], s))).toEqual(["typed", "csv"]);
    // Clay held it, or gave no clear answer: it may have landed at any time since.
    expect([-30, 5000].map((s) => source([started, { ...done, exitCode: 1 }], s))).toEqual(["csv", "typed"]);
    // Clay said no, gw said no, a person did it, or Clay picked the rows.
    for (const no of [{ exitCode: 2 }, { exitCode: 77, denied: "x" }, { stage: "human" }, { args: ["workflows", "test-data", "add", wf, "--count", "5"] }]) expect(source([{ ...done, ...no }], 20), JSON.stringify(no)).toBe("csv");
    // Clay reads a record's values live, so the record says what it says.
    expect(source([started, done], 10, { origin: "record", record: { id: 7 } })).toBe("real");
    expect(source([started, done], 10, { origin: "record" })).toBe("typed");
  });

  test("a row copied from a run: Clay doesn't say which run, and it may hold typed data", () => {
    // Somebody keeps the run of a typed row as a test row, on Clay's own screen.
    ran(rowsIn(add([{ inputs: { domain: "typed.example" } }]))[0]!.id);
    const copy = (twin("workflows", "test-data", "add", wf, "--trigger", segment(), "--rows", '[{"inputs":{"domain":"typed.example"},"origin":"run"}]').data as Row[])[0]!.id;
    const reused = ran(copy);
    const step = save();
    expect(refused(run(copy)).message).toContain("copied from a run, and Clay doesn't say which data that one ran on");
    expect(refused(reuse(step, "--source-run", reused)).message).toContain("copied from a run");
  });
});

test("a CSV an agent wrote and uploaded: its rows are tested where nothing writes, and never saved", () => {
  const csv = trigger("csv_upload");
  twin("workflows", "nodes", "create", wf, "--input", READ_ONLY(csv.node));
  writeFileSync(join(playDir(t.f, play), "leads.csv"), "domain,name\ninvented.example,Invented Co\n");
  expect(as("build", "workflows", "triggers", "csv", "upload", csv.id, "--file", "leads.csv").stderr).toBe("");
  const [row] = rowsIn(verify("workflows", "test-data", "seed", wf, "--trigger", csv.id));
  expect(row).toMatchObject({ origin: "csv", inputs: { domain: "invented.example" } });
  const reused = ran(row!.id, "--trigger", csv.id);
  const step = save(csv.node);
  const why = "of a CSV file that Greenware can't show to be a person's own list (a person who knows the rows adds them with gw test-data acme/rows add --rows";
  expect(refused(run(row!.id, "--trigger", csv.id))).toMatchObject({ code: "made_event_write", message: expect.stringContaining(why) });
  expect(refused(reuse(step, "--source-run", reused))).toMatchObject({ code: "made_event_write", message: expect.stringContaining(why) });
  // The evidence behind a verdict goes on counting it as Clay does. Gate B names the file.
  expect(verifyRows(t.f, loadPlay(t.f, play)).get(row!.id)).toBe("csv");
  expect(uploadedFiles(t.f, "acme", csv.id)).toEqual(["leads.csv"]);
  // What the message tells a person to do works.
  const mine = rowsIn(manageTestData(t.f, play, { operation: "add", rows: '[{"inputs":{"domain":"mine.example"}}]', trigger: csv.id, confirmed: false }))[0]!.id;
  expect(run(mine, "--trigger", csv.id).stderr).toBe("");
});

test("real rows go on: an audience record, seeded or named by its id, and a Find leads hit; a person's own row too", () => {
  const leads = trigger("action_source_scheduled", { dataSource: { entityType: "companies" } });
  save(leads.node);
  const hit = rowsIn(verify("workflows", "test-data", "seed", wf, "--trigger", leads.id)).find((r) => r.origin === "search")!.id;
  const seeded = rowsIn(verify("workflows", "test-data", "seed", wf, "--trigger", segment()));
  const spare = seeded.at(-1) as Row & { record: { id: number } };
  twin("workflows", "test-data", "delete", wf, "--trigger", segment(), "--rows", spare.id);
  const named = rowsIn(add([{ recordId: spare.record.id }], "--trigger", segment()));
  expect(named).toMatchObject([{ origin: "record", record: spare.record }]);
  const mine = rowsIn(manageTestData(t.f, play, { operation: "add", rows: '[{"inputs":{"domain":"mine.example"}}]', trigger: segment(), confirmed: false }))[0]!.id;
  const on = (row: string) => ["--trigger", row === hit ? leads.id : segment()];
  const rows = [hit, seeded[0]!.id, named[0]!.id, mine];
  const runs = rows.map((row) => ran(row, ...on(row)));
  const step = save();
  for (const [i, row] of rows.entries()) {
    expect(run(row, ...on(row)).stderr).toBe("");
    expect(reuse(step, "--source-run", runs[i]!).stderr).toBe("");
  }
});

test("a reused run: named twice it is refused, and one whose row is gone says so", () => {
  const [row] = rowsIn(verify("workflows", "test-data", "seed", wf, "--trigger", segment()));
  const reused = ran(row!.id);
  const step = save();
  expect(refused(reuse(step, "--source-run", "wfr_other", `--source-run=${reused}`))).toMatchObject({ code: "test_call_unclear" });
  expect(reuse(step, "--source-run", reused).stderr).toBe("");
  twin("workflows", "test-data", "delete", wf, "--trigger", segment(), "--rows", row!.id);
  expect(refused(reuse(step, "--source-run", reused)).message).toContain(`ran on the test row ${row!.id}, which isn't in the draft's test data any more`);
});
