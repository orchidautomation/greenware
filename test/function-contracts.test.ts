import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkClient } from "../src/core/check.ts";
import { loadClient } from "../src/core/factory.ts";
import { calledFunctions, compareContract, returnNode } from "../src/core/function-contracts.ts";
import { contractHash, FUNCTION_RECORD } from "../src/core/function-records.ts";
import { collectFunctions, contractLines } from "../src/core/functions.ts";
import { listInbox } from "../src/core/inbox.ts";
import { createPlay, playDir, savePlay } from "../src/core/play.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";
import { liveSnapshot } from "./twin-post-publish.ts";

// Workflow-function contract drift (ORCHID-293, GitHub #147). The comparison runs through its public functions on
// hand-written graphs; `gw check` and the catalog run against a fake live `clay` that answers from fixture files.
setDefaultTimeout(30_000);

let t: TempFactory;
const originalBin = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (originalBin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = originalBin;
});

const props = (names: string[]) => ({ type: "object", properties: Object.fromEntries(names.map((n) => [n, { type: "string" }])) });
/** A function's workflow graph (`workflows graph get --mode full`) whose Return node declares `outputs`. */
const fnGraph = (outputs: string[]) => ({
  mode: "full",
  nodes: [
    { id: "wfn_lookup", name: "Look up owner", nodeType: "tool" },
    { id: "wfn_ret", name: "Return", nodeType: "return", outputSchema: props(outputs) },
  ],
});
const run = (keys: string[]) => ({ id: "wfr_1", detail: { nodes: [{ nodeId: "wfn_ret", outputs: Object.fromEntries(keys.map((k) => [k, "x"])) }] } });

test("returned fields the contract lacks are drift (the issue's example: contract a,b; Return a,b,c)", () => {
  expect(compareContract(["a", "b"], fnGraph(["a", "b", "c"]), null)).toEqual({
    status: "drift",
    returnedNotInContract: ["c"],
    inContractNotReturned: [],
    comparedWith: "its Return node (no completed run yet)",
  });
});

test("contract fields the Return node no longer declares are drift too", () => {
  expect(compareContract(["a", "b", "x"], fnGraph(["a", "b"]), null)).toMatchObject({ status: "drift", returnedNotInContract: [], inContractNotReturned: ["x"] });
});

test("a run's real output keys count when the Return node alone matches the contract", () => {
  expect(compareContract(["a", "b"], fnGraph(["a", "b"]), run(["a", "b", "d"]))).toEqual({
    status: "drift",
    returnedNotInContract: ["d"],
    inContractNotReturned: [],
    comparedWith: "its Return node and run wfr_1",
  });
  // A run that leaves an output out is not "no longer returned": only the Return node decides that.
  expect(compareContract(["a", "b"], fnGraph(["a", "b"]), run(["a"]))).toEqual({ status: "same", comparedWith: "its Return node and run wfr_1" });
});

test("no drift is no drift", () => {
  expect(compareContract(["a", "b"], fnGraph(["b", "a"]), run(["a", "b"])).status).toBe("same");
});

test("what can't be compared says why, and is never a pass", () => {
  expect(compareContract(["a"], null, null)).toEqual({ status: "unknown", reason: "its workflow couldn't be read" });
  expect(compareContract(["a"], { nodes: [{ id: "n", nodeType: "tool" }] }, null)).toEqual({ status: "unknown", reason: "no single Return node was found in its workflow's graph" });
  expect(compareContract(["a"], { nodes: [{ id: "r", nodeType: "return" }] }, null).status).toBe("unknown"); // declares nothing readable
  // A run whose outputs share nothing with either list is in a shape this can't match: noted, not drift.
  expect(compareContract(["a"], fnGraph(["a"]), run(["result"]))).toEqual({ status: "same", comparedWith: "its Return node (run wfr_1's outputs didn't match either list, so they weren't compared)" });
});

