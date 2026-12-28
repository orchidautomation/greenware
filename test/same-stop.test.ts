/** A `gw retry` or `gw reopen` that ends in the stop it started from says so and leads with something else, and refuses nothing (ORCHID-744). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { resolveInterruptedCall } from "../src/core/ledger.ts";
import { type Next, nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { recordPersonTodoDone } from "../src/core/setup.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { approveShown, builtPlay, decideConfirmed, factoryAtGateA, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
const workspace = process.env.GW_TWIN_WORKSPACE;
const realExec = ClayTwin.prototype.exec;
afterEach(() => {
  ClayTwin.prototype.exec = realExec;
  t?.cleanup();
  if (workspace === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = workspace;
});

const SAME = /ended in the same stop as last time \((\d+) times now\)/;
const REOPEN = 'gw reopen acme/p --gate A --comment "<what to do differently this time>"';
const PRICE = "This ends your Gate A approval: Plan, Build and the tests run again, and you approve again.";
const next = (ref: PlayRef): Next => nextStep(t.f, loadPlay(t.f, ref));
const others = (n: Next) => n.alternatives?.map((a) => a.command);

async function start(runner: Runner): Promise<PlayRef> {
  process.env.GW_TWIN_WORKSPACE = "seeded";
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "an idea", { id: "p" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  return ref;
}

test("a retry that fails with the same errors: the errors come first, and a retry is still there to run", async () => {
  const runner = new ScriptedRunner("failed-research");
  const ref = await start(runner);
  const first = next(ref);
  expect([first.command, SAME.test(first.reason)]).toEqual(["gw retry acme/p", false]);

  for (const times of ["2", "3"]) {
    resetForRetry(t.f, ref);
    expect(SAME.test(next(ref).reason)).toBe(false); // it hasn't stopped yet
    await advance(t.f, ref, { runner });
    const again = next(ref);
    expect([SAME.exec(again.reason)?.[1], again.command, again.needsHuman]).toEqual([times, "gw logs acme/p --errors", true]);
    // No command is named: signing in to Clay starts a play again too, and nobody typed gw retry then.
    expect(again.reason).toStartWith("This play ended in the same stop");
    expect(again.reason).toContain("research.md is missing the heading");
    expect(others(again)).toEqual(["gw retry acme/p", 'gw stop acme/p --comment "<why>"']);
  }

  // Another stop at the same stage is a new one.
  resetForRetry(t.f, ref);
  const play = loadPlay(t.f, ref);
  savePlay(t.f, { ...play, status: "blocked", statusMessage: "Something else is wrong" });
  expect(next(ref)).toMatchObject({ command: "gw retry acme/p", reason: expect.not.stringMatching(SAME) });
});

test("a stop that names what to do first keeps its command, and says it was the same", async () => {
  const runner = new ScriptedRunner("blocked-build");
  const ref = await start(runner);
  approveShown(t.f, ref, { ackTodos: ["crm.attio"] });
  await advance(t.f, ref, { runner });
  const first = next(ref);
  expect([loadPlay(t.f, ref).status, SAME.test(first.reason)]).toEqual(["blocked", false]);
  resetForRetry(t.f, ref);
  await advance(t.f, ref, { runner });
  const again = next(ref);
  expect([again.command, SAME.exec(again.reason)?.[1]]).toEqual([first.command, "2"]);
  // What it asks for is the headline; that it was the same stop comes after.
  expect(again.reason).toStartWith(first.reason.replace(/\.$/, ""));
  expect(others(again)).toEqual([...others(first)!, 'gw stop acme/p --comment "<why>"']);
});

test("a to-do the stop asks for, once recorded done, makes the next retry a new one", async () => {
  const runner = new ScriptedRunner("blocked-build");
  const ref = await start(runner);
  approveShown(t.f, ref, { ackTodos: ["crm.attio"] });
  const again = async () => {
    resetForRetry(t.f, ref);
    await advance(t.f, ref, { runner });
    return SAME.exec(next(ref).reason)?.[1];
  };
  await advance(t.f, ref, { runner });
  expect(await again()).toBe("2");
  recordPersonTodoDone(t.f, ref, "crm.attio", { by: "dana", value: null });
  expect(next(ref)).toMatchObject({ command: "gw retry acme/p", reason: expect.not.stringMatching(SAME) });
  // Build isn't held up by it any more: it fails on something else, which is new too.
  expect(await again()).toBeUndefined();
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "build", status: "manual" });
});

/** A call to Clay that never got an answer, from a gw that is gone. */
function lostCall(id: string) {
  const ts = new Date(Date.now() - 60_000).toISOString();
  appendFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), `${JSON.stringify({ phase: "started", callId: id, ts, play: "acme/other", stage: "build", mode: "twin", args: ["workflows", "create"], class: "write", pid: 2 ** 30, host: hostname(), deadline: ts })}\n`);
}

