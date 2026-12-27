import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadApproval } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { playDir, setStatus } from "../src/core/play.ts";
import { listInbox } from "../src/core/inbox.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, factoryAt } from "./helpers.ts";
import { copyOf, tidyAfterwards, World } from "./publish-world.ts";

tidyAfterwards();

/** What Gate B says of a version somebody published in Clay by hand (ORCHID-794). */

const LOST = { exitCode: 1, stdout: "", stderr: "socket hang up" };
const runner = new ScriptedRunner("lookalikes");
const YES = { gate: "B", decision: "approved", acceptUnverified: "The sample has no holdout data", ackNoStandards: true } as const;

/** A workflow play on its way to Gate B, or waiting there. */
async function atGateB(): Promise<World> {
  process.env.GW_SCENARIO = "lookalikes";
  const t = await factoryAt("gate_b");
  try {
    return new World(copyOf(t.f.root), "workflow");
  } finally {
    t.cleanup();
  }
}
const ask = (w: World) => (setStatus(w.f, w.play, "ready", "on its way to Gate B"), advance(w.f, w.ref, { runner }));
const liveNow = (w: World): string | null => w.state((s) => s.workflows[w.wf].publishedSnapshotId ?? null);
const unpublish = (w: World) => w.state((s) => void (s.workflows[w.wf].publishedSnapshotId = null), true);

test("a version somebody published by hand is named before Gate B asks, and gw retry asks once it is unpublished", async () => {
  const w = await atGateB();
  w.edit();
  w.publish();
  const live = liveNow(w)!;
  const stopped = await ask(w);
  expect(stopped).toMatchObject({ stage: "gate_b", status: "blocked" });
  expect(stopped.statusMessage).toContain(`A version of this workflow is live in Clay already: ${w.wf} at snapshot ${live}`);
  expect(stopped.statusMessage).toContain("Gate B wasn't asked. Unpublish it in Clay, then gw retry acme/p-01");
  expect(nextStep(w.f, stopped)).toMatchObject({ action: "retry", command: "gw retry acme/p-01", needsHuman: true, reason: expect.stringContaining(live) });
  expect(listInbox(w.f)).toContainEqual(expect.objectContaining({ play: "acme/p-01", next: "gw retry acme/p-01" }));
  unpublish(w);
  resetForRetry(w.f, w.ref);
  expect(await advance(w.f, w.ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
}, 60_000);

test("a version published while the play waits at Gate B: nothing is approved, also when Clay doesn't say", async () => {
  const w = await atGateB();
  w.edit();
  w.publish();
  const live = liveNow(w)!;
  const approve = () => decideShown(w.f, w.ref, YES);
  expect(approve).toThrow(new RegExp(`nothing was approved.*${live}.*Unpublish it in Clay, then approve again.*gw stop acme/p-01`, "s"));
  expect(loadApproval(w.f, w.ref, "B")).toBeNull();
  w.watching = true;
  w.onCall = (_n, args, run) => (args.slice(0, 2).join(" ") === "workflows get" ? LOST : run());
  expect(approve).toThrow("didn't confirm whether somebody published the workflow already");
  w.watching = false;
  expect(loadApproval(w.f, w.ref, "B")).toBeNull();
}, 60_000);

test("the very draft Gate B is about is live already: the review says so, and it can still be decided", async () => {
  const w = await atGateB();
  // Without go-live edits, what somebody publishes is what a yes would put live.
  rmSync(join(playDir(w.f, w.ref), "golive.md"), { force: true });
  w.publish();
  expect(await ask(w)).toMatchObject({ stage: "gate_b", status: "gate", statusMessage: expect.stringContaining("this draft is live in Clay already: somebody published it there") });
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "show", "acme/p-01"], { cwd: w.f.root, env: { ...process.env, HOME: w.f.root, GW_HOME: w.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "200" } });
  expect(r.stdout.toString().replace(/\s+/g, " ")).toContain("This draft is live in Clay already: somebody published it there");
}, 60_000);
