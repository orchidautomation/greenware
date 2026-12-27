import { describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resetForRetry } from "../src/core/engine.ts";
import { reopenGate, voidGateB } from "../src/core/gates.ts";
import { readLedger, resolveInterruptedCall } from "../src/core/ledger.ts";
import { listInbox } from "../src/core/inbox.ts";
import { nextStep, waysNamed } from "../src/core/next.ts";
import { type PlayRef, playDir, savePlay, setStatus } from "../src/core/play.ts";
import { earlierPublishes } from "../src/core/publish-refusal.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { loadResources } from "../src/clay/resources.ts";
import { loadClient } from "../src/core/factory.ts";
import { recordAnswer } from "../src/core/said-done.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { approved, eventAtEveryCall, killedCopy, LOST, tidyAfterwards, World } from "./publish-world.ts";
import { decideShown } from "./helpers.ts";

tidyAfterwards();

/**
 * ORCHID-794: approved is only recorded for what gw compared, piece by piece, with what was signed at Gate B; a read that
 * failed is never "the same" or "not there"; and before anything is made or changed after a doubt, gw looks in Clay first.
 */

const LISTED = /^workflows triggers list --workflow-id .*--scope live/;

const PARTS = [0, 1, 2, 3] as const;

describe("settings Clay takes no snapshot of", () => {
  for (const [what, event, compared] of [
    ["the schedule changed", "schedule", LISTED],
    ["the schedule changed and published by hand", "scheduleLive", LISTED],
    ["what the workflow does on a failed step changed", "failure", /^workflows get /],
  ] as const) {
    for (const part of PARTS) test(`${what} before or after any call (${part + 1} of 4): never on record as approved`, () => eventAtEveryCall("workflow", event, compared, [part, 4]), 200_000);
  }
});

describe("the new function", () => {
  for (const kind of ["function", "routine"] as const) {
    test(`${kind}: edited and published before or after any call: never on record as approved`, () => eventAtEveryCall(kind, "editFunction", /^workflows versions list /), 300_000);
  }
});

/** Runs Publish once with the answer to this call lost, and no answer to anything after it. `reached`: Clay did it all the same. */
async function publishWith(w: World, call: string, reached: boolean): Promise<void> {
  let sent = false;
  w.watching = true;
  w.onCall = (_n, args, run) => {
    if (sent) return LOST;
    sent = args.join(" ").startsWith(call);
    if (!sent || reached) {
      const r = run();
      if (!sent) return r;
    }
    return LOST;
  };
  await w.run();
  w.watching = false;
  w.onCall = undefined;
}
const CONVERT = "workflows groups publish-as-function";
const PUBLISH = "workflows publish";
const retry = async (w: World) => {
  if (w.play.status !== "ready") resetForRetry(w.f, w.ref);
  await w.run();
};
const conversions = (w: World) => {
  const l = readLedger(w.f, "acme");
  return [...l.calls, ...l.interrupted, ...l.resolved].filter((c) => c.args.includes("publish-as-function"));
};

for (const kind of ["function", "routine"] as const) {
  test(`${kind}: the answer got lost and somebody published a change to the new function: nothing is recorded, and the play can be ended`, async () => {
    const w = new World(await approved(kind), kind);
    await publishWith(w, CONVERT, true);
    w.editFunction();
    await retry(w);
    expect({ status: w.play.status, published: w.published() }).toEqual({ status: "blocked", published: false });
    expect(w.play.statusMessage).toContain("was changed and published again after it was made");
    expect(await w.follow()).toMatchObject({ end: "stopped" });
    expect({ made: w.made, functions: w.functions().length }).toEqual({ made: 1, functions: 1 });
  }, 60_000);
}

test("a publish that never arrived, and a changed schedule somebody published by hand: gw says what differs and has it paused first", async () => {
  const w = new World(await approved("workflow"), "workflow");
  await publishWith(w, PUBLISH, false);
  w.scheduleLive();
  await retry(w);
  expect({ status: w.play.status, published: w.published() }).toEqual({ status: "blocked", published: false });
  expect(w.play.statusMessage).toContain("runs with another setting for its schedule");
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "pause", command: "gw pause acme/p-01", needsHuman: true });
  await w.follow();
}, 60_000);

test("an older version is live already: the person hears it before anything is published over it", async () => {
  const w = new World(await approved("workflow"), "workflow");
  w.olderLive();
  w.watching = true;
  await w.run();
  w.watching = false;
  expect({ sent: w.calls.filter((c) => c.startsWith(PUBLISH)).length, status: w.play.status }).toEqual({ sent: 0, status: "blocked" });
  expect(w.play.statusMessage).toContain("gw published nothing over it");
  await w.follow();
}, 60_000);

