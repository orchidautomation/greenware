/**
 * ORCHID-564: a play's viewer pane can outlive its `gw watch --drive` (a crash left a shell). gw herdr open
 * restarts the viewer in that pane, gw herdr doctor names it dead, and a driver that meets an error it can't hand
 * to the engine stops cleanly instead of dying with a stack. Herdr is the fake (test/fake-herdr.ts).
 */
import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlay, loadPlay, readEvents, refString, setStatus } from "../src/core/play.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { ensurePlayTab, viewerState } from "../src/herdr/layout.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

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
    script: (s: Record<string, unknown>) => (process.env.FAKE_HERDR_SCRIPT = JSON.stringify(s)),
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]),
  };
}

const runs = (calls: string[][]) => calls.filter((x) => x[0] === "pane" && x[1] === "run");
const tabs = (calls: string[][]) => calls.filter((x) => x[0] === "tab" && (x[1] === "create" || x[1] === "close"));

/** A play with its tab open; returns the viewer pane and the fake. */
function openTab() {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const h = fake();
  const play = ensurePlayTab(t.f, h.herdr, ref);
  return { ref, pane: play.herdr.viewerPaneId!, ...h };
}

test("a viewer pane left at a shell gets gw watch --drive again, in the same pane and tab", () => {
  const { ref, pane, herdr, script, calls } = openTab();
  script({ foreground: { [pane]: [["-zsh"], ["zsh", "-l"]] } });
  const before = calls().length;
  expect(viewerState(herdr, loadPlay(t.f, ref))).toBe("dead");
  const play = ensurePlayTab(t.f, herdr, ref);
  const after = calls().slice(before);
  expect(play.herdr.viewerPaneId).toBe(pane);
  expect(tabs(after)).toEqual([]);
  expect(runs(after)).toHaveLength(1);
  expect(runs(after)[0]![2]).toBe(pane);
  expect(runs(after)[0]![3]).toContain(`watch '${refString(ref)}' --drive`);
});

test("a live viewer, a pane running something else, and a Herdr that can't say are all left alone", () => {
  const { ref, pane, herdr, script, calls } = openTab();
  for (const [s, state] of [
    [{ foreground: { [pane]: [["bun", "/x/main.ts", "watch", refString(ref), "--drive"]] } }, "live"],
    [{ foreground: { [pane]: [["vim", "notes.md"]] } }, "busy"],
    [{ foreground: { [pane]: [["bash", "deploy.sh"]] } }, "busy"], // a script that may be reading its input
    [{ foreground: { [pane]: [["sh", "-c", "read answer"]] } }, "busy"],
    [{ foreground: { [pane]: [["login", "-p"]] } }, "busy"], // a password prompt is never typed into
    [{}, "live"], // older Herdr: no process-info
  ] as const) {
    script(s);
    expect(viewerState(herdr, loadPlay(t.f, ref))).toBe(state);
    const before = calls().length;
    ensurePlayTab(t.f, herdr, ref);
    expect(runs(calls().slice(before))).toEqual([]);
    expect(tabs(calls().slice(before))).toEqual([]);
  }
});

test("a viewer watching another play doesn't count as this play's", () => {
  const { ref, pane, herdr, script } = openTab();
  script({ foreground: { [pane]: [["gw", "watch", "acme/other-play", "--drive"]] } });
  expect(viewerState(herdr, loadPlay(t.f, ref))).toBe("busy");
});

test("a driver whose advance fails outside the engine stops with one clean error, recorded in gw logs", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  setStatus(t.f, loadPlay(t.f, ref), "ready", "test");
  const failing = async () => {
    throw new Error("disk vanished\n    at somewhere (x.ts:1:1)");
  };
  const run = runWatch(t.f, ref, { drive: true, herdr: null, maxTicks: 5, intervalMs: 5, render: () => {}, advance: failing as never });
  await expect(run).rejects.toThrow(`The driver for ${refString(ref)} stopped: disk vanished. gw logs ${refString(ref)} has the details; gw herdr open ${refString(ref)} starts it again.`);
  const note = readEvents(t.f, ref).find((e) => e.type === "note" && e.data.driver === "stopped");
  expect(note?.data.error).toContain("disk vanished");
});

test("gw herdr doctor names a dead viewer and the command that restarts it", async () => {
  const { ref, pane, script } = openTab();
  script({ foreground: { [pane]: [["zsh"]] } });
  const { herdrCommand } = await import("../src/herdr/commands.ts");
  const saved = { bin: process.env.HERDR_BIN_PATH, log: console.log };
  process.env.HERDR_BIN_PATH = FAKE;
  const lines: string[] = [];
  console.log = (...x: unknown[]) => void lines.push(x.join(" "));
  try {
    await herdrCommand(t.f, "doctor", []);
  } finally {
    console.log = saved.log;
    if (saved.bin === undefined) delete process.env.HERDR_BIN_PATH;
    else process.env.HERDR_BIN_PATH = saved.bin;
  }
  const row = lines.find((l) => l.includes(refString(ref)));
  expect(row).toContain(`viewer=dead (gw herdr open ${refString(ref)} restarts it)`);
});
