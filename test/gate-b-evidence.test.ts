import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confirmedLines } from "../src/core/confirmed.ts";
import { unverifiedCoverage } from "../src/core/coverage.ts";
import { acceptFindings, advance, resetForRetry } from "../src/core/engine.ts";
import { gateBCoverage, gateHash, isGateApproved, loadApproval } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { currentRulings } from "../src/core/rulings.ts";
import { gateBReport, gateReviewLines } from "../src/core/review.ts";
import { PlayState } from "../src/core/schemas.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { validateStage } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");
const functionRunner = new ScriptedRunner("function");

type Override = (ctx: StageContext, built: { ok: boolean; error?: string }) => void | Promise<unknown>;
/** The scripted runner, with a stage's own output rewritten after it runs. */
function rewriting(base: ScriptedRunner, over: Partial<Record<string, Override>>): Runner {
  return { name: "rewriting", runStage: async (ctx) => {
    const built = await base.runStage(ctx);
    await over[ctx.stage]?.(ctx, built);
    return built;
  } };
}

const readJson = (ref: PlayRef, name: string) => JSON.parse(readFileSync(join(playDir(t.f, ref), name), "utf8"));
const writeJson = (ctx: StageContext, name: string, value: unknown) => writeFileSync(join(ctx.dir, name), JSON.stringify(value));

async function toGateA(opts: { gold: boolean }) {
  t = tempFactory({ gold: opts.gold });
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, opts.gold ? { gate: "A", decision: "approved" } : { gate: "A", decision: "approved", waiveGold: "No holdout" });
  return ref;
}

/** Verify's first run: the named verdicts fail and need a person. */
const failing = (ids: string[], onFirstRunOnly = true): Override => {
  let runs = 0;
  return (ctx) => {
    if (onFirstRunOnly && runs++ > 0) return;
    const v = JSON.parse(readFileSync(join(ctx.dir, "verification.json"), "utf8"));
    v.verdicts = v.verdicts.map((x: { id: string }) => (ids.includes(x.id) ? { ...x, status: "failed", needsHuman: true, fix: "Decide it", evidence: "could not be tested: no gold rows" } : x));
    writeJson(ctx, "verification.json", v);
  };
};

describe("Gate B counts every verdict that isn't a pass (GREE-14 #3)", () => {
  test("failed verdicts count toward maxUnverifiedShare, so the same evidence can't change label to change the gate", () => {
    const verdicts = (failed: number, unverified: number) => Array.from({ length: 10 }, (_, i) => ({ id: "A" + i, status: i < failed ? ("failed" as const) : i < failed + unverified ? ("unverified" as const) : ("passed" as const) }));
    expect(unverifiedCoverage(verdicts(0, 1), 0.15).requiresAcceptance).toBe(false);
    expect(unverifiedCoverage(verdicts(1, 1), 0.15)).toMatchObject({ failedIds: ["A0"], unverifiedIds: ["A1"], requiresAcceptance: true });
    expect(unverifiedCoverage(verdicts(3, 0), 0.3).requiresAcceptance).toBe(false);
    expect(unverifiedCoverage(verdicts(4, 0), 0.3).requiresAcceptance).toBe(true);
  });

  test("an accepted failed assertion publishes only with --accept-failed, and Gate B says it failed", async () => {
    const ref = await toGateA({ gold: true });
    const all = ["A1", "A2", "A3", "A4"];
    const runner = rewriting(scripted, { verify: failing(all) });
    let play = await advance(t.f, ref, { runner, maxSteps: 30 });
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    acceptFindings(t.f, ref, { comment: "We have no gold yet, go ahead", by: "sam" });
    play = await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    expect(gateBCoverage(t.f, ref)).toMatchObject({ failedIds: all, unverifiedIds: [], requiresAcceptance: false, requiresFailedAcceptance: true });
    expect(play.statusMessage).toContain("4 failed (accepted): A1, A2, A3, A4");
    expect(play.statusMessage).toContain('--accept-failed "Accepted although failed: A1, A2, A3, A4" and --ack-no-standards (no client standards apply) required');
    expect(gateBReport(t.f, play).coverage?.failedIds).toEqual(all);

    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", by: "pat", ackNoStandards: true })).toThrow("--accept-failed");
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptFailed: " ", ackNoStandards: true })).toThrow("--accept-failed");
    decideShown(t.f, ref, { gate: "B", decision: "approved", by: "pat", acceptFailed: "Pilot only; the gold arrives next month", ackNoStandards: true, asIs: true });
    expect(loadApproval(t.f, ref, "B")?.acceptFailed).toBe("Pilot only; the gold arrives next month");
  }, 60_000);
});

