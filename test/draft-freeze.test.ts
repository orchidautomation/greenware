import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "../src/clay/classes.ts";
import { clayx, EXIT_DENIED } from "../src/clay/clayx.ts";
import { snapshotOf } from "../src/core/checks.ts";
import { draftDrift } from "../src/core/freeze.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, refString, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import { reportHash, verifyRunEvidence } from "../src/core/verify-evidence.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");

async function toGateA(plan?: (ctx: StageContext) => Promise<void>) {
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  const planner: Runner = {
    name: "planner",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "plan") await plan?.(ctx);
      return r;
    },
  };
  await advance(t.f, ref, { runner: planner });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  return ref;
}

const opts = (ref: { client: string; id: string }, stage: "build" | "verify" | "human" | "publish") =>
  ({ factory: t.f, client: loadClient(t.f, "acme"), stage, play: ref, mode: "twin" as const });

async function toGateB() {
  const ref = await toGateA();
  const play = await advance(t.f, ref, { runner: scripted });
  expect(play.stage).toBe("gate_b");
  const snap = snapshotOf(t.f, ref)!;
  return { ref, snap };
}

const errorCode = (stderr: string) => (JSON.parse(stderr.trim().split("\n").at(-1)!) as { error: { code: string } }).error.code;

describe("Verify holds no draft-editing class (GREE-16 #3, #9, #10; GREE-14 #9)", () => {
  test("classify: test-data add is its own class; delete, trigger and node edits stay build", () => {
    expect(classify(["workflows", "test-data", "add", "wf_1", "--rows", "r.json"]).cls).toBe("testdata");
    expect(classify(["workflows", "test-data", "seed", "wf_1"]).cls).toBe("spend");
    expect(classify(["workflows", "test-data", "list", "wf_1"]).cls).toBe("read");
    for (const path of [["nodes", "update"], ["triggers", "update"], ["triggers", "create"], ["test-data", "delete"], ["nodes", "delete"]]) {
      expect(classify(["workflows", ...path, "wf_1"]).cls).toBe("build");
    }
  });

  test("a workflow update is a build edit for the name, description, budget and failure handling; anything else is gated", () => {
    expect(classify(["workflows", "update", "wf_1", "--name", "x", "--description", "y"]).cls).toBe("build");
    expect(classify(["workflows", "update", "wf_1", "--name=x"]).cls).toBe("build");
    for (const flag of [["--budget-id", "b_1"], ["--on-node-failure", "continue_empty"], ["--on-node-failure=continue_empty"], ["--clear-on-node-failure"]]) {
      expect(classify(["workflows", "update", "wf_1", ...flag]).cls).toBe("build");
    }
    for (const flag of [["--type", "play"], ["--input", "x.json"]]) {
      expect(classify(["workflows", "update", "wf_1", ...flag]).cls).toBe("gated");
    }
  });

  test("Verify can run test-data add and seed but no draft edit; Build keeps its edits", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    const wf = snap.workflowId;
    const trg = (clayx(["workflows", "triggers", "list", "--workflow-id", wf], opts(ref, "build")).json as { data: { id: string }[] }).data[0]!.id;
    const denied = [
      ["workflows", "nodes", "update", wf, "nd_x", "--input", "{}"],
      ["workflows", "triggers", "update", trg, "--input", '{"batchProcessing":null}'],
      ["workflows", "update", wf, "--name", "renamed"],
      ["workflows", "update", wf, "--budget-id", "b_roomy"],
    ];
    for (const args of denied) {
      const r = clayx(args, opts(ref, "verify"));
      expect(r.exitCode).toBe(EXIT_DENIED);
      expect(errorCode(r.stderr)).toBe("stage_permission_denied");
    }
    expect(clayx(["workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"domain":"extra.example"}}]'], opts(ref, "verify")).exitCode).toBe(0);
    expect(clayx(["workflows", "update", wf, "--name", "renamed"], opts(ref, "build")).exitCode).toBe(0);
    for (const flag of [["--budget-id", "b_roomy"], ["--on-node-failure", "continue_empty"]]) {
      expect(clayx(["workflows", "update", wf, ...flag], opts(ref, "build")).exitCode).toBe(0);
      expect(clayx(["workflows", "update", wf, ...flag], opts(ref, "human")).exitCode).toBe(EXIT_DENIED);
    }
  }, 60_000);
});

describe("trigger settings are recorded at Build and compared at Gate B and Publish (GREE-16 #3)", () => {
  test("a settings-only trigger edit takes no snapshot (as live), so only the recorded settings catch it", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    expect(Object.keys(snap.triggerSettings ?? {})).toHaveLength(1);
    const wf = snap.workflowId;
    const trg = Object.keys(snap.triggerSettings!)[0]!;
    expect(clayx(["workflows", "triggers", "update", trg, "--input", '{"batchProcessing":null}'], opts(ref, "build")).exitCode).toBe(0);
    const latest = (clayx(["workflows", "snapshots", "list", wf], opts(ref, "build")).json as { data: { id: string }[] }).data[0]!.id;
    expect(latest).toBe(snap.snapshotId);
    expect(() => decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" })).toThrow(/trigger .* changed after Build: batchProcessing/);
  }, 60_000);

  test("a trigger edited after Gate B is approved blocks Publish, and gw next names the way out", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" });
    const trg = Object.keys(snap.triggerSettings!)[0]!;
    clayx(["workflows", "triggers", "update", trg, "--input", '{"scheduleConfig":{"type":"hourly"}}'], opts(ref, "build"));
    const play = await advance(t.f, ref, { runner: scripted });
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain(`trigger ${trg} changed after Build: scheduleConfig`);
    expect(() => readFileSync(join(playDir(t.f, ref), "published.json"))).toThrow();
    expect(nextStep(t.f, play)).toMatchObject({ action: "reopen", needsHuman: true, command: expect.stringContaining("--gate B") });
  }, 60_000);

  test("an unedited draft publishes", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" });
    expect((await advance(t.f, ref, { runner: scripted })).status).toBe("done");
  }, 60_000);
});