test("a stage that quotes a call recorded long ago doesn't hide that it stops the same way again; one recorded since then counts", async () => {
  const sample = new ScriptedRunner("lookalikes");
  let quoted = "old";
  const runner: Runner = {
    name: "quotes a call",
    runStage: async (ctx) => {
      const r = await sample.runStage(ctx);
      if (ctx.stage === "research") {
        for (const file of ["research.md", "requirements.json"]) rmSync(join(ctx.dir, file), { force: true });
        writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({ blocked: true, kind: "permission", blockedReason: "An earlier call never got an answer.", personAction: `Run gw client resolve-call acme ${quoted} did-not-happen` }));
      }
      return r;
    },
  };
  process.env.GW_TWIN_WORKSPACE = "seeded";
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "an idea", { id: "p" });
  lostCall("old");
  resolveInterruptedCall(t.f, "acme", "old", "did-not-happen", { by: "pat" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  const counted = () => SAME.exec(next(ref).reason)?.[1];
  const retry = async () => {
    resetForRetry(t.f, ref);
    await advance(t.f, ref, { runner });
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "research", status: "blocked", statusMessage: expect.stringContaining(`resolve-call acme ${quoted} did-not-happen`) });
    return counted();
  };
  expect([counted(), await retry(), await retry(), await retry()]).toEqual([undefined, "2", "3", "4"]);

  // One that nobody has answered yet.
  quoted = "new";
  lostCall("new");
  expect([await retry(), await retry()]).toEqual([undefined, "2"]);
  resolveInterruptedCall(t.f, "acme", "new", "did-not-happen", { by: "pat", now: Date.now() - 3_600_000 }); // on a machine whose clock is behind
  savePlay(t.f, { ...loadPlay(t.f, ref), herdr: { tabId: "opened since" } });
  expect(counted()).toBeUndefined();
  expect(await retry()).toBe("3");
});

for (const recorded of ["before Plan", "after the stop"] as const) {
  test(`a to-do that quotes a call recorded ${recorded} doesn't hide that Build stops on it again before its agent starts`, async () => {
    const sample = new ScriptedRunner("blocked-build");
    const record = () => resolveInterruptedCall(t.f, "acme", "old", "did-not-happen", { by: "pat" });
    const runner: Runner = {
      name: "a to-do that quotes a call",
      runStage: async (ctx) => {
        if (ctx.stage === "research") lostCall("old");
        if (ctx.stage === "research" && recorded === "before Plan") record();
        const r = await sample.runStage(ctx);
        const file = join(ctx.dir, "prereqs.json");
        if (ctx.stage === "plan") writeFileSync(file, readFileSync(file, "utf8").replace("Connect Attio in Clay", "Run gw client resolve-call acme old did-not-happen and connect Attio in Clay"));
        return r;
      },
    };
    const ref = await start(runner);
    approveShown(t.f, ref, { ackTodos: ["crm.attio"] });
    const seen: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      if (i) resetForRetry(t.f, ref);
      await advance(t.f, ref, { runner });
      const stopped = loadPlay(t.f, ref);
      expect(stopped).toMatchObject({ stage: "build", status: "blocked", statusMessage: expect.stringContaining("your to-do crm.attio. · do this: Run gw client resolve-call acme old did-not-happen") });
      expect(stopped.attempts.at(-1)!.stage).toBe("plan"); // Build's agent never started
      if (!i && recorded === "after the stop") record();
      const n = next(ref);
      seen.push([SAME.exec(n.reason)?.[1], i ? n.needsHuman : undefined, others(n)?.includes('gw stop acme/p --comment "<why>"') ?? false]);
    }
    expect(seen).toEqual([[undefined, undefined, false], ["2", true, true], ["3", true, true], ["4", true, true]]);
  });
}

