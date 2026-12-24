import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { AuditRecord, Breakdown, BuildRecord, PlanDelta, Prereqs, QuestionsFile, Verification } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** ORCHID-733: what the stage-file schemas read as the one thing it can mean, and what they still refuse. */

setDefaultTimeout(120_000);

let t: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

const PLANNED_EDGE = "| Find similar companies | tool | Suppression check |";

/**
 * A real play lost Build's first attempt to a contract whose pathNode names the trigger, and its second to a new
 * connection written `"node": "A -> B"`. Both in one build: the plan leaves out the connection Build then makes.
 */
async function replay(pathNode: string, delta: Record<string, unknown>, step?: string) {
  t = tempFactory();
  const f = t.f;
  const scripted = new ScriptedRunner("lookalikes");
  const edit = (ctx: StageContext, file: string, change: (text: string) => string) => {
    const before = readFileSync(join(ctx.dir, file), "utf8");
    const after = change(before);
    expect(after).not.toBe(before);
    writeFileSync(join(ctx.dir, file), after);
  };
  const runner: Runner = {
    name: "replay",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "spec") edit(ctx, "contract.json", (s) => s.replace('"pathNode": "Suppression check"', `"pathNode": ${JSON.stringify(pathNode)}`));
      if (ctx.stage === "plan") edit(ctx, "plan.md", (s) => s.replace(PLANNED_EDGE, PLANNED_EDGE.replace("Suppression check", "—")));
      if (ctx.stage === "plan" && step) edit(ctx, "plan.md", (s) => s.replace(/^1\. Trigger:.*$/m, step));
      if (ctx.stage === "build") edit(ctx, "build.json", (s) => {
        const build = JSON.parse(s) as { planDeltas: unknown[] };
        return JSON.stringify({ ...build, planDeltas: [...build.planDeltas, delta] });
      });
      return r;
    },
  };
  const ref = createPlay(f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(f, ref, { runner });
  acceptAllDefaults(f, ref);
  const planned = await advance(f, ref, { runner });
  if (planned.stage !== "gate_a") return { play: planned, dir: playDir(f, ref) };
  decideGate(f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  return { play: await advance(f, ref, { runner, maxSteps: 20 }), dir: playDir(f, ref) };
}

const reason = "the plan's table left out the check every company passes";

describe("a contract that names the trigger and a connection written `A -> B`, in one build (fixes 1 and 2)", () => {
  test("Build and Verify pass on the first attempt", async () => {
    const { play, dir } = await replay("Closed won trigger", { kind: "edge-added", node: "Find similar companies -> Suppression check", reason });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    for (const stage of ["plan", "build", "verify"]) expect({ stage, outcomes: play.attempts.filter((a) => a.stage === stage).map((a) => a.outcome) }).toEqual({ stage, outcomes: ["success"] });
    // The connection is recorded with its reason, for the person at Gate B.
    const recorded = (JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as { planGraph: { differences: string[] } }).planGraph.differences;
    expect(recorded.filter((d) => d.includes(reason))).toHaveLength(1);
  });

  test("so does the name only the plan's trigger step gives it: what Plan accepts, Build and Verify accept", async () => {
    const step = "1. Trigger (audience_scheduled): Weekly closed-won seeds. Mondays 08:00 America/New_York.";
    const { play, dir } = await replay("Weekly closed-won seeds", { kind: "edge-added", node: "Find similar companies -> Suppression check", reason }, step);
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    for (const stage of ["plan", "build", "verify"]) expect({ stage, outcomes: play.attempts.filter((a) => a.stage === stage).map((a) => a.outcome) }).toEqual({ stage, outcomes: ["success"] });
    expect((JSON.parse(readFileSync(join(dir, "verification.json"), "utf8")) as { verdicts: { id: string; status: string }[] }).verdicts.find((v) => v.id === "A1")!.status).toBe("passed");
  });

  test("the reversed connection still stops Build, with the JSON to write", async () => {
    const { play } = await replay("closed-won", { kind: "edge-added", node: "Suppression check -> Find similar companies", reason });
    expect(play).toMatchObject({ stage: "build", status: "manual" });
    expect(JSON.stringify(play)).toContain("edge-added");
    expect(play.attempts.filter((a) => a.stage === "build").every((a) => a.outcome === "flawed")).toBe(true);
  });

  test("a trigger the plan doesn't have stops at Plan, before anything is built", async () => {
    const { play } = await replay("Closed lost trigger", { kind: "edge-added", node: "Find similar companies -> Suppression check", reason });
    expect(play).toMatchObject({ stage: "plan", status: "manual" });
    expect(play.attempts.some((a) => a.stage === "build")).toBe(false);
  });
});

describe("a number, a digit string or one item (fix 4)", () => {
  const audience = (expectedCount: unknown) => Prereqs.safeParse({ audiences: [{ entityType: "companies", name: "[GREENWARE] cut", description: "d", query: "count from companies", filter: { type: "GroupOp", combinationMode: "And", items: [] }, expectedCount }] });

  test("expectedCount as a number is that number written out", () => {
    const r = audience(40);
    expect(r.success && r.data.audiences[0]!.expectedCount).toBe("40");
    expect(audience("~40").success).toBe(true);
    for (const bad of [{ min: 40 }, [40], true, null]) expect({ bad, ok: audience(bad).success }).toEqual({ bad, ok: false });
  });

  test("round as digits, one unknown and one planDelta", () => {
    const question = { id: "Q1", question: "Which?", why: "w", source: "human", default: "d", priority: "P1", status: "open" };
    const round = (r: unknown) => QuestionsFile.safeParse({ round: r, questions: [question] });
    const plain = round(1);
    expect(plain.success).toBe(true);
    expect(round("1").data).toEqual(plain.data!);
    for (const bad of ["first", "1.5", "0", "", null]) expect({ bad, ok: round(bad).success }).toEqual({ bad, ok: false });
    expect(Breakdown.shape.unknowns.parse("Which CRM stage means won?")).toEqual(["Which CRM stage means won?"]);
    for (const bad of ["none", "", null, 3]) expect({ bad, ok: Breakdown.shape.unknowns.safeParse(bad).success }).toEqual({ bad, ok: false });
    const one = { kind: "node-added", node: "Score", reason: "r" };
    expect(BuildRecord.shape.planDeltas.parse(one)).toEqual([one] as PlanDelta[]);
    expect(BuildRecord.shape.planDeltas.safeParse("added Score").success).toBe(false);
    expect(PlanDelta.safeParse({ kind: "edge-changed", node: "A -> B", reason: "r" }).success).toBe(false);
  });

  test("ids, statuses and limits are still written exactly", () => {
    const verdict = { snapshotId: "wfs_1", realRecordsTested: 3, verdicts: [{ id: "A1", status: "passed", evidence: "x" }] };
    expect(Verification.safeParse(verdict).success).toBe(true);
    expect(Verification.safeParse({ ...verdict, snapshotId: 1 }).success).toBe(false);
    expect(Verification.safeParse({ ...verdict, creditsUsed: "3" }).success).toBe(false);
    expect(Verification.safeParse({ ...verdict, verdicts: [{ ...verdict.verdicts[0], status: "Passed" }] }).success).toBe(false);
    expect(Verification.safeParse({ ...verdict, verdicts: verdict.verdicts[0] }).success).toBe(false);
  });

  test("realRecordsTested never fails the file: the engine counts it (fix 8)", () => {
    for (const said of [3, "3", "about three", undefined, null, -1]) expect({ said, ok: Verification.safeParse({ snapshotId: "wfs_1", realRecordsTested: said, verdicts: [{ id: "A1", status: "passed", evidence: "x" }] }).success }).toEqual({ said, ok: true });
  });
});

describe("an audit finding's area is a label (fix 12)", () => {
  const parse = (finding: Record<string, unknown>) => AuditRecord.safeParse({ verdict: "pass", findings: [{ area: "credits", severity: "suggestion", finding: "f", ...finding }] });

  test("reliability is its own area; any other word is kept in the text of an `other` finding", () => {
    expect(parse({ area: "reliability" }).data?.findings[0]).toMatchObject({ area: "reliability", finding: "f" });
    expect(parse({ area: "Safety" }).data?.findings[0]).toMatchObject({ area: "safety", finding: "f" });
    expect(parse({ area: "Data freshness", finding: "stale rows" }).data?.findings[0]).toMatchObject({ area: "other", finding: "Data freshness: stale rows" });
  });

  test("severity stays strict, and a finding needs an area", () => {
    for (const bad of [{ severity: "Blocker" }, { severity: "major" }, { severity: undefined }, { area: undefined }, { area: " " }, { area: 3 }, { finding: undefined }, { area: "latency", severity: "critical" }]) expect({ bad, ok: parse(bad).success }).toEqual({ bad, ok: false });
  });
});
