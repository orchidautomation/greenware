import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addResource } from "../src/clay/resources.ts";
import { ClayUnavailableError } from "../src/clay/clayx.ts";
import { gateCreditWarning, postBuildChecks, snapshotOf } from "../src/core/checks.ts";
import { creditLines, draftEstimate } from "../src/core/credits.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, playDir, refString } from "../src/core/play.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("post-build pricing is bound to the signed snapshot and distinguishes unavailable data from zero", () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const play = createPlay(t.f, "acme", "lookalikes");
  addResource(t.f, loadClient(t.f, "acme"), { kind: "workflow", id: "wf_demo", name: "Sample", createdAt: "2000-01-01", stage: "build", play: refString(play) });
  writeFileSync(join(playDir(t.f, play), "build.json"), JSON.stringify({
    workflowId: "wf_demo", workflowName: "Sample", triggerIds: ["wft_demo"],
    nodes: [{ id: "wfn_demo", name: "Sample", nodeType: "code" }],
  }));
  writeFileSync(join(playDir(t.f, play), "plan.md"), "# Plan\n\n## Graph\n\n| Node | Type | Goes to |\n|---|---|---|\n| Sample | code | — |\n");
  const before = process.env.GW_CLAY_BIN;
  try {
    const run = (body: string) => {
      process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
      "workflows graph") echo '{"valid":true,"summary":{"triggers":[{"id":"trg_demo"}],"edges":[]},"nodes":[{"id":"wfn_demo","name":"Sample","nodeType":"code"}]}';;
      "workflows triggers") echo '{"id":"trg_demo","triggerType":"manual"}';;
      "workflows snapshots") echo '{"data":[{"id":"wfs_exact"}]}';;
      "workflows estimate-credits") ${body};;
      `);
      expect(postBuildChecks(t.f, play, "2000-01-01")).toEqual([]);
      expect(snapshotOf(t.f, play)?.snapshotId).toBe("wfs_exact");
    };
    run("echo '{\"estimatedCredits\":{\"data\":0,\"action\":null,\"hasFanOut\":false}}'; exit 2");
    expect(snapshotOf(t.f, play)?.estimatedCredits).toBeNull();
    // A missing estimate is no warning any more (ORCHID-740), and it is never shown as zero.
    expect(gateCreditWarning(t.f, play, "B")).toBeNull();
    expect(draftEstimate(t.f, play)).toBeNull();
    expect(creditLines(t.f, play, "B")[0]).toStartWith("cost: measured credits per run: not measured");
    run("echo '{\"estimatedCredits\":null}'");
    expect(snapshotOf(t.f, play)?.estimatedCredits).toBeNull();
    run("echo '{\"estimatedCredits\":{\"data\":0,\"action\":null,\"hasFanOut\":false}}'");
    expect(snapshotOf(t.f, play)?.estimatedCredits).toEqual({ data: 0, action: null, hasFanOut: false });
    expect(gateCreditWarning(t.f, play, "B")).toBeNull();
    const attempts = readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n").filter((line) => line.startsWith("workflows estimate-credits"));
    expect(attempts).toEqual(Array(3).fill("workflows estimate-credits wf_demo --snapshot-id wfs_exact"));
  } finally {
    if (before === undefined) delete process.env.GW_CLAY_BIN;
    else process.env.GW_CLAY_BIN = before;
  }
});

test("the built graph must be the planned graph, and every contract pathNode must exist in it", () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const play = createPlay(t.f, "acme", "lookalikes");
  addResource(t.f, loadClient(t.f, "acme"), { kind: "workflow", id: "wf_demo", name: "Sample", createdAt: "2000-01-01", stage: "build", play: refString(play) });
  const dir = playDir(t.f, play);
  writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Graph\n\n| Node | Type | Goes to |\n|---|---|---|\n| Sample | code | — |\n");
  const writeBuild = (planDeltas: unknown[] = []) => writeFileSync(join(dir, "build.json"), JSON.stringify({
    workflowId: "wf_demo", workflowName: "Sample", triggerIds: ["trg_demo"],
    nodes: [{ id: "wfn_demo", name: "Sample", nodeType: "code" }, { id: "wfn_extra", name: "Extra", nodeType: "code" }],
    planDeltas,
  }));
  writeBuild();
  const before = process.env.GW_CLAY_BIN;
  try {
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
      "workflows graph") if [[ "$3" == get ]]; then echo '{"summary":{"triggers":[{"id":"trg_demo","nodeId":"trg_node","triggerType":"manual"}],"edges":[{"sourceNodeId":"wfn_demo","targetNodeId":"wfn_extra"}]},"nodes":[{"id":"wfn_demo","name":"Sample","nodeType":"code","incomingEdges":[{"sourceNode":"trg_node"}]},{"id":"wfn_extra","name":"Extra","nodeType":"code","incomingEdges":[{"sourceNode":"wfn_demo"}]}]}'; else echo '{"valid":true}'; fi;;
      "workflows snapshots") echo '{"data":[{"id":"wfs_exact"}]}';;
      "workflows triggers") echo '{"id":"trg_demo","triggerType":"manual"}';;
      "workflows get") echo '{"id":"wf_demo"}';;
      "workflows estimate-credits") echo '{"estimatedCredits":{"data":0,"action":null,"hasFanOut":false}}';;
      "workflows diagram") echo '{"diagram":"flowchart TD"}';;
      `);
    const errors = postBuildChecks(t.f, play, "2000-01-01");
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain('the built graph has node "Extra"');
    expect(errors[0]).toContain('"kind":"node-added"');
    // Recorded with a reason, the same difference is reviewed at Gate B instead of failing Build.
    writeBuild([{ kind: "node-added", node: "Extra", reason: "every route ends in a run output" }]);
    expect(postBuildChecks(t.f, play, "2000-01-01")).toEqual([]);
    // A contract assertion's pathNode is unconditional: no delta can waive a node the graph doesn't have.
    writeFileSync(join(dir, "contract.json"), JSON.stringify({ schema: "greenware.contract/v1", play: "acme/lookalikes-01", assertions: [
      { id: "A1", pathNode: "Missing node", statement: "one", kind: "deterministic", evidence: "e", tool: "t" },
      { id: "A2", pathNode: "Extra", statement: "two", kind: "deterministic", evidence: "e", tool: "t" },
      { id: "A3", pathNode: "Sample", statement: "three", kind: "holdout", threshold: "x >= 1", evidence: "e", tool: "t" },
    ] }));
    expect(postBuildChecks(t.f, play, "2000-01-01")).toEqual(['contract.json A1 names pathNode "Missing node", but the built graph has no node by that name (it has "Sample", "Extra"); build the node the contract names, or replan so A1 names a node that exists (a plan delta cannot waive this)']);
  } finally {
    if (before === undefined) delete process.env.GW_CLAY_BIN;
    else process.env.GW_CLAY_BIN = before;
  }
});