for (const recorded of ["before Build", "during the last Build", "after the stop"] as const) {
  test(`so does a stop before the stage's agent starts: a step's name quotes a call recorded ${recorded}, and Clay refuses the draft before Verify`, async () => {
    t = await factoryAtGateA();
    const ref = { client: "acme", id: "p-01" };
    const record = () => resolveInterruptedCall(t.f, "acme", "old", "did-not-happen", { by: "pat" });
    const sample = new ScriptedRunner("lookalikes");
    const runner: Runner = {
      name: "records a call",
      runStage: async (ctx) => {
        if (ctx.stage === "build" && recorded === "during the last Build") record();
        return sample.runStage(ctx);
      },
    };
    lostCall("old");
    if (recorded === "before Build") record();
    decideConfirmed(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The sample has no holdout data" });
    expect(await advance(t.f, ref, { runner, maxSteps: 1 })).toMatchObject({ stage: "verify", status: "ready" });
    savePlay(t.f, { ...loadPlay(t.f, ref), buildLoops: t.f.config.maxBuildLoops });
    // A stop names only steps the draft has, so one of them is called that.
    const snap = snapshotOf(t.f, ref)!;
    const [id, step] = Object.entries(snap.draftNodes!)[0]!;
    writeSignedRecord(t.f, join(playDir(t.f, ref), "snapshot.json"), "snapshot.json", { ...snap, draftNodes: { ...snap.draftNodes, [id]: { ...step, name: "Send (gw client resolve-call acme old did-not-happen)" } } });
    ClayTwin.prototype.exec = function (args, cwd, scenario) {
      if (args.slice(0, 3).join(" ") !== "workflows graph validate") return realExec.call(this, args, cwd, scenario);
      return { exitCode: 0, stdout: JSON.stringify({ valid: false, errors: [{ message: 'Node "Send (gw client resolve-call acme old did-not-happen)" lost its input' }] }), stderr: "" };
    };
    const seen: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      if (i) resetForRetry(t.f, ref);
      const stopped = await advance(t.f, ref, { runner, maxSteps: 1 });
      expect(stopped).toMatchObject({ stage: "verify", status: "manual", statusMessage: expect.stringContaining("resolve-call acme old did-not-happen") });
      expect(stopped.attempts.at(-1)!.stage).toBe("build"); // no attempt of Verify is on record
      if (!i && recorded === "after the stop") record();
      const n = next(ref);
      seen.push([SAME.exec(n.reason)?.[1], i ? n.needsHuman : undefined, others(n)?.includes('gw stop acme/p-01 --comment "<why>"') ?? false]);
    }
    expect(seen).toEqual([[undefined, undefined, false], ["2", true, true], ["3", true, true], ["4", true, true]]);
  });
}

test("a reopening that leads back to the same Build stop asks for other words than the ones gw wrote", async () => {
  // A plan that never says how the workflow is switched on, whatever it is told.
  const sample = new ScriptedRunner("lookalikes");
  const runner: Runner = {
    name: "never-on",
    runStage: async (ctx) => {
      const r = await sample.runStage(ctx);
      const file = join(ctx.dir, "golive.md");
      if (ctx.stage === "plan") writeFileSync(file, readFileSync(file, "utf8").replace(/^- node "Play settings".*run_mode.*$/m, '- trigger audience_scheduled batchProcessing: null → {"batchSize": 50}'));
      return r;
    },
  };
  const ref = await start(runner);
  // The first time, the play goes back to Plan by itself.
  for (let i = 0; i < 2; i++) {
    approveShown(t.f, ref);
    await advance(t.f, ref, { runner });
  }
  const first = next(ref);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "build", status: "manual" });
  const words = /^gw reopen acme\/p --gate A --comment (["'])(.*)\1$/s.exec(first.command!)![2]!;
  expect([/</.test(words), SAME.test(first.reason)]).toEqual([false, false]);

  reopenGate(t.f, ref, { gate: "A", comment: words });
  await advance(t.f, ref, { runner });
  approveShown(t.f, ref);
  await advance(t.f, ref, { runner });
  const again = next(ref);
  expect([SAME.exec(again.reason)?.[1], again.command]).toEqual(["2", "gw logs acme/p --errors"]);
  expect(again.reason).toStartWith("This play ended in the same stop");
  // gw retry is refused at this stop, so it isn't offered.
  expect(() => resetForRetry(t.f, ref)).toThrow("retrying it changes nothing");
  expect(others(again)).toEqual([REOPEN, first.command, 'gw stop acme/p --comment "<why>"']);
  expect(again.alternatives![0]!.reason).toBe(PRICE);
});

