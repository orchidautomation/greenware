/**
 * Clay's CLI can exit 0 with only part of its answer read. Half an answer is no answer: a read is asked again and then
 * fails, and a call that changes Clay counts as one without a clear answer, so nothing repeats it by itself. It is never
 * an empty list, "not found" or "done".
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, clayxReads, ClayUnavailableError, definitelyNotAccepted, mayStillLand } from "../src/clay/clayx.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { postBuildChecks } from "../src/core/checks.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { collectFunctions } from "../src/core/functions.ts";
import { readLedger, unanswered } from "../src/core/ledger.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
const oldBin = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (oldBin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = oldBin;
});

const cut = (command: string, times = 1) => injectFault(t.f.root, { command, kind: "cut_off", times });
const sent = (command: string) => readLedger(t.f, "acme").calls.filter((c) => !c.denied && c.args.join(" ").startsWith(command));
const code = (r: { stderr: string }) => (r.stderr ? JSON.parse(r.stderr).error.code : null);
const options = (play?: PlayRef, stage: "build" | "human" = "build") => ({ factory: t.f, client: loadClient(t.f, "acme"), stage, mode: t.f.config.clay, ...(play ? { play } : {}) });

async function atGateB(scenario = "lookalikes"): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "cut" });
  const runner = new ScriptedRunner(scenario);
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideShown(t.f, ref, { gate: "A", decision: "approved" });
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  return ref;
}

describe("a read", () => {
  test("is asked again, and the caller gets the whole answer", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "probe");
    expect(clayx(["workflows", "create", "--name", "Kept"], options(play)).exitCode).toBe(0);
    cut("workflows list");
    const r = clayx(["workflows", "list"], options(play));
    expect([r.exitCode, (r.json as { data: unknown[] }).data.length]).toEqual([0, 1]);
    cut("workflows list");
    const [bulk] = await clayxReads([["workflows", "list"]], options(play));
    expect([bulk!.exitCode, (bulk!.json as { data: unknown[] }).data.length]).toEqual([0, 1]);
  });

  test("that stays cut off has failed, and none of the half answer is passed on", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "probe");
    cut("workflows list", 100);
    for (const r of [clayx(["workflows", "list"], options(play)), ...(await clayxReads([["workflows", "list"]], options(play)))]) {
      expect([r.exitCode, code(r), r.stdout, r.json]).toEqual([5, "answer_cut_off", "", undefined]);
    }
  });

  test("live: a cut-off answer, and none at all", () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows list") echo '{"data":[{"id":"wf_1","na';;
  "audiences list") ;;`);
    t.f.config.clay = "live";
    for (const what of ["workflows", "audiences"]) expect(code(clayx([what, "list"], options(undefined, "human")))).toBe("answer_cut_off");
    // Help is text, and stays that.
    expect(clayx(["workflows", "list", "--help"], options(undefined, "human")).exitCode).toBe(0);
  });

  test("the workspace's functions: never an empty list", async () => {
    t = tempFactory();
    cut("functions list", 100);
    await expect(collectFunctions(t.f, loadClient(t.f, "acme"))).rejects.toThrow("answer_cut_off");
  });

  test("Clay's own check of the draft: never a pass", async () => {
    const ref = await atGateB();
    cut("workflows graph validate", 100);
    expect(() => postBuildChecks(t.f, loadPlay(t.f, ref), new Date(0).toISOString(), true)).toThrow(ClayUnavailableError);
  });
});

describe("a call that changes Clay", () => {
  test("isn't sent again, is on record without an answer, and what it made is found", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "probe");
    cut("workflows create");
    const r = clayx(["workflows", "create", "--name", "Once"], options(play));
    expect([r.exitCode, code(r), definitelyNotAccepted(r), mayStillLand(r)]).toEqual([5, "answer_cut_off", false, true]);
    expect(sent("workflows create").map(unanswered)).toEqual([true]);
    const again = clayx(["workflows", "create", "--name", "Once"], options(play));
    expect(again.json).toMatchObject({ adopted: true });
    expect((clayx(["workflows", "list"], options(play)).json as { data: unknown[] }).data).toHaveLength(1);
  });

  test("a signal: its create may have reached Clay, so the play stops for a person", async () => {
    t = tempFactory({ gold: true });
    const ref = createPlay(t.f, "acme", "lookalikes", { id: "sig" });
    const runner = new ScriptedRunner("engine-signal");
    await advance(t.f, ref, { runner });
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner });
    decideShown(t.f, ref, { gate: "A", decision: "approved" });
    cut("signals create");
    const stopped = await advance(t.f, ref, { runner, maxSteps: 1 });
    expect(stopped).toMatchObject({ stage: "build", status: "blocked" });
    expect(stopped.statusMessage).toContain("may have reached Clay, so it isn't sent again");
    expect(sent("signals create")).toHaveLength(1);
  });

  test("a publish: what Clay shows decides, and it isn't sent twice", async () => {
    const ref = await atGateB();
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "no holdout yet", ackNoStandards: true });
    cut("workflows publish");
    const after = await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes"), maxSteps: 1 });
    expect(after.stage).toBe("document");
    expect(sent("workflows publish").map(unanswered)).toEqual([true]);
    expect(JSON.parse(readFileSync(join(playDir(t.f, ref), "published.json"), "utf8"))).toMatchObject({ workflowId: snapshotOf(t.f, ref)!.workflowId, recoveredAfterInterruption: true });
  });
});
