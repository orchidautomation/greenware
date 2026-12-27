import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { listInbox } from "../src/core/inbox.ts";
import * as ledger from "../src/core/ledger.ts";
import { liveOffApproval } from "../src/core/live-approved.ts";
import { livePlays } from "../src/core/live-plays.ts";
import { nextStep } from "../src/core/next.ts";
import { pausePlay, previewResume, resumePlay } from "../src/core/pause.ts";
import { loadPause } from "../src/core/pause-record.ts";
import { playDir, readEvents } from "../src/core/play.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { resetForRetry, stopPlay } from "../src/core/engine.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { decideShown, factoryAt } from "./helpers.ts";
import { approved, copyOf, EVERY_5_MINUTES, killedCopy, LOST, SCENARIO, World } from "./publish-world.ts";

/** ORCHID-794: what gw says after a stop at Publish gets a person on, and a play that is done says when it doesn't run. */

const LISTED = /^workflows triggers list --workflow-id .*--scope live/;
const PUBLISH = "workflows publish";
const CONVERT = "workflows groups publish-as-function";

const retry = async (w: World) => {
  if (w.play.status !== "ready") resetForRetry(w.f, w.ref);
  do await w.run();
  while (w.play.status === "ready" && !w.play.wait);
};
/** One Publish, with `at` seeing every Clay call before it is made: what it returns is Clay's answer. */
async function publishing(w: World, at: (n: number, call: string, run: () => typeof LOST) => typeof LOST): Promise<void> {
  w.calls = [];
  w.watching = true;
  w.onCall = (n, args, run) => at(n, args.join(" "), run as () => typeof LOST);
  await w.run();
  w.watching = false;
  w.onCall = undefined;
}
/** The answer to this call is lost, and Clay answers nothing after it. */
const losing = (call: string, reached: boolean) => {
  let sent = false;
  return (_n: number, c: string, run: () => typeof LOST) => {
    if (sent) return LOST;
    sent = c.startsWith(call);
    if (sent && !reached) return LOST;
    const r = run();
    return sent ? LOST : r;
  };
};
const gw = (f: Factory, ...args: string[]) => {
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), ...args], { cwd: f.root, env: { ...process.env, HOME: f.root, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_SCENARIO: SCENARIO.workflow, GW_NO_UPDATE_CHECK: "1", COLUMNS: "200" } });
  return `${r.stdout}${r.stderr}`;
};

test("a play that is done while gw pause still has it stopped says so, and how to start it, in every view", async () => {
  const w = new World(await approved("workflow"), "workflow");
  await publishing(w, (_n, call, run) => {
    if (call.startsWith(PUBLISH)) w.schedule();
    return run();
  });
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "pause", command: "gw pause acme/p-01" });
  await pausePlay(w.f, w.ref);
  // Still at Publish, the play can also be ended.
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "retry", alternatives: [{ action: "stop", needsHuman: true }] });
  // They put the schedule right in Clay and publish that.
  const trigger = () => w.state((s) => s.workflows[w.wf].triggers[0]);
  w.state((s) => void delete s.workflows[w.wf].triggers[0].settings.scheduleConfig, true);
  w.publish();
  expect(trigger().status).toBe("paused");
  await retry(w);
  expect({ status: w.play.status, published: w.published() }).toEqual({ status: "done", published: true });

  const resume = "gw resume acme/p-01";
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "resume", command: resume, needsHuman: true, reason: expect.stringContaining("still paused") });
  expect(listInbox(w.f)).toContainEqual(expect.objectContaining({ kind: "off", play: "acme/p-01", next: resume, title: expect.stringContaining("still paused") }));
  expect(readFileSync(join(playDir(w.f, w.ref), "ops.md"), "utf8")).toContain(`nothing starts it until you run \`${resume}\``);
  for (const view of [["show", "acme/p-01"], ["status"], ["inbox"]]) expect({ view, out: gw(w.f, ...view) }).toEqual({ view, out: expect.stringContaining(resume) });
  // Nothing was started by itself, and once a person resumes it, nothing is left to say.
  expect(trigger().status).toBe("paused");
  await resumePlay(w.f, w.ref, await previewResume(w.f, w.ref));
  expect(loadPause(w.f, w.ref)).toBeNull();
  expect(nextStep(w.f, w.play).action).toBe("none");
}, 120_000);