describe("a holdout waived at Gate A can't publish on a bare approve (GREE-13 #13, GREE-17 sibling note)", () => {
  test("1 of 4 unverified is under the share, but the waived holdout still needs --accept-unverified", async () => {
    const ref = await toGateA({ gold: false });
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    expect(gateBCoverage(t.f, ref)).toMatchObject({ unverifiedIds: ["A2"], exceedsShare: false, waivedHoldoutIds: ["A2"], requiresAcceptance: true });
    expect(play.statusMessage).toContain("holdout A2 had no gold data at Gate A");
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow(/A2 is a holdout whose gold data was missing at Gate A, so it didn't pass/);
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Pilot without a backtest", ackNoStandards: true });
    expect(loadApproval(t.f, ref, "B")?.acceptUnverified).toBe("Pilot without a backtest");
  }, 60_000);

  test("ORCHID-244: thin gold that leaves a holdout unverified still requires --accept-unverified at Gate B without a Gate A waiver", async () => {
    const ref = await toGateA({ gold: true });
    // Replace gold/closed_won.csv with 3 domains that don't match Verify's test rows, so A2 is UNVERIFIED even though Gate A didn't waive gold.
    writeFileSync(join(t.f.root, "clients", "acme", "gold", "closed_won.csv"), "domain,close_date\nnomatch1.example,2026-11-01\nnomatch2.example,2026-11-02\nnomatch3.example,2026-11-03\n");
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    expect(loadApproval(t.f, ref, "A")?.waiveGold).toBeUndefined();
    expect(gateBCoverage(t.f, ref)).toMatchObject({ unverifiedIds: ["A2"], exceedsShare: false, waivedHoldoutIds: [], unverifiedHoldoutIds: ["A2"], requiresAcceptance: true });
    expect(play.statusMessage).toContain("holdout A2 did not pass");
    expect(play.statusMessage).toContain('--accept-unverified "Accepted without confirmation on real records: A2" and --ack-no-standards (no client standards apply) required');
    const review = gateReviewLines(t.f, play, "B").map((l) => l.text).join("\n");
    expect(review).toContain("A2 is a holdout that did not pass");
    expect(review).toContain("insufficient matching gold/closed_won.csv rows");
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow(/A2 is a holdout that did not pass \(insufficient matching gold\/closed_won\.csv rows/);
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Gold export had non-overlapping accounts; pilot approved", ackNoStandards: true });
    expect(loadApproval(t.f, ref, "B")?.acceptUnverified).toBe("Gold export had non-overlapping accounts; pilot approved");
  }, 60_000);
});

describe("Audit can't say pass with a blocker, and audit.json is bound to Gate B (GREE-14 #4)", () => {
  const blocker = { area: "safety", severity: "blocker", finding: "HTTP node posts to the client's CRM with no approval branch", fix: "add one" };

  test("pass with a blocker is a validation error, so the Audit attempt is flawed and never reaches Gate B", async () => {
    const ref = await toGateA({ gold: true });
    const runner = rewriting(scripted, { audit: (ctx) => writeJson(ctx, "audit.json", { verdict: "pass", findings: [blocker] }) });
    const play = await advance(t.f, ref, { runner, maxSteps: 30 });
    expect(play).toMatchObject({ stage: "audit", status: "manual" });
    const errors = play.attempts.filter((a) => a.stage === "audit").flatMap((a) => a.errors);
    expect(errors.join(" ")).toContain('the verdict is "pass" but a finding is a blocker');
    writeFileSync(join(playDir(t.f, ref), "audit.json"), JSON.stringify({ verdict: "changes_requested", findings: [blocker] }));
    expect(validateStage("audit", playDir(t.f, ref), t.f.config, "acme/lookalikes-01", "workflow")).toEqual([]);
  }, 60_000);

  test("editing audit.json after the approval voids it, and changes the hash Gate B signs", async () => {
    const ref = await toGateA({ gold: true });
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    const before = gateHash(t.f, ref, "B");
    decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
    expect(isGateApproved(t.f, ref, "B")).toBe(true);
    const audit = readJson(ref, "audit.json");
    writeFileSync(join(playDir(t.f, ref), "audit.json"), JSON.stringify({ ...audit, findings: [...audit.findings, blocker] }));
    expect(gateHash(t.f, ref, "B")).not.toBe(before);
    expect(isGateApproved(t.f, ref, "B")).toBe(false);
  }, 60_000);
});

describe("--fix is sent to Build until a later passing run clears it (GREE-14 #6, GREE-17 #15)", () => {
  const noopBuild: Runner = { name: "no-op build", runStage: async (ctx) => (ctx.stage === "build" ? { ok: true } : scripted.runStage(ctx)) };

  test("a fix loop is a checkpoint: a Build that changes nothing fails, and the ruling is never shown as fixed", async () => {
    const ref = await toGateA({ gold: true });
    const runner = rewriting(scripted, { verify: failing(["A1"]) });
    let play = await advance(t.f, ref, { runner, maxSteps: 30 });
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    play = acceptFindings(t.f, ref, { comment: "Hold them; fix it", by: "sam", fix: ["a1"] });
    expect(play).toMatchObject({ stage: "build", gateFeedback: { buildPending: true } });
    expect(play.fixed).toMatchObject([{ finding: "A1", stage: "verify", state: "sent", snapshotId: snapshotOf(t.f, play)?.snapshotId }]);

    play = await advance(t.f, ref, { runner: noopBuild, maxSteps: 3 });
    expect(play).toMatchObject({ stage: "build", status: "manual" });
    expect(play.attempts.filter((a) => a.stage === "build").at(-1)?.errors.join(" ")).toContain("No Clay changes");
    expect(loadPlay(t.f, ref).fixed?.[0]?.state).toBe("sent");

    resetForRetry(t.f, ref);
    play = await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    const snapshot = snapshotOf(t.f, play)!.snapshotId;
    expect(play.fixed?.[0]).toMatchObject({ finding: "A1", state: "fixed", fixedAt: snapshot });
    expect(play.statusMessage).toContain("1 fixed on a person's ruling, confirmed by a later passing run");
    expect(currentRulings(t.f, play).fixed).toHaveLength(1);
  }, 120_000);

  test("every automatic loop back to Build needs a real change too", async () => {
    const ref = await toGateA({ gold: true });
    let runs = 0;
    const runner = rewriting(scripted, { verify: (ctx) => {
      if (runs++ > 0) return;
      const v = JSON.parse(readFileSync(join(ctx.dir, "verification.json"), "utf8"));
      v.verdicts[0] = { ...v.verdicts[0], status: "failed", fix: "Score against 20, not 60", evidence: "threshold unreachable" };
      writeJson(ctx, "verification.json", v);
    } });
    let play = await advance(t.f, ref, { runner, maxSteps: 2 });
    expect(play).toMatchObject({ stage: "build", gateFeedback: { buildPending: true } });
    play = await advance(t.f, ref, { runner: noopBuild, maxSteps: 3 });
    expect(play.attempts.filter((a) => a.stage === "build").at(-1)?.errors.join(" ")).toContain("No Clay changes");
  }, 120_000);
});

describe("accepted and fixed entries belong to a snapshot (GREE-14 #6, GREE-17 #15)", () => {
  test("a ruling made on one draft isn't shown as applying to the next draft Gate B approves", async () => {
    const ref = await toGateA({ gold: true });
    const runner = rewriting(scripted, { verify: failing(["A1"]) });
    await advance(t.f, ref, { runner, maxSteps: 30 });
    acceptFindings(t.f, ref, { comment: "No holdout data yet; the rest of the contract passes", by: "sam" });
    let play = await advance(t.f, ref, { runner, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    const first = snapshotOf(t.f, play)!.snapshotId;
    expect(play.accepted).toMatchObject([{ finding: "A1", snapshotId: first }]);
    expect(play.statusMessage).toContain("1 finding accepted by a person");
    expect(currentRulings(t.f, play).accepted).toHaveLength(1);

    decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Rebuild the scoring node" });
    play = await advance(t.f, ref, { runner, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    expect(snapshotOf(t.f, play)!.snapshotId).not.toBe(first);
    expect(play.statusMessage).not.toContain("accepted by a person");
    expect(play.statusMessage).toContain("1 earlier ruling on other drafts not carried");
    const report = gateBReport(t.f, play);
    expect(report.accepted).toEqual([]);
    expect(report.otherRulings).toBe(1);
    expect(play.accepted).toHaveLength(1);
  }, 120_000);

  test("plays recorded before rulings were structured still load, as unkeyed rulings", () => {
    t = tempFactory();
    const state = loadPlay(t.f, createPlay(t.f, "acme", "legacy"));
    const play = PlayState.parse({ ...state, accepted: ["Verify A1: x (sam: ok)"], fixed: ["Audit F2: y (sam: fix)"] });
    expect(play.accepted).toMatchObject([{ stage: "verify", text: "Verify A1: x (sam: ok)", snapshotId: null }]);
    expect(play.fixed).toMatchObject([{ stage: "audit", state: "sent", snapshotId: null }]);
  });
});

describe("function and routine plays take the same evidence rules (D8)", () => {
  async function toFunctionGateB(gold: boolean, runner: Runner = functionRunner) {
    t = tempFactory({ gold });
    const ref = createPlay(t.f, "acme", "Normalize incoming domains as a reusable function", { id: "function-01" });
    expect((await advance(t.f, ref, { runner: functionRunner })).stage).toBe("gate_a");
    return { ref, advanceToB: () => advance(t.f, ref, { runner }) };
  }

  test("Gate A names the missing holdout data, and --waive-gold is now accepted for functions", async () => {
    const { ref } = await toFunctionGateB(false);
    expect(loadPlay(t.f, ref).statusMessage).toContain("no gold data (");
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "No labeled domains" });
    expect(loadApproval(t.f, ref, "A")?.waiveGold).toBe("No labeled domains");
  }, 60_000);

  test("Gate B enforces the unverified share and the waived holdout, with --accept-unverified recorded", async () => {
    const { ref, advanceToB } = await toFunctionGateB(true);
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    const play = await advanceToB();
    expect(play.stage).toBe("gate_b");
    expect(gateBCoverage(t.f, ref)).toMatchObject({ unverifiedIds: ["A3"], requiresAcceptance: true });
    expect(play.statusMessage).toContain('--accept-unverified "Accepted without confirmation on real records: A3" required');
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved" })).toThrow("1/3");
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "No holdout rows exist" });
    expect(loadApproval(t.f, ref, "B")?.acceptUnverified).toBe("No holdout rows exist");
  }, 60_000);

  test("a pass without the configured real rows through its node is a flawed Verify, and a passed holdout needs its gold data", async () => {
    const lax = rewriting(functionRunner, { verify: (ctx) => {
      const v = JSON.parse(readFileSync(join(ctx.dir, "verification.json"), "utf8"));
      v.verdicts = v.verdicts.map((x: { id: string }) => ({ id: x.id, status: "passed", evidence: "I tested it" }));
      writeJson(ctx, "verification.json", v);
    } });
    const { ref, advanceToB } = await toFunctionGateB(false, lax);
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "No labeled domains" });
    const play = await advanceToB();
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    const errors = play.attempts.filter((a) => a.stage === "verify").flatMap((a) => a.errors).join(" ");
    expect(errors).toContain("cites 0 distinct verified real rows on its path; a pass needs 3");
    expect(errors).toContain("gold/closed_won.csv");
  }, 60_000);
});

