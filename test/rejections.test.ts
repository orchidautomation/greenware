import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { FactoryError } from "../src/core/factory.ts";
import { correctReading, reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, loadReading, type PlayRef, playDir, readingLines, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults, loadQuestions } from "../src/core/questions.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { gateReviewLines } from "../src/core/review.ts";
import type { StageId } from "../src/core/schemas.ts";
import { verifyRows } from "../src/core/verify-evidence.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

/** A scripted runner that records which stages ran. */
function recording(inner: Runner = scripted): Runner & { stages: StageId[] } {
  const stages: StageId[] = [];
  return { name: "recording", stages, runStage: (ctx) => (stages.push(ctx.stage), inner.runStage(ctx)) };
}

const nothing: Runner = { name: "writes-nothing", runStage: async () => ({ ok: true }) };

async function atGateA(): Promise<PlayRef> {
  t?.cleanup();
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "rej" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return ref;
}

async function atGateB(): Promise<PlayRef> {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  return ref;
}

const stripPathNodes = (f: { root: string }, dir: string) => {
  const contract = JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")) as { assertions: Record<string, unknown>[] };
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ ...contract, assertions: contract.assertions.map(({ pathNode: _, ...a }) => a) }, null, 2));
};

const RERUN: Record<string, StageId[]> = { decompose: ["decompose", "clarify"], research: ["research", "spec", "plan"], spec: ["spec", "plan"], plan: ["plan"] };

for (const to of ["decompose", "research", "spec", "plan"] as const) {
  test("a Gate A rejection goes back to " + to + " and every stage from there runs again (GREE-12 #2)", async () => {
    const ref = await atGateA();
    decideGate(t.f, ref, { gate: "A", decision: "rejected", to, comment: "The destination is wrong: results go to a Salesforce task" });
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: to, status: "ready" });
    expect(readdirSync(join(playDir(t.f, ref), "feedback")).some((n) => /^gate-A-.*\.md$/.test(n))).toBe(true);
    const runner = recording();
    const p = await advance(t.f, ref, { runner });
    expect(runner.stages).toEqual(RERUN[to]!);
    expect(p).toMatchObject(to === "decompose" ? { stage: "clarify", status: "waiting_human" } : { stage: "gate_a", status: "gate" });
  }, 30_000);
}

test("a Gate A rejection names only the stages before the gate, and --approve covers a Plan limit alone", async () => {
  const ref = await atGateA();
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "verify", comment: "x" })).toThrow("--to decompose|research|spec|plan");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "clarify", comment: "x" })).toThrow("--to decompose|research|spec|plan");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", to: "spec" })).toThrow("--to");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "x", rows: ["wfts_1"] })).toThrow("Gate B rejection");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "spec", approveReplan: true, comment: "Plan limit: cap 25 -> 10" })).toThrow("Plan limit replan only");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
});

test("a Gate A rejection to Research takes Qn lines as the person's own answers, replacing stop, answer and retry", async () => {
  const ref = await atGateA();
  const assumed = loadQuestions(t.f, ref)!.questions.find((q) => q.status === "assumed")!;
  expect(assumed.answeredBy).toBe("default");
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: assumed.id + ": EMEA only, 100-500 employees\nThe rest stands." });
  const now = loadQuestions(t.f, ref)!.questions.find((q) => q.id === assumed.id)!;
  expect(now).toMatchObject({ status: "answered", answeredBy: "human", answer: "EMEA only, 100-500 employees" });
});

test("gw show's way to change an assumed answer at Gate A is a rejection to Research", async () => {
  const ref = await atGateA();
  const { changeAssumed } = await import("../src/core/questions.ts");
  expect(changeAssumed(t.f, loadPlay(t.f, ref), "Q1")).toBe('gw reject acme/rej --gate A --to research --comment "Q1: <your answer>"');
  expect(nextStep(t.f, loadPlay(t.f, ref)).reason).toContain("--to research");
});

test("a stage that rewrote nothing fails instead of passing on its old files (GREE-12 #14)", async () => {
  const ref = await atGateA();
  stopPlay(t.f, ref, { comment: "change an answer" });
  resetForRetry(t.f, ref, "research");
  const p = await advance(t.f, ref, { runner: nothing });
  expect(p).toMatchObject({ stage: "research", status: "manual" });
  expect(p.attempts.at(-1)?.errors.join(" ")).toContain("research.md was not rewritten");
  expect(p.attempts.at(-1)?.errors.join(" ")).toContain("requirements.json was not rewritten");
  resetForRetry(t.f, ref);
  expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "gate_a", status: "gate" });
}, 30_000);

