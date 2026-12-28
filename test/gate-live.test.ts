import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { gateReview, isGateApproved, loadApproval } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, playDir, setStatus } from "../src/core/play.ts";
import { listInbox } from "../src/core/inbox.ts";
import { recordedLiveItself } from "../src/core/live-workflows.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed, decideShown, factoryAt, readBy, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";
import { copyOf, tidyAfterwards, World } from "./publish-world.ts";

tidyAfterwards();

/** What Gate B says of a version somebody published in Clay by hand (ORCHID-794). */

const LOST = { exitCode: 1, stdout: "", stderr: "socket hang up" };
const runner = new ScriptedRunner("lookalikes");
const noEdits = new ScriptedRunner("no-audiences");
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

let sample: Promise<TempFactory> | undefined;
/** A play at Gate B whose plan changes nothing at go-live: what somebody publishes by hand is what a yes would put live. It is made once. */
const asTested = () => (sample ??= (async () => {
  const t = tempFactory({ gold: true });
  process.on("exit", t.cleanup);
  writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  writeFileSync(join(t.f.root, "customers.csv"), "domain\ncustomer.example\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  const ref = createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
  await advance(t.f, ref, { runner: noEdits });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: noEdits });
  decideConfirmed(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The sample has no holdout data" });
  expect(await advance(t.f, ref, { runner: noEdits })).toMatchObject({ stage: "gate_b", status: "gate" });
  return t;
})());

/** The very draft is live when Gate B asks, and the review says a yes publishes nothing. */
async function saidLive(): Promise<World> {
  process.env.GW_SCENARIO = "no-audiences";
  const w = new World(copyOf((await asTested()).f.root), "workflow");
  expect(existsSync(join(playDir(w.f, w.ref), "golive.md"))).toBe(false);
  w.publish();
  expect(await ask(w)).toMatchObject({ stage: "gate_b", status: "gate", statusMessage: expect.stringContaining("Approving puts it on record and publishes nothing again") });
  expect(recordedLiveItself(w.f, w.ref)).toContain("publishes nothing again");
  w.watching = true;
  return w;
}
const sent = (w: World) => w.calls.filter((c) => c.startsWith("workflows publish")).length;
const publish = (w: World) => advance(w.f, w.ref, { runner: noEdits, maxSteps: 1 });
/** Neither the review nor the play's message promises any more that a yes publishes nothing. */
const promises = (w: World) => [recordedLiveItself(w.f, w.ref) ?? "", w.play.statusMessage ?? ""].filter((x) => /publishes nothing again/.test(x));

test("unpublished before the yes: nothing is approved, the review says what is true now, and the next yes publishes once", async () => {
  const w = await saidLive();
  const old = gateReview(w.f, w.ref, "B")!.hash;
  unpublish(w);
  let said = "";
  try {
    readBy(() => decideConfirmed(w.f, w.ref, YES));
  } catch (e) {
    said = (e as Error).message;
  }
  expect(said).toContain("Gate B: nothing was approved. The review said that this draft is live in Clay already and that approving publishes nothing again. Clay shows no version live now, so a yes would publish it.");
  const now = said.match(/If that is what you want: gw approve acme\/p-01 --gate B .*--expect ([0-9a-f]{64})/)?.[1];
  expect(now).toBeString();
  expect(now).not.toBe(old);
  expect(loadApproval(w.f, w.ref, "B")).toBeNull();
  expect(promises(w)).toEqual([]);
  // A yes to the review that promised it, from another screen, is refused too.
  expect(() => decideConfirmed(w.f, w.ref, { ...YES, expectedArtifactHash: old })).toThrow("live-workflows.json");
  expect(loadApproval(w.f, w.ref, "B")).toBeNull();
  expect(sent(w)).toBe(0);
  expect(decideConfirmed(w.f, w.ref, { ...YES, expectedArtifactHash: now }).onlyRecords).toBeUndefined();
  await publish(w);
  expect(sent(w)).toBe(1);
  expect(existsSync(join(playDir(w.f, w.ref), "published.json"))).toBe(true);
}, 60_000);

test("unpublished between the yes and Publish: nothing is published, and Gate B asks again with the reason", async () => {
  const w = await saidLive();
  expect(decideShown(w.f, w.ref, YES)).toMatchObject({ decision: "approved", onlyRecords: true });
  unpublish(w);
  const back = await publish(w);
  expect(back).toMatchObject({ stage: "gate_b", status: "gate" });
  expect(back.statusMessage).toContain("Clay shows no version live now, so another yes publishes it");
  expect(promises(w)).toEqual([]);
  expect(isGateApproved(w.f, w.ref, "B")).toBe(false);
  expect(liveNow(w)).toBeNull();
  expect(sent(w)).toBe(0);
  expect(decideShown(w.f, w.ref, YES).onlyRecords).toBeUndefined();
  await publish(w);
  expect(sent(w)).toBe(1);
}, 60_000);

test("another version is live by the time Publish runs: nothing is published, and the play stops with the ways on", async () => {
  const w = await saidLive();
  decideShown(w.f, w.ref, YES);
  w.edit();
  w.publish();
  const live = liveNow(w)!;
  const back = await publish(w);
  expect(back).toMatchObject({ stage: "gate_b", status: "blocked" });
  expect(back.statusMessage).toContain(live);
  expect(liveNow(w)).toBe(live);
  expect(sent(w)).toBe(0);
}, 60_000);

test("Clay doesn't answer at the yes: nothing is approved, the review says it isn't known, and a later yes still only records", async () => {
  const w = await saidLive();
  const approve = () => decideShown(w.f, w.ref, YES);
  w.onCall = (_n, args, run) => (args.slice(0, 2).join(" ") === "workflows get" ? LOST : run());
  expect(approve).toThrow("didn't confirm whether somebody published the workflow already");
  expect(loadApproval(w.f, w.ref, "B")).toBeNull();
  expect(recordedLiveItself(w.f, w.ref)).toContain("Clay didn't say whether it still is");
  expect(w.play.statusMessage).toContain("Clay didn't say whether it still is");
  w.onCall = undefined;
  // Unpublished meanwhile: that review doesn't let a yes publish either.
  const live = liveNow(w)!;
  unpublish(w);
  expect(approve).toThrow("Clay shows no version live now, so a yes would publish it");
  expect(sent(w)).toBe(0);
  w.state((s) => void (s.workflows[w.wf].publishedSnapshotId = live), true);
  await ask(w);
  expect(approve()).toMatchObject({ onlyRecords: true });
  expect(await publish(w)).not.toMatchObject({ status: "blocked" });
  expect(sent(w)).toBe(0);
}, 60_000);

test("still live at the yes and at Publish: it is put on record, and nothing is published", async () => {
  const w = await saidLive();
  const live = liveNow(w)!;
  expect(decideShown(w.f, w.ref, YES)).toMatchObject({ onlyRecords: true });
  await publish(w);
  expect(JSON.parse(readFileSync(join(playDir(w.f, w.ref), "published.json"), "utf8"))).toMatchObject({ publishedSnapshotId: live, recoveredAfterInterruption: true });
  expect(sent(w)).toBe(0);
}, 60_000);