describe("both gates print the Clay mode and the workspace (deferred from M3)", () => {
  test("Gate A and Gate B reviews lead with the mode and the pinned workspace", async () => {
    const ref = await toGateA({ gold: true });
    // Gate B says what was confirmed on real records before anything else (ORCHID-782).
    const first = (gate: "A" | "B") => gateReviewLines(t.f, loadPlay(t.f, ref), gate)[gate === "B" ? confirmedLines(t.f, loadPlay(t.f, ref)).length : 0]!.text;
    expect(first("A")).toContain("Clay: twin");
    expect(first("A")).toContain("workspace ws_demo");
    await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    expect(first("B")).toContain("Clay: twin");
    expect(first("B")).toContain("workspace ws_demo");
    // Build signs what the built steps show about opt-outs, and Gate B says it (ORCHID-792).
    expect(snapshotOf(t.f, ref)!.optOuts).toEqual({ tested: { fields: [], lists: [] }, live: { fields: [], lists: [] } });
    expect(gateReviewLines(t.f, loadPlay(t.f, ref), "B").filter((l) => l.text.startsWith("Opt-outs: "))).toEqual([{ text: expect.stringContaining("Greenware can't tell which opt-out field or list this play uses"), tone: "warn" }]);
    t.f.config.clay = "live";
    expect(first("B")).toContain("Clay: live");
    expect(first("B")).toContain("real workspace");
  }, 60_000);
});
