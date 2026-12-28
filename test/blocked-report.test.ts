import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { forReader } from "../src/cli/next-words.ts";
import { advance, resetForRetry, runCurrentStage } from "../src/core/engine.ts";
import { reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, readEvents, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { recordPersonTodoDone } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideRead as decideGate, tempFactory, type TempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

async function atVerify(): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "blocked-report" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "Run Verify again" });
  return ref;
}

test("a fresh Verify blocked report stops once and gw retry runs the stage again", async () => {
  const ref = await atVerify();
  // A real blocked run left no valid Verify artifacts; the earlier successful pass's files don't count.
  for (const name of ["verification.md", "verification.json", "audit.md", "audit.json"]) rmSync(join(playDir(t.f, ref), name), { force: true });
  let runs = 0;
  const blocked: Runner = {
    name: "environment-blocker",
    runStage: async (ctx) => {
      runs++;
      writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({
        blocked: true,
        kind: "environment",
        blockedReason: "The required CLI version is unavailable",
        personAction: "Install the supported CLI version and rerun Verify",
      }));
      return { ok: true };
    },
  };
  const first = await runCurrentStage(t.f, ref, { runner: blocked });
  expect(first).toMatchObject({ stage: "verify", status: "blocked" });
  expect(first.statusMessage).toContain("Install the supported CLI version and rerun Verify");
  expect(first.attempts.filter((a) => a.stage === "verify").at(-1)?.outcome).toBe("blocked");
  expect(first.attempts.filter((a) => a.outcome === "flawed")).toHaveLength(0);
  resetForRetry(t.f, ref);
  const retried = await advance(t.f, ref, { runner: blocked, maxSteps: 1 });
  expect(retried.status).toBe("blocked");
  expect(runs).toBe(2);
  // The blocked attempt stays in the signed record: loadPlay verifies state.json's signature.
  const verifyAttempts = retried.attempts.filter((a) => a.stage === "verify").map((a) => [a.attempt, a.outcome]);
  expect(verifyAttempts).toEqual([[1, "success"], [2, "blocked"], [3, "blocked"]]);
  expect(retried.attempts.length).toBe(retried.attemptSeq);
  // The ledger agrees with the play's own count.
  const started = readEvents(t.f, ref).filter((e) => e.type === "stage.started");
  expect(started).toHaveLength(retried.attemptSeq);
  expect(started.at(-1)?.data.totalAttempt).toBe(retried.attemptSeq);
}, 30_000);

test("a blocked report on a valid artifact is refused, not a stop", async () => {
  const ref = await atVerify();
  const blocked: Runner = {
    name: "valid-verifier-that-blocks",
    runStage: async (ctx) => {
      writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({
        blocked: true,
        kind: "environment",
        blockedReason: "The required CLI version is unavailable",
        personAction: "Install the supported CLI version and rerun Verify",
      }));
      return { ok: true };
    },
  };
  // atVerify leaves the stage's own artifacts in place, so only blocked.json is new.
  const play = await runCurrentStage(t.f, ref, { runner: blocked });
  expect(play.status).toBe("ready");
  expect(play.attempts.at(-1)).toMatchObject({ stage: "verify", outcome: "flawed" });
  expect(play.attempts.at(-1)?.errors.join(" ")).toContain("artifacts are valid");
  expect(play.statusMessage).toContain("failed validation");
}, 30_000);

