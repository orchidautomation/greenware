/**
 * Every line about what a person asked for or agreed to is drawn at Gate A: in `gw show` and on the board (ORCHID-744).
 * agreed.test.ts has what each line says; this is that no screen drops one.
 */
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { AGREED_UNCHECKED } from "../src/core/agreed-words.ts";
import { advance } from "../src/core/engine.ts";
import { gateAList } from "../src/core/gate-asks.ts";
import { gateBlock, type SectionId } from "../src/core/gate-block.ts";
import { KEPT_FILE } from "../src/core/kept.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { App } from "../src/tui/App.tsx";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
let setup: Awaited<ReturnType<typeof testRender>> | undefined;
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  t?.cleanup();
});

type Entry = { items: string[] } & Record<string, unknown>;
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const scripted = new ScriptedRunner("lookalikes");

/** At Gate A, with what each stage states about the list changed. */
async function atGateA(change: Record<string, (agreed: Entry[]) => Entry[] | undefined> = {}): Promise<PlayRef> {
  t = tempFactory();
  const runner: Runner = {
    name: "scripted",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      const edit = change[ctx.stage];
      if (edit) {
        const path = join(ctx.dir, { research: "requirements.json", spec: "contract.json", plan: "prereqs.json" }[ctx.stage as "plan"]);
        const file = read(path);
        writeFileSync(path, JSON.stringify({ ...file, agreed: edit(file.agreed) }));
        if (ctx.stage === "plan") appendFileSync(join(ctx.dir, "plan.md"), "\n## Later\n\nNot built in this version: reading-result-1\n");
      }
      return r;
    },
  };
  const ref = createPlay(t.f, "acme", "Lookalikes off the last 45 days of closed-won. Route each one to its AE.", { id: "shown-01" });
  await advance(t.f, ref, { runner });
  answerQuestion(t.f, ref, "Q1", "US + UK, and also list end users who left");
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect([loadPlay(t.f, ref).stage, loadPlay(t.f, ref).attempts.at(-1)?.errors ?? []]).toEqual(["gate_a", []]);
  return ref;
}

/** Without marks, borders and where the rows end. */
const flat = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/[│!\s]+/g, "");

async function shownEverywhere(ref: PlayRef): Promise<{ lines: string[]; where: SectionId[] }> {
  const { agreed, agreedSays: says } = gateAList(t.f, loadPlay(t.f, ref));
  const lines = [says!.count, ...says!.marked, ...says!.facts, ...(agreed!.change ? [`To have one of these in the plan, send it back and name it: ${agreed!.change}`] : [])];
  const show = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "show", `${ref.client}/${ref.id}`], { cwd: t.f.root, env: { ...process.env, GW_RUNNER: "scripted", GW_CLAY: "twin", NO_COLOR: "1" } });
  const terminal = flat(show.stdout.toString());
  setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 220, height: 220 });
  const frame = async () => {
    for (let i = 0; i < 3; i++) await setup!.renderOnce();
    // The review is the last column.
    return flat(setup!.captureCharFrame().split("\n").map((l) => l.replace(/│\s*$/, "").split("│").at(-1)!).join("\n"));
  };
  await frame();
  setup.mockInput.pressKey("a");
  await Bun.sleep(5);
  const board = await frame();
  setup.renderer.destroy();
  setup = undefined;
  for (const l of lines) {
    expect(terminal).toContain(flat(l));
    expect(board).toContain(flat(l));
  }
  const all = gateBlock(t.f, loadPlay(t.f, ref), "A").sections;
  return { lines, where: all.filter((s) => s.lines.some((l) => lines.includes(l.text))).map((s) => s.id) };
}

test("every kind of line about what isn't simply in the plan is drawn, under READ THIS FIRST", async () => {
  const but = (agreed: Entry[], ...ids: string[]) => [{ ...agreed[0]!, items: agreed[0]!.items.filter((x) => !ids.includes(x)) }];
  const ref = await atGateA({
    spec: (agreed) => [...but(agreed, "idea-1"), { items: ["idea-1"], leftOut: "The CRM has no close dates" }],
    plan: (agreed) => [
      ...but(agreed, "idea-2", "reading-result-1"),
      { items: ["Q1"], words: "also list end users who left", leftOut: "It needs a second search" },
      { items: ["idea-2"], outOfReach: "No account has an owner" },
      { items: ["reading-result-1"], where: ["## Later"] },
    ],
  });
  const dir = playDir(t.f, ref);
  const file = read(join(dir, "questions.json"));
  file.questions.find((q: { id: string }) => q.id === "Q2").question = "Something else?";
  file.questions.push({ id: "Q90", question: "Weekly or daily?", why: "Cadence.", default: "Weekly", source: "human", priority: "P1", status: "answered", answer: "Daily", answeredBy: "human" });
  writeFileSync(join(dir, "questions.json"), JSON.stringify(file));
  const { lines, where } = await shownEverywhere(ref);
  for (const kind of ["Left out: ", "The spec leaves this out", "Named under a heading", "Q2 was changed in the play's files", "The plan doesn't say where this is", "This client has no data for this", "To have one of these in the plan"]) expect([kind, lines.some((l) => l.startsWith(kind))]).toEqual([kind, true]);
  expect(where).toEqual(["first"]);

  // Neither gw nor the file has what Research said any more.
  rmSync(join(dir, KEPT_FILE));
  const { agreed: _, ...rest } = read(join(dir, "requirements.json"));
  writeFileSync(join(dir, "requirements.json"), JSON.stringify(rest));
  expect((await shownEverywhere(ref)).lines.some((l) => l.startsWith("What Research said about the things"))).toBe(true);
}, 90_000);

test("that all of it has a place, that nobody checked and what there is no data for stand under COULD GO WRONG", async () => {
  const ref = await atGateA();
  expect(await shownEverywhere(ref)).toMatchObject({ lines: [expect.stringContaining("names a place for each of the")], where: ["risks"] });
  const path = join(playDir(t.f, ref), "prereqs.json");
  const { agreed, ...rest } = read(path) as { agreed: Entry[] };
  writeFileSync(path, JSON.stringify({ ...rest, agreed: [{ ...agreed[0]!, items: agreed[0]!.items.filter((x) => x !== "idea-2") }, { items: ["idea-2"], outOfReach: "No account has an owner" }] }));
  const facts = await shownEverywhere(ref);
  expect(facts.where).toEqual(["risks"]);
  expect(facts.lines.at(-1)).toStartWith("This client has no data for this: ");
  writeFileSync(path, JSON.stringify(rest));
  expect(await shownEverywhere(ref)).toEqual({ lines: [`${AGREED_UNCHECKED}.`], where: ["risks"] });
}, 90_000);
