/**
 * A to-do only a person can do, which Build needs (prereqs.json `external`, neededBy build): Gate A lists it as
 * something to do before approving, `gw approve` is refused until the person names it in --ack-todo, and a Build
 * that stops on it is a blocked stop (once, with the to-do and what to do), never a failed validation (GitHub #157).
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadResources } from "../src/clay/resources.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { writeJson } from "../src/core/fsutil.ts";
import { decideGate, loadApproval } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { BuildRecord } from "../src/core/schemas.ts";
import { loadSetup, recordPersonTodoDone } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_STAGE;
});

const TODO = "Create the Audiences News signal PAUSED in Clay, so Build can listen to it";

async function atGate(id: string, scenario = "blocked-build"): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  const runner = new ScriptedRunner(scenario);
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return ref;
}

/** A Build agent that writes the given build.json (and a build.md) and nothing else. */
function writesBuild(json: unknown): Runner {
  return {
    name: "scripted",
    async runStage(ctx: StageContext) {
      writeFileSync(join(ctx.dir, "build.json"), JSON.stringify(json));
      writeFileSync(join(ctx.dir, "build.md"), "## Blocked\n\nNo News signal.\n");
      return { ok: true };
    },
  };
}

const buildAttempts = (ref: PlayRef) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "build");

test("Gate A lists a pending to-do Build needs under 'do these before you approve', and a launch one as later", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-review");
  const lines = gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text);
  const heading = lines.findIndex((l) => l.startsWith("Do these before you approve, or Build will stop"));
  expect(heading).toBeGreaterThan(-1);
  expect(lines[heading + 1]).toBe(`  signal.news (Build needs it: approve with --ack-todo signal.news): ${TODO}`);
  expect(lines).toContain("  later, for a person (needed by launch): slack.channel: Create the #ae-lookalikes Slack channel");
  expect(lines.filter((l) => l.includes("slack.channel") && l.includes("before"))).toEqual([]);
  // The gate's status names it too, and next: carries a placeholder for the person's acknowledgement, never the key itself.
  expect(loadPlay(t.f, ref).statusMessage).toContain("Build needs a to-do only you can do: signal.news");
  const n = nextStep(t.f, loadPlay(t.f, ref));
  expect(n.action).toBe("approve_gate");
  expect(n.command).toContain('--ack-todo "<to-do 1, once the user has seen it>"');
  expect(n.command).not.toContain("--ack-todo signal.news");
  expect(n.reason).toContain("Build needs signal.news");
});

test("approving Gate A is refused while a to-do Build needs isn't acknowledged, before anything is created in Clay", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-refuse");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(
    `Gate A: Build needs a to-do only you can do, and stops without it: signal.news: ${TODO}. Do it before Build runs, and approve with --ack-todo signal.news`,
  );
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  expect(existsSync(join(playDir(t.f, ref), "setup.json"))).toBe(false);
  expect(loadResources(t.f, loadClient(t.f, "acme"))).toEqual([]);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
});

test("--ack-todo names exact pending Build to-dos, at a Gate A approval, by a person at the terminal", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-ack-rules");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["signal.nwes"] })).toThrow("--ack-todo names signal.nwes, which isn't a pending to-do Build needs (those are: signal.news)");
  // A launch to-do isn't Build's: naming it acknowledges nothing Build needs.
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["signal.news", "slack.channel"] })).toThrow("--ack-todo names slack.channel");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "replan the trigger on a schedule", ackTodos: ["signal.news"] })).toThrow("--ack-todo applies only to approving a workflow at Gate A.");
  process.env.GW_STAGE = "build";
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["signal.news"] })).toThrow("requires a person at the terminal");
  delete process.env.GW_STAGE;
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  expect(loadResources(t.f, loadClient(t.f, "acme"))).toEqual([]);
});

test("a standing --approve can't approve past a pending to-do Build needs", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-standing");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", approveReplan: true, comment: "Plan limit: cap 25 -> 10" })).toThrow(
    "--approve can't apply: Build needs a to-do only you can do (signal.news), which need your explicit --ack-todo",
  );
});

