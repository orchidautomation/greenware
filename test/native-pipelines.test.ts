import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runPersonAction } from "../src/core/actions.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { decideGate, isGateApproved, reopenGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { pipelineFor } from "../src/core/pipeline.ts";
import { setStandard } from "../src/core/standards.ts";
import { stageCells } from "../src/cli/board.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

function gw(kind: string, ...args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_SCENARIO: kind, GW_NO_UPDATE_CHECK: "1" },
  });
  expect(r.exitCode, `${r.stdout.toString()}\n${r.stderr.toString()}`).toBe(0);
  return r.stdout.toString();
}

test("gw saves the counted segment only at explicit Gate A, including after a revision", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Save a segment of existing companies", { id: "segment-01" });
  const name = "acme/segment-01";
  const dir = playDir(t.f, ref);
  gw("segment", "run", name);
  const show = JSON.parse(gw("segment", "show", name, "--json"));
  expect(show).toMatchObject({ deliverable: "segment", stage: "gate_a", status: "gate", next: { review: ["spec.md", "segment.json", "segment-count.json"] } });
  expect(existsSync(join(dir, "segment-saved.json"))).toBe(false);
  expect(stageCells(loadPlay(t.f, ref))).toEqual(["✓", "–", "–", "✓", "–", "⛨", "–", "–", "–", "–", "–", "–"]);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Revise", approveReplan: true })).toThrow(/explicit approval/);
  unlinkSync(join(dir, "segment-count.json"));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/segment-count.json is missing/);
  gw("segment", "reject", name, "--gate", "A", "--comment", "Review the filter again", "--no-run");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "spec", status: "ready" });
  gw("segment", "run", name);
  gw("segment", "approve", name, "--gate", "A");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "done" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, "segment-saved.json"), "utf8")).id).toBeTruthy();
  expect(existsSync(join(dir, "build.json"))).toBe(false);
}, 30_000);

test("gw publishes the tested group after explicit Gate B, without publishing its parent", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Create a reusable domain-normalization function", { id: "function-01" });
  const name = "acme/function-01";
  const dir = playDir(t.f, ref);
  writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify({ audiencesAvailable: false }));
  gw("function", "run", name);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  gw("function", "approve", name, "--gate", "A");
  const show = JSON.parse(gw("function", "show", name, "--json"));
  expect(show).toMatchObject({ deliverable: "function", stage: "gate_b", status: "gate" });
  expect(show.next.review).toContain("build.json");
  expect(existsSync(join(dir, "published.json"))).toBe(false);
  expect(loadPlay(t.f, ref).attempts.map((a) => a.stage)).toEqual(["decompose", "spec", "build", "verify"]);
  gw("function", "approve", name, "--gate", "B");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "publish", status: "done" });
  const out = JSON.parse(readFileSync(join(dir, "published.json"), "utf8"));
  expect(out.functionId).toBeTruthy();
  expect(out.functionId).not.toBe(out.sourceWorkflowId);
  expect(readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8")).not.toContain('"args":["workflows","publish"');
}, 30_000);

test("native specs retry and then stop when they omit a client standard", async () => {
  t = tempFactory();
  setStandard(t.f, "acme", { key: "domain.format", rule: "Trim and lowercase domains" });
  for (const kind of ["function", "segment"]) {
    const ref = createPlay(t.f, "acme", kind);
    const p = await advance(t.f, ref, { runner: new ScriptedRunner(kind) });
    expect(p).toMatchObject({ stage: "spec", status: "manual", deliverable: kind });
    expect(p.attempts.slice(-2).map((a) => a.outcome)).toEqual(["flawed", "flawed"]);
    expect(p.statusMessage).toContain("Standards");
    expect(() => resetForRetry(t.f, ref, "clarify")).toThrow(/earlier stage/);
  }
});

test("function Gate A is bound to its spec and reopens at Spec, not Plan", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "reusable function");
  const runner = new ScriptedRunner("function");
  await advance(t.f, ref, { runner });
  expect(runPersonAction(t.f, ref, ["workflows", "groups", "publish-as-function", "wf_demo", "grp_demo"], true).stderr).toContain("function_publish_denied");
  const contract = join(playDir(t.f, ref), "contract.json");
  const good = readFileSync(contract, "utf8");
  writeFileSync(contract, "{}");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/Cannot approve the function contract/);
  writeFileSync(contract, good);
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  t.f.config.clay = "live";
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  t.f.config.clay = "twin";
  appendFileSync(join(playDir(t.f, ref), "spec.md"), "\nChange the function's interface.");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect((await advance(t.f, ref, { runner })).status).toBe("blocked");
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: "Confirm interface", approve: true })).toThrow(/explicit approval/);
  reopenGate(t.f, ref, { gate: "A", comment: "Confirm interface" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "spec", status: "ready" });
});

test("a signed state from before native routes still uses all workflow stages", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "An existing workflow");
  const path = join(playDir(t.f, ref), "state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  delete state.deliverable;
  writeFileSync(path, JSON.stringify(signRecord(t.f.root, state)));
  expect(loadPlay(t.f, ref).deliverable).toBe("workflow");
  expect(pipelineFor(loadPlay(t.f, ref).deliverable).map((s) => s.id)).toEqual([
    "decompose", "clarify", "research", "spec", "plan", "gate_a", "build", "verify", "audit", "gate_b", "publish", "document",
  ]);
});

test("a standalone routine stays manual rather than building a workflow or function", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Register a routine");
  const fixture = new ScriptedRunner("function");
  const p = await advance(t.f, ref, {
    runner: {
      name: "routine",
      async runStage(ctx) {
        const result = await fixture.runStage(ctx);
        const path = join(ctx.dir, "breakdown.json");
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), requestType: "routine" }));
        return result;
      },
    },
  });
  expect(p).toMatchObject({ deliverable: "routine", stage: "decompose", status: "manual" });
  expect(p.attempts).toHaveLength(1);
});