describe("the tested function group was taken apart by hand before Publish sent anything", () => {
  for (const how of ["converted", "ungrouped", "deleted with its steps"] as const) {
    test(`${how}: gw reopen is the next step, and it finishes the play`, async () => {
      const w = new World(await approved("function"), "function");
      const group = w.state((s) => s.workflows[w.wf].groups[0].id);
      if (how === "converted") w.clay("workflows", "groups", "publish-as-function", w.wf, group);
      else w.state((s) => {
        const wf = s.workflows[w.wf];
        const inIt = new Set(wf.groups[0].nodeIds);
        wf.groups = [];
        if (how !== "ungrouped") wf.nodes = wf.nodes.filter((n: any) => !inIt.has(n.id));
      }, true);
      await w.run();
      if (how !== "deleted with its steps") expect(w.play.statusMessage).toContain("The tested function group isn't in");
      expect(nextStep(w.f, w.play)).toMatchObject({ action: "reopen", command: expect.stringMatching(/^gw reopen acme\/function-01 --gate B --comment "/) });
      expect(await w.follow()).toMatchObject({ end: "done" });
    }, 120_000);
  }

  test("a read that fails is no change: Publish says that it couldn't see the group, and a retry finishes the play", async () => {
    const w = new World(await approved("function"), "function");
    let graphs = 0;
    await publishing(w, (_n, call, run) => (call.startsWith("workflows graph get") && !call.includes("--mode") && ++graphs === 1 ? { exitCode: 1, stdout: "", stderr: "boom" } : run()));
    expect(graphs).toBeGreaterThan(0);
    expect(w.play.statusMessage).not.toContain("isn't in");
    expect(await w.follow()).toMatchObject({ end: "done" });
  }, 60_000);
});

describe("the trigger was deleted from the draft after a publish whose answer got lost", () => {
  const deleted = async () => {
    const w = new World(await approved("workflow"), "workflow");
    await publishing(w, losing(PUBLISH, true));
    w.state((s) => void s.workflows[w.wf].triggers.splice(0, 1), true);
    return w;
  };

  test("gw says that it can't confirm the settings, and every step it prints works", async () => {
    const w = await deleted();
    await retry(w);
    expect(w.published()).toBe(false);
    expect(w.play.statusMessage).toContain("was deleted from the draft, and Clay doesn't show with which inputSchema it still runs");
    const reopen = { action: "reopen", command: expect.stringMatching(/^gw reopen acme\/p-01 --gate B --comment "/) };
    expect(nextStep(w.f, w.play)).toMatchObject({ action: "pause", alternatives: [reopen, { action: "stop" }] });
    await pausePlay(w.f, w.ref);
    expect(nextStep(w.f, w.play)).toMatchObject({ ...reopen, alternatives: [{ action: "stop" }] });
    // Also after a retry once it is unpublished, which finds the draft without its trigger.
    w.unpublish();
    await retry(w);
    expect(w.play).toMatchObject({ stage: "publish", status: "blocked" });
    const next = nextStep(w.f, w.play);
    const command = next.command!;
    expect(next).toMatchObject(reopen);
    expect(gw(w.f, ...command.replace("<what to re-check>", "The trigger was deleted in Clay: make it again").match(/"[^"]*"|\S+/g)!.slice(1).map((x) => x.replaceAll('"', "")), "--no-run")).not.toContain("can't be reopened");
    expect(w.play).toMatchObject({ stage: "build", status: "ready" });
  }, 120_000);

  test("what the live list shows is compared: the same is approved, another schedule isn't", async () => {
    const w = await deleted();
    const snap = snapshotOf(w.f, w.play)!;
    // A trigger whose signed settings are all in that list.
    const signed = { ...snap, triggerSettings: Object.fromEntries(Object.entries(snap.triggerSettings!).map(([id, { inputSchema, ...rest }]) => [id, rest])) };
    const live = w.state((s) => s.workflows[w.wf].publishedSnapshotId);
    expect(liveOffApproval(w.f, w.play, signed, [], live)).toBeNull();
    w.state((s) => void (s.workflows[w.wf].publishedGraphs[live].triggers[0].settings.scheduleConfig = EVERY_5_MINUTES), true);
    expect(liveOffApproval(w.f, w.play, signed, [], live)).toEqual({ differs: [expect.stringContaining("another setting for its schedule")] });
  }, 60_000);
});

describe("what is live changes after gw has compared it once", () => {
  /** Runs Publish with the schedule changed and published before call `at`, and gw killed before call `kill`. */
  const run = async (at: number, kill = Infinity) => {
    const w = new World(await approved("workflow"), "workflow");
    let dead: Factory | undefined;
    await publishing(w, (n, _call, go) => {
      if (dead) throw new Error("killed");
      if (n === at) w.scheduleLive();
      if (n === kill) {
        dead = killedCopy(w.f.root);
        throw new Error("killed");
      }
      return go();
    });
    if (dead) w.f = dead;
    return w;
  };
  const files = (w: World) => ["published.json", "ops.md"].filter((x) => existsSync(join(playDir(w.f, w.ref), x)));

  test("it is compared again right before it goes on record, and a kill on the way leaves no record", async () => {
    const calm = await run(Infinity);
    const lists = calm.calls.flatMap((c, n) => (LISTED.test(c) ? [n] : []));
    const [first, again] = lists.slice(-2) as [number, number];
    expect(calm.published()).toBe(true);
    // The first comparison ends with the workflow's settings and its audiences; what is read then is for the record.
    const changed = calm.calls.findIndex((c, n) => n > first && /^workflows graph get/.test(c));
    expect(first < changed && changed < again).toBe(true);
    const w = await run(changed);
    expect({ status: w.play.status, files: files(w) }).toEqual({ status: "blocked", files: [] });
    expect(nextStep(w.f, w.play)).toMatchObject({ action: "pause", command: "gw pause acme/p-01" });

    for (let kill = changed; kill < w.calls.length; kill++) {
      const k = await run(changed, kill);
      expect({ kill, files: files(k) }).toEqual({ kill, files: [] });
      if (kill !== again) continue;
      await retry(k);
      expect({ status: k.play.status, files: files(k) }).toEqual({ status: "blocked", files: [] });
    }
  }, 240_000);
});

describe("a person recorded that the conversion didn't happen, and Clay shows its function", () => {
  const contradicted = async () => {
    const w = new World(await approved("function"), "function");
    await publishing(w, losing(CONVERT, true));
    const call = ledger.readLedger(w.f, "acme").calls.filter((c) => c.args.includes("publish-as-function")).at(-1)!;
    ledger.resolveInterruptedCall(w.f, "acme", call.callId!, "did-not-happen", { by: "dana" });
    return { w, id: call.callId! };
  };

  test("gw says that it takes that back, once, and keeps it in the play's history", async () => {
    const { w, id } = await contradicted();
    const said = spyOn(console, "error").mockImplementation(() => {});
    try {
      await retry(w);
      const lines = said.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(id));
      expect(lines).toEqual([expect.stringContaining(`dana recorded that call ${id} didn't happen, and Clay shows function ${w.functions()[0]}`)]);
    } finally {
      said.mockRestore();
    }
    expect(w.play.status).toBe("done");
    expect(readEvents(w.f, w.ref).filter((e) => e.data.callId === id)).toHaveLength(1);
  }, 60_000);

  test("when that can't be recorded, Publish stops and says why", async () => {
    const { w } = await contradicted();
    const write = spyOn(ledger, "resolveInterruptedCall").mockImplementation(() => {
      throw new Error("the ledger can't be written");
    });
    try {
      await retry(w);
    } finally {
      write.mockRestore();
    }
    expect(w.published()).toBe(false);
    expect(w.play).toMatchObject({ status: "blocked", statusMessage: expect.stringContaining("gw couldn't record that: the ledger can't be written") });
    await retry(w);
    expect(w.play.status).toBe("done");
  }, 60_000);
});

for (const kind of ["function", "routine"] as const) {
  test(`${kind}: Clay gives the new function's version no number: gw stops, and the play can be ended`, async () => {
    const w = new World(await approved(kind), kind);
    const unnumbered = (_n: number, call: string, run: () => typeof LOST) => {
      const r = run();
      return call.startsWith("workflows versions list") ? { ...r, stdout: r.stdout.replaceAll(/"number":\s*\d+/g, '"number":null') } : r;
    };
    await publishing(w, unnumbered);
    expect(w.published()).toBe(false);
    expect(w.play).toMatchObject({ status: "blocked", statusMessage: expect.stringContaining("no number") });
    expect(nextStep(w.f, w.play)).toMatchObject({ action: "stop", needsHuman: true, command: expect.stringMatching(/^gw stop acme\//) });
    expect(await w.follow()).toMatchObject({ end: "stopped" });
  }, 60_000);
}

describe("the workflow was deleted in Clay", () => {
  test("after it went live, before the docs were written: nothing says that it is live, and both ways on work", async () => {
    const w = new World(await approved("workflow"), "workflow");
    await w.run();
    expect({ stage: w.play.stage, published: w.published() }).toEqual({ stage: "document", published: true });
    const { wf } = w;
    w.remove();
    await w.run();
    expect(w.play.statusMessage).toContain("nothing of it is live any more");
    expect(w.play.wentLive).toBeUndefined();
    expect(nextStep(w.f, w.play)).toMatchObject({ action: "reopen", alternatives: [{ action: "stop" }] });
    for (const again of [async () => {}, () => retry(w)]) {
      await again();
      expect(w.play).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining(`${wf} was deleted in Clay`) });
      expect(["published.json", "ops.md"].filter((x) => existsSync(join(playDir(w.f, w.ref), x)))).toEqual([]);
      expect(livePlays(w.f)).toEqual([]);
      expect(nextStep(w.f, w.play)).toMatchObject({ action: "reopen", needsHuman: true, command: expect.stringMatching(/^gw reopen acme\/p-01 --gate B --comment "/) });
    }
    const other = new World(killedCopy(w.f.root), "workflow");
    stopPlay(other.f, other.ref, { comment: "It was deleted on purpose" });
    expect(other.play.status).toBe("stopped");
    w.f = loadFactory(w.f.root);
    expect(await w.follow()).toMatchObject({ end: "done" });
    expect(w.published()).toBe(true);
    expect(w.wf).not.toBe(wf);
  }, 180_000);

  test("while the play waited at Gate B: rejecting it has Build told to make a new one", async () => {
    const f = copyOf((await factoryAt("gate_b")).f.root);
    const w = new World(f, "workflow");
    const { wf } = w;
    w.remove();
    expect(() => decideShown(f, w.ref, { gate: "B", decision: "approved", acceptUnverified: "The sample has no holdout data", ackNoStandards: true })).toThrow("Reject to Build");
    decideShown(f, w.ref, { gate: "B", decision: "rejected", comment: "The workflow was deleted in Clay: build it again" });
    expect(w.play).toMatchObject({ stage: "build", status: "ready", builtGone: wf });
    const prompt = renderStagePrompt(f, w.play, "build", []);
    expect(prompt).toContain(`Workflow ${wf}, which this play built before, was deleted in Clay`);
    expect(prompt).toContain("Make a new one with `gw clay workflows create`");
  }, 120_000);
});