test("calledFunctions reads function call nodes and clay_function tools from a full graph", () => {
  const graph = {
    nodes: [
      { id: "n1", name: "Route", nodeType: "subworkflow_call", subworkflowId: "wf_route" },
      { id: "n2", name: "Suppress", nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_sup" }] },
      { id: "n3", name: "Route again", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: "wf_route" } },
      { id: "n4", name: "Enrich", nodeType: "tool", tools: [{ toolType: "action", actionKey: "enrich" }] },
    ],
  };
  expect(calledFunctions(graph)).toEqual([
    { id: "wf_route", kind: "workflow_function", node: "Route" },
    { id: "t_sup", kind: "table_function", node: "Suppress" },
  ]);
  expect(calledFunctions({ mode: "summary" })).toEqual([]);
  expect(returnNode([{ id: "a", nodeType: "return" }, { id: "b", nodeType: "function_output" }])).toBeNull(); // ambiguous: two
});

/**
 * A live factory with one published play (`acme/route-01`, workflow wf_play) and a fake `clay` that answers each
 * call from `replies[<args joined by spaces>]`; a reply of `{ exit, error }` fails that call.
 */
function liveFactory(replies: Record<string, unknown>) {
  t = tempFactory();
  t.f.config.clay = "live";
  const dir = join(t.f.root, "fake-replies");
  mkdirSync(dir, { recursive: true });
  for (const [args, reply] of Object.entries(replies)) {
    const file = join(dir, args.replace(/[^A-Za-z0-9_-]+/g, "_"));
    const r = reply as { exit?: number; error?: string };
    if (r.exit) writeFileSync(`${file}.err`, `${JSON.stringify({ error: { code: "not_found", message: r.error ?? "not found" } })}\n${r.exit}`);
    else writeFileSync(`${file}.json`, JSON.stringify({ workspace: { id: "ws_demo" }, ...(reply as object) }));
  }
  process.env.GW_CLAY_BIN = fakeClayBin(
    t.f.root,
    `  *) k=$(echo "$*" | sed 's/[^A-Za-z0-9_-]\\{1,\\}/_/g'); if [ -f "${dir}/$k.json" ]; then cat "${dir}/$k.json"; elif [ -f "${dir}/$k.err" ]; then head -1 "${dir}/$k.err" >&2; exit $(tail -1 "${dir}/$k.err"); else echo '{"workspace":{"id":"ws_demo"},"data":[]}'; fi;;`,
  );
  const play = createPlay(t.f, "acme", "route accounts to owners", { id: "route-01" });
  savePlay(t.f, { ...play, status: "done" });
  writeFileSync(join(playDir(t.f, play), "published.json"), JSON.stringify({ workflowId: "wf_play", publishedSnapshotId: "snap_1", publishedAt: new Date().toISOString() }));
  // Gate B binds a workflow play to its signed snapshot, so a published one always has it.
  liveSnapshot(t.f, play, "wf_play", "snap_1");
  // The plan's runs a month, so what it spends has something to be held against.
  writeFileSync(join(playDir(t.f, play), "plan.md"), "# Plan\n\n## Cost estimate\n\nVolume: 100 runs/month\n");
  // What Gate B recorded (ORCHID-294): the same contract the fake serves, so only the workflow comparison speaks.
  const fn = { id: "wf_fn", kind: "workflow_function", name: "route_to_owner", inputs: [], outputs: ["a", "b"], hash: contractHash([], ["a", "b"]), version: null };
  writeFileSync(join(playDir(t.f, play), FUNCTION_RECORD), JSON.stringify({ workflowId: "wf_play", recordedAt: new Date().toISOString(), functions: [fn] }));
  return play;
}

