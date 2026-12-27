/**
 * Plays an older gw left half-way finish after the upgrade (ORCHID-770): a plan no Build can finish on goes back to Plan
 * before one is spent on it, an approved play Publish waits for names commands that work there, and both are listed by
 * `gw recheck`. The plays here hold what v0.20.1 wrote: no golive.md, and approvals without what later versions record.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { questionsJson, statusCell, statusItem } from "../src/cli/views.ts";
import { FIX_DOES, printDoctor } from "../src/cli/doctor.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { inFlightReplans, planNeverLive } from "../src/core/gate-replan.ts";
import { decideGate, loadApproval, reopenGate } from "../src/core/gates.ts";
import { nextStep, waysNamed } from "../src/core/next.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { publishStop, recordPersonTodoDone } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { loadBoard } from "../src/tui/model.ts";
import { approveShown, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const ref: PlayRef = { client: "acme", id: "old" };
const REASON = "The client has no closed-won history yet";
const channel = { key: "slack.channel", what: "Create the Slack channel the summary goes to", neededBy: "launch" };
const owner = { key: "owner.fallback", what: "The Salesforce User Id that gets leads with no owner", neededBy: "launch", setting: { name: "fallback_owner_id", where: "Salesforce > Setup > Users", kind: "id" } };
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

const now = () => loadPlay(t.f, ref);
const path = (name: string) => join(playDir(t.f, ref), name);
const builds = () => readEvents(t.f, ref).filter((e) => e.type === "stage.started" && e.stage === "build").length;
const published = () => readEvents(t.f, ref).filter((e) => e.type === "note" && e.data.published).length;
const today = () => new ScriptedRunner("lookalikes");
const go = () => advance(t.f, ref, { runner: today(), maxSteps: 30 });
const recheck = () => inFlightReplans(t.f, listPlays(t.f));

/** Every stage so far ran under v0.20.1. */
const under = (engine: string) => savePlay(t.f, { ...now(), attempts: now().attempts.map((a) => ({ ...a, engine })) });

/** A play at Gate A, its plan without golive.md (`golive: false`) or with these to-dos. */
async function atGateA(opts: { golive?: boolean; external?: object[] } = {}) {
  const runner = new (class extends ScriptedRunner {
    override async runStage(ctx: StageContext) {
      const r = await super.runStage(ctx);
      if (ctx.stage !== "plan") return r;
      if (opts.golive === false) rmSync(join(ctx.dir, "golive.md"), { force: true });
      if (opts.external) writeFileSync(join(ctx.dir, "prereqs.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(ctx.dir, "prereqs.json"), "utf8")), external: opts.external }));
      return r;
    }
  })("lookalikes");
  createPlay(t.f, "acme", "lookalikes", { id: ref.id });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  under("0.20.1");
  expect(now()).toMatchObject({ stage: "gate_a", status: "gate" });
}

describe("approved at Gate A, on a plan that doesn't say how its writes are switched on", () => {
  const approved = async () => {
    await atGateA({ golive: false });
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
  };

  test("no Build is spent on it: it goes back to Plan once, says so, keeps what the person said, and finishes", async () => {
    await approved();
    expect(recheck()).toEqual([{
      ref: "acme/old", where: "ready at Build", summary: "replan needed (planned under 0.20.1)", command: "gw run acme/old --detach",
      checks: [expect.stringContaining("golive.md has no edit that switches that on after Gate B, so no Build can finish on it. It goes back to Plan by itself before Build starts, with your earlier answers, and you approve the new plan at Gate A")],
    }]);
    await go();
    expect(builds()).toBe(0);
    expect(now()).toMatchObject({ stage: "gate_a", status: "gate", replanned: { unseen: true, kept: { waiveGold: REASON } } });
    // The approval that was given ends in the open, and none is made up for the new plan.
    expect(loadApproval(t.f, ref, "A")).toMatchObject({ decision: "rejected", by: "greenware" });
    expect(gateReviewLines(t.f, now(), "A")[0]!.text).toBe("This version of Greenware checks how the workflow is switched on after Gate B, and the plan (made with 0.20.1) didn't say. Plan wrote it again; your earlier answers are kept.");
    expect(recheck()).toEqual([]);

    approveShown(t.f, ref);
    await go();
    expect([now().stage, now().status, builds()]).toEqual(["gate_b", "gate", 1]);
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true });
    await go();
    expect([now().status, published()]).toEqual(["done", 1]);
  });

  test("it is told only where the plan's own files settle it", async () => {
    await approved();
    expect(planNeverLive(t.f, now())).toContain("the plan writes to Audiences");
    const plan = readFileSync(path("plan.md"), "utf8");
    // A kill switch may be how it is switched on, so Build's own check of the draft decides.
    writeFileSync(path("plan.md"), `${plan}\nA kill switch holds every write.\n`);
    expect(planNeverLive(t.f, now())).toBeNull();
    writeFileSync(path("plan.md"), plan);
    const state = now();
    // Already sent back once, planned by this version, or built since: nothing is predicted.
    expect(planNeverLive(t.f, { ...state, replanned: { unseen: false, errors: [], kept: { gaps: [], todos: [], tables: [] } } } as never)).toBeNull();
    expect(planNeverLive(t.f, { ...state, attempts: [...state.attempts, { ...state.attempts.at(-1)!, stage: "build", outcome: "success" }] })).toBeNull();
    expect(planNeverLive(t.f, { ...state, stage: "verify" })).toBeNull();
    const { VERSION } = await import("../src/version.ts");
    expect(planNeverLive(t.f, { ...state, attempts: state.attempts.map((a) => ({ ...a, engine: VERSION })) })).toBeNull();
  });
});

