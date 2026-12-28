import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { isRealOrigin } from "../src/core/coverage.ts";
import { loadClient } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, loadPlay, playDir, refString } from "../src/core/play.ts";
import { hideAddressesIn } from "../src/core/private-errors.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { holdsTestDataset, TEST_DATASET_TRIGGERS } from "../src/core/trigger-plan.ts";
import { everyPage, readTriggerType, verifyRows, verifyRunEvidence } from "../src/core/verify-evidence.ts";
import { confirmedChecks, confirmedInShort, confirmedLines } from "../src/core/confirmed.ts";
import { expectedStopLines, quoteOf } from "../src/core/expected-stops.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** ORCHID-410: Verify reads test rows only from the triggers Clay gives a test dataset, and skips the rest. */

let temps: TempFactory[] = [];
afterEach(() => {
  for (const t of temps) t.cleanup();
  temps = [];
});

/**
 * A play whose engine-signed snapshot names a twin draft carrying exactly these triggers, as Build records it.
 * Seeding only the dataset-capable ones is what live Clay would allow: `test-data seed`/`list` refuses the rest.
 */
function draft(...triggerTypes: string[]) {
  const t = tempFactory();
  temps.push(t);
  const ref = createPlay(t.f, "acme", "scheduled refresh");
  const o = { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin" as const };
  const wf = (clayx(["workflows", "create", "--name", "Scheduled refresh"], { ...o, stage: "build" }).json as { id: string }).id;
  for (const triggerType of triggerTypes) {
    const created = clayx(["workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType })], { ...o, stage: "build" });
    expect(created.exitCode).toBe(0);
    if (!holdsTestDataset(triggerType)) continue;
    const seeded = clayx(["workflows", "test-data", "seed", wf, "--trigger", (created.json as { resourceId: string }).resourceId], { ...o, stage: "verify" });
    expect(seeded.exitCode).toBe(0);
  }
  const latest = (clayx(["workflows", "snapshots", "list", wf], { ...o, stage: "build" }).json as { data: Array<{ id: string }> }).data[0]!;
  writeFileSync(
    join(playDir(t.f, ref), "snapshot.json"),
    JSON.stringify(signRecord(t.f.root, { play: refString(ref), workflowId: wf, snapshotId: latest.id, takenAt: new Date().toISOString(), estimatedCredits: null })),
  );
  return { f: t.f, ref };
}

test("a scheduled trigger beside an audience trigger verifies on the audience's rows (ORCHID-410)", () => {
  const { f, ref } = draft("audience_scheduled", "scheduled");
  const rows = verifyRows(f, loadPlay(f, ref));
  expect(rows.size).toBeGreaterThan(0);
  expect([...rows.values()]).toContain("record");
});

test("a scheduled trigger alone is skipped rather than blocking Verify (ORCHID-410)", () => {
  const { f, ref } = draft("scheduled");
  expect(verifyRows(f, loadPlay(f, ref)).size).toBe(0);
});

test("every trigger type Clay refuses is skipped, and a type the graph doesn't name is still read", () => {
  const { f, ref } = draft("scheduled", "clay_table", "ad_lead_form", "reps_sequence", "audience_manual");
  expect(verifyRows(f, loadPlay(f, ref)).size).toBe(0);
  // Not silently dropped: the read still asks, and says which trigger and type it couldn't read.
  const unknown = draft("mystery_trigger");
  expect(() => verifyRows(unknown.f, loadPlay(unknown.f, unknown.ref))).toThrow(/Cannot read the test dataset of trigger trg_\w+ \(mystery_trigger\)/);
});

test("a graph that doesn't name the type falls back to triggers get (ORCHID-410)", () => {
  const { f, ref } = draft("scheduled");
  const play = loadPlay(f, ref);
  const o = { factory: f, client: loadClient(f, "acme"), play, mode: "twin" as const, stage: "verify" as const };
  const wf = snapshotOf(f, play)!.workflowId;
  const trigger = (clayx(["workflows", "graph", "get", wf], o).json as { summary: { triggers: Array<{ id: string }> } }).summary.triggers[0]!.id;
  expect(readTriggerType(f, play, trigger)).toBe("scheduled");
});

test("the dataset list is exactly the seven trigger types Clay names", () => {
  expect([...TEST_DATASET_TRIGGERS]).toEqual(["audience_segment", "audience_scheduled", "audience_signal", "csv_upload", "manual", "webhook", "action_source_scheduled"]);
  for (const type of ["scheduled", "clay_table", "ad_lead_form", "reps_sequence", "audience_manual"]) expect(holdsTestDataset(type)).toBe(false);
});

/**
 * A play at the end of Verify on a one-node draft with one trigger: A1 passed on a graph check and cites no run,
 * A2 and A3 unverified. `read` is how Verify read the draft, or null when it never did.
 */
async function graphPass(triggerType: string, read: string[] | null, nodeId?: string, a1: Record<string, unknown> = {}) {
  const { f, ref } = draft(triggerType);
  const o = { factory: f, client: loadClient(f, "acme"), play: ref, mode: "twin" as const };
  const wf = snapshotOf(f, loadPlay(f, ref))!.workflowId;
  const node = (clayx(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ name: "Route", nodeType: "code" })], { ...o, stage: "build" }).json as { nodeId: string }).nodeId;
  const snapshotId = (clayx(["workflows", "snapshots", "list", wf], { ...o, stage: "build" }).json as { data: Array<{ id: string }> }).data[0]!.id;
  const dir = playDir(f, ref);
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(signRecord(f.root, {
    play: refString(ref), workflowId: wf, snapshotId, takenAt: new Date().toISOString(), estimatedCredits: null,
    triggerSettings: { trg: { triggerType } }, draftNodes: { [node]: { name: "Route", hash: "h" } },
  })));
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ triggers: [{ name: "entry", need: triggerType === "manual" ? "manual-run" : "sweep", type: triggerType, recordOrigin: "manual" }], fields: [], audiences: [], records: [], external: [] }));
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ schema: "greenware.contract/v1", play: refString(ref), assertions: [1, 2, 3].map((i) => (
    { id: `A${i}`, statement: "Routes by owner", kind: "deterministic", evidence: "graph read-back", tool: "gw clay workflows graph get <wf> --mode full", pathNode: "Route", ...(i === 1 ? a1 : {}) }
  )) }));
  writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId, realRecordsTested: 0, runs: [], verdicts: [
    { id: "A1", status: "passed", nodeId: nodeId ?? node, evidence: "read the handler" },
    { id: "A2", status: "unverified", evidence: "x" },
    { id: "A3", status: "unverified", evidence: "x" },
  ] }));
  if (read) expect(clayx(["workflows", "graph", "get", wf, ...read], { ...o, stage: "verify" }).exitCode).toBe(0);
  return (await verifyRunEvidence(f, loadPlay(f, ref))).join("\n");
}