test("an acknowledged to-do is recorded, not marked done; Build that stops on it is blocked once, with the to-do and gw retry", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-blocked");
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["signal.news"] });
  expect(loadApproval(t.f, ref, "A")?.acknowledgedTodos).toEqual(["signal.news"]);
  const decided = readEvents(t.f, ref).filter((e) => e.type === "gate.decided").at(-1)!;
  expect((decided.data as { acknowledgedTodos?: string[] }).acknowledgedTodos).toEqual(["signal.news"]);
  expect(loadSetup(t.f, ref)!.external.find((x) => x.key === "signal.news")).toMatchObject({ status: "pending", value: null });

  const play = await advance(t.f, ref, { runner: new ScriptedRunner("blocked-build") });
  expect(play).toMatchObject({ stage: "build", status: "blocked" });
  expect(play.statusMessage).toBe(
    `Build stopped on your to-do signal.news. · do this: Create the Audiences News signal, paused, in Clay · Build says: No Audiences News signal exists in the workspace (gw clay signals list shows none), so the trigger has nothing to listen to · once it's done, record it with gw todo done acme/todo-blocked signal.news --value "<its value, if it has one>", then gw retry acme/todo-blocked runs Build again (build.md has the details)`,
  );
  expect(play.statusMessage).not.toContain("failed validation");
  // One agent run, recorded as a blocked stop: no retry with the errors.
  expect(buildAttempts(ref).map((a) => a.outcome)).toEqual(["blocked"]);
  expect(readEvents(t.f, ref).some((e) => e.type === "stage.retry")).toBe(false);
  expect(existsSync(join(playDir(t.f, ref), "snapshot.json"))).toBe(false);
  // Advancing again runs nothing: only the person moves it on.
  await advance(t.f, ref, { runner: new ScriptedRunner("blocked-build") });
  expect(buildAttempts(ref)).toHaveLength(1);
  // Not recorded yet: the user records it (with its value) first; a retry is the alternative.
  const n = nextStep(t.f, loadPlay(t.f, ref));
  expect(n).toMatchObject({ action: "record_todo", command: 'gw todo done acme/todo-blocked signal.news --value "<its value, e.g. the sig_ id, if it has one>"', needsHuman: true });
  expect(n.reason).toContain("Build stopped on your to-do signal.news; do this: Create the Audiences News signal, paused, in Clay");
  expect(n.reason).toContain("Only the user can do this");
  expect(n.review).toContain("build.md");
  expect(n.alternatives?.map((a) => a.command)).toEqual(["gw retry acme/todo-blocked"]);
  // Recorded: the next step is the retry.
  recordPersonTodoDone(t.f, ref, "signal.news", { value: "sig_abc" });
  expect(nextStep(t.f, loadPlay(t.f, ref))).toMatchObject({ action: "retry", command: "gw retry acme/todo-blocked", needsHuman: true, reason: "signal.news is recorded done (sig_abc): retry runs Build again, which reads it from setup.json" });

  // Once the person has done it, a retry runs Build again, and a real build goes on.
  resetForRetry(t.f, ref);
  const after = await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes"), maxSteps: 1 });
  expect(after.stage).toBe("verify");
  // The blocked stop stays in the record; the retry's success follows it.
  expect(buildAttempts(ref).map((a) => a.outcome)).toEqual(["blocked", "success"]);
});

test("a blocked stub never counts as a built workflow, even with a made-up workflow id", async () => {
  const stub = { blocked: true, blockedReason: "no signal", workflowId: "wf_fake", workflowName: "Fake", triggerIds: ["trg_fake"], nodes: [{ id: "nd_1", name: "x", nodeType: "tool" }] };
  expect(BuildRecord.safeParse(stub).success).toBe(false);
  const { blocked: _, blockedReason: __, ...built } = stub;
  expect(BuildRecord.safeParse(built).success).toBe(true);

  t = tempFactory({ gold: true });
  const ref = await atGate("todo-fake-id");
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["signal.news"] });
  const play = await advance(t.f, ref, { runner: writesBuild({ ...stub, prereq: "signal.news" }) });
  expect(play).toMatchObject({ stage: "build", status: "blocked" });
  expect(play.statusMessage).toStartWith(`Build stopped on your to-do signal.news. · do this: ${TODO}`);
  expect(existsSync(join(playDir(t.f, ref), "snapshot.json"))).toBe(false);
});