test("a blocked report on a to-do that isn't due before Build, or is recorded done, is refused", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "blocked-prereq" });
  const source = new ScriptedRunner("blocked-build");
  await advance(t.f, ref, { runner: source });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: source });
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["crm.attio"] });
  const blockedOn = (prereq: string): Runner => ({
    name: "prereq-blocker",
    runStage: async (ctx) => {
      writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({ blocked: true, kind: "person_todo", prereq, blockedReason: "It isn't there yet", personAction: "Set it up" }));
      return { ok: true };
    },
  });
  recordPersonTodoDone(t.f, ref, "crm.attio", {}); // so Build's agent runs
  const first = await runCurrentStage(t.f, ref, { runner: blockedOn("slack.channel") });
  expect(first.attempts.at(-1)).toMatchObject({ stage: "build", outcome: "flawed" });
  expect(first.attempts.at(-1)?.errors.join(" ")).toContain("slack.channel is due before go-live, not before Build");
  const second = await runCurrentStage(t.f, ref, { runner: blockedOn("crm.attio") });
  expect(second.attempts.at(-1)).toMatchObject({ stage: "build", outcome: "flawed" });
  expect(second.attempts.at(-1)?.errors.join(" ")).toContain("records it done");
}, 30_000);

test("a blocked report with a failed runner records both the agent's reason and the exit code", async () => {
  const ref = await atVerify();
  const failed: Runner = {
    name: "failed-after-report",
    runStage: async (ctx) => {
      writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({
        blocked: true,
        kind: "environment",
        blockedReason: "The required CLI version is unavailable",
        personAction: "Install the supported CLI version and rerun Verify",
      }));
      return { ok: false, error: "claude exited 17: connection reset" };
    },
  };
  const play = await runCurrentStage(t.f, ref, { runner: failed });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("The required CLI version is unavailable");
  expect(play.statusMessage).toContain("engine observed: claude exited 17");
  expect(play.attempts.at(-1)?.errors.join(" ")).toContain("claude exited 17");
}, 30_000);

test("a malformed blocked.json is a normal flawed validation attempt", async () => {
  const ref = await atVerify();
  const malformed: Runner = {
    name: "malformed-blocker",
    runStage: async (ctx) => {
      writeFileSync(join(ctx.dir, "blocked.json"), "{ blocked: true");
      return { ok: true };
    },
  };
  const play = await runCurrentStage(t.f, ref, { runner: malformed });
  expect(play).toMatchObject({ stage: "verify", status: "ready" });
  expect(play.attempts.at(-1)).toMatchObject({ outcome: "flawed" });
  expect(play.attempts.at(-1)?.errors.join(" ")).toContain("blocked.json is invalid JSON");
}, 30_000);

const report = (kind: string, more: object = {}) => JSON.stringify({ blocked: true, kind, blockedReason: "Look up in Audiences returns no deals", personAction: "Read the won deals from Salesforce, or sync a date to Clay", ...more });
/** The scripted agent, with what `then` does to the play folder once it is done. */
const after = (then: (dir: string) => void): Runner => ({ name: "scripted-then", runStage: async (ctx) => { const r = await scripted.runStage(ctx); then(ctx.dir); return r; } });

/** A play whose Build is next. */
async function atBuild(): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "plan-stop" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  return ref;
}

test("a Build that needs another plan stops though its draft is valid, and the next command sends the play back to Plan", async () => {
  const ref = await atBuild();
  const play = await advance(t.f, ref, { runner: after((dir) => writeFileSync(join(dir, "blocked.json"), report("plan"))), maxSteps: 1 });
  expect(play).toMatchObject({ stage: "build", status: "blocked", statusMessage: expect.stringContaining("Build blocked (plan): Look up in Audiences returns no deals") });
  const n = forReader(nextStep(t.f, loadPlay(t.f, ref)));
  expect(n).toMatchObject({ action: "reopen", command: 'gw reopen acme/plan-stop --gate A --comment "<your words: what the plan should use instead>"', needsHuman: true });
  expect(n.reason).toContain("a retry stops there again: reopen Gate A so Plan changes it, then approve again");
  expect(n.alternatives!.map((a) => a.command)).toEqual(["gw retry acme/plan-stop", "gw logs acme/plan-stop --json"]);
  // Any other kind of stop with a valid draft is still no stop.
  resetForRetry(t.f, ref);
  expect((await advance(t.f, ref, { runner: after((dir) => writeFileSync(join(dir, "blocked.json"), report("environment"))), maxSteps: 1 })).attempts.at(-1)).toMatchObject({ outcome: "flawed", errors: [expect.stringContaining("artifacts are valid")] });
}, 30_000);

