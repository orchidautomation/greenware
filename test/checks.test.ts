import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addResource } from "../src/clay/resources.ts";
import { ClayUnavailableError } from "../src/clay/clayx.ts";
import { gateCreditWarning, postBuildChecks, snapshotOf } from "../src/core/checks.ts";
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
  const before = process.env.GW_CLAY_BIN;
  try {
    const run = (body: string) => {
      process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
      "workflows graph") echo '{"valid":true,"summary":{"triggers":[{"id":"trg_demo"}],"edges":[]},"nodes":[{"id":"wfn_demo","name":"Sample"}]}';;
      "workflows triggers") echo '{"id":"trg_demo","triggerType":"manual"}';;
      "workflows snapshots") echo '{"data":[{"id":"wfs_exact"}]}';;
      "workflows estimate-credits") ${body};;
      `);
      expect(postBuildChecks(t.f, play, "2000-01-01")).toEqual([]);
      expect(snapshotOf(t.f, play)?.snapshotId).toBe("wfs_exact");
    };
    run("echo '{\"estimatedCredits\":{\"data\":0,\"action\":null,\"hasFanOut\":false}}'; exit 2");
    expect(snapshotOf(t.f, play)?.estimatedCredits).toBeNull();
    expect(gateCreditWarning(t.f, play, "B")).toContain("no draft credit estimate");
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

test("a network failure reading the draft's triggers blocks Build's checks instead of scoring the draft as wrong", () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const play = createPlay(t.f, "acme", "lookalikes");
  addResource(t.f, loadClient(t.f, "acme"), { kind: "workflow", id: "wf_demo", name: "Sample", createdAt: "2000-01-01", stage: "build", play: refString(play) });
  writeFileSync(join(playDir(t.f, play), "build.json"), JSON.stringify({
    workflowId: "wf_demo", workflowName: "Sample", triggerIds: ["trg_demo"], nodes: [{ id: "wfn_demo", name: "Sample", nodeType: "code" }],
  }));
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
