/** A `gw retry` or `gw reopen` that ends in the stop it started from says so and leads with something else, and refuses nothing (ORCHID-744). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { reopenGate } from "../src/core/gates.ts";
import { type Next, nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { approveShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
const workspace = process.env.GW_TWIN_WORKSPACE;
afterEach(() => {
  t?.cleanup();
  if (workspace === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = workspace;
});

const SAME = /ended in the same stop as last time \((\d+) times now\)/;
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
    expect(again.reason).toContain("gw retry ended in");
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
  expect(again.reason).toEndWith(first.reason);
});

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
  expect([SAME.exec(again.reason)?.[1], again.command]).toEqual(["2", 'gw reopen acme/p --gate A --comment "<what to do differently this time>"']);
  expect(again.reason).toStartWith("gw reopen ended in");
  expect(others(again)).toEqual(["gw logs acme/p --errors", first.command, 'gw stop acme/p --comment "<why>"']);
});
