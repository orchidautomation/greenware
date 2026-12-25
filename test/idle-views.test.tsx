/**
 * An open window costs next to nothing while nothing changes (ORCHID-742): the play window and the board read no file
 * and draw nothing until a file moves, then show the change on their next look. Counted, not timed.
 */
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { boardFiles, Changes, playFiles } from "../src/core/changes.ts";
import { appendEvent, createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { App } from "../src/tui/App.tsx";
import { keepItems, keepModel } from "../src/tui/keep.ts";
import { factoryAtGateA, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
let setup: Awaited<ReturnType<typeof testRender>> | undefined;
const reads = spyOn(fs, "readFileSync");
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  t?.cleanup();
});

/** The files of the factory read since the last call. */
function factoryReads(): string[] {
  const paths = reads.mock.calls.map((c) => String(c[0])).filter((p) => p.startsWith(t.f.root));
  reads.mockClear();
  return paths;
}

const P: PlayRef = { client: "acme", id: "p-01" };

/** The play window, watched for `ticks` looks; `at` runs after a look. */
async function watch(ticks: number, at: Record<number, () => void> = {}, more: Partial<Parameters<typeof runWatch>[2]> = {}) {
  const screens: string[] = [];
  const ms = 40;
  const timers = Object.entries(at).map(([n, fn]) => setTimeout(fn, (Number(n) + 0.5) * ms));
  await runWatch(t.f, P, { drive: false, herdr: null, maxTicks: ticks, intervalMs: ms, render: (s) => void screens.push(s), ...more });
  for (const x of timers) clearTimeout(x);
  return screens;
}

test("an idle play window reads its play once and draws it once", async () => {
  t = await factoryAtGateA();
  await watch(1); // the factory's signing key is read once per process
  factoryReads();
  await watch(1);
  const once = factoryReads().length;
  expect(once).toBeGreaterThan(0); // the count sees the reads there are
  expect(await watch(20)).toHaveLength(1);
  expect(factoryReads()).toHaveLength(once);
});

test("the play window shows a change at once: the plan edited in place at a gate, then the play's own record", async () => {
  t = await factoryAtGateA();
  const plan = join(playDir(t.f, P), "plan.md");
  const screens = await watch(30, {
    5: () => fs.writeFileSync(plan, fs.readFileSync(plan, "utf8").replace(/^Estimate: \d+/m, "Estimate: 777")),
    15: () => savePlay(t.f, { ...loadPlay(t.f, P), status: "stopped", statusMessage: "Stopped by a test" }),
  });
  expect(screens).toHaveLength(3);
  expect(screens[0]).not.toContain("777");
  expect(screens[1]).toContain("777");
  expect(screens[2]).toContain("Stopped by a test");
});

test("a driver whose run ended without moving a file tries the play again", async () => {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: P.id });
  let runs = 0;
  await watch(10, {}, { drive: true, advance: (async () => void runs++) as never });
  expect(runs).toBeGreaterThan(1);
});

test("a viewer in Herdr asks which pane has the focus over the socket, and starts no herdr process while idle", async () => {
  t = await factoryAtGateA();
  const log = join(t.f.root, "herdr-calls.log");
  fs.writeFileSync(log, "");
  process.env.FAKE_HERDR_LOG = log;
  process.env.FAKE_HERDR_SCRIPT = "{}";
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const sock = join(t.f.root, "herdr.sock");
  const server = createServer((c) =>
    c.on("data", (d) => {
      asked.push(JSON.parse(String(d)));
      c.end(`${JSON.stringify({ id: "x", result: { type: "pane_info", pane: { pane_id: "w1:p1", focused: true } } })}\n`);
    }),
  );
  await new Promise<void>((r) => server.listen(sock, r));
  process.env.HERDR_SOCKET_PATH = sock;
  try {
    await watch(12, {}, { herdr: new Herdr({ bin: join(import.meta.dir, "fake-herdr.ts") }), paneId: "w1:p1" });
  } finally {
    delete process.env.HERDR_SOCKET_PATH;
    server.close();
  }
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as string[]).slice(0, 2).join(" "));
  expect(calls).toEqual(["pane report-agent", "pane report-metadata", "pane rename"]); // the first look's, none after
  expect(asked.filter((x) => x.method === "pane.get").length).toBeGreaterThan(1);
  expect(asked.find((x) => x.method === "pane.get")!.params).toEqual({ pane_id: "w1:p1" });
  expect(asked.filter((x) => x.method === "client.window_title.set")).toHaveLength(1);
});

async function board(refreshMs: number) {
  setup = await testRender(() => <App factory={t.f} refreshMs={refreshMs} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 180, height: 44 });
  await setup.renderOnce();
  await Bun.sleep(refreshMs * 4); // its first look
  await setup.renderOnce();
  return setup;
}