/** Approved at Gate B as v0.20.1 did it: nothing was asked about the open to-do, and nothing says it was. */
async function approvedWith(todo: { key: string }) {
  await atGateA({ external: [todo] });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
  await go();
  expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true, ackTodos: [todo.key] });
  const { acknowledgedTodos, acceptedByYes: _a, shown: _s, review: _r, reviewHash: _h, mac: _m, ...given } = loadApproval(t.f, ref, "B")!;
  expect(acknowledgedTodos).toEqual([todo.key]);
  writeSignedRecord(t.f, path("approvals/B.json"), "approval", given);
}
const stop = async () => {
  const play = await go();
  expect(play).toMatchObject({ stage: "publish", status: "blocked" });
  expect([existsSync(path("published.json")), published()]).toEqual([false, 0]);
  return play.statusMessage!;
};
const WITHOUT = 'gw reopen acme/old --gate B --comment "publish without slack.channel"';

describe("approved at Gate B with a to-do for launch still open", () => {
  test("Publish waits, names only commands that work there, and publishes once the to-do is done", async () => {
    await approvedWith(channel);
    expect(recheck()).toEqual([{ ref: "acme/old", where: "ready at Publish", summary: "still needs you before it publishes", command: "gw todo done acme/old slack.channel", todo: true, checks: [expect.stringContaining("slack.channel (Create the Slack channel the summary goes to; gw can't tell whether it asks for a value")] }]);
    for (const _ of [1, 2]) {
      const said = await stop();
      expect(said).toContain("gw todo done acme/old slack.channel. Then gw retry acme/old. To publish without slack.channel instead, go back to Gate B and approve there with --ack-todo slack.channel: " + WITHOUT);
      expect(said).not.toContain("or publish without it: --ack-todo");
      const next = nextStep(t.f, now());
      expect(next).toMatchObject({ action: "record_todo", command: "gw todo done acme/old slack.channel", needsHuman: true });
      expect(next.alternatives!.map((a) => a.command)).toEqual(["gw retry acme/old", WITHOUT]);
      resetForRetry(t.f, ref); // a retry stops there again, and says the same
    }
    await stop();
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana" });
    expect(nextStep(t.f, now()).command).toBe("gw retry acme/old");
    expect(recheck()).toEqual([]);
    resetForRetry(t.f, ref);
    await go();
    expect([now().status, published(), builds()]).toEqual(["done", 1, 1]);
  });

  test("publishing without it is the person's to say, at Gate B", async () => {
    await approvedWith(channel);
    await stop();
    reopenGate(t.f, ref, { gate: "B", comment: "publish without slack.channel" });
    await go();
    expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
    const asked = { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true } as const;
    expect(() => decideShown(t.f, ref, asked)).toThrow("--ack-todo slack.channel");
    decideShown(t.f, ref, { ...asked, ackTodos: ["slack.channel"] });
    await go();
    expect([now().status, published(), now().statusMessage]).toEqual(["done", 1, "still needs you: slack.channel"]);
  });

  // Publish itself is run on a value in test/no-stops.test.ts, whose plan holds the step that reads it.
  test("one that needs a value: record it, then have it built in; it can't be published without", async () => {
    await approvedWith(channel);
    const prereqs = JSON.parse(readFileSync(path("prereqs.json"), "utf8")) as object;
    writeFileSync(path("prereqs.json"), JSON.stringify({ ...prereqs, external: [owner] }));
    const said = publishStop(t.f, now())!;
    const build = 'gw reopen acme/old --gate B --comment "use the values I supplied"';
    expect(said).toMatchObject({ rebuild: build, without: null });
    expect(said.problem).not.toMatch(/without|--ack-todo/);
    expect(recheck()).toMatchObject([{ todo: true, summary: "still needs you before it publishes" }]);
    const next = nextStep(t.f, now());
    expect(next.command).toStartWith("gw todo done acme/old owner.fallback --value ");
    expect(next.alternatives!.map((a) => a.command)).toEqual([build]);
  });
});