/** The play stopped at a stage after Gate A on these errors. */
function stopAt(ref: PlayRef, stage: "build" | "verify" | "audit", errors: string[]): Next {
  const play = loadPlay(t.f, ref);
  const attempt = { ...play.attempts.at(-1)!, stage, outcome: "flawed" as const, errors };
  savePlay(t.f, { ...play, stage, status: "manual", statusMessage: `failed validation 2 times: ${errors[0]}`, attempts: [...play.attempts.filter((a) => a.stage !== stage), attempt] });
  return next(ref);
}

/** The same, twice in a row. */
function stoppedTwice(...stop: Parameters<typeof stopAt>): Next {
  stopAt(...stop);
  resetForRetry(t.f, stop[0]);
  return stopAt(...stop);
}

test("after Gate A: the errors, then the retry, then reopening Gate A with its price, where another plan could help", async () => {
  const ref = await start(new ScriptedRunner("lookalikes"));
  approveShown(t.f, ref);
  const RETRY = "gw retry acme/p";
  const STOP = 'gw stop acme/p --comment "<why>"';
  const steps = (n: Next) => [n.command, ...others(n)!];

  const build = stoppedTwice(ref, "build", ["build.json is missing"]);
  expect(steps(build)).toEqual(["gw logs acme/p --errors", RETRY, REOPEN, STOP]);
  expect(build.alternatives![1]!.reason).toBe(PRICE);
  builtPlay(t.f, ref);
  for (const stage of ["verify", "audit"] as const) {
    expect(steps(stoppedTwice(ref, stage, [`${stage}.md is missing`]))).toEqual(["gw logs acme/p --errors", RETRY, STOP]);
    expect(steps(stoppedTwice(ref, stage, ['plan.md\'s "## Graph" has no node table']))).toEqual(["gw logs acme/p --errors", RETRY, REOPEN, STOP]);
  }
});

test("a retry that worked settles the stop: the same error later is a new one", async () => {
  const sample = new ScriptedRunner("lookalikes");
  let broken = true;
  const runner: Runner = {
    name: "sometimes",
    runStage: async (ctx) => {
      const r = await sample.runStage(ctx);
      if (ctx.stage === "spec" && broken) rmSync(join(ctx.dir, "contract.json"));
      return r;
    },
  };
  const ref = await start(runner);
  const first = next(ref);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "spec", status: "manual" });

  broken = false;
  resetForRetry(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });

  broken = true;
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "spec", comment: "Test the suppression on three won customers as well" });
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "spec", status: "manual" });
  expect(next(ref)).toEqual(first);
});

/** The sample play with an audit.json of the test's own; null leaves none, which fails Audit's check. */
function auditing(report: () => object | null): Runner {
  const sample = new ScriptedRunner("lookalikes");
  return {
    name: "audits",
    runStage: async (ctx) => {
      const r = await sample.runStage(ctx);
      const file = join(ctx.dir, "audit.json");
      const said = ctx.stage === "audit" ? report() : undefined;
      if (said === null) rmSync(file, { force: true });
      else if (said) writeFileSync(file, JSON.stringify(said));
      return r;
    },
  };
}
const FOUND = { verdict: "changes_requested", findings: [{ area: "prompts", severity: "blocker", finding: "The prompt has no output schema", fix: "add one" }] };

test("a retry whose stage sends a finding to Build settles the failed check too", async () => {
  // Two attempts fail, the retry finds something for Build, and the next two attempts fail the first way.
  const reports = [null, null, FOUND, null, null];
  const runner = auditing(() => reports.shift()!);
  const ref = await start(runner);
  approveShown(t.f, ref);
  await advance(t.f, ref, { runner, maxSteps: 20 });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "audit", status: "manual", buildLoops: 0 });
  resetForRetry(t.f, ref);
  await advance(t.f, ref, { runner, maxSteps: 20 });
  expect([reports, loadPlay(t.f, ref)]).toMatchObject([[], { stage: "audit", status: "manual", buildLoops: 1 }]);
  expect(next(ref)).toMatchObject({ command: "gw retry acme/p", reason: expect.not.stringMatching(SAME) });
});