test("a malformed blocked stub is a validation failure the agent is shown, not a silent stop", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-malformed");
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["signal.news"] });
  let play = await advance(t.f, ref, { runner: writesBuild({ blocked: true, prereq: "signal.news" }), maxSteps: 1 });
  expect(play).toMatchObject({ stage: "build", status: "ready" });
  expect(buildAttempts(ref).at(-1)).toMatchObject({ outcome: "flawed" });
  expect(buildAttempts(ref).at(-1)!.errors.join("\n")).toContain("build.json: a blocked stop needs blockedReason");
  play = await advance(t.f, ref, { runner: writesBuild({ blocked: true, prereq: "signal.typo", blockedReason: "no signal" }), maxSteps: 1 });
  expect(buildAttempts(ref).at(-1)!.errors).toEqual([
    'build.json: prereq "signal.typo" isn\'t a to-do in prereqs.json external (signal.news, slack.channel). Name one of those, or leave prereq out and say in blockedReason and personAction what a person must do.',
  ]);
  expect(play.status).toBe("manual");
});

test("a blocked stub an earlier attempt left behind doesn't stop the play again", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-stale");
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["signal.news"] });
  await advance(t.f, ref, { runner: new ScriptedRunner("blocked-build") });
  resetForRetry(t.f, ref);
  // This run writes nothing: the old stub is not this attempt's stop, and it isn't a build either.
  const idle: Runner = { name: "scripted", runStage: async () => ({ ok: true }) };
  await advance(t.f, ref, { runner: idle, maxSteps: 1 });
  // The first blocked stop stays; the idle attempt that followed it is the flawed one.
  expect(buildAttempts(ref).map((a) => a.outcome)).toEqual(["blocked", "flawed"]);
  expect(buildAttempts(ref)[1]!.errors.join("\n")).toContain("is a stop on a person's to-do, never a built workflow");
});

test("a to-do already recorded done, or only gate_a and later to-dos, need no --ack-todo", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-done");
  // The engine's signed record says it's done (as `gw todo done` writes it).
  const external = [{ key: "signal.news", what: TODO, neededBy: "build", status: "done", value: "sig_123" }];
  writeJson(join(playDir(t.f, ref), "setup.json"), signRecord(t.f.root, { appliedAt: "2026-12-01", mode: "twin", workspaceId: "ws_demo", fields: {}, audiences: {}, records: {}, external }));
  expect(gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text)).toContain(`  done: signal.news: ${TODO}`);
  expect(nextStep(t.f, loadPlay(t.f, ref)).command).not.toContain("--ack-todo");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(loadApproval(t.f, ref, "A")?.acknowledgedTodos).toBeUndefined();

  const other = await atGate("todo-gate-a-only");
  const p = join(playDir(t.f, other), "prereqs.json");
  const prereqs = JSON.parse(readFileSync(p, "utf8"));
  prereqs.external = [{ key: "clay.find-leads", what: "Enable Find leads", neededBy: "gate_a" }, { key: "slack.channel", what: "Create the channel", neededBy: "launch" }];
  writeFileSync(p, JSON.stringify(prereqs));
  decideGate(t.f, other, { gate: "A", decision: "approved" });
  expect(loadApproval(t.f, other, "A")?.decision).toBe("approved");
});

test("a hand-edited setup.json marking the to-do done doesn't lift the refusal", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-forged");
  writeFileSync(join(playDir(t.f, ref), "setup.json"), JSON.stringify({ appliedAt: "2026-12-01", fields: {}, audiences: {}, records: {}, external: [{ key: "signal.news", what: TODO, neededBy: "build", status: "done", value: "sig_123" }] }));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow("--ack-todo signal.news");
});
