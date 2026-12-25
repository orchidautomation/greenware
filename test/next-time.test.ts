/** What a play taught, kept at Gate B and used by the client's next play (ORCHID-753). Two simulated plays on the twin. */
import { expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cmdSave } from "../src/cli/save.ts";
import { advance } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { liveSiblingsAtGateB } from "../src/core/live-workflows.ts";
import { clientLessons, lessonsUsed } from "../src/core/next-time.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { chooseGitHub } from "../src/core/save-choice.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { tempFactory } from "./helpers.ts";
import { PretendGitHub, REPOSITORY } from "./save-helpers.ts";

/** A scripted agent that reads the client's lessons before it writes the spec, as the stage prompt asks. */
class Reader extends ScriptedRunner {
  seen = "";
  constructor() {
    super("lookalikes");
  }
  override async runStage(ctx: StageContext) {
    const r = await super.runStage(ctx);
    if (ctx.stage !== "spec") return r;
    const dir = join(ctx.dir, ".greenware", "context", "client", "lessons");
    if (existsSync(join(dir, "first.md"))) this.seen = readFileSync(join(dir, "first.md"), "utf8");
    if (this.seen) appendFileSync(join(ctx.dir, "spec.md"), "\nBuilds on lesson first#1: the same window of closed-won deals.\nAlso lesson first#99, which nobody wrote.\n");
    return r;
  }
}

async function toGate(f: Factory, ref: PlayRef, runner: ScriptedRunner): Promise<void> {
  await advance(f, ref, { runner });
  acceptAllDefaults(f, ref);
  await advance(f, ref, { runner });
}

test("a second play for the client uses a lesson of the first, and its gate and its pull request say which", async () => {
  const hub = new PretendGitHub();
  const t = tempFactory({ gold: true });
  try {
    const f = chooseGitHub(t.f, REPOSITORY, {}, () => {});
    const first: PlayRef = { client: "acme", id: "first" };
    const second: PlayRef = { client: "acme", id: "second" };
    createPlay(f, "acme", "lookalikes off the last 45 days of closed-won", { id: "first" });
    const runner = new Reader();
    await toGate(f, first, runner);
    decideGate(f, first, { gate: "A", decision: "rejected", by: "sam", comment: "Leave out companies under 50 people, they never renew", to: "plan" });
    await advance(f, first, { runner });
    decideGate(f, first, { gate: "A", decision: "approved", by: "sam" });
    await advance(f, first, { runner });

    // Gate B shows the list; the one approval takes it, so there is no other stop.
    const shown = gateReviewLines(f, loadPlay(f, first), "B").map((x) => x.text).join("\n");
    expect(shown).toContain("For next time: approving Gate B also keeps these for acme's later plays:");
    expect(shown).toContain("Leave out companies under 50 people");
    expect(clientLessons(f, "acme")).toEqual([]);
    decideGate(f, first, { gate: "B", decision: "approved", by: "sam", acceptUnverified: "The twin has no holdout data", ackNoStandards: true });
    const lessons = clientLessons(f, "acme");
    expect(lessons.map((x) => x.text).join("\n")).toContain("Leave out companies under 50 people");
    // Each thing has one home: an audience that is a recipe is only pointed to.
    const file = readFileSync(join(f.root, "clients/acme/lessons/first.md"), "utf8");
    const audiences = readFileSync(join(f.root, "clients/acme/audiences.md"), "utf8");
    for (const key of audiences.match(/audience\.(?:source|suppression)\.[a-z_-]+/g) ?? []) expect(file.split("\n").filter((l) => l.startsWith("- **#") && l.includes(key))).toEqual([]);
    expect((await advance(f, first, { runner })).status).toBe("done");

    createPlay(f, "acme", "lookalikes again, for the new quarter", { id: "second" });
    await toGate(f, second, runner);
    expect(runner.seen).toContain("Leave out companies under 50 people"); // the stage had the lesson in front of it
    expect(lessonsUsed(f, second).map((x) => x.id)).toEqual(["first#1"]); // a lesson nobody wrote isn't one
    expect(gateReviewLines(f, loadPlay(f, second), "A").map((x) => x.text).join("\n")).toContain("Builds on lesson first#1: ");
    decideGate(f, second, { gate: "A", decision: "approved", by: "sam" });
    const pr = hub.state.pulls.find((p) => p.head === "greenware/acme/second")!;
    expect(pr.body).toContain("first#1");
    expect(hub.file("greenware/acme/second", "index/acme/second.md")).toContain("first#1");
    await advance(f, second, { runner });
    decideGate(f, second, { gate: "B", decision: "approved", by: "sam", acceptUnverified: "The twin has no holdout data", ackNoStandards: true, ackLive: liveSiblingsAtGateB(f, second).map((s) => s.id) });
    // Neither pull request carries the other's play.
    expect(hub.changed("greenware/acme/second").filter((x) => x.includes("first"))).toEqual([]);
    hub.merge("greenware/acme/first");
    // Both added to the client's answers and audiences, so the second conflicts until it is brought up to date.
    expect(() => hub.merge("greenware/acme/second")).toThrow("git merge");
    expect(cmdSave(f, { json: false, print: () => {}, emit: () => {} }, { create: false, all: false, pull: true, files: false })).toBe(0);
    hub.merge("greenware/acme/second");
    const recipes = JSON.parse(hub.file("main", "clients/acme/audience-recipes.json")) as { recipes: { play: string }[] };
    expect(recipes.recipes).toEqual((JSON.parse(readFileSync(join(f.root, "clients/acme/audience-recipes.json"), "utf8")) as typeof recipes).recipes);
    expect(hub.file("main", "clients/acme/answers.jsonl")).toBe(readFileSync(join(f.root, "clients/acme/answers.jsonl"), "utf8"));
    expect(hub.files("main")).toContain("clients/acme/lessons/second.md");
    expect(existsSync(join(playDir(f, second), "spec.md"))).toBe(true);
  } finally {
    t.cleanup();
    hub.close();
  }
}, 90_000);