test("Clay accepted the publish and still shows an older version: it can still land, so nobody gets the draft", async () => {
  const w = new World(await approved("workflow"), "workflow");
  w.watching = true;
  w.onCall = (_n, args, run) => {
    if (!args.join(" ").startsWith(PUBLISH)) return run();
    w.olderLive();
    return { exitCode: 0, stdout: JSON.stringify({ workflow: { id: w.wf } }), stderr: "" };
  };
  await w.run();
  w.watching = false;
  w.onCall = undefined;
  expect({ status: w.play.status, open: earlierPublishes(w.f, w.play).open.length }).toEqual({ status: "blocked", open: 1 });
  w.unpublish();
  const reopen = () => reopenGate(w.f, w.ref, { gate: "B", comment: "Set the description of the first step back" });
  expect(reopen).toThrow("may still go live");
  await w.follow();
}, 60_000);

test("a person recorded that the conversion didn't happen, and Clay shows its function: the reopening is refused, and gw retry takes that back", async () => {
  const w = new World(await approved("function"), "function");
  await publishWith(w, CONVERT, true);
  const [fn] = w.functions();
  resolveInterruptedCall(w.f, "acme", conversions(w)[0]!.callId!, "did-not-happen", { by: "dana" });
  const reopen = () => reopenGate(w.f, w.ref, { gate: "B", comment: "Make the function trim the domain too" });
  expect(reopen).toThrow(`Clay shows function ${fn}, made from the tested group`);
  await retry(w);
  expect(w.play.status).toBe("done");
  expect(w.functions()).toEqual([fn!]);
}, 60_000);

/** Build runs again after a reopening that didn't look in Clay, as an older gw allowed. */
async function builtAgain(w: World): Promise<void> {
  const p = w.play;
  voidGateB(w.f, p, "The conversion got no answer");
  setStatus(w.f, { ...p, stage: "build", attempts: p.attempts.filter((a) => a.stage !== "build"), testedDraft: undefined, verifiedReportHash: undefined } as PlayState, "ready", "Gate B reopened");
  rmSync(join(w.f.root, ".greenware", "function-publish", "acme", `${p.id}.json`), { force: true });
  do await w.run();
  while (w.play.status === "ready" && w.play.stage !== "publish");
}

test("the group was built again after a conversion that landed: no second function while the first one is there, and every printed command gets on", async () => {
  const w = new World(await approved("function"), "function");
  await publishWith(w, CONVERT, true);
  const [fn] = w.functions();
  // Build made the draft long before the conversion was sent.
  w.state((s) => s.workflows[w.wf].snapshots.slice(1).forEach((x: { createdAt: string }) => (x.createdAt = new Date(Date.now() - 3_600_000).toISOString())), true);
  await builtAgain(w);
  expect(w.play).toMatchObject({ stage: "gate_b", status: "gate" });
  decideShown(w.f, w.ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
  await w.run();
  expect(w.functions()).toEqual([fn!]);
  expect(w.play.statusMessage).toContain(`This play made function ${fn}`);
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "retry", needsHuman: true, alternatives: [{ action: "stop" }] });
  expect(await w.follow()).toMatchObject({ end: "done" });
  expect(w.functions()).toHaveLength(1);
}, 60_000);

test("a function that was there before the conversion was sent is never taken for the one it made", async () => {
  const w = new World(await approved("function"), "function");
  await publishWith(w, CONVERT, false);
  const group = w.state((s) => s.workflows[w.wf].groups[0].id);
  w.clay("workflows", "groups", "publish-as-function", w.wf, group);
  w.state((s) => (s.workflows[w.functions()[0]!].createdAt = new Date(Date.now() - 3_600_000).toISOString()), true);
  await retry(w);
  expect({ status: w.play.status, published: w.published() }).toEqual({ status: "blocked", published: false });
  expect(w.play.statusMessage).toContain("was there before the conversion was sent");
}, 60_000);

test("a function made long after the conversion had ended is asked about, and recorded once the person says it is the play's", async () => {
  const w = new World(await approved("function"), "function");
  await publishWith(w, CONVERT, false);
  const group = w.state((s) => s.workflows[w.wf].groups[0].id);
  w.clay("workflows", "groups", "publish-as-function", w.wf, group);
  w.state((s) => (s.workflows[w.functions()[0]!].createdAt = new Date(Date.now() + 600_000).toISOString()), true);
  await retry(w);
  expect({ status: w.play.status, published: w.published() }).toEqual({ status: "blocked", published: false });
  expect(w.play.statusMessage).toContain("it was created after this call had ended");
  const next = nextStep(w.f, w.play);
  const command = next.command!;
  expect(command).toMatch(/^gw client resolve-call acme \S+ happened$/);
  expect(next).toMatchObject({ action: "resolve_call", needsHuman: true, alternatives: [{ action: "retry" }, { action: "stop" }] });
  // Every view prints that command: a retry alone only stops there again.
  expect(waysNamed(w.play)).toContain(command);
  expect(listInbox(w.f)).toMatchObject([{ next: command }]);
  expect(() => reopenGate(w.f, w.ref, { gate: "B", comment: "Make the function trim the domain too" })).toThrow("gw can't tell whether this play's conversion made it");
  resolveInterruptedCall(w.f, "acme", command.split(" ")[4]!, "happened", { by: "dana" });
  await retry(w);
  expect({ status: w.play.status, functions: w.functions().length }).toEqual({ status: "done", functions: 1 });
}, 60_000);

