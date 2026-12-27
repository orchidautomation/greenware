import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { holdDrafts } from "../src/core/draft-lock.ts";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/**
 * Two plays of one client in Build and Verify at once, each in a `gw` of its own (ORCHID-752). A test holds the client's
 * drafts while they are checked, so the other play's edits and test rows wait. Waiting must cost neither its retry.
 */
setDefaultTimeout(120_000);

let t: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

test("both reach Gate B at the first attempt of each stage, though the client's drafts are held again and again", async () => {
  t = tempFactory({ gold: true });
  const { f } = t;
  const runner = new ScriptedRunner("lookalikes");
  const plays = ["one", "two"].map((id) => createPlay(f, "acme", "lookalikes off the last 45 days of closed-won", { id }));
  for (const play of plays) {
    await advance(f, play, { runner });
    acceptAllDefaults(f, play);
    await advance(f, play, { runner });
    decideGate(f, play, { gate: "A", decision: "approved", waiveGold: "Exercise the twin" });
  }
  const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
  const runs = plays.map((play) => Bun.spawn([process.execPath, main, "run", `acme/${play.id}`], { env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin" }, stdout: "ignore", stderr: "ignore" }));
  // A third test and a third edit take turns on every draft, so both plays meet each kind in every stage.
  let turn = 0;
  let over = false;
  const both = Promise.all(runs.map((r) => r.exited)).then((codes) => ((over = true), codes));
  while (!over) {
    const hold = holdDrafts(f, "acme", turn++ % 2 ? "edit" : "test", null, 0);
    await Bun.sleep(400);
    if (!("busy" in hold)) hold.release();
    await Bun.sleep(150);
  }
  expect(await both).toEqual([0, 0]);
  for (const play of plays) {
    const now = loadPlay(f, play);
    expect([now.stage, now.status]).toEqual(["gate_b", "gate"]);
    expect(now.attempts.filter((a) => ["build", "verify"].includes(a.stage)).map((a) => [a.stage, a.outcome])).toEqual([["build", "success"], ["verify", "success"]]);
    expect(readFileSync(join(playDir(f, play), "events.jsonl"), "utf8")).not.toContain("draft_busy");
  }
});
