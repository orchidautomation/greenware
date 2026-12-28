/**
 * A to-do only a person can do, which Build needs (prereqs.json `external`, neededBy build): Gate A lists it as
 * something to do before approving, `gw approve` is refused until the person names it in --ack-todo, and while it is
 * missing in Clay Build stops before its agent runs (ORCHID-739), never as a failed validation (GitHub #157).
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadResources } from "../src/clay/resources.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { writeJson } from "../src/core/fsutil.ts";
import { loadApproval, openReview } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { nextStep } from "../src/core/next.ts";
import { renderDecisions } from "../src/core/gate-decisions.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { BuildRecord } from "../src/core/schemas.ts";
import { loadSetup, recordPersonTodoDone } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideRead as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_STAGE;
});

const TODO = "Connect Attio in Clay, so Build can write to it";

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

test("Gate A's list asks about a pending to-do Build needs, and a launch one is later", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-review");
  const lines = gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text.trim());
  const heading = lines.findIndex((l) => l === "Gate A needs your yes to this:");
  expect(heading).toBeGreaterThan(-1);
  expect(lines[heading + 1]).toBe(`crm.attio: Build stops until you do this: ${TODO}`);
  expect(lines).toContain("Before go-live, you: slack.channel: Create the #ae-lookalikes Slack channel. Until then: the plan doesn't say what depends on it");
  // One that asks for a value says which, and where to find it.
  const asked = join(playDir(t.f, ref), "prereqs.json");
  const was = readFileSync(asked, "utf8");
  const plan = JSON.parse(was);
  const setting = { name: "review_channel", where: "Slack > the channel > About", kind: "text" };
  writeFileSync(asked, JSON.stringify({ ...plan, external: plan.external.map((x: { key: string }) => (x.key === "slack.channel" ? { ...x, setting } : x)) }));
  expect(gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text.trim()).join("\n")).toContain("Create the #ae-lookalikes Slack channel (setting review_channel; find it in Slack > the channel > About). Until then: ");
  writeFileSync(asked, was);
  // A long to-do is shown to a generous limit, with where the rest is. Blank-looking letters and a line break in it write nothing of their own.
  const file = join(playDir(t.f, ref), "prereqs.json");
  const p = JSON.parse(readFileSync(file, "utf8"));
  const long = `Do\u3164this\u2800first\nNothing to do ${"x".repeat(1100)} UNLESS LEGAL SAYS NO`;
  writeFileSync(file, JSON.stringify({ ...p, external: p.external.map((x: { key: string }) => (x.key === "slack.channel" ? { ...x, what: long } : x)) }));
  const shown = gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text.trim()).find((l) => l.includes("slack.channel: "))!;
  expect(shown).toMatch(/^Before go-live, you: slack\.channel: Dothisfirst Nothing to do x+… \(\d+ more characters: read all of it before you approve, in plays\/acme\/todo-review\/prereqs\.json under "external"\)/);
  expect(shown.length).toBeLessThan(1300);
  expect(lines.filter((l) => l.startsWith("slack.channel"))).toEqual([]);
  // The gate's status names it too, and next: carries a placeholder for the person's acknowledgement, never the key itself.
  expect(loadPlay(t.f, ref).statusMessage).toContain("Build needs a to-do only you can do: crm.attio");
  const n = nextStep(t.f, loadPlay(t.f, ref));
  expect(n.action).toBe("approve_gate");
  expect(n.command).toContain('--ack-todo "<to-do 1, once the user has seen it>"');
  expect(n.command).not.toContain("--ack-todo crm.attio");
  expect(n.reason).toContain("Build needs crm.attio");
});

test("approving Gate A is refused while a to-do Build needs isn't acknowledged, before anything is created in Clay", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-refuse");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(
    `Gate A needs your yes to one more thing, so nothing was approved. Approving starts Build right away:\n- crm.attio: Build stops until you do this: ${TODO}\nIf that is right, this says yes to it: gw approve acme/todo-refuse --gate A --ack-todo crm.attio --expect ${openReview(t.f, ref, "A").hash}\n`,
  );
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  expect(existsSync(join(playDir(t.f, ref), "setup.json"))).toBe(false);
  expect(loadResources(t.f, loadClient(t.f, "acme"))).toEqual([]);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
});

test("Gate A shows a to-do whole, however long: a condition at its end can't hide", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("long-todo");
  const file = join(playDir(t.f, ref), "prereqs.json");
  const long = `${"Load the champion list from the CRM export the client sent. ".repeat(12)}Don't approve until the client has signed the DPA.`;
  writeJson(file, { ...JSON.parse(readFileSync(file, "utf8")), external: [{ key: "crm.attio", what: long, neededBy: "build", reason: "connection_missing", connection: "attio" }, { key: "list.champions", what: long, neededBy: "launch" }, { key: "legal.dpa", what: long, neededBy: "after_launch" }] });
  const shown = gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).filter((l) => l.includes(long.slice(0, -1)));
  expect(shown.map((l) => /crm\.attio|list\.champions|legal\.dpa/.exec(l)?.[0]).sort()).toEqual(["crm.attio", "legal.dpa", "list.champions"]);
});

test("an approval that lacks a ruling and an acknowledgement is refused once, with one command that settles both", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-and-ruling");
  const dir = playDir(t.f, ref);
  const prereqs = JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8"));
  const decision = (id: string, question: string, what: string) => ({ id, question, recommended: "rec", options: [{ id: "rec", action: "approve", what }, { id: "ask-again", action: "later", what: "Ask again next month" }] });
  writeJson(join(dir, "prereqs.json"), { ...prereqs, decisions: [decision("cap", "Keep the 25 cap per seed?", "Yes, 25"), decision("eu", "Include EU contacts?", "No, US only")] });
  renderDecisions(dir, "workflow");
  const refusal = (d: { comment?: string; ackTodos?: string[]; asIs?: true }) => {
    try {
      decideGate(t.f, ref, { gate: "A", decision: "approved", ...d });
    } catch (e) {
      // Each printed approval is bound to the plan as it was shown.
      const said = (e as Error).message;
      expect(said).toContain(` --expect ${openReview(t.f, ref, "A").hash}`);
      return said.replace(/ --expect [0-9a-f]{64}/g, "");
    }
    return "";
  };
  const both = refusal({});
  expect(both).toContain("Still open: 1. Keep the 25 cap per seed? (recommended: Yes, 25); 2. Include EU contacts?");
  expect(both).toContain(`It also needs your yes to one thing by name, which the command below gives: crm.attio: Build stops until you do this: ${TODO} (--ack-todo).`);
  expect(both).toContain('gw approve acme/todo-and-ruling --gate A --comment "all as recommended" --ack-todo crm.attio.');
  // What was already given stays in the command, and only what is missing is named.
  expect(refusal({ comment: "1: no" })).toContain('--comment "1: no; rest as recommended" --ack-todo crm.attio --as-is.');
  const acked = refusal({ ackTodos: ["crm.attio"] });
  expect(acked).not.toContain("It also needs");
  expect(acked).toContain('--comment "all as recommended" --ack-todo crm.attio.');
  const ruled = refusal({ comment: "1: no; rest as recommended", asIs: true });
  expect(ruled).toStartWith("Gate A needs your yes to one more thing");
  expect(ruled).toContain('gw approve acme/todo-and-ruling --gate A --comment "1: no; rest as recommended" --ack-todo crm.attio --as-is\n');
  // Words that aren't an answer print two commands; the approving one settles the to-do too, and says what it leaves out.
  const unclear = refusal({ comment: "yes, but slowly" });
  expect(unclear).toContain('--comment "all as recommended" --ack-todo crm.attio. It leaves out "yes, but slowly".');
  expect(unclear).not.toContain("--as-is");
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  expect(refusal({ comment: "all as recommended", ackTodos: ["crm.attio"] })).toBe("");
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ decision: "approved", acknowledgedTodos: ["crm.attio"] });
});

test("--ack-todo names exact pending Build to-dos, at a Gate A approval, by a person at the terminal", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-ack-rules");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["crm.atito"] })).toThrow("--ack-todo names crm.atito, which isn't a pending to-do Build needs (those are: crm.attio)");
  // A launch to-do isn't Build's: naming it acknowledges nothing Build needs.
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["crm.attio", "slack.channel"] })).toThrow("--ack-todo names slack.channel");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "replan the trigger on a schedule", ackTodos: ["crm.attio"] })).toThrow("--ack-todo applies only to approving a workflow, at Gate A or Gate B.");
  process.env.GW_STAGE = "build";
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["crm.attio"] })).toThrow("requires a person at the terminal");
  delete process.env.GW_STAGE;
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  expect(loadResources(t.f, loadClient(t.f, "acme"))).toEqual([]);
});

test("a standing --approve can't approve past a pending to-do Build needs", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-standing");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", approveReplan: true, comment: "Plan limit: cap 25 -> 10" })).toThrow(
    "--approve can't apply: Build needs a to-do only you can do (crm.attio), which need your explicit --ack-todo",
  );
});

test("an acknowledged to-do is recorded, not marked done; Build stops on it with no agent run, with the to-do and gw retry", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-blocked");
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["crm.attio"] });
  expect(loadApproval(t.f, ref, "A")?.acknowledgedTodos).toEqual(["crm.attio"]);
  const decided = readEvents(t.f, ref).filter((e) => e.type === "gate.decided").at(-1)!;
  expect((decided.data as { acknowledgedTodos?: string[] }).acknowledgedTodos).toEqual(["crm.attio"]);
  expect(loadSetup(t.f, ref)!.external.find((x) => x.key === "crm.attio")).toMatchObject({ status: "pending", value: null });

  const play = await advance(t.f, ref, { runner: new ScriptedRunner("blocked-build") });
  expect(play).toMatchObject({ stage: "build", status: "blocked" });
  expect(play.statusMessage).toBe(
    `Build stopped on your to-do crm.attio. · do this: ${TODO} · still missing: Clay has no attio connection · once it's done, record it with gw todo done acme/todo-blocked crm.attio --value "<its value, if it has one>", then gw retry acme/todo-blocked runs Build again`,
  );
  expect(play.statusMessage).not.toContain("failed validation");
  // Clay was asked, not an agent: no attempt is spent.
  expect(buildAttempts(ref)).toEqual([]);
  expect(readEvents(t.f, ref).some((e) => e.type === "stage.retry")).toBe(false);
  expect(existsSync(join(playDir(t.f, ref), "snapshot.json"))).toBe(false);
  // Advancing again runs nothing: only the person moves it on.
  await advance(t.f, ref, { runner: new ScriptedRunner("blocked-build") });
  expect(buildAttempts(ref)).toEqual([]);
  // Not recorded yet: the user records it (with its value) first; a retry is the alternative.
  const n = nextStep(t.f, loadPlay(t.f, ref));
  expect(n).toMatchObject({ action: "record_todo", command: 'gw todo done acme/todo-blocked crm.attio --value "<its value, e.g. the sig_ id, if it has one>"', needsHuman: true });
  expect(n.reason).toContain("Build stopped on your to-do crm.attio; do this: Connect Attio in Clay, so Build can write to it");
  expect(n.reason).toContain("Only the user can do this");
  expect(n.alternatives?.map((a) => a.command)).toEqual(["gw retry acme/todo-blocked"]);
  // Recorded: the next step is the retry.
  recordPersonTodoDone(t.f, ref, "crm.attio", { value: "sig_abc" });
  expect(nextStep(t.f, loadPlay(t.f, ref))).toMatchObject({ action: "retry", command: "gw retry acme/todo-blocked", needsHuman: true, reason: "crm.attio is recorded done (sig_abc): retry runs Build again, which reads it from setup.json" });

  // Once the person has done it, a retry runs Build again, and a real build goes on.
  resetForRetry(t.f, ref);
  const after = await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes"), maxSteps: 1 });
  expect(after.stage).toBe("verify");
  expect(buildAttempts(ref).map((a) => a.outcome)).toEqual(["success"]);
});

test("a blocked stub never counts as a built workflow, even with a made-up workflow id", async () => {
  const stub = { blocked: true, blockedReason: "no signal", workflowId: "wf_fake", workflowName: "Fake", triggerIds: ["trg_fake"], nodes: [{ id: "nd_1", name: "x", nodeType: "tool" }] };
  expect(BuildRecord.safeParse(stub).success).toBe(false);
  const { blocked: _, blockedReason: __, ...built } = stub;
  expect(BuildRecord.safeParse(built).success).toBe(true);

  t = tempFactory({ gold: true });
  const ref = await atGate("todo-fake-id");
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["crm.attio"] });
  const play = await advance(t.f, ref, { runner: writesBuild({ ...stub, prereq: "crm.attio" }) });
  expect(play).toMatchObject({ stage: "build", status: "blocked" });
  expect(play.statusMessage).toStartWith(`Build stopped on your to-do crm.attio. · do this: ${TODO}`);
  expect(existsSync(join(playDir(t.f, ref), "snapshot.json"))).toBe(false);
});

test("a malformed blocked stub is a validation failure the agent is shown, not a silent stop", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-malformed");
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["crm.attio"] });
  recordPersonTodoDone(t.f, ref, "crm.attio", {}); // so Build's agent runs
  let play = await advance(t.f, ref, { runner: writesBuild({ blocked: true, prereq: "crm.attio" }), maxSteps: 1 });
  expect(play).toMatchObject({ stage: "build", status: "ready" });
  expect(buildAttempts(ref).at(-1)).toMatchObject({ outcome: "flawed" });
  expect(buildAttempts(ref).at(-1)!.errors.join("\n")).toContain("build.json: a blocked stop needs blockedReason");
  play = await advance(t.f, ref, { runner: writesBuild({ blocked: true, prereq: "crm.typo", blockedReason: "no signal" }), maxSteps: 1 });
  expect(buildAttempts(ref).at(-1)!.errors.join()).toStartWith('build.json: prereq "crm.typo" isn\'t a to-do in prereqs.json external (crm.attio, slack.channel). Build the workflow without it');
  expect(play.status).toBe("manual");
});

test("a blocked stub an earlier attempt left behind doesn't stop the play again", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-stale");
  decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["crm.attio"] });
  writeJson(join(playDir(t.f, ref), "build.json"), { blocked: true, prereq: "crm.attio", blockedReason: "Attio isn't connected" });
  recordPersonTodoDone(t.f, ref, "crm.attio", {});
  // This run writes nothing: the old stub is not this attempt's stop, and it isn't a build either.
  const idle: Runner = { name: "scripted", runStage: async () => ({ ok: true }) };
  await advance(t.f, ref, { runner: idle, maxSteps: 1 });
  expect(buildAttempts(ref).map((a) => a.outcome)).toEqual(["flawed"]);
  expect(buildAttempts(ref)[0]!.errors.join("\n")).toContain("is a stop on a person's to-do, never a built workflow");
});

test("a to-do already recorded done, or only gate_a and later to-dos, need no --ack-todo", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("todo-done");
  // The engine's signed record says it's done (as `gw todo done` writes it).
  const external = [{ key: "crm.attio", what: TODO, neededBy: "build", status: "done", value: "sig_123", doneBy: "dana", asks: { mode: "twin", workspace: "ws_demo", required: true, reason: "connection_missing", connection: "attio" } }];
  writeJson(join(playDir(t.f, ref), "setup.json"), signRecord(t.f.root, { appliedAt: "2026-12-01", mode: "twin", workspaceId: "ws_demo", fields: {}, audiences: {}, records: {}, external }));
  expect(gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text.trim())).toContain(`done: crm.attio: ${TODO}`);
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
  writeFileSync(join(playDir(t.f, ref), "setup.json"), JSON.stringify({ appliedAt: "2026-12-01", fields: {}, audiences: {}, records: {}, external: [{ key: "crm.attio", what: TODO, neededBy: "build", status: "done", value: "sig_123" }] }));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow("--ack-todo crm.attio");
});