test("gw client resolve-call takes the other answer about a conversion once, and none once gw saw the function itself", async () => {
  const w = new World(await approved("function"), "function");
  await publishWith(w, CONVERT, false);
  const id = conversions(w)[0]!.callId!;
  const say = (outcome: "happened" | "did-not-happen") => recordAnswer(w.f, "acme", id, outcome, { by: "dana" }).call.resolution.outcome;
  expect(say("did-not-happen")).toBe("did-not-happen");
  expect(say("happened")).toBe("happened");
  expect(() => say("did-not-happen")).toThrow("An answer is final");

  const seen = new World(await approved("function"), "function");
  await publishWith(seen, CONVERT, true);
  await retry(seen);
  expect(seen.play.status).toBe("done");
  const registered = () => loadResources(seen.f, loadClient(seen.f, "acme")).filter((r) => r.kind === "function").map((r) => r.id);
  expect(registered()).toEqual(seen.functions());
  expect(() => recordAnswer(seen.f, "acme", conversions(seen)[0]!.callId!, "did-not-happen", { by: "dana" })).toThrow("An answer is final");
  expect(registered()).toEqual(seen.functions());
}, 60_000);

test("gw was killed before it noted the request Clay holds the conversion on: the reopening names it and says to deny it", async () => {
  const w = new World(await approved("function"), "function");
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  let killed = w.f;
  let held = false;
  w.watching = true;
  w.onCall = (_n, args, run) => {
    if (held) {
      killed = killedCopy(w.f.root);
      throw new Error("killed");
    }
    const r = run();
    held = args.join(" ").startsWith(CONVERT);
    return r;
  };
  await w.run();
  w.watching = false;
  w.onCall = undefined;
  w.f = killed;
  const id = /aar_\w+/.exec(JSON.stringify(conversions(w)[0]))![0];
  rmSync(join(w.f.root, ".greenware", "function-publish", "acme", "function-01.json"), { force: true });
  setStatus(w.f, w.play, "blocked", "Publish: gw was killed");
  expect(() => reopenGate(w.f, w.ref, { gate: "B", comment: "Make the function trim the domain too" })).toThrow(`Deny ${id} in Clay`);
}, 60_000);

describe("reopening after the workflow was deleted", () => {
  const comment = "The workflow was deleted in Clay: build it again";
  const deleted = async () => {
    const w = new World(await approved("workflow"), "workflow");
    w.remove();
    await w.run();
    expect(w.play.statusMessage).toContain("was deleted in Clay");
    return w;
  };
  const left = (w: World) => ({ stage: w.play.stage, status: w.play.status, snapshot: existsSync(join(playDir(w.f, w.ref), "snapshot.json")) });

  test("a read that fails changes nothing, and the same command works once Clay answers", async () => {
    const first = await deleted();
    first.watching = true;
    reopenGate(first.f, first.ref, { gate: "B", comment });
    first.watching = false;
    for (let at = 0; at < first.calls.length; at++) {
      const w = await deleted();
      w.watching = true;
      w.onCall = (n, _args, run) => (n === at ? LOST : run());
      const before = left(w);
      const where = first.calls[at]!;
      let failed = true;
      try {
        reopenGate(w.f, w.ref, { gate: "B", comment });
        failed = false;
      } catch {}
      w.watching = false;
      expect({ where, ...left(w) }).toEqual(failed ? { where, ...before } : { where, stage: "build", status: "ready", snapshot: false });
      if (failed) reopenGate(w.f, w.ref, { gate: "B", comment });
      expect({ where, ...left(w) }).toEqual({ where, stage: "build", status: "ready", snapshot: false });
    }
  }, 120_000);

  test("Build is told that the workflow is gone and to make a new one, also when gw was killed on the way", async () => {
    const w = await deleted();
    const { wf } = w;
    // As a kill after the snapshot was removed leaves it.
    savePlay(w.f, { ...w.play, builtGone: wf } as PlayState);
    rmSync(join(playDir(w.f, w.ref), "snapshot.json"));
    await retry(w);
    expect(nextStep(w.f, w.play)).toMatchObject({ action: "reopen" });
    reopenGate(w.f, w.ref as PlayRef, { gate: "B", comment });
    const prompt = renderStagePrompt(w.f, w.play, "build", []);
    expect(prompt).toContain("## The workflow was deleted in Clay");
    expect(prompt).toContain(`Workflow ${wf}, which this play built before, was deleted in Clay`);
  }, 60_000);
});
