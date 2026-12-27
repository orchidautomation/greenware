import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadResources } from "../src/clay/resources.ts";
import { loadClient } from "../src/core/factory.ts";
import { Prereqs } from "../src/core/schemas.ts";
import { loadSetup } from "../src/core/setup.ts";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { gateBStandards, isGateApproved, loadApproval, reopenGate } from "../src/core/gates.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { setStandard } from "../src/core/standards.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { CLAY_VERSION_LINE, decideRead as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

// These tests run real subprocesses; bun's 5 s default is too tight when CI runs four shards at once.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

/** Hand-written prereqs.json must still match the plan the play reviews: name the plan's new output audience after it. */
function renameOutputAudience(ref: PlayRef, name: string) {
  const p = join(playDir(t.f, ref), "plan.md");
  writeFileSync(p, readFileSync(p, "utf8").replace(`[GREENWARE] ${ref.id}: qualified`, name));
}

test("an approval is void once the reviewed plan changes (approval bound to artifact hash)", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  appendFileSync(join(playDir(t.f, ref), "plan.md"), "\nsneaky edit after approval\n");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("a gate decision is refused when the play is not at that gate", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/not waiting at Gate A/);
});

test("reopening Gate A from a stopped play voids the approval and replans with the rulings", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  // Not stopped yet: refuse.
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: "x" })).toThrow(/blocked, manual or stopped plays\. To change it, stop it first: gw stop .*gw reopen acme\/lookalikes-01 --gate A/);
  setStatus(t.f, loadPlay(t.f, ref), "manual", "Needs a human: A2");
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: " " })).toThrow(/needs a comment/);
  reopenGate(t.f, ref, { gate: "A", comment: "Batch 25. No read-back nodes." });
  const p = loadPlay(t.f, ref);
  expect(p.stage).toBe("plan");
  expect(p.status).toBe("ready");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  const fb = readdirSync(join(playDir(t.f, ref), "feedback")).find((x) => x.startsWith("gate-A-reopened-"))!;
  expect(readFileSync(join(playDir(t.f, ref), "feedback", fb), "utf8")).toContain("Batch 25");
  expect(readEvents(t.f, ref).some((e) => e.type === "gate.reopened")).toBe(true);
});

test("a gate the play hasn't passed can't be reopened", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  setStatus(t.f, loadPlay(t.f, ref), "blocked", "x");
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: "x" })).toThrow(/hasn't passed Gate A/);
});

test("approving Gate A creates the play's prerequisites through clayx and records their ids in a signed setup.json", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  writeFileSync(
    join(playDir(t.f, ref), "prereqs.json"),
    JSON.stringify({
      triggers: [{ name: "closed-won", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }],
      risks: [],
      fields: [
        { entityType: "people", name: "[GREENWARE] Play Outcome", dataType: "text", purpose: "ledger" },
        { entityType: "companies", name: "Active Customer", dataType: "boolean", purpose: "reuse an existing field" },
      ],
      audiences: [{ entityType: "people", name: "[GREENWARE] HELD LIST", description: "held rows", filter: "field:[GREENWARE] Play Outcome=held" }],
      records: [{ key: "cap.control", entityType: "companies", recordId: 101, purpose: "counters" }],
      external: [{ key: "instantly.campaign", what: "[GREENWARE] Champion Alumni campaign", neededBy: "gate_b" }, { key: "table.accounts", what: "Create the Clay table [GREENWARE] accounts", neededBy: "gate_a" }],
    }),
  );
  // "Active Customer" doesn't start with [GREENWARE], so the plan can't be valid; drop it and approve.
  const pre = JSON.parse(readFileSync(join(playDir(t.f, ref), "prereqs.json"), "utf8"));
  expect(() => Prereqs.parse(pre)).toThrow();
  pre.fields = pre.fields.slice(0, 1);
  writeFileSync(join(playDir(t.f, ref), "prereqs.json"), JSON.stringify(pre));
  renameOutputAudience(ref, "[GREENWARE] HELD LIST");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const setup = loadSetup(t.f, ref)!;
  expect(setup.fields).toEqual({ "[GREENWARE] Play Outcome": "audf_twin_new" });
  expect(setup.audiences).toEqual({ "[GREENWARE] HELD LIST": "audseg_twin1" });
  expect(setup.records).toEqual({ "cap.control": 101 });
  expect(setup.external[0]).toMatchObject({ key: "instantly.campaign", status: "pending" });
  // An older plan's gate_a to-do is due before go-live (ORCHID-739): approving isn't proof that it was done.
  expect(setup.external[1]).toMatchObject({ key: "table.accounts", neededBy: "launch", status: "pending", value: null });
  const kinds = loadResources(t.f, loadClient(t.f, "acme")).map((r) => `${r.kind}:${r.stage}`);
  expect(kinds).toEqual(["field:gate_a", "audience:gate_a"]);
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  // prereqs.json is part of what Gate A approved.
  appendFileSync(join(playDir(t.f, ref), "prereqs.json"), " ");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("a setup failure leaves Gate A unapproved", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  const prereqs = JSON.parse(readFileSync(join(playDir(t.f, ref), "prereqs.json"), "utf8"));
  writeFileSync(join(playDir(t.f, ref), "prereqs.json"), JSON.stringify({ ...prereqs, records: [{ key: "cap.control", entityType: "companies", recordId: 999, purpose: "missing record" }] }));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/doesn't exist/);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
});