test("a play sent back to Plan isn't stopped again by the old blocked.json, and one the new attempt writes still stops it", async () => {
  const ref = await atBuild();
  const file = join(playDir(t.f, ref), "blocked.json");
  await advance(t.f, ref, { runner: after((dir) => writeFileSync(join(dir, "blocked.json"), report("plan"))), maxSteps: 1 });
  const replanned = async () => {
    reopenGate(t.f, ref, { gate: "A", comment: "Read the won deals from Salesforce, read only" });
    await advance(t.f, ref, { runner: scripted });
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
  };
  await replanned();
  // What a real agent did with the file it found and couldn't delete: it wrote over it that nothing is blocked.
  let found: boolean | undefined;
  const tidy: Runner = { name: "tidies-up", runStage: async (ctx) => {
    if (existsSync(join(ctx.dir, "blocked.json"))) { found = true; writeFileSync(join(ctx.dir, "blocked.json"), '{"blocked": false}'); }
    return scripted.runStage(ctx);
  } };
  const built = await advance(t.f, ref, { runner: tidy, maxSteps: 1 });
  expect([found, built.stage, built.attempts.at(-1)!.outcome, existsSync(file)]).toEqual([undefined, "verify", "success", false]);

  // The same play, built once more: this time the attempt itself reports a stop.
  expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "gate_b", status: "gate" });
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "build", comment: "Build it again" });
  const stopped = await advance(t.f, ref, { runner: after((dir) => writeFileSync(join(dir, "blocked.json"), report("plan", { blockedReason: "A second reason" }))), maxSteps: 1 });
  expect(stopped).toMatchObject({ stage: "build", status: "blocked", statusMessage: expect.stringContaining("A second reason") });
  // The file is there for the person until the stage starts again.
  expect(readFileSync(file, "utf8")).toContain("A second reason");
}, 60_000);

test("only Build and Verify can say that the plan has to change", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "plan-early" });
  const play = await runCurrentStage(t.f, ref, { runner: { name: "early", runStage: async (ctx) => (writeFileSync(join(ctx.dir, "blocked.json"), report("plan")), { ok: true }) } });
  expect(play.attempts.at(-1)).toMatchObject({ stage: "decompose", outcome: "flawed", errors: [expect.stringContaining("only Build and Verify work from an approved plan")] });
}, 30_000);

test("a finding that only another plan settles leads with the command back to Plan, and any other with accepting it", async () => {
  const ref = await atVerify();
  const finding = (more: object): Runner => after((dir) => {
    const p = join(dir, "verification.json");
    const v = JSON.parse(readFileSync(p, "utf8"));
    Object.assign(v.verdicts[0], { status: "failed", needsHuman: true, evidence: "No customer has a renewal date", fix: "Choose where won-deal dates come from", ...more });
    writeFileSync(p, JSON.stringify(v));
  });
  const reopen = 'gw reopen acme/blocked-report --gate A --comment "<your words: what the plan should use instead>"', accept = 'gw accept acme/blocked-report --comment "<your words>"';
  const stop = async (more: object) => { const play = await runCurrentStage(t.f, ref, { runner: finding(more) }); expect(play).toMatchObject({ stage: "verify", status: "manual" }); return forReader(nextStep(t.f, loadPlay(t.f, ref))); };
  const n = await stop({ needsPlan: true });
  // Build can't fix it, so sending it to Build isn't offered.
  expect([n.command, n.alternatives!.map((a) => a.command)]).toEqual([reopen, [accept]]);
  expect(n.reason).toContain("reopen Gate A so Plan changes it, then approve again");
  resetForRetry(t.f, ref, "verify");
  expect((await stop({})).command).toBe(accept);
}, 60_000);