test("a play with no real source passes a graph-check assertion once Verify has read the draft in full (ORCHID-604)", async () => {
  expect(await graphPass("manual", ["--mode", "full"])).toBe("");
});

test("without that read, or on another node, the same pass is refused", async () => {
  expect(await graphPass("manual", null)).toContain("A1 passes without rows, but Verify ran no successful");
  expect(await graphPass("manual", [])).toContain("ran no successful");
  expect(await graphPass("manual", ["--mode", "full"], "nd_other")).toContain("nodeId must be the contract's pathNode");
});

test("the graph alone proves a deterministic graph check in a play with real rows; any other assertion needs its rows (ORCHID-733)", async () => {
  const full = ["--mode", "full"];
  expect(await graphPass("audience_scheduled", full)).toBe("");
  expect(await graphPass("audience_scheduled", null)).toContain("ran no successful");
  expect(await graphPass("audience_scheduled", full, "nd_other")).toContain("nodeId must be the contract's pathNode");
  const rows = "A1 cites 0 distinct verified real rows";
  expect(await graphPass("audience_scheduled", full, undefined, { tool: "gw clay workflows runs entries" })).toContain(rows);
  expect(await graphPass("audience_scheduled", full, undefined, { tool: "gw clay workflows nodes test" })).toContain(rows);
  expect(await graphPass("audience_scheduled", full, undefined, { kind: "judgment" })).toContain(rows);
  expect(await graphPass("audience_scheduled", full, undefined, { kind: "holdout", threshold: "x >= 1" })).toContain(rows);
}, 60_000);