const playReplies = {
  "workflows get wf_play": { id: "wf_play", publishedSnapshotId: "snap_1" },
  "workflows graph get wf_play --mode full": { mode: "full", nodes: [{ id: "n1", name: "Route to owner", nodeType: "subworkflow_call", subworkflowId: "wf_fn" }] },
  "functions get workflow:wf_fn": { id: "wf_fn", kind: "workflow_function", name: "route_to_owner", outputSchema: props(["a", "b"]) },
};

test("gw check raises a drift item for a called workflow function whose contract lacks a returned field", () => {
  liveFactory({ ...playReplies, "workflows graph get wf_fn --mode full": fnGraph(["a", "b", "c"]) });
  const r = checkClient(t.f, "acme");
  expect(r.plays[0]!.error).toBeUndefined();
  expect(r.plays[0]!.notes).toBeUndefined();
  expect(r.plays[0]!.items).toEqual([
    {
      client: "acme",
      play: "acme/route-01",
      key: "drift:acme/route-01:fn:wf_fn",
      kind: "drift",
      title: "calls route_to_owner, whose published contract drifted: returns c but the published contract lacks it; re-convert the function (publishing does not refresh its contract)",
      facts: "+c|-",
      next: "gw clay --client acme functions get workflow:wf_fn",
      detail: "A play can only map outputs the contract lists, and Clay won't update it on publish. Compared with its Return node (no completed run yet).",
    },
  ]);
  expect(listInbox(t.f).map((x) => x.key)).toContain("drift:acme/route-01:fn:wf_fn");
});

test("gw check stays quiet when the contract matches the workflow and its latest run", () => {
  liveFactory({
    ...playReplies,
    "workflows graph get wf_fn --mode full": fnGraph(["a", "b"]),
    "workflows runs list wf_fn --status completed --limit 1": { data: [{ runId: "wfr_1", status: "completed" }] },
    "workflows runs get wfr_1 --verbose": run(["a", "b"]).detail,
  });
  const r = checkClient(t.f, "acme");
  expect(r.plays[0]).toEqual({ play: "acme/route-01", workflowId: "wf_play", items: [], functions: ["wf_fn"] });
});

test("a function whose workflow can't be read is a couldn't-compare note, not a pass", () => {
  liveFactory({ ...playReplies, "workflows graph get wf_fn --mode full": { exit: 6, error: "No workflow wf_fn" } });
  const r = checkClient(t.f, "acme");
  expect(r.plays[0]!.items).toEqual([]);
  expect(r.plays[0]!.notes).toEqual([expect.stringMatching(/^couldn't compare the function route_to_owner \(wf_fn\) with its workflow: its workflow couldn't be read \(.*exit 6/)]);
});

test("the catalog records each workflow function's drift, and gw client functions prints it", async () => {
  liveFactory({
    "functions list": { data: [{ id: "wf_fn", name: "route_to_owner", kind: "workflow_function" }, { id: "wf_gone", name: "old_router", kind: "workflow_function" }] },
    "functions get workflow:wf_fn": { id: "wf_fn", kind: "workflow_function", name: "route_to_owner", outputSchema: props(["a", "b"]) },
    "functions get workflow:wf_gone": { id: "wf_gone", kind: "workflow_function", name: "old_router", outputSchema: props(["a"]) },
    "workflows graph get wf_fn --mode full": fnGraph(["a", "b", "c"]),
    "workflows graph get wf_gone --mode full": { exit: 6, error: "No workflow wf_gone" },
  });
  const c = await collectFunctions(t.f, loadClient(t.f, "acme"));
  expect(c.functions.map((x) => [x.id, x.contract?.status])).toEqual([["wf_fn", "drift"], ["wf_gone", "unknown"]]);
  expect(contractLines(c)).toEqual([
    "! route_to_owner (wf_fn): contract drift: returns c but the published contract lacks it; re-convert the function (publishing does not refresh its contract).",
    expect.stringMatching(/^couldn't compare old_router \(wf_gone\) with its workflow: its workflow couldn't be read \(exit 6/),
  ]);
});