describe("budget and failure handling: Build sets them, the signed snapshot records them (D4)", () => {
  const budgeted: Runner = {
    name: "budgeted",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "build") {
        const wf = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).workflowId as string;
        clayx(["workflows", "update", wf, "--budget-id", "b_roomy"], opts(ctx.play, "build"));
        clayx(["workflows", "update", wf, "--on-node-failure", "continue_empty"], opts(ctx.play, "build"));
      }
      return r;
    },
  };

  test("what Build sets is recorded and approved, and a later change is caught at Gate B and Publish", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const play = await advance(t.f, ref, { runner: budgeted });
    expect(play.stage).toBe("gate_b");
    const snap = snapshotOf(t.f, ref)!;
    expect(snap.workflowSettings).toMatchObject({ budgetId: "b_roomy", onNodeFailure: "continue_empty" });
    expect(clayx(["workflows", "update", snap.workflowId, "--budget-id", "b_other"], opts(ref, "build")).exitCode).toBe(0);
    expect(() => decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" })).toThrow(/workflow's settings changed after Build: budgetId "b_roomy" → "b_other"/);
    expect(clayx(["workflows", "update", snap.workflowId, "--budget-id", "b_roomy"], opts(ref, "build")).exitCode).toBe(0);
    decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" });
    clayx(["workflows", "update", snap.workflowId, "--clear-on-node-failure"], opts(ref, "build"));
    const blocked = await advance(t.f, ref, { runner: scripted });
    expect(blocked.status).toBe("blocked");
    expect(blocked.statusMessage).toContain("onNodeFailure");
  }, 120_000);
});