/** A1's path is the plan's trigger `won-companies`: real rows run through it, then Verify cites `cite` of them. */
async function triggerPass(pathNode: string, cite: "through" | "none" | "other trigger", nodeId?: string) {
  const { f, ref } = draft("audience_scheduled", "audience_segment");
  const o = { factory: f, client: loadClient(f, "acme"), play: ref, mode: "twin" as const };
  const wf = snapshotOf(f, loadPlay(f, ref))!.workflowId;
  const triggers = (clayx(["workflows", "graph", "get", wf], { ...o, stage: "build" }).json as { summary: { triggers: Array<{ id: string; nodeId: string; triggerType: string }> } }).summary.triggers;
  const entry = { name: "Score", nodeType: "code", incomingEdges: triggers.map((x) => ({ sourceNode: x.nodeId })) };
  expect(clayx(["workflows", "nodes", "create", wf, "--input", JSON.stringify(entry)], { ...o, stage: "build" }).exitCode).toBe(0);
  const id = (type: string) => triggers.find((x) => x.triggerType === type)!.id;
  const snapshotId = (clayx(["workflows", "snapshots", "list", wf], { ...o, stage: "build" }).json as { data: Array<{ id: string }> }).data[0]!.id;
  const dir = playDir(f, ref);
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(signRecord(f.root, {
    play: refString(ref), workflowId: wf, snapshotId, takenAt: new Date().toISOString(), estimatedCredits: null,
    triggerSettings: Object.fromEntries(triggers.map((x) => [x.id, { triggerType: x.triggerType }])), draftNodes: {},
  })));
  const from = id(cite === "other trigger" ? "audience_segment" : "audience_scheduled");
  const list = (clayx(["workflows", "test-data", "list", wf, "--trigger", from], { ...o, stage: "verify" }).json as { data: Array<{ id: string; origin: string }> }).data;
  const real = list.filter((r) => isRealOrigin(r.origin)).map((r) => r.id);
  expect(real.length).toBeGreaterThanOrEqual(f.config.minRealRowsPerAssertion);
  // One row first: how many more may start depends on what it cost.
  const runs = [real.slice(0, 1), real.slice(1)].flatMap((rows) => {
    const run = clayx(["workflows", "test-data", "run", wf, "--trigger", from, "--rows", rows.join(",")], { ...o, stage: "verify" });
    expect({ exit: run.exitCode, error: run.stderr }).toMatchObject({ exit: 0 });
    const answered = run.json as { runs?: Array<{ rowId: string; workflowRunId: string }>; data?: Array<{ row: { id: string }; run: { id: string } }> };
    return answered.runs?.map((r) => ({ runId: r.workflowRunId, rowId: r.rowId })) ?? answered.data!.map((r) => ({ runId: r.run.id, rowId: r.row.id }));
  });
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ triggers: [
    { name: "won-companies", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }, { name: "new-members", need: "on-membership", type: "audience_segment", recordOrigin: "record" },
  ], fields: [], audiences: [], records: [], external: [] }));
  writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Primitives\n1. Trigger (audience_scheduled): Weekly closed-won seeds. Mondays 08:00.\n2. Trigger (audience_segment): New members.\n3. Code: `Score`.\n\n## Graph\n| Node | Type | Goes to |\n|---|---|---|\n| audience_scheduled | trigger | Score |\n| audience_segment | trigger | Score |\n| Score | code | — |\n");
  const assertion = { statement: "Every won company enters", kind: "deterministic", evidence: "runs", tool: "gw clay workflows runs entries", pathNode };
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ schema: "greenware.contract/v1", play: refString(ref), assertions: ["A1", "A2", "A3"].map((x) => ({ id: x, ...assertion })) }));
  writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId, realRecordsTested: 99, runs, verdicts: [
    { id: "A1", status: "passed", ...(nodeId ? { nodeId } : {}), rowIds: cite === "none" ? [] : real, evidence: "each run started" },
    { id: "A2", status: "unverified", evidence: "x" },
    { id: "A3", status: "unverified", evidence: "x" },
  ] }));
  return { errors: (await verifyRunEvidence(f, loadPlay(f, ref))).join("\n"), counted: JSON.parse(readFileSync(join(dir, "verification.json"), "utf8")).realRecordsTested as number, real: real.length };
}

test("rows that entered through the trigger a pathNode names reached it, and the engine's count replaces Verify's (ORCHID-733)", async () => {
  // The second is the name only the plan's trigger step gives it.
  for (const name of ["Won companies trigger", "Weekly closed-won seeds"]) {
    const passed = await triggerPass(name, "through");
    expect({ name, errors: passed.errors }).toEqual({ name, errors: "" });
    expect(passed.counted).toBe(passed.real);
  }
}, 60_000);

