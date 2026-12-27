import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, readEvents, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext, StageRunResult } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-567: an exception while running or leaving a stage ends with the play blocked, a one-line reason and
// `gw retry`, never a crashed driver and a play left `ready · Interrupted` that no command acts on.

let t: TempFactory;
afterEach(() => t?.cleanup());

const IDEA = "lookalikes off last 45 days of closed-won, routed to AEs";
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");

/** The scripted lookalikes runner, with a hook after (or instead of) one stage's run. */
class FaultyRunner implements Runner {
  readonly name = "scripted";
  private readonly inner = new ScriptedRunner("lookalikes");
  constructor(private readonly fault: (ctx: StageContext, ran: () => Promise<StageRunResult>) => Promise<StageRunResult>) {}
  runStage(ctx: StageContext): Promise<StageRunResult> {
    return this.fault(ctx, () => this.inner.runStage(ctx));
  }
}

/** A play answered through Clarify, so the next advance runs Research → Spec → Plan → Gate A. */
async function answeredPlay(runner: Runner) {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", IDEA, { id: "lookalikes-01" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  return ref;
}

test("a throw while leaving Plan for Gate A (a setup record Gate A can't read) blocks the play with retry as the next step", async () => {
  // Plan ends with a folder in setup.json's place, so moveOn's loadSetup throws on the way to Gate A. (A contract
  // Gate A can't read no longer gets this far: Plan's own check (ORCHID 564) and the shared-artifact check (ORCHID 568)
  // refuse it as a flawed attempt. An unreadable approval counts as not approved (ORCHID-756, typed-words.test.ts).
  // setup.json is an engine record outside that check, read as Gate A opens. One cut short counts as none (ORCHID-795, below).)
  const runner = new FaultyRunner(async (ctx, ran) => {
    const r = await ran();
    if (ctx.stage === "plan") {
      mkdirSync(join(ctx.dir, "setup.json"));
    }
    return r;
  });
  const ref = await answeredPlay(runner);
  const play = await advance(t.f, ref, { runner });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("stopped on an engine error");
  expect(play.statusMessage).toContain("setup.json is a folder where a file should be");
  expect(play.statusMessage).toContain(`gw retry ${ref.client}/${ref.id}`);
  expect(play.statusMessage).not.toContain("\n");
  expect(play.attempts.every((a) => a.endedAt)).toBe(true);
  expect(nextStep(t.f, play)).toMatchObject({ action: "retry", command: `gw retry ${ref.client}/${ref.id}` });
  // The stack is kept for gw logs, not shown in the status.
  expect(readEvents(t.f, ref).some((e) => e.type === "note" && typeof e.data.stack === "string")).toBe(true);
  // A person removes the bad record; retry takes the blocked play on.
  rmSync(join(playDir(t.f, ref), "setup.json"), { recursive: true, force: true });
  expect(resetForRetry(t.f, ref).status).not.toBe("blocked");
});

test("a setup record cut short before Gate A doesn't stop the play there: approving writes it again", async () => {
  const runner = new FaultyRunner(async (ctx, ran) => {
    const r = await ran();
    if (ctx.stage === "plan") writeFileSync(join(ctx.dir, "setup.json"), "{ not json");
    return r;
  });
  const ref = await answeredPlay(runner);
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
});

test("a runner that throws mid-stage closes that attempt blocked with the error, and the play is blocked", async () => {
  const runner = new FaultyRunner(async (ctx, ran) => {
    if (ctx.stage === "research") throw new Error("runner exploded\n    at somewhere (file.ts:1:1)");
    return ran();
  });
  const ref = await answeredPlay(runner);
  const play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("research");
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toBe(`Research stopped on an engine error: runner exploded. gw logs acme/lookalikes-01 has the details; fix the cause, then gw retry acme/lookalikes-01`);
  const last = play.attempts.at(-1)!;
  expect(last).toMatchObject({ stage: "research", outcome: "blocked", errors: ["runner exploded"] });
  expect(last.endedAt).toBeTruthy();
});

test("an aborted run is still an interruption, not an engine error", async () => {
  const abort = new AbortController();
  const runner = new FaultyRunner(async (ctx, ran) => {
    if (ctx.stage === "research") {
      abort.abort();
      throw new Error("aborted by the caller");
    }
    return ran();
  });
  const ref = await answeredPlay(runner);
  await expect(advance(t.f, ref, { runner, signal: abort.signal })).rejects.toThrow("aborted by the caller");
  expect(loadPlay(t.f, ref).status).not.toBe("blocked");
});

test("gw retry runs on a play an older gw left `ready · Interrupted` after a successful stage", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", IDEA, { id: "lookalikes-01" });
  // What recovery left after a crash between stages: ready, "Interrupted: …", and no interrupted attempt.
  setStatus(t.f, loadPlay(t.f, ref), "ready", "Interrupted: resumed by gw watch (the gw process stopped without finishing); gw run resumes");
  const r = Bun.spawnSync(["bun", MAIN, "retry", "acme/lookalikes-01", "--json"], {
    env: { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", HERDR_ENV: "", HERDR_PANE_ID: "" },
  });
  const out = r.stdout.toString() + r.stderr.toString();
  expect(out).not.toContain("only blocked, manual or stopped plays can be retried");
  expect(r.exitCode).toBe(0);
  expect(loadPlay(t.f, ref).stage).not.toBe("decompose");
});
