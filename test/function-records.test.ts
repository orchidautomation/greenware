import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkClient } from "../src/core/check.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { contractHash, FUNCTION_RECORD, type FunctionRecord, functionCallers, loadFunctionRecord, recordFunctionContracts } from "../src/core/function-records.ts";
import { listInbox } from "../src/core/inbox.ts";
import { createPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";
import { liveSnapshot, publishedPlay } from "./twin-post-publish.ts";

// What Gate B recorded about the functions a play calls, and gw check's warning when one changes (ORCHID-294, GitHub
// #148). The sample play publishes on the twin once; each test starts from a copy. Its workflow calls the twin's
// table function t_suppress (domain* → suppressed, reason).
setDefaultTimeout(30_000);

let base: TempFactory;
let pristine: string;
let t: { f: Factory; root: string };
let ref: PlayRef;
const originalBin = process.env.GW_CLAY_BIN;

beforeAll(async () => {
  base = tempFactory();
  ref = (await publishedPlay(base.f)).ref;
  pristine = mkdtempSync(join(tmpdir(), "gw-fnrec-pristine-"));
  cpSync(base.f.root, pristine, { recursive: true });
}, 120_000);

afterAll(() => {
  base?.cleanup();
  if (pristine) rmSync(pristine, { recursive: true, force: true });
});

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "gw-fnrec-"));
  cpSync(pristine, root, { recursive: true });
  t = { f: loadFactory(root), root };
});