test("no rows, rows through another trigger, another node or a trigger the plan doesn't have still fail (ORCHID-733)", async () => {
  const none = await triggerPass("Won companies trigger", "none");
  expect(none.errors).toContain("A1 cites 0 distinct verified real rows");
  expect(none.counted).toBe(99); // a failed Verify's file is left as it was written
  expect((await triggerPass("Won companies trigger", "other trigger")).errors).toContain("A1 cites 0 distinct verified real rows");
  expect((await triggerPass("Won companies trigger", "through", "nd_other")).errors).toContain("rows must reach the contract's pathNode");
  expect((await triggerPass("New members", "through")).errors).toContain("A1 cites 0 distinct verified real rows");
  expect((await triggerPass("Lost companies trigger", "through")).errors).toContain("rows must reach the contract's pathNode");
}, 60_000);

/** Three real rows through "Enrich", "Score" and a check beside them; A1 passes on `cite`. `enrich` is the first step's code and outputs. */
async function stepPass(cite: "Enrich" | "Score", enrich: object, by: "rows" | "node test" = "rows", again?: object | ((test: (...flags: string[]) => string, sourceRun: () => string) => void), more: () => { plan?: string; statement?: string; expectedStops?: object[] } = () => ({})) {
  const { f, ref } = draft("audience_scheduled");
  const o = { factory: f, client: loadClient(f, "acme"), play: ref, mode: "twin" as const };
  const ok = (stage: "build" | "verify", ...args: string[]) => {
    const r = clayx(args, { ...o, stage });
    expect({ args, exit: r.exitCode, error: r.stderr }).toMatchObject({ exit: 0 });
    return r.json as Record<string, any>;
  };
  const wf = snapshotOf(f, loadPlay(f, ref))!.workflowId;
  const trigger = ok("build", "workflows", "graph", "get", wf).summary.triggers[0] as { id: string; nodeId: string };
  const node = (name: string, from: string, spec: object) => ok("build", "workflows", "nodes", "create", wf, "--input", JSON.stringify({ name, nodeType: "code", ...spec, incomingEdges: [{ sourceNode: from }] })).nodeId as string;
  const first = node("Enrich", trigger.nodeId, enrich);
  const ids = { Enrich: first, Score: node("Score", first, { inputSchema: { type: "object", properties: { v: { type: "string", sourceNodeId: first, sourcePath: "$.v" } } }, code: 'def handler(context):\n    return {"score": 1}\n', outputSchema: { score: { type: "number", description: "score" } } }) };
  const snapshotId = ok("build", "workflows", "snapshots", "list", wf).data[0].id as string;
  const dir = playDir(f, ref);
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(signRecord(f.root, {
    play: refString(ref), workflowId: wf, snapshotId, takenAt: new Date().toISOString(), estimatedCredits: null,
    triggerSettings: { [trigger.id]: { triggerType: by === "rows" ? "audience_scheduled" : "scheduled" } }, draftNodes: Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, { name, hash: "h" }])),
  })));
  const rows = (ok("verify", "workflows", "test-data", "list", wf, "--trigger", trigger.id).data as Array<{ id: string; origin: string }>).filter((r) => isRealOrigin(r.origin)).map((r) => r.id).slice(0, 3);
  const runs = by === "rows" ? [rows.slice(0, 1), rows.slice(1)].flatMap((some) => {
    const r = ok("verify", "workflows", "test-data", "run", wf, "--trigger", trigger.id, "--rows", some.join(","));
    return r.runs?.map((x: any) => ({ runId: x.workflowRunId, rowId: x.rowId })) ?? r.data.map((x: any) => ({ runId: x.run.id, rowId: x.row.id }));
  }) : [];
  const test = (...flags: string[]) => ok("verify", "workflows", "nodes", "test", wf, ids[cite], ...flags).runId as string;
  if (typeof again === "function") again(test, () => {
    const r = ok("verify", "workflows", "test-data", "run", wf, "--trigger", trigger.id, "--rows", rows[0]!);
    return r.runs?.[0].workflowRunId ?? r.data[0].run.id;
  });
  else if (by === "node test") for (const given of [{}, ...(again ? [again] : [])]) ok("verify", "workflows", "nodes", "test", wf, ids[cite], "--inputs", JSON.stringify(given));
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ triggers: [{ name: "entry", need: "sweep", type: by === "rows" ? "audience_scheduled" : "scheduled", recordOrigin: "record" }], fields: [], audiences: [], records: [], external: [] }));
  const { plan, statement = "Every row is worked out", expectedStops } = more();
  if (plan) writeFileSync(join(dir, "plan.md"), plan);
  const assertion = { statement, kind: "deterministic", evidence: "runs", tool: by === "rows" ? "gw clay workflows runs entries" : "gw clay workflows nodes test <wf> <node> --inputs row.json", pathNode: cite };
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ schema: "greenware.contract/v1", play: refString(ref), assertions: ["A1", "A2", "A3"].map((id) => ({ id, ...assertion })) }));
  writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId, realRecordsTested: runs.length, runs, ...(expectedStops ? { expectedStops: expectedStops.map((x) => ({ nodeId: ids[cite], ...x })) } : {}), verdicts: [
    { id: "A1", status: "passed", nodeId: ids[cite], rowIds: by === "rows" ? rows : [], evidence: "it completed" },
    { id: "A2", status: "unverified", evidence: "x" },
    { id: "A3", status: "unverified", evidence: "x" },
  ] }));
  // As in the engine: Verify read the runs it declares, and what it wrote loses its addresses before it is judged.
  for (const x of (expectedStops ?? []) as { runId: string }[]) clayx(["workflows", "runs", "get", x.runId, "--nodes"], { ...o, stage: "verify" });
  hideAddressesIn(f, ref, "verify");
  const errors = (await verifyRunEvidence(f, loadPlay(f, ref))).join("\n");
  /** What Gate B shows of the play, in its opening and in the review file. */
  lastGateB = () => ({ opening: confirmedLines(f, loadPlay(f, ref)), review: gateReviewLines(f, loadPlay(f, ref), "B").map((l) => ({ ...l, text: l.text.slice(2) })), short: confirmedInShort(confirmedChecks(f, ref)!) });
  return errors;
}
let lastGateB: () => { opening: string[]; review: { text: string; tone?: string }[]; short: string[] };
/** Gives back an input it never declares: `v` is empty, which real Clay refuses, unless a test types one in. */
const BLIND = { code: 'def handler(context):\n    return {"v": context.get_input("v")}\n', outputSchema: { v: { type: "string", description: "v" } } };
const SOUND = { code: 'def handler(context):\n    return {"v": "x"}\n', outputSchema: { v: { type: "string", description: "v" } } };

