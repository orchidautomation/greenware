/**
 * ORCHID-282: every play tab has the same layout (maestro left, board top right, at most one working pane
 * under it), stage panes close when their stage ends, a failed stage's pane stays until the person retries
 * or moves on, and reopening a play rebuilds the same layout. Herdr is the fake (test/fake-herdr.ts).
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { ensurePlayTab, PLAY_LAYOUT, stagePaneTitle } from "../src/herdr/layout.ts";
import { maestroName } from "../src/herdr/maestro.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { HerdrRunner } from "../src/runner/herdr.ts";
import { ScriptedRunner, SCRIPTED_DIR } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

const FAKE = join(import.meta.dir, "fake-herdr.ts");

function fake(script: Record<string, unknown> = {}) {
  const log = join(t.f.root, "herdr-calls.log");
  writeFileSync(log, "");
  process.env.FAKE_HERDR_LOG = log;
  process.env.FAKE_HERDR_SCRIPT = JSON.stringify(script);
  return {
    herdr: new Herdr({ bin: FAKE }),
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]),
  };
}

const is = (a: string, b: string) => (x: string[]) => x[0] === a && x[1] === b;
/** A split's shape: which pane it split, which way, and the ratio. */
const shape = (x: string[]) => [x[x.indexOf("--direction") + 1], x[x.indexOf("--ratio") + 1]];

/**
 * Each stage runs in a real (fake-Herdr) stage pane, exactly as HerdrRunner runs it; the scripted fixture
 * then writes what the agent would have, so the play advances through the real pipeline.
 */
function paneThenScript(herdr: Herdr): Runner {
  const panes = new HerdrRunner(herdr);
  const scripted = new ScriptedRunner();
  return {
    name: "herdr",
    async runStage(ctx) {
      const r = await panes.runStage(ctx);
      return r.ok ? scripted.runStage(ctx) : r;
    },
  };
}

