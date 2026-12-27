/** What each step writes, as a sentence to read out, and the steps that differ from the plan, by name (ORCHID-764). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { differencesReadOut } from "../src/core/plan-graph.ts";
import { loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { gateBReport } from "../src/core/review.ts";
import { statusSays, writesSaid } from "../src/core/write-lines.ts";
import { showJson } from "../src/cli/views.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());
const REF: PlayRef = { client: "acme", id: "p-01" };

test("a status code reads as words", () => {
  expect(["held:pending_ae_review", "skipped:below_fit", "pending_ae_review", "rejected", "held:not_icp"].map(statusSays)).toEqual(["awaiting AE review", "skipped: below fit", "awaiting AE review", "rejected", "held: not ICP"]);
  expect(statusSays("Review queue")).toBeNull();
});

test("each step that writes gets one sentence at both gates, with what happens to the record and the step's name", async () => {
  t = await factoryAtGateA();
  expect(writesSaid(t.f, loadPlay(t.f, REF), "A").map((w) => w.says)).toEqual([
    "Marks the company as awaiting AE review (Audiences: pending_ae_review)",
    "Creates a task for the rep (Rep task: seed AE)",
    "Marks the company as rejected (Audiences: rejected)",
  ]);
  decideGate(t.f, REF, { gate: "A", decision: "approved" });
  const play = await advance(t.f, REF, { runner: new ScriptedRunner("lookalikes") });
  expect(play.stage).toBe("gate_b");
  const writes = writesSaid(t.f, play, "B");
  expect(writes.map((w) => w.step)).toEqual(["Write to Audiences: skipped:below_fit", "Write to Audiences: held:pending_ae_review"]);
  expect(writes[1]!.says).toStartWith("Marks the company as awaiting AE review, and saves ");
  expect(writes[1]!.says).toEndWith("on it (Write to Audiences: held:pending_ae_review)");
  expect(showJson(t.f, play).gate!.writes).toEqual(writes);
  // One that stays off once live isn't promised, whether the draft's settings or Clay said what it does.
  const off = (id: string, name: string) => ({ id, name, why: "`handoff` is false" });
  const held = (JSON.parse(readFileSync(join(playDir(t.f, REF), "build", "graph.json"), "utf8")) as { nodes: { id: string; name: string }[] }).nodes.find((n) => n.name === writes[1]!.step)!;
  const shut = writesSaid(t.f, play, "B", { steps: [{ id: "n9", name: "Tell the AE", why: "sends a message", off: true }], off: [off(held.id, held.name), off("n9", "Tell the AE")], unknownRuns: 0 });
  expect(shut[0]).toEqual(writes[0]!);
  expect(shut[1]!.says).toEndWith("on it, but not after publishing: this step stays off (Write to Audiences: held:pending_ae_review)");
  expect(shut[2]!.says).toBe("Sends a message, but not after publishing: this step stays off (Tell the AE)");
  // Every step the draft doesn't have, or has besides the plan, is named in what gw gives to read out.
  const { differences, readOut } = gateBReport(t.f, play).planGraph!;
  const named = differences.flatMap((d) => /node "(.+?)"/.exec(d)?.[1] ?? []);
  expect(named.length).toBeGreaterThan(5);
  for (const name of named) expect(readOut.join(" ")).toContain(`"${name}"`);
});

test("a plan's own words say what a write without a status code saves, and what leaves Clay is told", async () => {
  t = await factoryAtGateA();
  const plan = join(import.meta.dir, "..", "fixtures", "real-plans", "job-change", "play");
  for (const n of ["plan.md", "prereqs.json"]) {
    rmSync(join(playDir(t.f, REF), n), { force: true });
    cpSync(join(plan, n), join(playDir(t.f, REF), n));
  }
  const says = writesSaid(t.f, loadPlay(t.f, REF), "A").map((w) => w.says);
  expect(says).toContain("Writes or sends outside Clay with create-task (Create AE task)");
  expect(says).toContain("Saves to the person in Clay's Audiences. The plan says: Stores the existing domains plus the new one (Write person history)");
  expect(says.some((x) => x.startsWith("Saves to the company in Clay's Audiences") && x.endsWith("(Write company cooldown)"))).toBe(true);
  expect(says.join("\n")).not.toContain("Look up new company");
});

test("differences read out by kind; how steps are wired names none", () => {
  expect(differencesReadOut([
    `the plan's graph has node "Rep task: seed AE", which the draft does not build — deferred`,
    `the built graph has node "Play settings", which the plan's graph does not plan`,
    `node "Fit" is a code in the draft but a conditional in the plan — simpler`,
    `the draft wires "A" → "B", which the plan's graph does not`,
  ])).toEqual(['Planned and not built: "Rep task: seed AE".', 'Built and not in the plan: "Play settings".', 'Built as another kind of step: "Fit".']);
});