test("no assertion passes on a step real Clay would fail, or on one after it, however many rows completed it (ORCHID-782)", async () => {
  expect(await stepPass("Enrich", SOUND)).toBe("");
  const own = await stepPass("Enrich", BLIND);
  expect(own).toMatch(/A1 can't pass on row \w+: only simulated Clay completed "Enrich"\. REAL CLAY WOULD FAIL THIS STEP: output schema mismatch: v is required/);
  expect(own).toContain("A1 cites 0 distinct verified real rows");
  expect(await stepPass("Score", BLIND)).toContain('only simulated Clay completed "Enrich", an earlier step. REAL CLAY WOULD FAIL');
}, 60_000);

test("a node test real Clay would fail proves nothing, until a later one holds (ORCHID-782)", async () => {
  expect(await stepPass("Enrich", SOUND, "node test")).toBe("");
  expect(await stepPass("Enrich", BLIND, "node test")).toContain("A1 can't pass: only simulated Clay completed its node test. REAL CLAY WOULD FAIL THIS STEP");
  expect(await stepPass("Enrich", BLIND, "node test", { v: "x" })).toBe("");
}, 60_000);

test("a node test that starts from a run real Clay would not have finished proves nothing, unless its value is typed (ORCHID-782)", async () => {
  expect(await stepPass("Score", SOUND, "node test", (test, run) => test("--source-run", run()))).toBe("");
  const bad = "A1 can't pass: only simulated Clay completed its node test. it reads a source run that real Clay would not have finished: REAL CLAY WOULD FAIL THIS STEP";
  // The inputs that run recorded, and the draft's own mappings over its outputs.
  expect(await stepPass("Score", BLIND, "node test", (test, run) => test("--source-run", run()))).toContain(bad);
  expect(await stepPass("Score", BLIND, "node test", (test, run) => test("--source-run", run(), "--from-here"))).toContain(bad);
  expect(await stepPass("Score", BLIND, "node test", (test, run) => test("--source-run", run(), "--inputs", '{"v":"x"}'))).toBe("");
  // That test's own run holds the step alone, with the same value and none of the steps it came from.
  const again = await stepPass("Score", BLIND, "node test", (test, run) => test("--source-run", test("--source-run", test("--source-run", run()))));
  expect(again).toContain(bad);
  expect(again.split("it reads a source run").length - 1).toBe(1);
  expect(await stepPass("Score", BLIND, "node test", (test, run) => test("--source-run", test("--source-run", run()), "--from-here"))).toContain(bad);
  expect(await stepPass("Score", BLIND, "node test", (test, run) => test("--source-run", test("--source-run", run()), "--inputs", '{"v":"x"}'))).toBe("");
  expect(await stepPass("Score", SOUND, "node test", (test, run) => test("--source-run", test("--source-run", run())))).toBe("");
}, 60_000);

test("a node test that failed last is no proof, whatever an earlier one said (ORCHID-782)", async () => {
  const divides = { code: 'def handler(context):\n    return {"v": str(1 / context.get_input("n"))}\n', outputSchema: { v: { type: "string", description: "v" } } };
  const [good, crash] = [["--inputs", '{"n":1}'], ["--inputs", '{"n":0}']];
  expect(await stepPass("Enrich", divides, "node test", (test) => { test(...good!); test(...crash!); })).toMatch(/A1 can't pass: its latest node test on this draft failed \(gw clay workflows runs get wfr_\w+ --nodes says why\)/);
  expect(await stepPass("Enrich", divides, "node test", (test) => { test(...crash!); test(...good!); })).toBe("");
}, 60_000);

/** Stops on a failed lookup, crashes on a zero or on a lookup without an owner, and otherwise works. */
const GUARDED = { code: 'def handler(context):\n    if context.get_input("found") is not None:\n        return {"v": context.get_input("found")["owner"]}\n    if context.get_input("said"):\n        raise ValueError("the call was refused: " + "".join(context.get_input("said")))\n    if context.get_input("failed"):\n        raise ValueError("the account lookup failed, so nothing goes on")\n    return {"v": str(1 / context.get_input("n"))}\n', outputSchema: { v: { type: "string", description: "v" } } };
const PLAN = "# Plan\n\n17. Code: `Score`. Never stops the run.\n18. Code: `Enrich`. Reads the lookup.\n   A failed lookup stops the run here, with the reason.\n19. Tool: `Send it`. An error here is held.\n";
const ASKS = "A failed lookup stops the run here";
const SAYS = "the account lookup failed";
const [WORKS, STOPS, CRASHES] = ['{"n":1}', '{"failed":true}', '{"n":0}'];

test("a stop the plan asks for, declared by Verify, doesn't count against the step, and never stands in for a test in which it works (ORCHID-796)", async () => {
  /** Runs these tests in turn, and declares the runs of the ones given as `meant`. */
  const pass = (given: string[], meant: string, over: object = {}, contract: { statement?: string; plan?: string } = { plan: PLAN }) => {
    const ran: [string, string][] = [];
    return stepPass("Enrich", GUARDED, "node test", (test) => { for (const x of given) ran.push([x, test("--inputs", x)]); },
      () => ({ ...contract, ...(meant ? { expectedStops: ran.filter(([x]) => x === meant).map(([, runId]) => ({ runId, says: SAYS, line: ASKS, ...over })) } : {}) }));
  };
  expect(await pass([WORKS, STOPS], STOPS)).toBe("");
  // The contract's own check of the step can ask for it too.
  expect(await pass([WORKS, STOPS], STOPS, {}, { statement: "A failed lookup stops the run here, and nobody is told" })).toBe("");
  // Undeclared, it still counts. So does another failure after it, though the stop was declared.
  expect(await pass([WORKS, STOPS], "")).toContain("its latest node test on this draft failed");
  expect(await pass([WORKS, STOPS, CRASHES], STOPS)).toContain("its latest node test on this draft failed");
  // The stop alone proves nothing.
  expect(await pass([STOPS], STOPS)).toContain("A1 can't pass: the only tests of it on this draft are ones it was meant to stop in, and no test shows it working");
}, 100_000);

test("the plan's sentence stays as it is when the step raises the same words, so the declared stop holds (ORCHID-744)", async () => {
  const sentence = "Stop the run when the account lookup failed, so nobody gets a wrong owner.";
  const enrich = { ...GUARDED, code: GUARDED.code.replace("the account lookup failed, so nothing goes on", "Account lookup failed") };
  let runId = "";
  const errors = await stepPass("Enrich", enrich, "node test", (test) => { runId = test("--inputs", STOPS!); test("--inputs", WORKS!); },
    () => ({ plan: `# Plan\n\n1. Code: \`Enrich\`. ${sentence}\n`, expectedStops: [{ runId, says: "Account lookup failed", line: sentence }] }));
  expect(errors).toBe("");
  expect(lastGateB().opening!.join("\n")).toContain("Verify quotes plan.md line 3: ");
}, 60_000);

const QUESTION = "Does the plan ask for this stop? Verify says so, and Greenware can't judge that itself.";

test("each error under one quoted line is one question for the person, and a declaration can't ask for the opposite (ORCHID-796)", () => {
  const stop = { nodeId: "nd_1", says: SAYS, line: ASKS, errorKind: "ValueError" };
  const none = { assertions: [] };
  const from = { play: { client: "acme", id: "la-01" }, plan: PLAN, contract: none, names: new Map([["nd_1", "Enrich"], ["nd_2", "Score"]]) };
  const [both, ...others] = expectedStopLines({ expectedStops: [{ ...stop, runId: "wfr_1" }, { ...stop, runId: "wfr_2" }] }, from);
  expect(others).toEqual([]);
  expect(both).toStartWith(`To check: "Enrich" stopped in 2 tests on made-up inputs. ${QUESTION} It stopped with ValueError in run wfr_1: gw show acme/la-01 has the whole error. Verify quotes plan.md line 5: `);
  const two = expectedStopLines({ expectedStops: [{ ...stop, runId: "wfr_1" }, { ...stop, errorKind: undefined, runId: "wfr_2" }] }, from);
  expect(two).toHaveLength(2);
  expect(two[1]).toContain("Greenware kept no error of it: gw clay workflows runs get wfr_2 --nodes shows it.");
  const holds = (line: string, step = "Enrich", plan = `1. Code: \`Enrich\`. ${line}.`) => quoteOf(line, step, plan, none) !== null;
  for (const line of ["A failed lookup must never stop the run", "If the lookup fails, leave the owner blank and go on", "An error here doesn't end the run", "A failed lookup is not an error", "When it fails, the run continues"]) expect([line, holds(line)]).toEqual([line, false]);
  for (const line of ["A failed lookup stops the run here, and nothing goes on", "When the lookup does not answer, the step fails", "An empty list ends the run", "Without an owner the step stops", "Ohne Treffer bricht der Lauf ab"]) expect([line, holds(line)]).toEqual([line, true]);
  expect([holds(ASKS, "Enrich", PLAN), holds(ASKS, "Send it", PLAN), holds("An error here is held", "Enrich", PLAN)]).toEqual([true, false, false]);
});

test("a declared stop holds only when the step stopped that way and the plan asks for it (ORCHID-796)", async () => {
  const errors = (declared: string, over: object = {}, plan: string | undefined = PLAN) => {
    const ran = new Map<string, string>();
    return stepPass("Enrich", GUARDED, "node test", (test, row) => { for (const x of [WORKS, STOPS, CRASHES, WORKS]) ran.set(x, test("--inputs", x)); if (declared === "row") ran.set("row", row()); },
      () => ({ plan, expectedStops: [{ runId: ran.get(declared) ?? declared, says: SAYS, line: ASKS, ...over }] }));
  };
  const all = await Promise.all([
    errors(CRASHES), errors(WORKS), errors("wfr_none"), errors("row"), errors(STOPS, { says: "********" }), errors(STOPS, { line: "Never stops the run" }), errors(STOPS, { line: "Adds up the lookup" }), errors(STOPS, { line: "It stops when it is told" }),
  ]);
  const quote = /"line" must quote, word for word, what plan\.md says of "Enrich" in its own list item, section or table row/;
  for (const [i, says] of [/"Enrich" stopped with another error than "says" gives/, /"Enrich" didn't stop in that run: it finished/, /that run isn't one of this draft's/, /that run took a test row through the draft/, /stopped with another error/, quote, quote, quote].entries()) {
    expect(all[i]).toMatch(/^verification\.json: expectedStops for run \w+ doesn't hold: /);
    expect(all[i]).toMatch(says);
    expect(all[i]).not.toContain("division");
  }
}, 100_000);

test("Gate B asks about each declared stop with the plan's whole section and the kind of the real error, and never shows what the agent wrote (ORCHID-796)", async () => {
  const [KEY_ERROR, ZERO] = ['{"found":{}}', '{"n":0}'];
  const declared = async (line: string, input: string, says: string, plan = line) => {
    let runId = "";
    const errors = await stepPass("Enrich", GUARDED, "node test", (test) => { runId = test("--inputs", input); test("--inputs", WORKS!); },
      () => ({ plan: `# Plan\n\n1. Code: \`Enrich\`. ${plan}.\n`, expectedStops: [{ runId, says, line, error: "written by the agent" }] }));
    return { errors, runId, ...(errors ? {} : lastGateB()) };
  };
  const never = "A failed lookup must never stop the run";
  const goOn = "If the lookup fails, leave the owner blank and go on";
  // Plainly the opposite: refused, so it never reaches Gate B.
  for (const line of [never, goOn]) expect((await declared(line, KEY_ERROR!, "KeyError")).errors).toContain("It isn't there, or the whole sentence says the opposite");
  // Quoting only a part of the sentence changes nothing.
  for (const [line, plan] of [["stop the run", never], ["a failed lookup stops the run", "Never let it happen that a failed lookup stops the run: leave the owner blank and go on"]] as const) expect((await declared(line, KEY_ERROR!, "KeyError", plan)).errors).toContain("the whole sentence says the opposite");
  // The word check passes these, and the person sees that the line and the error have nothing to do with each other.
  for (const [line, input, says, real] of [[ASKS, ZERO!, "division by zero", "ZeroDivisionError"], ["If the lookup fails, leave the owner blank", KEY_ERROR!, "KeyError", "KeyError"]] as const) {
    const { errors, runId, opening, review } = await declared(line, input, says);
    expect(errors).toBe("");
    const shown = opening!.filter((l) => l.startsWith("To check: "));
    expect(shown).toHaveLength(1);
    expect(shown[0]).toStartWith(`To check: "Enrich" stopped in 1 test on made-up inputs. ${QUESTION} It stopped with ${real} in run ${runId}: gw show acme/`);
    expect(shown[0]).toContain("has the whole error");
    expect(shown[0]).toContain("Verify quotes plan.md line 3: gw show acme/");
    expect(opening!.join("\n")).not.toContain("written by the agent");
    const at = review!.findIndex((l) => l.text === shown[0]);
    expect(review![at]).toMatchObject({ tone: "warn" });
    // The section stands right under the opening it belongs to.
    expect(review!.map((l) => l.text).join("\n")).toContain(`The approved plan there, whole (plan.md, ">" is what Verify quotes):\n 1 | # Plan\n> 3 | 1. Code: \`Enrich\`. ${line}.`.replace("\n 1", "\n  1"));
  }
  // A sentence the check doesn't catch reaches the person whole, though only its end was quoted.
  const whole = "Never let it happen that a failed lookup stops the run";
  const part = await declared("a failed lookup stops the run", KEY_ERROR!, "KeyError", whole);
  expect(part.review!.map((l) => l.text)).toContain(`> 3 | 1. Code: \`Enrich\`. ${whole}.`);
  expect(lastGateB().short).toContain("1 failed step test to check: does the plan ask for it?");
  // A secret in the error is never kept.
  const secret = await declared(ASKS, JSON.stringify({ said: ["sk_live", "_51H8xYzAbCdEf", "GhIjKlMnOpQr"] }), "the call was refused");
  expect(secret.errors).toBe("");
  expect(secret.opening!.join("\n")).toMatch(/It stopped with ValueError in run wfr_\w+: gw show \S+ has the whole error\./);
  expect(JSON.stringify(secret)).not.toContain("51H8xYz");
}, 100_000);

test("a list whose cursors go round is read once and ends (ORCHID-782)", () => {
  const read = (next: Record<string, string>) => {
    const asked: string[] = [];
    const pages = [...everyPage(([, cursor = "first"]) => { asked.push(cursor); if (asked.length > 9) throw new Error("it never ends"); return { cursor: next[cursor] }; })];
    expect(pages.length).toBe(asked.length);
    return asked;
  };
  expect(read({ first: "a", a: "b", b: "a" })).toEqual(["first", "a", "b"]);
  expect(read({ first: "a", a: "a" })).toEqual(["first", "a"]);
  expect(read({ first: "a", a: "b" })).toEqual(["first", "a", "b"]);
});