test("an idle board reads nothing and asks for no redraw; a change shows on the next look and redraws once", async () => {
  t = await factoryAtGateA();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
  const s = await board(20);
  const asks = spyOn(s.renderer, "requestRender");
  factoryReads();
  await Bun.sleep(400);
  expect(factoryReads()).toEqual([]);
  expect(asks).toHaveBeenCalledTimes(0);

  // A play that isn't the one in the detail panel.
  savePlay(t.f, { ...loadPlay(t.f, { client: "acme", id: "p-02" }), status: "manual", statusMessage: "Broke in a test" });
  await Bun.sleep(100);
  await s.renderOnce();
  expect(s.captureCharFrame()).toContain("✗ 1 stopped");
  expect(factoryReads().length).toBeGreaterThan(0);
  asks.mockClear();
  await Bun.sleep(200);
  expect(asks).toHaveBeenCalledTimes(0);
});

test("a on the board reads the play again before it asks for the word, so the review is never an old one", async () => {
  t = await factoryAtGateA();
  const s = (setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 180, height: 44 }));
  await s.renderOnce();
  savePlay(t.f, { ...loadPlay(t.f, P), status: "stopped", statusMessage: "Stopped elsewhere" });
  s.mockInput.pressKey("a");
  await Bun.sleep(50);
  await s.renderOnce();
  expect(s.captureCharFrame()).not.toContain("Type approve to confirm");
  expect(s.captureCharFrame()).toContain("Stopped elsewhere");
});

test("a play window whose terminal closed exits, even when the hangup signal is ignored", async () => {
  t = await factoryAtGateA();
  const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
  let drawn = "";
  const proc = Bun.spawn(["sh", "-c", 'trap "" HUP; exec "$0" "$@"', process.execPath, main, "watch", "acme/p-01"], {
    cwd: t.f.root,
    env: { ...process.env, GW_NO_UPDATE_CHECK: "1" },
    terminal: { cols: 120, rows: 40, data: (_, d) => void (drawn += new TextDecoder().decode(d)) },
  });
  try {
    for (const end = Date.now() + 20_000; !drawn.includes("Activity") && Date.now() < end; ) await Bun.sleep(50);
    expect(drawn).toContain("Activity");
    expect(proc.exitCode).toBeNull();
    proc.terminal!.close();
    expect(await Promise.race([proc.exited, Bun.sleep(10_000).then(() => "still running")])).toBe(0);
  } finally {
    proc.kill("SIGKILL");
  }
});

test("everything is read again after the slow poll's time, or when the clock was set back", () => {
  let key = "a";
  const c = new Changes(() => [], () => key, 1000);
  expect([c.due(5000), c.due(5999), c.due(6000), c.due(6500)]).toEqual([true, false, true, false]);
  key = "b";
  expect([c.due(6600), c.due(6700), c.due(100)]).toEqual([true, false, true]);
});

test("a file edited to the same size, replaced, added or removed is seen; the board sees any play's record and a new play", async () => {
  t = await factoryAtGateA();
  const dir = playDir(t.f, P);
  const seen = (list: () => string[], change: () => void) => {
    const c = new Changes(list);
    expect([c.due(), c.due()]).toEqual([true, false]);
    change();
    return c.due() && !c.due();
  };
  const play = () => playFiles(t.f, P);
  const plan = join(dir, "plan.md");
  expect(seen(play, () => fs.writeFileSync(plan, fs.readFileSync(plan, "utf8").replace("a", "b")))).toBe(true);
  expect(seen(play, () => fs.writeFileSync(join(dir, ".greenware", "asking.json"), "{}"))).toBe(true);
  expect(seen(play, () => fs.rmSync(join(dir, ".greenware", "asking.json")))).toBe(true);
  expect(seen(play, () => fs.writeFileSync(join(t.f.root, "clients", "acme", "standards.md"), "x"))).toBe(true);
  const rows = () => boardFiles(t.f, undefined, null);
  expect(seen(rows, () => appendEvent(t.f, P, "note", {}))).toBe(true);
  expect(seen(rows, () => void createPlay(t.f, "acme", "another play", { id: "p-09" }))).toBe(true);
  expect(seen(rows, () => fs.rmSync(playDir(t.f, { client: "acme", id: "p-09" }), { recursive: true }))).toBe(true);
});

test("items that didn't change stay the same objects, equal ones apart", () => {
  const prev = [{ text: "" }, { text: "a" }, { text: "" }];
  expect(keepItems(prev, structuredClone(prev))).toBe(prev);
  const next = keepItems(prev, [{ text: "" }, { text: "b" }, { text: "" }]);
  expect([next[0] === prev[0], next[2] === prev[2], next[1]]).toEqual([true, true, { text: "b" }]);
  expect(new Set(next).size).toBe(3);
  const m = { rows: prev, n: 1 };
  expect(keepModel(m, structuredClone(m))).toBe(m);
  expect(keepModel(m, { rows: structuredClone(prev), n: 2 })).toEqual({ rows: prev, n: 2 });
});