describe("every stop at Publish", () => {
  const P = "acme/old";
  // The ways on, as each stop's text words them (checks.ts, golive-publish.ts, overlap.ts, publish-refusal.ts, live-version.ts, setup.ts).
  const STOPS: [string, string][] = [
    ["Publish: go-live read-back failed: x is off, not on. gw published nothing now; inspect the draft in Clay, then gw reopen acme/old --gate B", 'gw reopen acme/old --gate B --comment "<what to re-check>"'],
    ["Publish: go-live changed more than golive.md names: node x. gw published nothing now: gw reopen acme/old --gate B, then re-verify and re-approve", 'gw reopen acme/old --gate B --comment "<what to re-check>"'],
    ["Publish: go-live: x: can't set it. gw published nothing now: gw reopen acme/old --gate B", 'gw reopen acme/old --gate B --comment "<what to re-check>"'],
    ["Publish: the draft changed after Gate B (approved a, latest b); gw reopen --gate B, then re-verify and re-approve", 'gw reopen acme/old --gate B --comment "<what to re-check>"'],
    ['Publish: golive.md is notes; gw changed and published nothing now. gw reopen acme/old --gate A --comment "rewrite golive.md as edits" has Plan write it again', 'gw reopen acme/old --gate A --comment "rewrite golive.md as edits"'],
    ["Publish: go-live: Clay refused x (exit 1: no). gw published nothing now; gw retry resumes from the edits already applied", `gw retry ${P}`],
    ["Publish: a Gate A cut changed in Clay after Gate B (x); restore it as shown, then gw retry", `gw retry ${P}`],
    ["Publish: another play publishes for acme, and one publishes at a time. Nothing was published; once it's done, gw retry acme/old", `gw retry ${P}`],
    ["Publish: wf_1 is published at snapshot s, but the go-live read-back failed (x). Nothing was recorded. It is live as it stands: fix it or unpublish it in Clay, then gw retry reads it back again", `gw retry ${P}`],
    ["Publish: snapshot.json is missing or was not written by the engine", `gw retry ${P}`],
  ];
  test("the next step is a way on that its text names", async () => {
    await approvedWith(channel);
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana" });
    for (const [message, command] of STOPS) {
      const play = savePlay(t.f, { ...now(), stage: "publish", status: "blocked", statusMessage: message });
      expect(nextStep(t.f, play).command, message).toBe(command);
      const named = waysNamed(play);
      if (named.length) expect(named.map((c) => c.split(" --comment")[0]), message).toContain(command.split(" --comment")[0]!);
    }
  });

  test("a command is read whole from the text, and one named without its play or comment gets them", async () => {
    await atGateA();
    expect(waysNamed(now(), 'Look for it, record what you found (gw client resolve-call acme c1 did-not-happen), then gw retry acme/old, or gw reopen --gate B. Or gw todo done acme/old slack.channel. gw show acme/old says more')).toEqual([
      "gw client resolve-call acme c1 did-not-happen", "gw retry acme/old", 'gw reopen acme/old --gate B --comment "<what to re-check>"', "gw todo done acme/old slack.channel",
    ]);
  });
});

describe("a gate whose approval would be refused, or wasn't shown", () => {
  test("the board's list says a replan is needed, as its detail pane does", async () => {
    await atGateA();
    const cell = () => {
      const row = loadBoard(t.f).rows.find((r) => r.ref === "acme/old")!;
      return statusCell(row.play, row.replan);
    };
    expect(cell()).toBe("at Gate A · review and decide");
    const { triggers: _, ...rest } = JSON.parse(readFileSync(path("prereqs.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(path("prereqs.json"), JSON.stringify(rest));
    expect(cell()).toBe("at Gate A · replan needed (planned under 0.20.1)");
  });

  test("no --json view hands out an approval that isn't bound to the review: it names the view that is", async () => {
    await atGateA();
    for (const next of [statusItem(t.f, now()).next, questionsJson(t.f, now()).next]) expect(next).toMatchObject({ action: "approve_gate", command: "gw show acme/old" });
  });
});

test("a check that names gw doctor --fix comes with everything that command may do", () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (l = "") => void lines.push(String(l));
  try {
    printDoctor([{ name: "factory .gitignore", ok: null, detail: "2 lines are missing", fix: "gw doctor --fix  # adds the missing lines at the end, with the other fixes gw doctor lists" }]);
    expect(lines.join("\n")).toContain("What gw doctor --fix does");
    const text = lines.join(" ").replace(/\s+/g, " ");
    for (const x of FIX_DOES) expect(text).toContain(x);
    lines.length = 0;
    printDoctor([{ name: "git", ok: true, detail: "2.43" }]);
    expect(lines.join("\n")).not.toContain("gw doctor --fix");
  } finally {
    console.log = log;
  }
});
