import { afterAll, afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { testRender } from "@opentui/solid";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { hostName, leasePath } from "../src/core/lease.ts";
import { createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import type { PlayWait } from "../src/core/schemas.ts";
import { nextStep } from "../src/core/next.ts";
import { listInbox } from "../src/core/inbox.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { App } from "../src/tui/App.tsx";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { until } from "./run-helpers.ts";

// ORCHID-761 with ORCHID-742: a wait that ends moves no file, and a window that is open reads and draws only when one
// moves. It still starts the play within a look or two, and costs nothing while the play waits.
setDefaultTimeout(60_000);

let t: TempFactory;
let setup: Awaited<ReturnType<typeof testRender>> | undefined;
const original = fs.readFileSync;
const reads = spyOn(fs, "readFileSync");
// Every file of a test group shares one process: a spy left on would be the next file's "original", and call itself.
afterAll(() => reads.mockRestore());
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  t?.cleanup();
});
/** How many files of the factory were read since the last call. A window's look at its own claim on the play (lease.ts driverOf) isn't one: it says, every time, that no other window took it over. */
function factoryReads(): number {
  const n = reads.mock.calls.filter((c) => String(c[0]).startsWith(t.f.root) && !String(c[0]).startsWith(join(t.f.root, ".greenware", "drivers"))).length;
  reads.mockClear();
  return n;
}

const P: PlayRef = { client: "acme", id: "p1" };
const LOOK = 20;
/** A play that waits for `ms` more. */
function waits(ms: number, over: Partial<PlayWait> = {}): number {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won", { id: P.id });
  const due = Date.now() + ms;
  savePlay(t.f, { ...play, wait: { kind: "network", source: "clay", stage: "decompose", since: new Date().toISOString(), until: new Date(due).toISOString(), tries: 1, waitedMs: 60_000, runs: 1, checks: 0, paid: 0, ...over } });
  return due;
}

test("the play window reads and draws nothing while the play waits, and starts it when the wait ends", async () => {
  const due = waits(1500);
  let startedAt = 0;
  let screens = 0;
  let idle = -1;
  setTimeout(factoryReads, 600); // the first look is over
  setTimeout(() => (idle = factoryReads()), 1300);
  await runWatch(t.f, P, { drive: true, herdr: null, intervalMs: LOOK, maxTicks: 120, render: () => void screens++, advance: async () => {
    startedAt ||= Date.now();
    return savePlay(t.f, { ...loadPlay(t.f, P), status: "stopped", wait: undefined });
  } });
  expect(idle).toBe(0);
  expect(startedAt).toBeGreaterThanOrEqual(due);
  expect(startedAt - due).toBeLessThan(500);
  expect(screens).toBe(2); // waiting, then stopped
});

test("the board does the same: no read and no redraw while a play waits, then one start and no more", async () => {
  const due = waits(1500);
  const kicked: number[] = [];
  setup = await testRender(() => <App factory={t.f} refreshMs={LOOK} links={false} actions={{ kick: (_, byItself) => void kicked.push(byItself ? Date.now() : 0), retry: () => {}, quit: () => {} }} />, { width: 120, height: 34 });
  await setup.renderOnce();
  await Bun.sleep(300);
  const draws = spyOn(setup.renderer, "requestRender");
  factoryReads();
  await Bun.sleep(700);
  expect(Date.now()).toBeLessThan(due);
  expect(factoryReads()).toBe(0);
  expect(draws).toHaveBeenCalledTimes(0);
  expect(kicked).toEqual([]);
  await until(() => kicked.length > 0);
  expect(kicked[0]! - due).toBeGreaterThanOrEqual(0);
  expect(kicked[0]! - due).toBeLessThan(500);
  await Bun.sleep(200);
  expect(kicked).toHaveLength(1);
});

