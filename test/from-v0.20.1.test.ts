/**
 * Plays an older gw left half-way finish after the upgrade (ORCHID-770): a plan no Build can finish on goes back to Plan
 * before one is spent on it, an approved play Publish waits for names commands that work there, and both are listed by
 * `gw recheck`. The plays here hold what v0.20.1 wrote: no golive.md, and approvals without what later versions record.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { acquireLease } from "../src/core/lease.ts";
import { readLedger, resolveInterruptedCall } from "../src/core/ledger.ts";
import { listInbox } from "../src/core/inbox.ts";
import { renderPlay } from "../src/herdr/watch.ts";
import { nowLines } from "../src/tui/now.ts";
import { questionsJson, statusCell, statusItem } from "../src/cli/views.ts";
import { FIX_DOES, printDoctor } from "../src/cli/doctor.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { inFlightReplans, planNeverLive } from "../src/core/gate-replan.ts";
import { loadApproval, reopenGate } from "../src/core/gates.ts";
import { nextStep, waysNamed } from "../src/core/next.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { publishStop, recordPersonTodoDone } from "../src/core/setup.ts";
import { MAP_SAYS } from "../src/core/shown.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { loadBoard } from "../src/tui/model.ts";
import type { PlayWait } from "../src/core/schemas.ts";
import { holdWait } from "../src/core/wait-out.ts";
import { approveShown, decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";
import { olderPlan } from "./settings-play.ts";

setDefaultTimeout(60_000);
const ref: PlayRef = { client: "acme", id: "old" };
const REASON = "The client has no closed-won history yet";
const channel = { key: "slack.channel", what: "Create the Slack channel the summary goes to", neededBy: "launch" };
const owner = { key: "owner.fallback", what: "The Salesforce User Id that gets leads with no owner", neededBy: "launch", setting: { name: "fallback_owner_id", where: "Salesforce > Setup > Users", kind: "id" } };
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => {
  setSystemTime();
  ClayTwin.prototype.exec = realExec;
  delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  t.cleanup();
});

const now = () => loadPlay(t.f, ref);
const path = (name: string) => join(playDir(t.f, ref), name);
const builds = () => readEvents(t.f, ref).filter((e) => e.type === "stage.started" && e.stage === "build").length;
const published = () => readEvents(t.f, ref).filter((e) => e.type === "note" && e.data.published).length;
const today = () => new ScriptedRunner("lookalikes");
const go = () => advance(t.f, ref, { runner: today(), maxSteps: 30 });
const realExec = ClayTwin.prototype.exec;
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
      return r;
    }
  })("lookalikes");
  createPlay(t.f, "acme", "lookalikes", { id: ref.id });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  // Today's plan says what each to-do brings back; that one didn't.
  if (opts.external) olderPlan(playDir(t.f, ref), opts.external);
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
    // Above everything else there is to read: only the play's name and the workspace stand before it.
    expect(gateReviewLines(t.f, now(), "A").slice(0, 4).map((l) => l.text.trim())).toEqual([
      "Gate A · acme/old", expect.stringMatching(/^Simulated Clay: /), "READ THIS FIRST",
      "This version of Greenware checks how the workflow is switched on after Gate B, and the plan (made with 0.20.1) didn't say. Plan wrote it again; your earlier answers are kept.",
    ]);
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
    // An edit that may be the switch, in whatever way it is written, is left to Build; one that only names a place isn't.
    const golive = (line: string) => (writeFileSync(path("golive.md"), `# Go-live changes\n\n- node "Play settings" ${line}\n`), planNeverLive(t.f, now()));
    expect(golive('inputs.run_mode: "test" → "live"')).toBeNull();
    expect(golive('code: "MODE = \\"test\\"" → "MODE = \\"live\\""')).toBeNull();
    expect(golive('inputs.enabled: false → true')).toBeNull();
    expect(golive('inputs.channel: "C1" → "C2"')).toContain("the plan writes to Audiences");
    rmSync(path("golive.md"));
    const state = now();
    // Already sent back once, planned by this version, or built since: nothing is predicted.
    expect(planNeverLive(t.f, { ...state, replanned: { unseen: false, errors: [], kept: { gaps: [], todos: [], tables: [] } } } as never)).toBeNull();
    expect(planNeverLive(t.f, { ...state, attempts: [...state.attempts, { ...state.attempts.at(-1)!, stage: "build", outcome: "success" }] })).toBeNull();
    expect(planNeverLive(t.f, { ...state, stage: "verify" })).toBeNull();
    const { VERSION } = await import("../src/version.ts");
    expect(planNeverLive(t.f, { ...state, attempts: state.attempts.map((a) => ({ ...a, engine: VERSION })) })).toBeNull();
  });
});

/**
 * Approved at Gate B as v0.20.1 did it: nothing was asked about the open to-do, and nothing says it was, or what the
 * client's audience map said. `sends`: this gw sends the first publish in v0.20.1's place, which didn't ask about the map;
 * call what comes back once that is done.
 */