test("a network failure reading the draft's triggers blocks Build's checks instead of scoring the draft as wrong", () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const play = createPlay(t.f, "acme", "lookalikes");
  addResource(t.f, loadClient(t.f, "acme"), { kind: "workflow", id: "wf_demo", name: "Sample", createdAt: "2000-01-01", stage: "build", play: refString(play) });
  writeFileSync(join(playDir(t.f, play), "build.json"), JSON.stringify({
    workflowId: "wf_demo", workflowName: "Sample", triggerIds: ["trg_demo"], nodes: [{ id: "wfn_demo", name: "Sample", nodeType: "code" }],
  }));
  writeFileSync(join(playDir(t.f, play), "plan.md"), "# Plan\n\n## Graph\n\n| Node | Type | Goes to |\n|---|---|---|\n| Sample | code | — |\n");
  const before = process.env.GW_CLAY_BIN;
  try {
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
    "workflows graph") if [[ "$3" == get ]]; then echo '{"error":{"code":"network_error","message":"offline"}}' >&2; exit 5; else echo '{"valid":true}'; fi;;
    "workflows snapshots") echo '{"data":[{"id":"wfs_exact"}]}';;
    `);
    expect(() => postBuildChecks(t.f, play, "2000-01-01")).toThrow(ClayUnavailableError);
  } finally {
    if (before === undefined) delete process.env.GW_CLAY_BIN;
    else process.env.GW_CLAY_BIN = before;
  }
});