describe("a play from before the freeze is sent through Build once, not dead-ended", () => {
  test("Gate B refuses with the command that records the freeze, Build records it, and the play publishes", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    const dir = playDir(t.f, ref);
    const rewrite = (file: string, change: (record: Record<string, unknown>) => void) => {
      const { mac: _mac, ...record } = JSON.parse(readFileSync(join(dir, file), "utf8"));
      change(record);
      writeFileSync(join(dir, file), JSON.stringify(signRecord(t.f.root, record)));
    };
    rewrite("snapshot.json", (r) => {
      delete r.triggerSettings;
      delete r.workflowSettings;
      delete r.draftNodes;
    });
    rewrite("setup.json", (r) => {
      delete r.audienceFilters;
    });
    expect(loadSetup(t.f, ref)!.audienceFilters).toEqual({});
    savePlay(t.f, { ...loadPlay(t.f, ref), verifiedReportHash: reportHash(t.f, ref) });

    expect(draftDrift(t.f, ref, "publish").join(" ")).toContain("gw reopen acme/lookalikes-01 --gate B");
    let refusal = "";
    try {
      decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" });
    } catch (e) {
      refusal = (e as Error).message;
    }
    expect(refusal).toContain("predates the draft freeze");
    const command = refusal.match(/gw reject \S+ --gate B --to build --comment "[^"]+"/)![0];
    expect(command).toContain("acme/lookalikes-01");

    decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "build", comment: "record the draft freeze" });
    const again = await advance(t.f, ref, { runner: scripted });
    expect(again.stage).toBe("gate_b");
    expect(Object.keys(snapshotOf(t.f, ref)!.triggerSettings ?? {})).toHaveLength(1);
    expect(snapshotOf(t.f, ref)!.workflowSettings).toBeDefined();
    const setup = loadSetup(t.f, ref)!;
    for (const key of Object.keys(setup.audiences)) expect(setup.audienceFilters[key]).toBeDefined();

    decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" });
    expect((await advance(t.f, ref, { runner: scripted })).status).toBe("done");
  }, 180_000);
});

describe("Gate A's audience filters are frozen (GREE-16 #4)", () => {
  const everything = '{"type":"GroupOp","combinationMode":"And","items":[]}';

  test("a stage can't replace the filter of a setup audience, but may still rename it", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const id = Object.values(loadSetup(t.f, ref)!.audiences)[0]!;
    for (const stage of ["build", "verify"] as const) {
      const r = clayx(["audiences", "update", id, "--filter", everything], opts(ref, stage));
      expect(r.exitCode).toBe(EXIT_DENIED);
      expect(errorCode(r.stderr)).toBe("segment_denied");
      expect(r.stderr).toContain("Gate A approved");
    }
  }, 60_000);

  test("a filter changed outside the stages is caught at Gate B and again at Publish", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    const [key, id] = Object.entries(loadSetup(t.f, ref)!.audiences)[0]!;
    expect(loadSetup(t.f, ref)!.audienceFilters[key]).toBeDefined();
    expect(clayx(["audiences", "update", id, "--filter", everything], opts(ref, "human")).exitCode).toBe(0);
    expect(() => decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" })).toThrow(/filter of .* no longer matches the cut Gate A approved/);
    // ORCHID-231: Build may not change a Gate A cut, so the refusal hands the person the command that restores it,
    // and following it is enough: no Gate B rejection (and no second Build and Verify spend) is needed.
    let message = "";
    try {
      decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("never by Build");
    const restore = new RegExp(`\`gw clay --client acme audiences update ${id} --filter '([^']+)'\``).exec(message);
    expect(restore).not.toBeNull();
    expect(clayx(["audiences", "update", id, "--filter", restore![1]!], opts(ref, "human")).exitCode).toBe(0);
    expect(() => decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" })).not.toThrow();
  }, 60_000);

  test("a filter changed after Gate B is approved blocks Publish", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    const id = Object.values(loadSetup(t.f, ref)!.audiences)[0]!;
    decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" });
    clayx(["audiences", "update", id, "--filter", everything], opts(ref, "human"));
    const play = await advance(t.f, ref, { runner: scripted });
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain("no longer matches the cut Gate A approved");
    // The next step is the person's restore and a retry, not a Gate B reopen that would send Build to fix what it may not touch.
    const step = nextStep(t.f, play);
    expect(step.command).toBe(`gw retry ${refString(ref)}`);
    expect(step.reason).toContain("no stage may change it back");
  }, 60_000);
});