async function approvedWith(todo: { key: string }, { sends = false } = {}) {
  await atGateA({ external: [todo] });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
  await go();
  expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true, ackTodos: [todo.key] });
  const { acknowledgedTodos, acceptedByYes: _a, shown, review: _r, reviewHash: _h, mac: _m, ...given } = loadApproval(t.f, ref, "B")!;
  expect(acknowledgedTodos).toEqual([todo.key]);
  const older = () => writeSignedRecord(t.f, path("approvals/B.json"), "approval", given);
  if (sends) writeSignedRecord(t.f, path("approvals/B.json"), "approval", { ...given, shown: { [MAP_SAYS]: shown![MAP_SAYS]! } });
  else older();
  return older;
}
/** That approval doesn't say what the client's audience map said, so Publish asks for one new yes, and says why. */
async function yesOnceMore() {
  expect(await go()).toMatchObject({ stage: "gate_b", status: "gate" });
  expect(now().statusMessage).toStartWith("Publish came back and published nothing, because your approval doesn't cover this: what the client's audience map says of whom this play leaves out. An earlier Greenware recorded your approval without it");
  expect(published()).toBe(0);
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true });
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
    expect(recheck()).toEqual([{ ref: "acme/old", where: "ready at Publish", summary: "still needs you before it publishes", command: "gw todo done acme/old slack.channel", todo: true, checks: [expect.stringContaining("slack.channel (Create the Slack channel the summary goes to; the plan doesn't say whether it brings a value back")] }]);
    for (const time of [1, 2]) {
      const said = await stop();
      expect(said).toContain("gw todo done acme/old slack.channel. Then gw retry acme/old. To publish without slack.channel instead, go back to Gate B and approve there with --ack-todo slack.channel: " + WITHOUT);
      expect(said).not.toContain("or publish without it: --ack-todo");
      const next = nextStep(t.f, now());
      expect(next).toMatchObject({ action: "record_todo", command: "gw todo done acme/old slack.channel", needsHuman: true });
      // Stopped the same way again, it can also be left there (same-stop.ts).
      expect(next.alternatives!.map((a) => a.command)).toEqual(["gw retry acme/old", WITHOUT, ...(time === 2 ? ['gw stop acme/old --comment "<why>"'] : [])]);
      resetForRetry(t.f, ref); // a retry stops there again, and says the same
    }
    await stop();
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", noValue: true });
    // It stopped the same way three times, but not again: nothing says that the retry will.
    expect(nextStep(t.f, now())).toMatchObject({ command: "gw retry acme/old", needsHuman: false, reason: "what Publish waited for is recorded: this publishes what Gate B approved" });
    expect(recheck()).toEqual([]);
    resetForRetry(t.f, ref);
    await yesOnceMore();
    await go();
    expect([now().status, published(), builds()]).toEqual(["done", 1, 1]);
  });

  test("stopped by a person while it waited at Publish, one retry goes on: it looks again, and publishes once the to-do is done", async () => {
    await approvedWith(channel);
    await stop();
    stopPlay(t.f, ref, { comment: "leave it for now" });
    expect(resetForRetry(t.f, ref).status).toBe("ready");
    await go();
    expect(now()).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining("gw todo done acme/old slack.channel") });
    expect(published()).toBe(0);
    stopPlay(t.f, ref, { comment: "leave it for now" });
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", noValue: true });
    expect(resetForRetry(t.f, ref).status).toBe("ready");
    await go();
    expect([now().status, published(), builds()]).toEqual(["done", 1, 1]);
  });

  test("a value recorded after two of the same stops: having it built in is a new step, and a retry that skips it counts again", async () => {
    await approvedWith(channel);
    const same = () => /same stop as last time \((\d+) times now\)/.exec(nextStep(t.f, now()).reason)?.[1];
    const again = async () => (resetForRetry(t.f, ref), await stop(), same());
    await stop();
    expect([same(), await again()]).toEqual([undefined, "2"]);
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", value: "C0123" });
    expect(nextStep(t.f, now()).command).toBe('gw reopen acme/old --gate B --comment "use the values I supplied"');
    expect([same(), await again(), await again()]).toEqual([undefined, undefined, "2"]);
  });

  for (const [what, sent, says] of [
    ["got no answer", { command: "workflows publish", kind: "timeout", commit: false }, /A publish sent at .* never got a clear answer/],
    ["waits for approval in Clay", { command: "approvals approve", kind: "timeout", commit: false }, /Clay approval \S+ is undecided.*Deny \S+ in Clay/],
    ["got no answer, and Clay shows a version live", { command: "workflows publish", kind: "timeout", commit: false }, /Clay shows wf_\w+ live at snapshot .* Unpublish it there/],
  ] as const) {
    test(`an earlier publish ${what}: recording what the person owed isn't enough to publish again without them`, async () => {
      const older = await approvedWith(channel, { sends: true });
      const record = (value: { value: string } | { noValue: true }) => recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", ...value });
      record({ noValue: true });
      if (what === "waits for approval in Clay") process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
      let live = false;
      // The twin leaves out `result`, which Clay sends as null while nobody decided.
      ClayTwin.prototype.exec = function (args, cwd, scenario) {
        const r = realExec.call(this, args, cwd, scenario);
        const command = args.slice(0, 2).join(" ");
        if (r && command === "approvals get") return { ...r, stdout: JSON.stringify({ result: null, ...JSON.parse(r.stdout) }) };
        // Another snapshot than the one gw sent.
        return r && live && command === "workflows get" ? { ...r, stdout: JSON.stringify({ ...JSON.parse(r.stdout), publishedSnapshotId: "snap_theirs" }) } : r;
      };
      injectFault(t.f.root, sent);
      await go();
      older();
      const { wait } = now();
      if (wait?.until) setSystemTime(new Date(Date.parse(wait.until)));
      else resetForRetry(t.f, ref);
      live = what.endsWith("live");
      const sends = () => readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").split("\n").filter((l) => l.includes('"phase":"started"') && l.includes('"workflows","publish"')).length;
      const before = sends();
      // The first stop, and the same one again.
      for (const time of [1, 2]) {
        record({ value: "C0123" });
        const said = await stop();
        expect(said).toMatch(says);
        expect(nextStep(t.f, now()).reason).toMatch(says);
        record({ noValue: true });
        const next = nextStep(t.f, now());
        expect([time, next.needsHuman, next.reason]).toEqual([time, true, expect.stringMatching(says)]);
        expect(next.reason).not.toMatch(/what Publish waited for is recorded|same stop as last time/);
        expect(next.alternatives?.every((a) => a.needsHuman) ?? true).toBe(true);
        if (what === "got no answer") {
          const id = readLedger(t.f, "acme").calls.find((c) => c.args[1] === "publish")!.callId!;
          expect(next).toMatchObject({ action: "resolve_call", command: `gw client resolve-call acme ${id} did-not-happen` });
          if (time === 2) resolveInterruptedCall(t.f, "acme", id, "did-not-happen", { by: "dana" });
        } else expect(next).toMatchObject({ action: "retry", command: "gw retry acme/old" });
        if (time === 1) resetForRetry(t.f, ref);
      }
      expect(sends()).toBe(before);
      // Once the person has said that it never went live, the ledger shows it, and nobody else is needed.
      if (what === "got no answer") expect(nextStep(t.f, now())).toMatchObject({ command: "gw retry acme/old", needsHuman: false });
    });
  }

  test("the board and the inbox say it waits for the person, before Publish has run", async () => {
    await approvedWith(channel);
    const said = nowLines(t.f, now()).map((l) => l.text).join("\n");
    expect(said).toContain("Publish waits for you: one thing only you can supply is still missing: slack.channel");
    expect(said).toContain("next: gw todo done acme/old slack.channel");
    expect(said).not.toContain("Nothing needed");
    const pane = renderPlay(t.f, now(), { color: false, width: 200 });
    expect(pane).toContain("Publish waits for you: one thing only you can supply");
    expect(pane).not.toContain("Nothing needed");
    expect(listInbox(t.f)).toMatchObject([{ kind: "waiting", play: "acme/old", next: "gw todo done acme/old slack.channel", title: expect.stringContaining("Publish: one thing only you can supply is still missing") }]);
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", noValue: true });
    expect(nowLines(t.f, now())[0]!.text).toBe("Publish is next. Nothing needed from you.");
    expect(listInbox(t.f)).toEqual([]);
  });

  test("while it waits out a Clay failure at Publish, the open to-do is the next step, and what goes on by itself is beside it", async () => {
    await approvedWith(channel);
    const wait = (over: Partial<PlayWait>) => savePlay(t.f, { ...now(), status: over.kind === "login" ? "blocked" : "ready", statusMessage: "Clay didn't answer; Publish tries again at 10:00", wait: { kind: "network", source: "clay", stage: "publish", since: new Date().toISOString(), until: new Date(Date.now() + 3_600_000).toISOString(), tries: 1, waitedMs: 60_000, runs: 0, checks: 0, paid: 0, ...over } });
    for (const [held, goesOn] of [[false, "gw run acme/old --detach"], [true, "gw wait acme/old"]] as const) {
      wait({});
      if (held) holdWait(t.f, now());
      const next = nextStep(t.f, now());
      expect(next).toMatchObject({ action: "record_todo", command: "gw todo done acme/old slack.channel", needsHuman: true });
      expect(next.reason).toContain("slack.channel (Create the Slack channel the summary goes to");
      expect(next.reason).toContain("The play also waits by itself: Clay didn't answer; Publish tries again at 10:00");
      expect(next.alternatives!.map((a) => a.command)).toEqual([goesOn, WITHOUT]);
      expect(nowLines(t.f, now()).map((l) => l.text).join("\n")).toContain("next: gw todo done acme/old slack.channel");
      expect(listInbox(t.f)).toMatchObject([{ kind: "waiting", next: "gw todo done acme/old slack.channel" }]);
    }
    // A login comes first, with the to-do named beside it.
    wait({ kind: "login" });
    const login = nextStep(t.f, now());
    expect([login.command, login.alternatives!.map((a) => a.command)]).toEqual(["gw client login acme", ["gw todo done acme/old slack.channel", "gw retry acme/old"]]);
    expect(login.reason).toContain("slack.channel (Create the Slack channel the summary goes to");
    // Recorded during the wait, nothing more is asked, and what goes on publishes.
    wait({});
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", noValue: true });
    expect(nextStep(t.f, now()).command).toBe("gw run acme/old --detach");
    await go();
    expect([now().status, published()]).toEqual(["done", 1]);
  });

  test("a play that waits at Publish goes back to Gate B before it has run, and never under a run that has begun", async () => {
    await approvedWith(channel);
    const lease = acquireLease(t.f, ref, "run-1");
    if ("busy" in lease) throw new Error("busy");
    const approval = loadApproval(t.f, ref, "B");
    const back = () => reopenGate(t.f, ref, { gate: "B", comment: "publish without slack.channel" });
    const elsewhere = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "reopen", "acme/old", "--gate", "B", "--comment", "publish without slack.channel"], { cwd: t.f.root });
    expect(elsewhere.exitCode).not.toBe(0);
    expect(elsewhere.stderr.toString()).toContain("Wait until it stops (gw wait acme/old), then run this again");
    expect(elsewhere.stderr.toString()).not.toContain("--gate A");
    expect(loadApproval(t.f, ref, "B")).toEqual(approval);
    lease.release();
    back();
    expect(now()).toMatchObject({ stage: "build", status: "ready" });
    // Whatever was started before that reads the play as it is now: it builds, and publishes nothing.
    await go();
    expect([now().stage, published()]).toEqual(["gate_b", 0]);
  });

  test("a version an older gw put live is recorded, not held up by the to-do, and no view says it isn't live", async () => {
    await approvedWith(channel);
    const [approved, open] = [now(), readFileSync(path("setup.json"), "utf8")];
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", noValue: true });
    await yesOnceMore();
    await go();
    expect(now().status).toBe("done");
    // As v0.20.1 left it when its read of the live version failed: live, not recorded, and the to-do never asked about.
    rmSync(path("published.json"));
    writeFileSync(path("setup.json"), open);
    savePlay(t.f, { ...approved, status: "blocked", statusMessage: "Publish: wf_1 is published at snapshot s, but the go-live read-back failed (x). Nothing was recorded. It is live as it stands: fix it or unpublish it in Clay, then gw retry reads it back again" });
    const before = published();
    expect(nextStep(t.f, now()).command).toBe("gw retry acme/old");
    for (const said of [JSON.stringify(nextStep(t.f, now())), JSON.stringify(recheck())]) expect(said).not.toMatch(/nothing is published|published nothing/);
    resetForRetry(t.f, ref);
    expect(nextStep(t.f, now()).command).toBe("gw run acme/old --detach");
    await go();
    expect([now().status, now().statusMessage]).toEqual(["done", "still needs you: slack.channel"]);
    expect(published()).toBe(before + 1);
    expect(readFileSync(path("published.json"), "utf8")).toContain("recoveredAfterInterruption");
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
    // Only what the stop says: a plan changed by hand voids Gate A, and ways-on-value.test.ts has the whole way with a real one.
    const said = publishStop(t.f, now())!;
    const build = 'gw reopen acme/old --gate B --comment "use the values I supplied"';
    expect(said).toMatchObject({ rebuild: build, without: null });
    expect(said.problem).not.toMatch(/without|--ack-todo/);
    expect(said.record).toStartWith("gw todo done acme/old owner.fallback --value ");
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
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", noValue: true });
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
    // Alone, with words after it, and inside a sentence.
    for (const fix of ["gw doctor --fix  # adds the missing lines at the end, with the other fixes gw doctor lists", "run gw doctor --fix to refresh the Clay catalog and official skills", "unset GW_CLAY_BIN, then gw doctor --fix (or point GW_CLAY_BIN at another)", "restore .gitignore from git, or move it aside, then run gw doctor --fix"]) {
      lines.length = 0;
      printDoctor([{ name: "a check", ok: null, detail: "2 lines are missing", fix }]);
      expect(lines.join("\n")).toContain("What gw doctor --fix does");
      const text = lines.join(" ").replace(/\s+/g, " ");
      for (const x of FIX_DOES) expect(text).toContain(x);
    }
    expect(FIX_DOES.join()).toContain("takes the clay command an older Greenware put on your PATH away");
    lines.length = 0;
    printDoctor([{ name: "git", ok: true, detail: "2.43" }]);
    expect(lines.join("\n")).not.toContain("gw doctor --fix");
  } finally {
    console.log = log;
  }
});