test.each([
  ["count mismatch", "DSL count 2 differs from AST count 4"],
  ["disjoint records", "does not match all sampled AST record IDs"],
  ["malformed count", "did not return a valid count"],
  ["wrong existing filter", "saved filter differs from the reviewed AST"],
] as const)("Gate A preflights the audience before any setup writes: %s", async (scenario, error) => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes");
  await advance(t.f, ref);
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref);
  const dir = playDir(t.f, ref);
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({
    triggers: [{ name: "closed-won", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }],
    risks: [],
    fields: [{ entityType: "companies", name: "[GREENWARE] Routing result", purpose: "routing" }],
    audiences: [{
      entityType: "companies", name: "[GREENWARE] Deal cut", description: "Has a won deal",
      query: "count from companies where opportunities.exists(is_won = true)",
      filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["opportunity", "field", "is_won"], key: "is_won", operator: "True", entityType: "CUSTOM" }] },
    }],
  }));
  renameOutputAudience(ref, "[GREENWARE] Deal cut");
  const bin = join(t.f.root, "fake-clay-parity");
  const log = join(t.f.root, "clay-calls.txt");
  writeFileSync(bin, `#!/usr/bin/env bash
${CLAY_VERSION_LINE}
printf "%s\\n" "$1 $2 $3" >> "${log}"
case "$1 $2 $3" in
  "whoami  ") echo '{"workspace":{"id":"ws_demo"}}';;
  "audiences list --entity-type") echo '${scenario === "wrong existing filter" ? '{"data":[{"name":"[GREENWARE] Deal cut","id":"audseg_other"}]}' : '{"data":[]}'}';;
  "audiences get audseg_other") echo '{"filter":{"type":"GroupOp","combinationMode":"Or","items":[]}}';;
  "audiences fields list") echo '{"data":[]}';;
  "workflows list"*|"functions list"*|"schedules list"*|"signals list"*|"workflows triggers"*) echo '{"data":[]}';;
  "audiences records search-ids") echo '{"data":[103,108]}';;
  "audiences records search-count")
    if [[ "$4" = --entity-type ]]; then
      echo '${scenario === "count mismatch" ? '{"count":4}' : '{"count":2}'}'
    elif [[ "$5" == *"id in (103, 108)" ]]; then
      echo '${scenario === "disjoint records" ? '{"count":0}' : '{"count":2}'}'
    else
      echo '${scenario === "malformed count" ? '{"count":"2"}' : '{"count":2}'}'
    fi;;
  *) exit 9;;
esac
`);
  chmodSync(bin, 0o755);
  const previous = process.env.GW_CLAY_BIN;
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = bin;
  try {
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "yes" })).toThrow(error);
  } finally {
    if (previous === undefined) delete process.env.GW_CLAY_BIN;
    else process.env.GW_CLAY_BIN = previous;
  }
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(loadSetup(t.f, ref)).toBeNull();
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect(readFileSync(log, "utf8")).not.toMatch(/audiences (?:fields )?create/);
});