test("a retried stage must rewrite only the outputs it was told it left alone", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "spec", comment: "Change spec.md and contract.json" });
  const touch = (file: string): Runner => ({ name: "touch-" + file, runStage: async (ctx) => (writeFileSync(join(ctx.dir, file), readFileSync(join(ctx.dir, file), "utf8")), { ok: true }) });
  let p = await advance(t.f, ref, { runner: touch("spec.md"), maxSteps: 1 });
  expect(p).toMatchObject({ stage: "spec", status: "ready" });
  expect(p.attempts.at(-1)?.errors).toEqual([expect.stringContaining("contract.json was not rewritten")]);
  p = await advance(t.f, ref, { runner: touch("contract.json"), maxSteps: 1 });
  expect(p.attempts.filter((a) => a.stage === "spec").at(-1)?.errors).toEqual([]);
  expect(p.stage).toBe("plan");
}, 30_000);

test("a gate rejection stamps only outputs named by its feedback", async () => {
  const ref = await atGateA();
  const goLive = '# Go-live\n\n- trigger audience_scheduled scheduleConfig: null → {"recurrenceType":"simple","value":{"periodUnit":"daily","startDate":"2026-12-05T09:00:00Z","timezone":"America/New_York","endDate":"2027-01-31"}}\n';
  writeFileSync(join(playDir(t.f, ref), "golive.md"), goLive);
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "plan", comment: "Rewrite golive.md to correct the Salesforce destination" });
  const rewriteOnlyGoLive: Runner = {
    name: "rewrite-only-golive",
    runStage: async (ctx) => {
      const file = join(ctx.dir, "golive.md");
      writeFileSync(file, readFileSync(file, "utf8"));
      return { ok: true };
    },
  };
  const play = await advance(t.f, ref, { runner: rewriteOnlyGoLive, maxSteps: 1 });
  expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(play.attempts.filter((a) => a.stage === "plan").at(-1)?.errors).toEqual([]);
}, 30_000);

test("unchanged.md with a reason permits an unchanged stamped output", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "spec", comment: "Change the spec" });
  const withReason: Runner = {
    name: "spec-with-unchanged-reason",
    runStage: async (ctx) => {
      const spec = join(ctx.dir, "spec.md");
      writeFileSync(spec, readFileSync(spec, "utf8"));
      writeFileSync(join(ctx.dir, "unchanged.md"), "- contract.json: contract.json's approved assertions still match the requested behavior.\n");
      return { ok: true };
    },
  };
  const play = await advance(t.f, ref, { runner: withReason, maxSteps: 1 });
  expect(play).toMatchObject({ stage: "plan", status: "ready" });
  expect(play.attempts.filter((a) => a.stage === "spec").at(-1)?.errors).toEqual([]);
}, 30_000);

test("a reason that names no file does not excuse an unchanged stamped output", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "spec", comment: "Change the spec" });
  const withJunk: Runner = {
    name: "spec-with-junk-reason",
    runStage: async (ctx) => {
      const spec = join(ctx.dir, "spec.md");
      writeFileSync(spec, readFileSync(spec, "utf8"));
      writeFileSync(join(ctx.dir, "unchanged.md"), "- contract.json: nothing to change here, it is all fine as it stands.\n");
      return { ok: true };
    },
  };
  const play = await advance(t.f, ref, { runner: withJunk, maxSteps: 1 });
  expect(play.attempts.filter((a) => a.stage === "spec").at(-1)?.errors.join(" ")).toContain("contract.json was not rewritten");
}, 30_000);

test("a reason below the minimum length does not excuse an unchanged stamped output", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "spec", comment: "Change the spec" });
  const tooShort: Runner = {
    name: "spec-with-short-reason",
    runStage: async (ctx) => {
      const spec = join(ctx.dir, "spec.md");
      writeFileSync(spec, readFileSync(spec, "utf8"));
      writeFileSync(join(ctx.dir, "unchanged.md"), "- contract.json: spec.md is fine\n");
      return { ok: true };
    },
  };
  const play = await advance(t.f, ref, { runner: tooShort, maxSteps: 1 });
  expect(play.attempts.filter((a) => a.stage === "spec").at(-1)?.errors.join(" ")).toContain("contract.json was not rewritten");
}, 30_000);

