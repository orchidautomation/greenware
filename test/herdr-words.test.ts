/**
 * ORCHID-781: opening a play's window again loses no word the person typed, whatever holds the window's shell and whoever
 * the words were for: they are still on the screen, or saved and named. Herdr is the stand-in (test/fake-herdr.ts).
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, readlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paneTextDir } from "../src/core/pane-text.ts";
import { createPlay, loadPlay, type PlayRef, readEvents, savePlay } from "../src/core/play.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { ensurePlayTab, openStagePane, tidyLeftWindows } from "../src/herdr/layout.ts";
import { maestroName } from "../src/herdr/maestro.ts";
import { writeMaestroRecord } from "../src/herdr/maestro-settings.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { endShell, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const linux = existsSync("/proc/self/stat");
let t: TempFactory;
let ref: PlayRef;
let log: string;
const shells: { kill: () => void }[] = [];
const script = (s: Record<string, unknown>) => (process.env.FAKE_HERDR_SCRIPT = JSON.stringify(s));
beforeEach(() => {
  t = tempFactory();
  ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-01" });
  log = join(t.f.root, "herdr-calls.log");
  writeFileSync(log, "");
  process.env.FAKE_HERDR_LOG = log;
  delete process.env.FAKE_HERDR_CWD;
  script({});
});
afterEach(() => {
  for (const s of shells.splice(0)) s.kill();
  t?.cleanup();
});

const herdr = () => new Herdr({ bin: join(import.meta.dir, "fake-herdr.ts") });
const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const of = (a: string, b: string) => calls().filter((c) => c[0] === a && c[1] === b);
const set = (patch: Partial<PlayState>) => savePlay(t.f, { ...loadPlay(t.f, ref), ...patch });
const notes = () => readEvents(t.f, ref).filter((e) => e.type === "note").map((e) => e.data as Record<string, unknown>);

/** A real interactive shell at its prompt, in a terminal of its own. `used`: the person typed in it, long after it started. */
async function shell(used = false): Promise<number> {
  let seen = "";
  const proc = Bun.spawn(["bash", "--norc", "--noprofile", "-i"], { env: { ...process.env, PS1: "$ " }, terminal: { cols: 80, rows: 24, data: (_, d) => void (seen += new TextDecoder().decode(d)) } });
  shells.push({ kill: () => endShell(proc) });
  for (const end = Date.now() + 50_000; !seen.includes("$ "); await Bun.sleep(20)) if (Date.now() > end) throw new Error("waited too long");
  if (used) utimesSync(readlinkSync(`/proc/${proc.pid}/fd/0`), new Date(Date.now() + 60_000), new Date());
  return proc.pid;
}

describe("no word the person typed is lost when a play's window is opened again", () => {
  const WINDOW = { idle: [["bash", "-i"], "$ "], "a program running": [["vim", "notes.md"], "my notes"], "a half-typed line": [["bash", "-i"], "$ rm -rf my-old-notes"] } as const;
  const cases = (["idle", "a program running", "a half-typed line"] as const).flatMap((window) => (["maestro", "stage", "none"] as const).flatMap((draft) => (["retry", "open", "restart"] as const).map((how) => [window, draft, how] as const)));
  test.if(linux).each(cases)("its shell: %s; a draft: %s; %s", async (window, draft, how) => {
    const [s, used] = await Promise.all([shell(), shell(true)]);
    const h = herdr();
    const was = ensurePlayTab(t.f, h, ref).herdr;
    const viewer = was.viewerPaneId!;
    const maestro = h.paneSplit(viewer, { direction: "right", cwd: t.f.root });
    const stage = h.paneSplit(viewer, { direction: "down", cwd: t.f.root });
    h.paneRename(maestro, "maestro");
    h.paneRename(stage, "stopped · Research (attempt 1)");
    writeMaestroRecord(t.f, ref, { pane: maestro, introDue: false, told: null });
    set({ stage: "research", status: how === "retry" ? "ready" : "manual", herdr: { ...was, viewerTypedAt: 1, stagePaneId: stage, stageAgent: "gw-old" } });
    const [front, text] = WINDOW[window];
    const name = maestroName(ref);
    // After a restart every Claude is gone, and what is typed stands in the shells that took their place.
    const live = how !== "restart";
    if (live) writeFileSync(`${log}.state.json`, JSON.stringify({ ...JSON.parse(readFileSync(`${log}.state.json`, "utf8")), agents: { [name]: maestro, "gw-old": stage } }));
    const typed = { maestro, stage, none: null }[draft];
    script({
      screens: { [draft === "maestro" ? name : draft === "stage" ? "gw-old" : "-"]: "draft" },
      foreground: { [viewer]: [front], ...(live ? {} : { [maestro]: [["bash", "-i"]], [stage]: [["bash", "-i"]] }) },
      shellPids: { "*": s, [viewer]: window === "idle" ? s : used, ...(live || !typed ? {} : { [typed]: used }) },
      paneTexts: { [viewer]: text, ...(live ? {} : { [maestro]: "$ ", [stage]: "$ ", ...(typed ? { [typed]: "$ echo only US accounts" } : {}) }) },
    });
    const now = ensurePlayTab(t.f, h, ref, 1).herdr;
    expect(now.viewerPaneId === viewer).toBe(window === "idle");
    script({ ...JSON.parse(process.env.FAKE_HERDR_SCRIPT!), foreground: { ...JSON.parse(process.env.FAKE_HERDR_SCRIPT!).foreground, [now.viewerPaneId!]: [["gw", "watch", "acme/p-01", "--drive"]] } });
    let began = false;
    let ticks = 0;
    await runWatch(t.f, ref, {
      drive: true, herdr: h, paneId: now.viewerPaneId!, tidyAfterMs: 0, render: () => {},
      get maxTicks() { return began || how !== "retry" ? Math.min(ticks + 3, 6) : 400; },
      get intervalMs() { ticks++; return 5; },
      advance: (async () => {
        await openStagePane(t.f, h, loadPlay(t.f, ref), { withMaestro: true, cwd: t.f.root, stage: "research", attempt: 2, waitMs: 5 });
        began = true;
        return set({ status: "manual" });
      }) as never,
    });
    if (!live) tidyLeftWindows(t.f, h, "acme", [maestro, stage, viewer]);
    const open = (pane: string) => h.paneExists(pane);
    if (window !== "idle") expect(open(viewer)).toBe(true);
    const file = join(paneTextDir(t.f, ref), "gw-old.unsent.txt");
    const saved = existsSync(file) && readFileSync(file, "utf8") === "hold on, first\n" && notes().some((n) => n.stagePane === "closed with unsent words");
    if (live) {
      // The maestro goes on, with its conversation, left of the play's window.
      expect(h.agentGet(name)?.pane_id).toBe(maestro);
      expect(h.paneTab(maestro)).toBe(now.tabId!);
      expect(of("agent", "start")).toEqual([]);
      // A stage's Claude goes only with a new try, and what stood in its box is kept then.
      expect(open(stage)).toBe(how !== "retry");
      expect(saved).toBe(how === "retry" && draft === "stage");
      if (window !== "idle") expect(h.tabLabel(was.tabId!)).toBe("p-01's old window");
    } else if (typed) expect(open(typed)).toBe(true);
  });
});