async function toGateA() {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  setStatus(t.f, loadPlay(t.f, ref), "manual", "Needs a human: A10");
  return { ref, runner };
}

/** A planner that applies `Plan limit: cap 25 -> 10`: that one primitive changes and the plan is re-priced. */
function limitPlanner(runner: ScriptedRunner, extra?: (dir: string) => void) {
  return {
    name: "limit",
    runStage: async (ctx: { dir: string; stage: string }) => {
      const r = await runner.runStage(ctx as never);
      if (ctx.stage !== "plan") return r;
      const p = join(ctx.dir, "plan.md");
      writeFileSync(p, readFileSync(p, "utf8").replace("cap 25 per seed", "cap 10 per seed").replace(/^Estimate: .*$/m, "Estimate: 130 credits/run; 520 credits/month"));
      extra?.(ctx.dir);
      return r;
    },
  } as never;
}

test("reopen --approve: the ruling approves the replan, attributed to the person and citing the ruling", async () => {
  const { ref, runner } = await toGateA();
  reopenGate(t.f, ref, { gate: "A", comment: "Plan limit: cap 25 -> 10", by: "sam", approve: true });
  await advance(t.f, ref, { runner: limitPlanner(runner), maxSteps: 1 }); // Plan reruns, then the gate applies the ruling
  const p = loadPlay(t.f, ref);
  expect(p.stage).toBe("build");
  expect(p.autoApprove).toBeUndefined();
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  const ev = readEvents(t.f, ref).filter((e) => e.type === "gate.decided").at(-1)!;
  expect(String(ev.data.comment)).toContain("Approved by ruling (--approve");
  expect(String(ev.data.comment)).toContain("Plan limit: cap 25 -> 10");
});

test("reopen --approve still stops at Gate A when the planner needs a ruling", async () => {
  const { ref } = await toGateA();
  reopenGate(t.f, ref, { gate: "A", comment: "Plan limit: cap 25 -> 10", approve: true });
  // A planner that applies the limit and also raises a new decision.
  const raising = limitPlanner(new ScriptedRunner("lookalikes"), (dir) => askDecision(dir, "Cap 10 can't hold the monthly cap with daily runs: how often does it run?", "Weekly"));
  await advance(t.f, ref, { runner: raising, maxSteps: 1 });
  const p = loadPlay(t.f, ref);
  expect(p.stage).toBe("gate_a");
  expect(p.status).toBe("gate");
  expect(p.statusMessage).toContain("needs a ruling");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("--approve never applies to Gate B", async () => {
  const { ref } = await toGateA();
  expect(() => reopenGate(t.f, ref, { gate: "B", comment: "x", approve: true })).toThrow(/always needs your explicit approval/);
});

/** What a planner writes to ask for a ruling: a prereqs.json decision, which the engine renders as needs-ruling.md. */
function askDecision(dir: string, question: string, what: string): void {
  const file = join(dir, "prereqs.json");
  const decision = { id: "ruling", question, recommended: "as-asked", options: [{ id: "as-asked", action: "approve", what }] };
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), decisions: [decision] }));
}

/** A play waiting at Gate A whose planner asked for a ruling (the live hr-cs-cross-sell shape). */
async function atGateAWithRuling() {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  const asking = { name: "asking", runStage: async (ctx: { dir: string; stage: string }) => {
    const r = await runner.runStage(ctx as never);
    if (ctx.stage === "plan") askDecision(ctx.dir, "Waive never-contact-customers for this play?", "Waive it");
    return r;
  } };
  const p = await advance(t.f, ref, { runner: asking as never });
  expect(p.status).toBe("gate");
  expect(p.statusMessage).toContain("needs a ruling");
  return { ref, runner };
}