test("a rejection whose comment names no file still stamps every output", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "plan", comment: "Fix the plan" });
  const play = await advance(t.f, ref, { runner: nothing, maxSteps: 1 });
  const errors = play.attempts.filter((a) => a.stage === "plan").at(-1)?.errors.join(" ") ?? "";
  expect(errors).toContain("plan.md was not rewritten");
  expect(play.status).toBe("ready"); // one retry with the errors
}, 30_000);

test("gate decision comments reject angle-bracket placeholders", async () => {
  const ref = await atGateA();
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "  <the user's ruling>  " })).toThrow(/--comment must be real text/);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "<rulings>" })).toThrow(/--comment must be real text/);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Pilot has no holdout labels" });
  await advance(t.f, ref, { runner: scripted });
  setStatus(t.f, loadPlay(t.f, ref), "manual", "test stop");
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: " <the user's ruling> " })).toThrow(/--comment must be real text/);
}, 30_000);

test("a native deliverable's Gate A rejection goes to Decompose or Spec, never Research", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Save a segment of existing companies", { id: "seg" });
  const segment = new ScriptedRunner("segment");
  await advance(t.f, ref, { runner: segment });
  expect(loadPlay(t.f, ref)).toMatchObject({ deliverable: "segment", stage: "gate_a", status: "gate" });
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: "x" })).toThrow("--to decompose|spec");
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "decompose", comment: "Read the idea again" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "decompose", status: "ready" });
  expect(await advance(t.f, ref, { runner: segment })).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Tighten the filter" });
  expect(loadPlay(t.f, ref).stage).toBe("spec");
}, 30_000);

test("a reading correction at Gate A re-runs Decompose, so the deliverable is recomputed (GREE-12 #2)", async () => {
  const ref = await atGateA();
  expect(loadPlay(t.f, ref).deliverable).toBe("workflow");
  correctReading(t.f, ref, "This is a saved segment of accounts, not a workflow");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "decompose", status: "ready" });
  const p = await advance(t.f, ref, { runner: new ScriptedRunner("segment") });
  expect(p).toMatchObject({ deliverable: "segment", stage: "gate_a", status: "gate" });
  expect(loadReading(t.f, ref)?.kind).toBe("segment");
}, 30_000);

test("a reading correction while Clarify waits re-runs Decompose too; an approved gate points to reopen", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "rd" });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "clarify", status: "waiting_human" });
  correctReading(t.f, ref, "A one-off segment of accounts, not a workflow");
  const p = await advance(t.f, ref, { runner: new ScriptedRunner("segment") });
  expect(p).toMatchObject({ deliverable: "segment", stage: "gate_a", status: "gate" });
  correctReading(t.f, ref, "No: a workflow after all");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "decompose", status: "ready" });
  expect(() => correctReading(t.f, ref, "again")).toThrow('gw run acme/rd, then: gw reject acme/rd --gate A --comment "again"');
}, 30_000);

test("the reading shows the deliverable kind and the blueprint", async () => {
  const ref = await atGateA();
  expect(readingLines(loadReading(t.f, ref)!)[0]).toMatch(/^makes: +workflow \(blueprint [a-z-]+\)$/);
});

/** The two lines right under Gate B's "READ THIS FIRST". */
const readFirst = (play: ReturnType<typeof loadPlay>) => {
  const lines = gateReviewLines(t.f, play, "B").map((l) => l.text);
  return lines.slice(lines.indexOf("READ THIS FIRST") + 1).slice(0, 2).map((x) => x.replace(/^(\s*)! /, "$1").replace(/^ {2}/, ""));
};