afterEach(() => {
  rmSync(t.root, { recursive: true, force: true });
  if (originalBin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = originalBin;
});

const recordPath = () => join(playDir(t.f, ref), FUNCTION_RECORD);
const rewriteRecord = (fn: (r: FunctionRecord) => void) => {
  const r = JSON.parse(readFileSync(recordPath(), "utf8")) as FunctionRecord;
  fn(r);
  writeFileSync(recordPath(), JSON.stringify(r));
};

test("publishing after Gate B records each called function's contract hash", () => {
  const r = loadFunctionRecord(t.f, ref)!;
  expect(r.error).toBeUndefined();
  expect(r.workflowId).toBe(JSON.parse(readFileSync(join(playDir(t.f, ref), "published.json"), "utf8")).workflowId);
  expect(r.functions).toEqual([
    { id: "t_suppress", kind: "table_function", name: "suppression_check", inputs: ["domain*"], outputs: ["suppressed", "reason"], hash: contractHash(["domain*"], ["reason", "suppressed"]), version: null },
  ]);
});

test("gw check stays quiet while the recorded contract is unchanged", () => {
  const r = checkClient(t.f, "acme");
  expect(r.plays[0]!.items).toEqual([]);
  expect(r.plays[0]!.notes).toBeUndefined();
  expect(r.plays[0]!.functions).toEqual(["t_suppress"]);
});

test("gw check warns, naming the play, the function and re-run Verify, when the contract changed since Gate B", () => {
  // Gate B saw an older contract without `reason`; Clay now serves it.
  rewriteRecord((r) => {
    r.functions[0]!.outputs = ["suppressed"];
    r.functions[0]!.hash = contractHash(["domain*"], ["suppressed"]);
  });
  const r = checkClient(t.f, "acme");
  expect(r.plays[0]!.items).toEqual([
    expect.objectContaining({
      key: "drift:acme/lookalikes:fn-changed:t_suppress",
      kind: "drift",
      play: "acme/lookalikes",
      title: "calls suppression_check, which changed since Gate B: its contract changed (outputs +reason); re-run Verify",
      next: 'gw idea acme "re-verify acme/lookalikes against suppression_check\'s new version"',
    }),
  ]);
  expect(listInbox(t.f).map((x) => x.key)).toContain("drift:acme/lookalikes:fn-changed:t_suppress");
});

test("a play approved before records existed gets a no-recorded-contract note, not a warning", () => {
  rmSync(recordPath());
  const r = checkClient(t.f, "acme");
  expect(r.plays[0]!.items).toEqual([]);
  expect(r.plays[0]!.notes).toEqual([
    "no recorded contract for the function it calls (t_suppress): it passed Gate B before Greenware recorded them, so a re-published function can't be detected",
  ]);
});

test("a record that couldn't be completed at Publish is a note in gw check, and never failed the publish", () => {
  const r = recordFunctionContracts(t.f, ref, "wf_whatever", () => {
    throw new Error("`clay workflows graph get` failed (exit 7)");
  });
  expect(r).toMatchObject({ functions: [], error: "`clay workflows graph get` failed (exit 7)" });
  expect(existsSync(recordPath())).toBe(true);
  expect(checkClient(t.f, "acme").plays[0]!.notes).toEqual([
    "its Gate B record of the functions it calls is incomplete (`clay workflows graph get` failed (exit 7)), so a re-published function can't be detected",
  ]);
});

test("gw client callers lists the published plays that call a function, from Gate B records and the last check", () => {
  expect(functionCallers(t.f, "acme", "t_suppress", [], null)).toEqual([
    { play: "acme/lookalikes", status: "done", workflowId: expect.stringMatching(/^wf_/), source: "gate_b", at: expect.any(String) },
  ]);
  expect(functionCallers(t.f, "acme", "function:t_suppress", [], null)).toHaveLength(1); // prefixed ids are the same function
  expect(functionCallers(t.f, "acme", "wf_other", [], null)).toEqual([]);
  // A play published before records existed is found from the last gw check of its live graph.
  rmSync(recordPath());
  expect(functionCallers(t.f, "acme", "t_suppress", [], null)).toEqual([]);
  const checked = checkClient(t.f, "acme");
  expect(functionCallers(t.f, "acme", "t_suppress", checked.plays, checked.checkedAt)).toEqual([
    expect.objectContaining({ play: "acme/lookalikes", source: "check", at: checked.checkedAt }),
  ]);
});

test("a re-published workflow function is a warning even when its contract is unchanged", () => {
  // A live factory with a fake clay: the play calls wf_fn, whose workflow is now at snap_b; Gate B recorded snap_a.
  const tf: TempFactory = tempFactory();
  try {
    tf.f.config.clay = "live";
    const dir = join(tf.f.root, "fake-replies");
    mkdirSync(dir, { recursive: true });
    const props = (n: string[]) => ({ type: "object", properties: Object.fromEntries(n.map((k) => [k, { type: "string" }])) });
    const replies: Record<string, unknown> = {
      "workflows get wf_play": { id: "wf_play", publishedSnapshotId: "snap_1" },
      "workflows graph get wf_play --mode full": { nodes: [{ id: "n1", name: "Route", nodeType: "subworkflow_call", subworkflowId: "wf_fn" }] },
      "functions get workflow:wf_fn": { id: "wf_fn", name: "route_to_owner", outputSchema: props(["a"]) },
      "workflows get wf_fn": { id: "wf_fn", publishedSnapshotId: "snap_b" },
      "workflows graph get wf_fn --mode full": { nodes: [{ id: "r", nodeType: "return", outputSchema: props(["a"]) }] },
    };
    for (const [k, v] of Object.entries(replies)) writeFileSync(join(dir, `${k.replace(/[^A-Za-z0-9_-]+/g, "_")}.json`), JSON.stringify({ workspace: { id: "ws_demo" }, ...(v as object) }));
    process.env.GW_CLAY_BIN = fakeClayBin(
      tf.f.root,
      `  *) k=$(echo "$*" | sed 's/[^A-Za-z0-9_-]\\{1,\\}/_/g'); if [ -f "${dir}/$k.json" ]; then cat "${dir}/$k.json"; else echo '{"workspace":{"id":"ws_demo"},"data":[]}'; fi;;`,
    );
    const play = createPlay(tf.f, "acme", "route accounts", { id: "route-01" });
    savePlay(tf.f, { ...play, status: "done" });
    writeFileSync(join(playDir(tf.f, play), "published.json"), JSON.stringify({ workflowId: "wf_play", publishedSnapshotId: "snap_1", publishedAt: new Date().toISOString() }));
    // Gate B binds a workflow play to its signed snapshot, so a published one always has it.
    liveSnapshot(tf.f, play, "wf_play", "snap_1");
    const rec: FunctionRecord = {
      workflowId: "wf_play", recordedAt: "2026-12-01T00:00:00Z",
      functions: [{ id: "wf_fn", kind: "workflow_function", name: "route_to_owner", inputs: [], outputs: ["a"], hash: contractHash([], ["a"]), version: "snap_a" }],
    };
    writeFileSync(join(playDir(tf.f, play), FUNCTION_RECORD), JSON.stringify(rec));
    const r = checkClient(tf.f, "acme");
    expect(r.plays[0]!.items.map((x) => x.title)).toEqual([
      "calls route_to_owner, which changed since Gate B: it was re-published (snapshot snap_a → snap_b), contract unchanged; re-run Verify",
    ]);
  } finally {
    tf.cleanup();
  }
});