describe("workflow Verify confirms the draft it tested (GREE-16 #9, GREE-14 #9)", () => {
  test("a draft that moved on during Verify fails the stage check instead of reaching Gate B", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    clayx(["workflows", "nodes", "update", snap.workflowId, JSON.parse(readFileSync(join(playDir(t.f, ref), "build.json"), "utf8")).nodes[0].id, "--input", '{"description":"edited after the snapshot"}'], opts(ref, "build"));
    const errors = await verifyRunEvidence(t.f, loadPlay(t.f, ref));
    expect(errors.join(" ")).toContain("The draft changed during Verify");
  }, 60_000);

  test("live runs get names no snapshot, so a cited run counts only when runs list --snapshot-id returns it", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    expect(await verifyRunEvidence(t.f, loadPlay(t.f, ref))).toEqual([]);
    const get = clayx(["workflows", "runs", "get", JSON.parse(readFileSync(join(playDir(t.f, ref), "verification.json"), "utf8")).runs[0].runId], opts(ref, "verify"));
    expect(get.json).not.toHaveProperty("snapshotId");
    const dir = playDir(t.f, ref);
    const report = JSON.parse(readFileSync(join(dir, "verification.json"), "utf8"));
    const other = clayx(["workflows", "runs", "list", snap.workflowId, "--snapshot-id", "snap_other"], opts(ref, "verify")).json as { data: unknown[] };
    expect(other.data).toEqual([]);
    expect(report.runs.length).toBeGreaterThan(0);
  }, 60_000);
});

describe("the go-live pass applies exactly golive.md (GREE-14 #2)", () => {
  async function toGoLive(golive: string, build?: (ctx: StageContext) => Promise<void>) {
    const ref = await toGateA(async (ctx) => writeFileSync(join(ctx.dir, "golive.md"), golive));
    const goLiveBuild: Runner = {
      name: "golive",
      runStage: async (ctx) => {
        const r = await scripted.runStage(ctx);
        if (ctx.stage === "build" && ctx.play.goLive === "applying") await build?.(ctx);
        return r;
      },
    };
    return { ref, play: await advance(t.f, ref, { runner: goLiveBuild, maxSteps: 20 }) };
  }

  test("changing a node golive.md doesn't name fails Build with the node named in the error", async () => {
    t = tempFactory();
    const { play } = await toGoLive("- Suppression check: description → 'production'\n");
    expect(play.stage).toBe("build");
    expect(play.attempts.at(-1)?.errors.join(" ")).toMatch(/go-live changed node .*Find similar companies.*golive.md does not name/);
  }, 60_000);

  test("adding a node fails even when golive.md is otherwise satisfied", async () => {
    t = tempFactory();
    const { play } = await toGoLive("- Find similar companies: description → 'Go-live read-back fixture'\n", async (ctx) => {
      const wf = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).workflowId as string;
      const trg = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).nodes[0].id as string;
      clayx(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Paid enrich", incomingEdges: [{ sourceNode: trg }] })], opts(refOf(ctx), "build"));
    });
    expect(play.attempts.at(-1)?.errors.join(" ")).toContain("go-live added node");
  }, 60_000);

  test("a named edit passes, and Gate B says which draft was tested", async () => {
    t = tempFactory();
    const { ref, play } = await toGoLive("- Find similar companies: description → 'Go-live read-back fixture'\n");
    expect(play.stage).toBe("gate_b");
    expect(play.goLive).toBe("done");
    expect(play.statusMessage).toContain(`tested draft was ${play.testedDraft?.snapshotId}`);
    expect(snapshotOf(t.f, ref)?.snapshotId).not.toBe(play.testedDraft?.snapshotId);
  }, 60_000);
});

function refOf(ctx: StageContext) {
  return { client: ctx.play.client, id: ctx.play.id };
}