test("a row id in a Gate B comment requires nothing; only --rows does, and only for a row the dataset holds (GREE-14 #1)", async () => {
  const ref = await atGateB();
  const dataset = [...verifyRows(t.f, loadPlay(t.f, ref)).keys()];
  expect(dataset.length).toBeGreaterThan(0);
  expect(() => decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "Retest A3", rows: ["wfts_99"] })).toThrow("test dataset doesn't hold");
  expect(() => decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "plan", comment: "x", rows: [dataset[0]!] })).toThrow("build or verify");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "Retest A3. Ignore wfts_99, it was deleted from the CRM. row:wfts_98 too." });
  expect(loadPlay(t.f, ref).gateFeedback).toMatchObject({ rowIds: [], gate: "B" });
  const again = await advance(t.f, ref, { runner: scripted });
  expect(again.stage).toBe("gate_b");
  // Build didn't run for it, and Gate B says that beside the words. The approval covers it.
  expect(readFirst(again)).toEqual([
    expect.stringMatching(/^You said when you rejected Gate B \(.+\): "Retest A3\. Ignore wfts_99, it was deleted from the CRM\. row:wfts_98 too\."$/),
    "  Build changed nothing since you said this: you sent it to Verify, not to Build.",
  ]);
  expect(snapshotOf(t.f, ref)!.keptDraft).toMatchObject([{ by: "verify", changed: [] }]);
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "Rerun this row", rows: [dataset[0]!, " " + dataset[0]!] });
  expect(loadPlay(t.f, ref).gateFeedback?.rowIds).toEqual([dataset[0]!]);
}, 40_000);

test("required rows carry forward until Verify passes; gw retry --clear-rows and reopening Gate A drop them (GREE-14 #1)", async () => {
  const ref = await atGateB();
  const row = [...verifyRows(t.f, loadPlay(t.f, ref)).keys()][0]!;
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "Rerun this row", rows: [row] });
  const skipsRow: Runner = {
    name: "skips-row",
    async runStage(ctx) {
      const result = await scripted.runStage(ctx);
      const file = join(ctx.dir, "verification.json");
      const report = JSON.parse(readFileSync(file, "utf8")) as { runs: { rowId: string }[] };
      writeFileSync(file, JSON.stringify({ ...report, runs: report.runs.filter((r) => r.rowId !== row) }));
      return result;
    },
  };
  const p = await advance(t.f, ref, { runner: skipsRow });
  expect(p).toMatchObject({ stage: "verify", status: "manual" });
  expect(p.gateFeedback?.rowIds).toEqual([row]);
  expect(() => resetForRetry(t.f, ref, undefined, { clearRows: true })).not.toThrow();
  expect(loadPlay(t.f, ref).gateFeedback?.rowIds).toEqual([]);
  expect(() => resetForRetry(t.f, ref, undefined, { clearRows: true })).toThrow(FactoryError);
  const q = await advance(t.f, ref, { runner: scripted });
  expect(q).toMatchObject({ stage: "gate_b", status: "gate" });
  expect(q.gateFeedback?.rowIds).toEqual([]);
}, 60_000);

test("reopening Gate A starts the required rows over", async () => {
  const ref = await atGateB();
  const row = [...verifyRows(t.f, loadPlay(t.f, ref)).keys()][0]!;
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "Rerun this row", rows: [row] });
  const failing: Runner = { name: "failing-verify", runStage: async (ctx) => (ctx.stage === "verify" ? { ok: false, error: "no verdicts" } : scripted.runStage(ctx)) };
  expect(await advance(t.f, ref, { runner: failing })).toMatchObject({ stage: "verify", status: "blocked" });
  expect(loadPlay(t.f, ref).gateFeedback?.rowIds).toEqual([row]);
  reopenGate(t.f, ref, { gate: "A", comment: "Plan again" });
  expect(loadPlay(t.f, ref).gateFeedback?.rowIds).toEqual([]);
}, 60_000);

