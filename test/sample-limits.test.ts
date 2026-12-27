import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { creditLimit, readMeter } from "../src/core/meter.ts";
import { loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { Verification } from "../src/core/schemas.ts";
import { testMore } from "../src/core/test-more.ts";
import type { TempFactory } from "./helpers.ts";
import { approved, greedy, runner, type Seen, tested, where } from "./sample-play.ts";

/** ORCHID-799: what a round of tests may spend when Clay shows no cost, and what Gate B says of the records it tested. */

setDefaultTimeout(60_000);

let t: TempFactory;
let ref: PlayRef;
afterEach(() => t?.cleanup());

const CANADA = [{ type: "BinOp", key: "country", dataPath: ["contact_entity_field_values", "field", "country"], operator: "Equal", value: "Canada", entityType: "CONTACT" }];
/** Every test run the play started, with or without a cost. */
const ran = () => readMeter(t.f, ref, "twin").runs.size;
const report = () => Verification.parse(JSON.parse(readFileSync(join(playDir(t.f, ref), "verification.json"), "utf8")));

test("runs whose cost Clay never shows count as an assumed cost, so a round still keeps half, and the printed command always pays for one more test", async () => {
  ({ t, ref } = await approved(-1));
  const seen: Seen[] = [];
  let play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A1", "A3"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  // Each counts as a tenth of the play's 500 credits.
  expect(ran()).toBe(5);
  expect(seen[0]!.refused.at(-1)).toMatchObject({ code: "budget_would_exceed", details: { runsThatFit: 0 }, message: expect.stringContaining("so each counts as 50 credits, but only 0 of the 250 credits this round of tests may use are left") });
  expect(play.statusMessage).toContain("(250 of 250, 250 of them assumed because Clay hasn't shown the cost)");

  testMore(t.f, ref, {});
  play = await advance(t.f, ref, { runner: runner(greedy(seen, [])), maxSteps: 30 });
  expect(seen[1]!.prompt).toContain("Clay hasn't shown what a run of this play costs, so each counts as 50 credits");
  expect(ran()).toBe(10);

  // Credits a person adds never raise what an unknown run counts as.
  for (let round = 0, before = 10; round < 2; round++, before = ran()) {
    const add = Number(/gw test-more acme\/sample-01 --credits (\d+)/.exec(play.statusMessage ?? "")?.[1]);
    expect(add).toBeGreaterThanOrEqual(50);
    testMore(t.f, ref, { credits: add });
    play = await advance(t.f, ref, { runner: runner(greedy(seen, [])), maxSteps: 30 });
    expect(ran()).toBeGreaterThan(before);
  }
  expect(creditLimit(t.f, loadPlay(t.f, ref))).toBeLessThanOrEqual(1000);
});

test("only records that are in the source count as tested from it", async () => {
  ({ t, ref } = await approved(40, CANADA));
  const seen: Seen[] = [];
  let play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A1", "A3"], { seed: false })), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  const source = play.testSample!.source!;
  const fromSource = report().fromSource!;
  expect(tested(t.f, play)).toBe(6);
  expect(fromSource).toBeLessThan(6);
  expect(play.statusMessage).not.toContain(`6 of the ${source.count}`);
  expect(play.statusMessage).toContain(fromSource
    ? `Tested on a sample: ${fromSource} of the ${source.count} people in the source, and on ${6 - fromSource} real record`
    : `Tested on 6 real records, none of them shown to be in the source, which holds ${source.count} people.`);
  // The prompt names the audience to look in.
  expect(seen[0]!.prompt).toMatch(/gw clay audiences records search-ids --audience-id \S+`/);
  play = loadPlay(t.f, ref);
  expect(play.testSample!.source!.count).toBeGreaterThan(6);
});

test("a source nobody could count is said at Gate B", async () => {
  ({ t, ref } = await approved(40));
  injectFault(t.f.root, { command: "audiences records search-count", kind: "error", times: 50 });
  const play = await advance(t.f, ref, { runner: runner(greedy([], ["A1", "A3"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(play.statusMessage).toContain("Tested on 6 real records. How many the source holds isn't known: Clay didn't give the number.");
});

test("a report that names fewer rows than ran still says why testing stopped, and how to go on", async () => {
  ({ t, ref } = await approved(1));
  const play = await advance(t.f, ref, { runner: runner(greedy([], ["A1", "A3"], { cites: 5 })), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(tested(t.f, play)).toBe(5);
  expect(ran()).toBeGreaterThanOrEqual(12);
  expect(play.statusMessage).toContain("Testing stopped at the most records one round may test, with A2, A4 not proven. To test them too and keep what is proven: gw test-more acme/sample-01");
});

test("a step test that runs every later step too is held to the round's credits like a whole run", async () => {
  ({ t, ref } = await approved(40));
  let play = loadPlay(t.f, ref);
  const calls: { onward: string; alone: string }[] = [];
  const all = greedy([], ["A1", "A3"]);
  play = await advance(t.f, ref, { runner: runner(async (ctx) => {
    const done = await all(ctx);
    const o = { factory: t.f, client: loadClient(t.f, "acme"), play: ctx.play, stage: "verify" as const, mode: "twin" as const };
    const { runs, verdicts } = report();
    const wf = loadSnapshot(ctx.dir);
    const step = ["workflows", "nodes", "test", wf, verdicts.find((v) => v.id === "A1")!.nodeId!, "--source-run", runs[0]!.runId];
    const code = (r: { exitCode: number; stderr: string }) => (r.exitCode ? JSON.parse(r.stderr).error.code : "ran") as string;
    calls.push({ onward: code(clayx([...step, "--from-here"], o)), alone: code(clayx(step, o)) });
    return done;
  }), maxSteps: 30 });
  // 240 of the round's 250 are spent, and a whole run costs 40.
  expect(calls[0]!.onward).toBe("budget_would_exceed");
  expect(calls[0]!.alone).not.toBe("budget_would_exceed");
});

const loadSnapshot = (dir: string): string => JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")).workflowId;