test("a spent loop budget found again is the same stop, though Audit's own output passed", async () => {
  const runner = auditing(() => FOUND);
  const ref = await start(runner);
  t.f.config.maxBuildLoops = 0;
  approveShown(t.f, ref);
  await advance(t.f, ref, { runner, maxSteps: 20 });
  const spent = loadPlay(t.f, ref).statusMessage;
  expect(spent).toStartWith("0 build loops without passing audit");
  resetForRetry(t.f, ref);
  await advance(t.f, ref, { runner, maxSteps: 20 });
  expect(loadPlay(t.f, ref).statusMessage).toBe(spent);
  expect(SAME.exec(next(ref).reason)?.[1]).toBe("2");
});

test("a reopening gw asked for stays the step until it was tried, also when a retry comes after it", async () => {
  const runner = new ScriptedRunner("lookalikes");
  const ref = await start(runner);
  approveShown(t.f, ref);
  const errors = ['"Send" goes to nobody the plan names. To change the plan, a person runs: gw reopen acme/p --gate A'];
  const n = stoppedTwice(ref, "build", errors);
  expect(n.command).toStartWith("gw reopen acme/p --gate A --comment ");
  expect([n.command!.includes("<"), SAME.exec(n.reason)?.[1]]).toEqual([false, "2"]);
  expect(others(n)).toContain("gw retry acme/p");

  // Tried, and back at the same stop: the errors lead, and still do after another plain retry.
  reopenGate(t.f, ref, { gate: "A", comment: "Send it to the account's own rep" });
  await advance(t.f, ref, { runner });
  approveShown(t.f, ref);
  const tried = stopAt(ref, "build", errors);
  resetForRetry(t.f, ref);
  const later = stopAt(ref, "build", errors);
  expect([tried, later].map((x) => [x.command, SAME.exec(x.reason)?.[1]])).toEqual([["gw logs acme/p --errors", "3"], ["gw logs acme/p --errors", "4"]]);
  expect(others(later)).toEqual(expect.arrayContaining(["gw retry acme/p", n.command]));

  // Another stop is a new one, where no reopening was tried.
  const other = stoppedTwice(ref, "build", ["Another cause. To change the plan, a person runs: gw reopen acme/p --gate A"]);
  expect(other.command).toBe(n.command);
});

test("the price of reopening names the person's gw accept rulings, when there are any", async () => {
  const ref = await start(new ScriptedRunner("lookalikes"));
  approveShown(t.f, ref);
  const price = () => stoppedTwice(ref, "build", ["build.json is missing"]).alternatives!.find((a) => a.command === REOPEN)!.reason;
  expect(price()).toBe(PRICE);
  const ruling = { finding: "F1", stage: "audit" as const, text: "Audit F1: fine (sam: fine)", snapshotId: null };
  for (const ruled of [{ accepted: [ruling] }, { fixed: [{ ...ruling, state: "sent" as const }] }]) {
    savePlay(t.f, { ...loadPlay(t.f, ref), accepted: undefined, fixed: undefined, ...ruled });
    expect(price()).toBe(`${PRICE} It also clears what you ruled with gw accept.`);
  }
  // Which is what reopening does.
  reopenGate(t.f, ref, { gate: "A", comment: "Leave out the companies the AEs already work" });
  const reopened = loadPlay(t.f, ref);
  expect([reopened.accepted, reopened.fixed]).toEqual([undefined, undefined]);
});

test("gw's own error after a passing audit, met again by a retry, is the same stop", async () => {
  // Audit's findings go to feedback/, where a file is in the way.
  const sample = auditing(() => FOUND);
  const runner: Runner = {
    name: "in the way",
    runStage: async (ctx) => {
      const r = await sample.runStage(ctx);
      const folder = join(ctx.dir, "feedback");
      if (ctx.stage === "audit") {
        rmSync(folder, { recursive: true, force: true });
        writeFileSync(folder, "");
      }
      return r;
    },
  };
  const ref = await start(runner);
  approveShown(t.f, ref);
  await advance(t.f, ref, { runner, maxSteps: 20 });
  const stopped = loadPlay(t.f, ref);
  expect([stopped.status, stopped.statusMessage, stopped.attempts.at(-1)]).toMatchObject(["blocked", expect.stringContaining("Audit stopped on an engine error: "), { stage: "audit", outcome: "success" }]);
  // The person clears the way, and it is blocked again.
  rmSync(join(playDir(t.f, ref), "feedback"));
  resetForRetry(t.f, ref);
  await advance(t.f, ref, { runner, maxSteps: 20 });
  expect(loadPlay(t.f, ref).statusMessage).toBe(stopped.statusMessage);
  expect(next(ref)).toMatchObject({ needsHuman: true, reason: expect.stringContaining("(2 times now)") });
});