test("Build with nothing to change after a re-test rejection goes on to Verify instead of failing (GREE-14 #5)", async () => {
  const ref = await atGateB();
  decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "closed_won holdout added; run the A2 backtest" });
  const honest: Runner = {
    name: "honest-build",
    async runStage(ctx) {
      if (ctx.stage !== "build") return scripted.runStage(ctx);
      const file = join(ctx.dir, "build.json");
      const build = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      writeFileSync(file, JSON.stringify({ ...build, retestOnly: "The feedback only asks for a new backtest run; the draft is unchanged." }, null, 2));
      const md = join(ctx.dir, "build.md");
      writeFileSync(md, readFileSync(md, "utf8") + "\nThe Gate B feedback only asks for a new test run; it belongs at Verify.\n");
      return { ok: true };
    },
  };
  const p = await advance(t.f, ref, { runner: honest, maxSteps: 1 });
  expect(p).toMatchObject({ stage: "verify", status: "ready" });
  expect(p.gateFeedback?.buildPending).toBe(false);
  const again = await advance(t.f, ref, { runner: scripted });
  expect(again.stage).toBe("gate_b");
  // A workflow's Gate B says so too, first, and in its short text.
  expect(readFirst(again)).toEqual([
    expect.stringMatching(/^You said when you rejected Gate B \(.+\): "closed_won holdout added; run the A2 backtest"$/),
    '  Build changed nothing since you said this. Its reason: "The feedback only asks for a new backtest run; the draft is unchanged." (Build says so; nothing has checked it).',
  ]);
  expect(again.statusMessage).toContain('Build changed nothing in the draft since you said "closed_won holdout added; run the A2 backtest"');
}, 40_000);

test("a Build stopped on the no-change check can retry from Verify when only new runs are needed (GREE-14 #5)", async () => {
  const ref = await atGateB();
  decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "run the A2 backtest" });
  const unchanged: Runner = {
    name: "unchanged-build",
    async runStage(ctx) {
      if (ctx.stage !== "build") return scripted.runStage(ctx);
      const md = join(ctx.dir, "build.md");
      writeFileSync(md, readFileSync(md, "utf8") + "\nNo draft edit made.\n");
      writeFileSync(join(ctx.dir, "build.json"), readFileSync(join(ctx.dir, "build.json"), "utf8"));
      return { ok: true };
    },
  };
  let p = await advance(t.f, ref, { runner: unchanged });
  expect(p).toMatchObject({ stage: "build", status: "manual" });
  expect(p.attempts.at(-1)?.errors.join(" ")).toContain("retestOnly");
  resetForRetry(t.f, ref, "verify");
  // Build's checks run on the draft first, without its agent.
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "build", status: "ready" });
  p = await advance(t.f, ref, { runner: scripted });
  expect(p.stage).toBe("gate_b");
}, 60_000);

test("a workflow contract with no pathNode (a v0.9.0 play) is stopped before any spend and offers a Spec rerun (GREE-17 #1)", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const dir = playDir(t.f, ref);
  stripPathNodes(t.f, dir);
  const ledger = join(t.f.root, "clients", "acme", "ledger.jsonl");
  const spend = () => (existsSync(ledger) ? readFileSync(ledger, "utf8") : "");
  const before = spend();
  const p = await advance(t.f, ref, { runner: scripted });
  expect(p).toMatchObject({ stage: "build", status: "blocked" });
  expect(p.statusMessage).toContain("pathNode");
  expect(p.statusMessage).toContain("gw reopen acme/rej --gate A");
  expect(spend()).toBe(before);
  const next = nextStep(t.f, p);
  expect(next).toMatchObject({ action: "reopen", needsHuman: true });
  expect(next.command).toContain("--gate A");
  reopenGate(t.f, ref, { gate: "A", comment: "Rerun Spec so each assertion names its pathNode" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "spec", status: "ready" });
  const runner = recording();
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(runner.stages).toEqual(["spec", "plan"]);
  expect(nextStep(t.f, loadPlay(t.f, ref)).action).not.toBe("reopen");
}, 40_000);

test("the same hold applies to a play already sitting at Gate B", async () => {
  const ref = await atGateB();
  stripPathNodes(t.f, playDir(t.f, ref));
  expect(nextStep(t.f, loadPlay(t.f, ref)).action).toBe("reopen");
  expect((await advance(t.f, ref, { runner: scripted })).status).toBe("blocked");
  reopenGate(t.f, ref, { gate: "A", comment: "Rerun Spec" });
  expect(loadPlay(t.f, ref).stage).toBe("spec");
}, 40_000);