describe("a play tab's layout (ORCHID-282)", () => {
  test("Decompose → Clarify → Research → Spec → Plan → Gate A leaves only the maestro and the board: every stage pane closed", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const { herdr, calls } = fake({ agents: { [maestroName(play)]: "w1:pM" } });
    const runner = paneThenScript(herdr);
    let p = await advance(t.f, play, { runner });
    expect([p.stage, p.status]).toEqual(["clarify", "waiting_human"]);
    // Waiting on questions: no stage is running, so no working pane is up.
    expect(p.herdr.stagePaneId).toBeUndefined();
    acceptAllDefaults(t.f, play);
    p = await advance(t.f, play, { runner });
    expect([p.stage, p.status]).toEqual(["gate_a", "gate"]);

    const c = calls();
    const viewer = p.herdr.viewerPaneId!;
    const stageSplits = c.filter(is("pane", "split"));
    // One working pane per stage run, each in the same slot: under the board, at the same ratio.
    expect(stageSplits.length).toBeGreaterThanOrEqual(5);
    for (const s of stageSplits) {
      expect(s[2]).toBe(viewer);
      expect(shape(s)).toEqual([PLAY_LAYOUT.working.direction, String(PLAY_LAYOUT.working.ratio)]);
    }
    // Each one was titled with its stage while it worked, and closed when it ended.
    const opened = stageSplits.length;
    const closed = new Set(c.filter(is("pane", "close")).map((x) => x[2]));
    expect(closed.size).toBe(opened);
    expect(closed.has("w1:pM")).toBe(false); // the maestro stays
    expect(closed.has(viewer)).toBe(false); // so does the board
    expect(c.filter(is("pane", "rename")).map((x) => x[3])).toContain(stagePaneTitle("working", "plan", 1));
    expect(p.herdr.stagePaneId).toBeUndefined();
    expect(p.herdr.stageAgent).toBeUndefined();
    expect(c.filter(is("tab", "create"))).toHaveLength(1); // one tab for the play, start to finish
  });

  test("a failed stage keeps its pane, titled stopped; the retry closes it and takes the same slot", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const decompose = join(SCRIPTED_DIR, "lookalikes", "decompose");
    process.env.FAKE_HERDR_CWD = playDir(t.f, play);
    // The first attempt's agent ends in an unknown state; the second finishes and writes its files.
    const { herdr, calls } = fake({ agents: { [maestroName(play)]: "w1:pM" }, promptStatus: ["unknown", "done"], onPrompt: `[ -f .second ] && cp "${decompose}"/* . ; touch .second` });
    const runner = new HerdrRunner(herdr);
    const ctx = (attempt: number) => ({
      factory: t.f,
      play: loadPlay(t.f, play),
      stage: "decompose" as const,
      dir: playDir(t.f, play),
      attempt,
      previousErrors: [],
      prompt: "x",
      model: "sonnet",
      env: {},
      updateHerdr: (patch: object) => {
        const cur = loadPlay(t.f, play);
        savePlay(t.f, { ...cur, herdr: { ...cur.herdr, ...patch } });
      },
    });
    const first = await runner.runStage(ctx(1));
    expect(first.ok).toBe(false);
    const failedPane = loadPlay(t.f, play).herdr.stagePaneId!;
    expect(failedPane).toBeTruthy(); // still recorded: the person can look at it
    let c = calls();
    expect(c).not.toContainEqual(["pane", "close", failedPane]);
    expect(c).toContainEqual(["pane", "rename", failedPane, stagePaneTitle("stopped", "decompose", 1)]);

    const second = await runner.runStage(ctx(2));
    expect(second.ok).toBe(true);
    c = calls();
    expect(c).toContainEqual(["pane", "close", failedPane]); // the retry replaced it
    const splits = c.filter(is("pane", "split"));
    expect(splits).toHaveLength(2);
    expect(splits[1]![2]).toBe(splits[0]![2]); // split off the same board
    expect(shape(splits[1]!)).toEqual(shape(splits[0]!)); // same direction and ratio
    expect(c.filter(is("pane", "rename")).map((x) => x[3])).toContain(stagePaneTitle("working", "decompose", 2));
    expect(loadPlay(t.f, play).herdr.stagePaneId).toBeUndefined(); // and its own pane closed when it finished
  });

  test("a failed stage's pane stays while the play needs a fix, and closes once the play moves on without a retry", async () => {
    t = tempFactory();
    t.f.config.herdr.maestro = false;
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    savePlay(t.f, { ...loadPlay(t.f, play), stage: "plan", status: "manual", herdr: { stagePaneId: "w1:pS", stageAgent: "gw-x" } });
    const { herdr, calls } = fake({ agents: { "gw-x": "w1:pS" } });
    const watch = () => runWatch(t.f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 2, intervalMs: 5, render: () => {} });
    await watch();
    expect(calls().some(is("pane", "close"))).toBe(false);
    expect(loadPlay(t.f, play).herdr.stagePaneId).toBe("w1:pS");

    // The person accepted the finding: the play is at Gate A, and nothing will retry that stage.
    savePlay(t.f, { ...loadPlay(t.f, play), stage: "gate_a", status: "gate" });
    await watch();
    expect(calls()).toContainEqual(["pane", "close", "w1:pS"]);
    const p = loadPlay(t.f, play);
    expect(p.herdr.stagePaneId).toBeUndefined();
    expect(p.herdr.stageAgent).toBeUndefined();
  });

  test("a viewer that only watches leaves the panes to the driver", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    savePlay(t.f, { ...loadPlay(t.f, play), stage: "gate_a", status: "gate", herdr: { stagePaneId: "w1:pS" } });
    const { herdr, calls } = fake();
    await runWatch(t.f, play, { drive: false, herdr, paneId: "w1:p1", maxTicks: 2, intervalMs: 5, render: () => {} });
    expect(calls().some(is("pane", "close"))).toBe(false);
  });

  test("reopening a play whose board is gone builds the same layout and ratios in a new tab, with the maestro it had", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const { herdr, calls } = fake();
    const build = async () => {
      const before = calls().length;
      const p = ensurePlayTab(t.f, herdr, play);
      // The board's driver starts the maestro on its first tick.
      await runWatch(t.f, play, { drive: true, herdr, paneId: p.herdr.viewerPaneId!, maxTicks: 1, intervalMs: 5, render: () => {} });
      const c = calls().slice(before);
      return { p, splits: c.filter(is("pane", "split")).map((x) => [x[2] === p.herdr.viewerPaneId ? "board" : x[2], ...shape(x)]), row: herdr.paneList(p.herdr.workspaceId!).filter((x) => x.tab_id === p.herdr.tabId).length, moves: c.filter(is("pane", "move")).map((x) => x[2] === p.herdr.viewerPaneId), swaps: c.filter(is("pane", "swap")).length, c };
    };
    const first = await build();
    expect(first.splits).toEqual([["board", PLAY_LAYOUT.maestro.direction, String(PLAY_LAYOUT.maestro.ratio)]]);
    // The board moved right of the maestro, out of the tab and back; a swap would take the person's focus (ORCHID-781).
    expect([first.moves, first.swaps, first.row]).toEqual([[true, true], 0, 2]);

    // The board pane was closed (or Herdr lost it): the play's tab is half there, maestro and all.
    herdr.paneClose(first.p.herdr.viewerPaneId!);
    const second = await build();
    expect(herdr.tabLabel(first.p.herdr.tabId!)).toBeNull(); // the old tab goes once the maestro has moved out
    expect(second.p.herdr.tabId).not.toBe(first.p.herdr.tabId);
    expect(second.p.herdr.stagePaneId).toBeUndefined();
    // The maestro and its conversation go on (ORCHID-781): moved beside the board, which then goes to its right as before.
    expect([second.splits, second.moves, second.swaps, second.row]).toEqual([[], [false, true, true], 0, 2]);
    expect(second.c.filter(is("agent", "start"))).toEqual([]);
    expect(second.c.filter(is("pane", "move")).at(-1)).toEqual(expect.arrayContaining(["--ratio", String(PLAY_LAYOUT.maestro.ratio)]));
    expect(herdr.agentGet(maestroName(play))?.pane_id).toBe(second.c.find(is("pane", "move"))![2]!);

    // While the board is live, reopening changes nothing.
    const again = calls().length;
    expect(ensurePlayTab(t.f, herdr, play).herdr.tabId).toBe(second.p.herdr.tabId);
    expect(calls().slice(again).some((x) => is("tab", "create")(x) || is("pane", "close")(x))).toBe(false);
  });

  test("a recorded tab id that now names someone else's tab (another session) is left open", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const { herdr, calls } = fake({ tabs: { "w1:t7": "my shell" }, gonePanes: ["w1:pOld"] });
    const ws = ensurePlayTab(t.f, herdr, play).herdr.workspaceId!; // records our workspace
    savePlay(t.f, { ...loadPlay(t.f, play), herdr: { workspaceId: ws, tabId: "w1:t7", viewerPaneId: "w1:pOld" } });
    ensurePlayTab(t.f, herdr, play);
    expect(calls()).not.toContainEqual(["tab", "close", "w1:t7"]);
  });
});