test("Gate A with a ruling pending: approving without one is refused, nothing is decided", async () => {
  const { ref } = await atGateAWithRuling();
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/needs-ruling\.md.*--comment/);
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("Gate A approved with rulings: the ruling is on the approval and in feedback/ for Build", async () => {
  const { ref } = await atGateAWithRuling();
  // Not a plain yes and not an option: Build would be told these words, so they are shown first.
  const ratify = { gate: "A", decision: "approved", by: "sam", comment: "1: ratify as recommended" } as const;
  expect(() => decideGate(t.f, ref, ratify)).toThrow("Build would be told exactly this");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  decideGate(t.f, ref, { ...ratify, asIs: true });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  expect(loadPlay(t.f, ref).stage).toBe("build");
  const fb = readdirSync(join(playDir(t.f, ref), "feedback")).find((x) => x.startsWith("gate-A-rulings-"))!;
  const text = readFileSync(join(playDir(t.f, ref), "feedback", fb), "utf8");
  expect(text).toContain("by sam");
  expect(text).toContain("1: ratify as recommended");
  expect(text).toContain("answer the planner's questions in needs-ruling.md");
  // The planner's text is there to say what "1" is, under its own heading, and never as the person's.
  const [rulings, questions] = text.split("## Which question each number is");
  expect(rulings).not.toContain("Waive never-contact-customers");
  expect(questions).toContain("the planner's, not a ruling");
});

test("gw reject --approve at Gate A: replans with the ruling and approves the replan", async () => {
  const { ref, runner } = await atGateAWithRuling();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", comment: "1: as recommended\nPlan limit: cap 25 -> 10", approveReplan: true });
  expect(existsSync(join(playDir(t.f, ref), "needs-ruling.md"))).toBe(false); // answered by the feedback
  const p = await advance(t.f, ref, { runner: limitPlanner(runner), maxSteps: 1 }); // Plan reruns without raising anything new
  expect(p.stage).toBe("build");
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  // The ruling goes on the rejection the planner reads; the standing approval covers the limit line and names only that.
  const [sent, approved] = readEvents(t.f, ref).filter((e) => e.type === "gate.decided").slice(-2);
  expect(String(sent!.data.comment)).toContain("1: as recommended");
  expect(String(approved!.data.comment)).toEndWith("): Plan limit: cap 25 -> 10");
});

test("--approve on an approval or at Gate B is refused", async () => {
  const { ref } = await atGateAWithRuling();
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "x", approveReplan: true })).toThrow(/Gate A rejection only/);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("reopen at the gate itself points to approve/reject with rulings", async () => {
  const { ref } = await atGateAWithRuling();
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: "x", approve: true })).toThrow(/waiting at Gate A.*gw reject acme\/lookalikes-01 --gate A/);
});

test("ORCHID-439: Gate B names applied client standards and refuses publishing with zero unless --ack-no-standards is passed", async () => {
  t = tempFactory({ gold: true });
  const runner = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "no-std" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_b");
  expect(gateBStandards(t.f, ref)).toEqual({ total: 0, applied: [], requiresAck: true });
  expect(play.statusMessage).toContain("no client standards apply");
  const review = gateReviewLines(t.f, play, "B").map((l) => l.text).join("\n");
  expect(review).toContain("Your yes to publishing with no client rules checked: none are written down (--ack-no-standards)");
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved" })).toThrow(/--ack-no-standards/);
  decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
  expect(loadApproval(t.f, ref, "B")?.acknowledgedNoStandards).toBe(true);
}, 60_000);

test("ORCHID-439: when client standards apply to the plan, Gate B names them and approves without --ack-no-standards", async () => {
  t = tempFactory({ gold: true });
  setStandard(t.f, "acme", { key: "reach.company.exclude", rule: "Never contact existing customers", implementation: "Suppression audience" });
  const runner = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "with-std" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_b");
  expect(gateBStandards(t.f, ref)).toEqual({ total: 1, applied: ["reach.company.exclude"], requiresAck: false });
  expect(play.statusMessage).toContain("1 client standard applies (reach.company.exclude)");
  const review = gateReviewLines(t.f, play, "B").map((l) => l.text).join("\n");
  expect(review).toContain("Client standards: 1 of 1 apply (reach.company.exclude)");
  decideShown(t.f, ref, { gate: "B", decision: "approved" });
  expect(loadApproval(t.f, ref, "B")?.acknowledgedNoStandards).toBeUndefined();
}, 60_000);