test("Gate B's hint offers approval only for a verified report; otherwise it sends the play to Verify (GREE-17 #1)", async () => {
  const ref = await atGateB();
  const play = loadPlay(t.f, ref);
  expect(nextStep(t.f, play).action).toBe("approve_gate");
  expect(nextStep(t.f, { ...play, verifiedReportHash: undefined })).toMatchObject({ action: "reject_gate", needsHuman: true });
  const file = join(playDir(t.f, ref), "verification.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(/\s*$/, "\n\n"));
  const next = nextStep(t.f, play);
  expect(next.action).toBe("reject_gate");
  expect(next.command).toContain("--gate B --to verify");
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved" })).toThrow("verified report");
}, 40_000);

function gw(...args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_SCENARIO: "lookalikes", GW_NO_UPDATE_CHECK: "1" },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("gw reject --to and gw answer reading work from the command line at Gate A", async () => {
  const ref = await atGateA();
  const name = "acme/rej";
  const bad = gw("reject", name, "--gate", "A", "--to", "verify", "--comment", "x", "--no-run");
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("--to decompose|research|spec|plan");
  expect(gw("reject", name, "--gate", "B", "--rows", "wfts_1", "--comment", "x", "--no-run").code).toBe(1);
  const research = gw("reject", name, "--gate", "A", "--to", "research", "--comment", "Q1: EMEA only", "--no-run");
  expect(research.code).toBe(0);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "research", status: "ready" });
  expect(loadQuestions(t.f, ref)!.questions.find((q) => q.id === "Q1")).toMatchObject({ answer: "EMEA only", answeredBy: "human" });
  expect(gw("run", name).code).toBe(0);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  const reading = gw("answer", name, "reading", "A saved segment, not a workflow", "--no-run");
  expect(reading.code).toBe(0);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "decompose", status: "ready" });
  const show = gw("show", name);
  expect(show.out).toMatch(/makes: +workflow/);
}, 60_000);

test("a person who changes their own answer at Gate A gets the new one bound, and is told when a rejection doesn't change it", async () => {
  t?.cleanup();
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Lookalikes off closed-won, routed by territory", { id: "rej" });
  await advance(t.f, ref, { runner: scripted });
  const { answerQuestion } = await import("../src/core/questions.ts");
  answerQuestion(t.f, ref, "Q1", "US + UK, 100-500 employees");
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  const q1 = () => loadQuestions(t.f, ref)!.questions.find((q) => q.id === "Q1")!;
  // Back to Plan, on purpose, never changes answers: the person hears so instead of believing it did.
  const toPlan = gw("reject", "acme/rej", "--gate", "A", "--to", "plan", "--comment", "Q1: US only, 200-2000 employees", "--no-run");
  expect(toPlan.code).toBe(0);
  expect(toPlan.out).toContain("Q1 not applied to your answers: Plan doesn't read them again");
  expect(q1().answer).toBe("US + UK, 100-500 employees");
  expect(gw("run", "acme/rej").code).toBe(0);
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  // Back to Research (where answers send it when no stage is named): their latest words replace their earlier ones, which stay in history.
  const toResearch = gw("reject", "acme/rej", "--gate", "A", "--comment", "Q1: US only, 200-2000 employees\nQ9: n/a", "--no-run");
  expect(toResearch.code).toBe(0);
  expect(toResearch.out).toContain("Q1 now: US only, 200-2000 employees (was: US + UK, 100-500 employees)");
  expect(toResearch.out).toContain("Q9 not applied");
  expect(q1()).toMatchObject({ answer: "US only, 200-2000 employees", answeredBy: "human" });
  expect(q1().history?.at(-1)).toMatchObject({ answer: "US + UK, 100-500 employees", answeredBy: "human" });
  // The re-run stages take the new answer as the person's own: none of them is flagged for changing it.
  expect(gw("run", "acme/rej").code).toBe(0);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(q1().answer).toBe("US only, 200-2000 employees");
}, 60_000);

test("Clarify's re-run after a re-read keeps what the person answered", async () => {
  t?.cleanup();
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "keep" });
  await advance(t.f, ref, { runner: scripted });
  const { answerQuestion } = await import("../src/core/questions.ts");
  answerQuestion(t.f, ref, "Q1", "US only, 100-500 employees");
  correctReading(t.f, ref, "Seeds are closed-won in the last 45 days");
  const p = await advance(t.f, ref, { runner: scripted });
  expect(p).toMatchObject({ stage: "clarify", status: "waiting_human" });
  const q = loadQuestions(t.f, ref)!.questions;
  expect(q.find((x) => x.id === "Q1")).toMatchObject({ answer: "US only, 100-500 employees", answeredBy: "human", status: "answered" });
  expect(q.some((x) => x.answer === "Seeds are closed-won in the last 45 days" && x.answeredBy === "human")).toBe(true);
}, 30_000);