test("a play that goes on elsewhere shows on the board at its next look", async () => {
  waits(3_600_000);
  setup = await testRender(() => <App factory={t.f} refreshMs={LOOK} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 120, height: 34 });
  await setup.renderOnce();
  savePlay(t.f, { ...loadPlay(t.f, P), status: "blocked", wait: undefined, statusMessage: "Decompose stopped waiting: a test" });
  await Bun.sleep(200);
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("✗ 1 stopped");
});

test("a run that died long ago doesn't make the play window read it again and again", async () => {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: P.id });
  const at = new Date(Date.now() - 25 * 3_600_000).toISOString();
  const attempts = [{ stage: "decompose", attempt: 1, startedAt: at, errors: [], runner: "scripted", runId: "r-old", owner: { pid: Bun.spawnSync(["true"]).pid, host: hostName() } }];
  writeSignedRecord(t.f, join(playDir(t.f, P), "state.json"), "state.json", { ...loadPlay(t.f, P), status: "running", attempts, attemptSeq: 1, updatedAt: at });
  const state = join(playDir(t.f, P), "state.json");
  let screens = 0;
  reads.mockClear();
  setTimeout(() => reads.mockClear(), 400);
  await runWatch(t.f, P, { drive: true, herdr: null, intervalMs: LOOK, maxTicks: 50, render: () => void screens++, advance: async () => loadPlay(t.f, P) });
  expect(reads.mock.calls.filter((c) => String(c[0]) === state)).toEqual([]);
  expect(screens).toBe(1);
});

test("in Herdr a wait that is over and that no window goes on with is said, with what starts it", () => {
  for (const [left, action, stopped] of [[3_600_000, "wait", 0], [-30_000, "wait", 0], [-120_000, "open_tab", 1]] as const) {
    waits(left);
    const f = { ...t.f, config: { ...t.f.config, runner: "herdr" as const } };
    // A wait is written when it starts, long before it ends.
    const at = new Date(Date.now() - 24 * 3_600_000).toISOString();
    writeSignedRecord(f, join(playDir(f, P), "state.json"), "state.json", { ...loadPlay(f, P), updatedAt: at });
    expect(nextStep(f, loadPlay(f, P)).action).toBe(action);
    expect(listInbox(f).filter((x) => x.kind === "stopped")).toHaveLength(stopped);
    t.cleanup();
  }
});

test("the board tries again when a start came to nothing", async () => {
  waits(100);
  let kicks = 0;
  setup = await testRender(() => <App factory={t.f} refreshMs={LOOK} carryOnAgainMs={300} links={false} actions={{ kick: () => void kicks++, retry: () => {}, quit: () => {} }} />, { width: 120, height: 34 });
  await until(() => kicks >= 2, 5_000);
});

for (const [how, moveOn] of [
  ["went on", () => void savePlay(t.f, { ...loadPlay(t.f, P), wait: { ...loadPlay(t.f, P).wait!, until: null } })],
  ["is held by another gw", () => {
    const at = new Date().toISOString();
    fs.mkdirSync(dirname(leasePath(t.f, P)), { recursive: true });
    fs.writeFileSync(leasePath(t.f, P), JSON.stringify({ pid: 1, host: "elsewhere", runId: "r-other", startedAt: at, heartbeatAt: at }));
  }],
] as const) {
  test(`settings that can't be read don't stop a play that ${how} a moment before`, async () => {
    waits(-1000);
    const yaml = join(t.f.root, "factory.yaml");
    fs.writeFileSync(yaml, "schema: [broken\n");
    let moved = false;
    // Between the window's look at the play and its stop, which begins with these settings.
    reads.mockImplementation(((file: string, o: "utf8") => {
      if (!moved && file === yaml) {
        moved = true;
        moveOn();
      }
      return original(file, o);
    }) as typeof fs.readFileSync);
    try {
      await runWatch(t.f, P, { drive: true, herdr: null, intervalMs: LOOK, maxTicks: 3, render: () => {}, advance: async () => loadPlay(t.f, P) });
    } finally {
      reads.mockImplementation(original);
    }
    expect(moved).toBe(true);
    expect(loadPlay(t.f, P).status).toBe("ready");
  });
}
