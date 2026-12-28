/**
 * An open window costs next to nothing while nothing changes (ORCHID-742): the play window and the board read no file
 * and draw nothing until a file moves, then show the change on their next look. Counted, not timed.
 */
import { afterAll, afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { Changes, type See, seeBoard, seePlay, seePlays } from "../src/core/changes.ts";
import { damagedPlays } from "../src/core/inbox.ts";
import { acquireLease, inspectRun } from "../src/core/lease.ts";
import { appendEvent, createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { paneFocus } from "../src/herdr/socket.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { App } from "../src/tui/App.tsx";
import { keepItems, keepModel } from "../src/tui/keep.ts";
import { loadBoard } from "../src/tui/model.ts";
import { factoryAtGateA, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
let setup: Awaited<ReturnType<typeof testRender>> | undefined;
const realRead = fs.readFileSync;
const reads = spyOn(fs, "readFileSync");
// Every file of a test group shares one process: a spy left on would be the next file's "original", and call itself.
afterAll(() => reads.mockRestore());
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  reads.mockImplementation(realRead);
  reads.mockClear();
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

async function board(refreshMs: number, client?: string) {
  setup = await testRender(() => <App factory={t.f} client={client} refreshMs={refreshMs} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 180, height: 70 });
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
  const s = (setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 180, height: 70 }));
  await s.renderOnce();
  savePlay(t.f, { ...loadPlay(t.f, P), status: "stopped", statusMessage: "Stopped elsewhere" });
  s.mockInput.pressKey("a");
  await Bun.sleep(50);
  await s.renderOnce();
  expect(s.captureCharFrame()).not.toContain("Type approve to confirm");
  expect(s.captureCharFrame()).toContain("Stopped elsewhere");
});

/** The play marked running by another process, which `die` ends. */
function runElsewhere() {
  const proc = Bun.spawn(["sleep", "60"]);
  const lease = acquireLease(t.f, P, "run-1");
  if (!("info" in lease)) throw new Error("expected the lease");
  fs.writeFileSync(join(t.f.root, ".greenware", "locks", "acme--p-01.lock"), `${JSON.stringify({ ...lease.info, pid: proc.pid, pidStart: undefined })}\n`);
  savePlay(t.f, { ...loadPlay(t.f, P), status: "running" });
  return async () => {
    proc.kill("SIGKILL");
    await proc.exited;
  };
}

test("a window that only watches says when the process running the play died, though no file moved", async () => {
  t = await factoryAtGateA();
  const die = runElsewhere();
  const screens = await watch(25, { 10: () => void die() });
  await die();
  expect(screens).toHaveLength(2);
  expect(screens[0]).not.toContain("gw retry");
  expect(screens[0]).toContain("is running. Nothing needed from you.");
  expect(screens[1]).toContain("gw retry");
  expect(screens[1]).toContain("stopped partway: nothing is running it.");
  expect(screens[1]).toContain("interrupted · ");
  expect(screens[1]).not.toMatch(/Nothing needed from you|· running ·/);
});

for (const [name, client] of [["the board", undefined], ["the client board", "acme"]] as const) {
  test(`${name} says on its next look that a play's process died, though no file moved, whichever play is selected`, async () => {
    t = await factoryAtGateA();
    createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" }); // the newer one, so the detail panel shows it
    const die = runElsewhere();
    const s = await board(20, client);
    const list = () => (s.renderer.requestRender(), s.renderOnce().then(() => s.captureCharFrame()));
    expect(await list()).toContain("running · Gate A");
    await die();
    await Bun.sleep(200);
    const after = await list();
    expect(after).toContain("interrupted · Gate A stopped partway");
    expect(after).not.toContain("running · Gate A");
  });
}

/** No /proc to see when a process started, as on a Mac: only ps says. */
const hideProc = () =>
  reads.mockImplementation(((path: string, ...rest: []) => {
    if (/^\/proc\/\d+\/stat$/.test(String(path))) throw new Error("ENOENT");
    return realRead(path, ...rest);
  }) as typeof fs.readFileSync);

const RECORDED_BY = [
  ["this gw", { pidStart: "utc Thu Jan  1 00:00:00 1970" }],
  // Its stamp may be the same process seen from another time zone, so it goes only once nothing has refreshed it for 2 minutes.
  ["gw v0.20.1 on a Mac", { pidStart: "Thu Jan  1 00:00:00 1970", bootId: `boot-${Math.floor(Date.now() / 1000) - 86_400}`, heartbeatAt: new Date(Date.now() - 180_000).toISOString() }],
] as const;
for (const [who, recorded] of RECORDED_BY) test(`a window that drives still notices a run whose pid another process has now, without /proc: recorded by ${who}`, async () => {
  t = await factoryAtGateA();
  hideProc();
  let die = async () => {};
  try {
    // After the window started, which looks once itself.
    const start = () => {
      die = runElsewhere();
      const lock = join(t.f.root, ".greenware", "locks", "acme--p-01.lock");
      fs.writeFileSync(lock, JSON.stringify({ ...JSON.parse(fs.readFileSync(lock, "utf8")), ...recorded }));
      expect(inspectRun(t.f, loadPlay(t.f, P), { ps: false }).state).toBe("live");
    };
    await watch(12, { 4: start }, { drive: true, advance: (async () => {}) as never });
    expect(loadPlay(t.f, P)).toMatchObject({ stage: "gate_a" });
    expect(loadPlay(t.f, P).status).not.toBe("running");
  } finally {
    await die();
  }
});

test("a look every second starts no ps where there is no /proc, as on a Mac; a full read still does", async () => {
  t = await factoryAtGateA();
  hideProc();
  if (!("info" in acquireLease(t.f, P, "run-1"))) throw new Error("expected the lease");
  savePlay(t.f, { ...loadPlay(t.f, P), status: "running" });
  const spawns = spyOn(Bun, "spawnSync"); // what node:child_process calls
  const ps = async (during: () => Promise<unknown>) => {
    spawns.mockClear();
    await during();
    return spawns.mock.calls.filter((c) => JSON.stringify(c).includes("lstart=")).length;
  };
  try {
    const start = await ps(() => watch(4));
    expect(start).toBeGreaterThan(0);
    expect(await ps(() => watch(20))).toBe(start);
    await board(20, "acme");
    expect(await ps(() => Bun.sleep(300))).toBe(0);
    for (const o of [{}, { ps: false }]) expect(inspectRun(t.f, loadPlay(t.f, P), o).state).toBe("live");
  } finally {
    spawns.mockRestore();
  }
});

test("the board's list and its panel, read again at every change, start no ps for the plays that run", async () => {
  t = await factoryAtGateA();
  hideProc();
  if (!("info" in acquireLease(t.f, P, "run-1"))) throw new Error("expected the lease");
  savePlay(t.f, { ...loadPlay(t.f, P), status: "running" });
  const spawns = spyOn(Bun, "spawnSync"); // what node:child_process calls
  try {
    for (const client of [undefined, "acme"]) expect(loadBoard(t.f, Date.now(), client).rows.map((r) => r.play.status)).toEqual(["running"]);
    expect(spawns.mock.calls.filter((c) => JSON.stringify(c).includes("lstart="))).toEqual([]);
    inspectRun(t.f, loadPlay(t.f, P)); // the count sees one there is
    expect(spawns.mock.calls.filter((c) => JSON.stringify(c).includes("lstart=")).length).toBeGreaterThan(0);
  } finally {
    spawns.mockRestore();
  }
});

test("so does the board's client panel", async () => {
  t = await factoryAtGateA();
  const die = runElsewhere();
  try {
    const s = await board(20, "acme");
    expect(s.captureCharFrame()).not.toContain("stopped partway");
    await die();
    await Bun.sleep(200);
    await s.renderOnce();
    expect(s.captureCharFrame()).toContain("stopped partway");
  } finally {
    await die();
  }
});

test("so does the board itself: its row, its counts and its inbox say stopped, and r retries it (ORCHID-781)", async () => {
  t = await factoryAtGateA();
  const die = runElsewhere();
  const retried: string[] = [];
  const s = (setup = await testRender(() => <App factory={t.f} refreshMs={20} links={false} actions={{ kick: () => {}, retry: (r) => void retried.push(r.id), quit: () => {} }} />, { width: 180, height: 70 }));
  try {
    expect(await frameNow()).toContain("◐ 1 running");
    s.mockInput.pressKey("r"); // it runs: nothing to retry
    await die();
    await Bun.sleep(100);
    const frame = await frameNow();
    expect(frame).toContain("◐ 0 running");
    expect(frame).toContain("✗ 1 stopped");
    expect(frame).toContain("Inbox (1)");
    expect(frame).toContain("interrupted · Gate A stopped partway"); // its row
    expect(frame).toContain("Gate A stopped partway: "); // its panel
    expect(frame).not.toContain("is running");
    s.mockInput.pressKey("2");
    expect(await frameNow()).toContain("next: gw retry acme/p-01");
    s.mockInput.pressKey("1");
    s.mockInput.pressKey("r");
    await frameNow();
    expect(retried).toEqual(["p-01"]);
  } finally {
    await die();
  }
});

/** The board on p-01 at Gate A, looked at once; `change` happens on disk, then the person presses a. A folder in a file's place can't be read, by root either. */
async function pressA(change: () => void, before: () => void = () => {}, width = 180): Promise<string> {
  t = await factoryAtGateA();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
  before();
  const s = (setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width, height: 44 }));
  await s.renderOnce();
  for (let i = 0; i < 5; i++) s.mockInput.pressKey("l"); // to the Review tab, so what it showed before is there to go stale
  await Bun.sleep(50);
  await s.renderOnce();
  expect(s.captureCharFrame()).toContain("what you are approving");
  change();
  s.mockInput.pressKey("a");
  return frameNow();
}
async function frameNow(): Promise<string> {
  await Bun.sleep(60);
  for (let i = 0; i < 3; i++) await setup!.renderOnce();
  return setup!.captureCharFrame();
}
const file = (id: string, name: string) => join(playDir(t.f, { client: "acme", id }), name);
const unreadable = (path: string) => (fs.rmSync(path, { force: true }), fs.mkdirSync(path));
const newPlan = () => fs.writeFileSync(file("p-01", "plan.md"), fs.readFileSync(file("p-01", "plan.md"), "utf8").replace(/^Estimate: \d+/m, "Estimate: 777"));

test("a says so when another play has an unreadable file, and still opens on this play's review as it is on disk", async () => {
  const frame = await pressA(() => (unreadable(file("p-02", "plan.md")), newPlan()));
  expect(frame).toContain("1 damaged play, not listed: acme/p-02. next: gw doctor");
  expect(frame).toContain("Type approve to confirm");
  expect(frame).toContain("and 777 a run");
});

test("the same when the unreadable file is another play's questions, which the board reads before the panel", async () => {
  const frame = await pressA(
    () => (unreadable(file("p-02", "questions.json")), newPlan()),
    () => void savePlay(t.f, { ...loadPlay(t.f, { client: "acme", id: "p-02" }), stage: "clarify", status: "waiting_human" }),
  );
  expect(frame).toContain("1 damaged play, not listed: acme/p-02. next: gw doctor");
  expect(frame).toContain("Type approve to confirm");
  expect(frame).toContain("and 777 a run");
});

test("another play's unreadable file hides no change of this one: its new state shows, and a stopped play asks for no approval", async () => {
  const frame = await pressA(() => (unreadable(file("p-02", "plan.md")), void savePlay(t.f, { ...loadPlay(t.f, P), status: "stopped", statusMessage: "Stopped elsewhere" })));
  expect(frame).toContain("Stopped elsewhere");
  expect(frame).toContain("✗ 1 stopped");
  expect(frame).not.toContain("Type approve to confirm");
});

test("nor does it block approving this play after its record was saved again", async () => {
  const frame = await pressA(() => (unreadable(file("p-02", "plan.md")), void savePlay(t.f, { ...loadPlay(t.f, P), statusMessage: "Saved again" })), undefined, 80);
  expect(frame).toContain("1 damaged play, not listed: acme/p-02. next: gw doctor"); // whole, at 80 columns
  expect(frame).toContain("Type approve to confirm");
  // The review is longer than this screen: its end comes first, however many pages it takes.
  expect(frame).toContain("read to the end to approve");
  for (let page = 0; page < 5 && (await frameNow()).includes("read to the end to approve"); page++) setup!.mockInput.pressKey("\u001b[6~");
  expect(await frameNow()).not.toContain("read to the end to approve");
  await setup!.mockInput.typeText("approve");
  setup!.mockInput.pressEnter();
  await frameNow();
  expect(loadPlay(t.f, P).stage).not.toBe("gate_a");
});

test("while another play has an unreadable file, the board goes on showing changes, and says which file until it reads again", async () => {
  t = await factoryAtGateA();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
  const s = await board(20);
  for (let i = 0; i < 5; i++) s.mockInput.pressKey("l"); // to the Review tab
  expect(await frameNow()).toContain("what you are approving");
  unreadable(file("p-02", "plan.md"));
  expect(await frameNow()).toContain("1 damaged play, not listed: acme/p-02. next: gw doctor");
  newPlan();
  expect(await frameNow()).toContain("and 777 a run");
  savePlay(t.f, { ...loadPlay(t.f, P), status: "stopped", statusMessage: "Stopped elsewhere" });
  const frame = await frameNow();
  expect(frame).toContain("Stopped elsewhere");
  expect(frame).toContain("✗ 1 stopped");
  fs.rmdirSync(file("p-02", "plan.md"));
  expect(await frameNow()).not.toContain("damaged");
});

test("a play that was damaged comes back by itself, mended in place too, and the only play there is isn't called none", async () => {
  t = await factoryAtGateA();
  const state = file("p-01", "state.json");
  const was = realRead(state, "utf8");
  const s = await board(20);
  fs.writeFileSync(state, "{");
  appendEvent(t.f, P, "note", {});
  const frame = await frameNow();
  expect(frame).toContain("1 damaged play, not listed: acme/p-01. next: gw doctor");
  expect(frame).toContain("acme/p-01 can't be read: ");
  expect(frame).not.toContain("No plays yet");
  await Bun.sleep(100);
  factoryReads();
  await Bun.sleep(200);
  expect(factoryReads()).toEqual([]); // damaged and unchanged: nothing to read
  fs.writeFileSync(state, was);
  const back = await frameNow();
  expect(back).not.toContain("damaged");
  expect(back).toContain("▸ acme/p-01");
  s.mockInput.pressKey("a");
  expect(await frameNow()).toContain("Type approve to confirm");
});

test("a play the board leaves out for its plan or its client's ledger is one gw doctor names", async () => {
  t = await factoryAtGateA();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
  unreadable(file("p-02", "plan.md"));
  const left = () => [loadBoard(t.f).damaged.map((d) => d.ref), damagedPlays(t.f).map((d) => d.ref)];
  expect(left()).toEqual([["acme/p-02"], ["acme/p-02"]]);
  unreadable(join(t.f.root, "clients", "acme", "ledger.jsonl"));
  expect(left()).toEqual([["acme/p-01", "acme/p-02"], ["acme/p-01", "acme/p-02"]]);
});

test("while a play's file can't be read, the header's credits say they leave it out, whatever is pressed (ORCHID-781)", async () => {
  t = await factoryAtGateA();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
  fs.copyFileSync(file("p-01", "plan.md"), file("p-02", "plan.md"));
  const s = await board(20);
  expect(await frameNow()).not.toContain("without the damaged plays");
  unreadable(file("p-02", "plan.md"));
  newPlan();
  for (const key of ["j", "k", "l"]) {
    s.mockInput.pressKey(key);
    const frame = await frameNow();
    expect(frame).toContain("1 damaged play, not listed: acme/p-02. next: gw doctor");
    expect(frame).toContain("without the damaged plays: ~777 cr/run, estimated");
  }
  fs.rmdirSync(file("p-02", "plan.md"));
  expect(await frameNow()).not.toContain("without the damaged plays");
});

// One round per time the key reads the plan, about three hundred of them, so each case has a test and a time limit of its own.
for (const damaged of [false, true]) {
  test(`whenever the plan is rewritten while a opens the prompt, nobody approves a plan that isn't the one on screen${damaged ? ", beside a damaged play" : ""}`, async () => {
    t = await factoryAtGateA();
    createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
    const kept = `${t.f.root}-kept`;
    fs.cpSync(t.f.root, kept, { recursive: true });
    const seen = { opened: 0, again: 0 };
    let rewritten = true;
    try {
      // The rewrite comes just before the nth time the key reads the plan, for every n there is.
      for (let nth = 1; rewritten; nth++) {
        fs.rmSync(t.f.root, { recursive: true });
        fs.cpSync(kept, t.f.root, { recursive: true });
        const plan = file("p-01", "plan.md");
        const s = (setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 180, height: 70 }));
        for (let i = 0; i < 5; i++) s.mockInput.pressKey("l");
        expect(await frameNow()).toContain("what you are approving");
        if (damaged) unreadable(file("p-02", "plan.md"));
        let n = 0;
        rewritten = false;
        reads.mockImplementation(((path: string, ...rest: []) => {
          if (path === plan && ++n === nth) {
            rewritten = true;
            fs.writeFileSync(plan, (realRead(plan, "utf8") as string).replace(/^Estimate: \d+/m, "Estimate: 777"));
          }
          return realRead(path, ...rest);
        }) as typeof fs.readFileSync);
        s.mockInput.pressKey("a");
        await Bun.sleep(30);
        reads.mockImplementation(realRead);
        const frame = await frameNow();
        const opened = frame.includes("Type approve to confirm");
        if (opened) {
          seen.opened++;
          await s.mockInput.typeText("approve");
          s.mockInput.pressEnter();
          await frameNow();
          const approved = loadPlay(t.f, P).stage !== "gate_a";
          // The review and the prompt's own summary both name the cost on disk, or nothing was approved.
          // Every cost on the screen that approved it is the one in the plan on disk: a header, or one line of two, isn't enough.
          const costs = [...new Set([...frame.matchAll(/and ([\d,]+) a run/g)].map((x) => x[1]))];
          if (approved) expect([nth, damaged, rewritten, costs]).toEqual([nth, damaged, rewritten, [/^Estimate: (\d+)/m.exec(realRead(plan, "utf8") as string)![1]]]);
          if (!rewritten) expect(approved).toBe(true);
        } else {
          seen.again++;
          expect(frame).toContain("Not opened. acme/p-01 changed just now: press a again.");
        }
        s.renderer.destroy();
        setup = undefined;
        reads.mockClear(); // it keeps the text of every file it returned: hundreds of rounds of that fill a runner's memory
      }
    } finally {
      fs.rmSync(kept, { recursive: true, force: true });
      t.cleanup();
    }
    expect(seen.opened).toBeGreaterThan(1);
    expect(seen.again).toBeGreaterThan(0);
  }, 360_000);
}

test("a file of this play that can't be read never leads to an approval; once it reads again, a shows it as it is now", async () => {
  const frame = await pressA(() => unreadable(file("p-01", "plan.md")));
  expect(frame).toContain("1 damaged play, not listed: acme/p-01. next: gw doctor");
  expect(frame).toContain("✗ acme/p-01 is damaged. next: gw doctor"); // what a did
  expect(frame).toContain("acme/p-01 can't be read: ");
  expect(frame).not.toContain("decided or answered");
  expect(frame).not.toContain("Type approve to confirm");
  const s = setup!;
  const plan = fs.readFileSync(join(import.meta.dir, "..", "fixtures", "scripted", "lookalikes", "plan", "plan.md"), "utf8");
  fs.rmdirSync(file("p-01", "plan.md"));
  fs.writeFileSync(file("p-01", "plan.md"), plan.replaceAll("{{ledgerPlay}}", "p-01").replace(/^Estimate: \d+/m, "Estimate: 888"));
  s.mockInput.pressKey("a");
  await Bun.sleep(100);
  for (let i = 0; i < 3; i++) await s.renderOnce();
  expect(s.captureCharFrame()).toContain("Type approve to confirm");
  expect(s.captureCharFrame()).toContain("and 888 a run");
});

test("a on the client panel goes to the play's review first; a client file that can't be read is named there", async () => {
  t = await factoryAtGateA();
  const s = await board(20, "acme");
  expect(s.captureCharFrame()).toContain("Onboarding");
  const yaml = join(t.f.root, "clients", "acme", "client.yaml");
  const was = fs.readFileSync(yaml);
  unreadable(yaml);
  await Bun.sleep(200);
  await s.renderOnce();
  expect(s.captureCharFrame()).toContain("Can't be read: ");
  fs.rmdirSync(yaml);
  fs.writeFileSync(yaml, was);
  s.mockInput.pressKey("a");
  await Bun.sleep(100);
  for (let i = 0; i < 3; i++) await s.renderOnce();
  expect(s.captureCharFrame()).toContain("what you are approving");
  expect(s.captureCharFrame()).toContain("Type approve to confirm");
});

test("an unreadable contract at the gate: typing approve decides nothing", async () => {
  expect(await pressA(() => unreadable(file("p-01", "contract.json")))).toContain("Not opened. Can't read plays/acme/p-01/contract.json. next: gw doctor");
  await setup!.mockInput.typeText("approve");
  setup!.mockInput.pressEnter();
  await Bun.sleep(100);
  expect(loadPlay(t.f, P)).toMatchObject({ stage: "gate_a", status: "gate" });
});

test("a play created while the plays are being listed is found by the next look", async () => {
  t = await factoryAtGateA();
  await Bun.sleep(20); // the folder's time is well past
  let made = false;
  const c = new Changes((see) =>
    seePlays((path) => {
      see(path);
      if (made || !path.endsWith("p-01")) return;
      made = true; // the folder is listed already
      createPlay(t.f, "acme", "another play", { id: "p-09" });
    }, t.f),
  );
  expect([c.due(), made, c.due(), c.due()]).toEqual([true, true, true, false]);
});

test("a Herdr socket that answers about another pane, or without end, is no answer: the viewer asks the CLI", async () => {
  t = await factoryAtGateA();
  const log = join(t.f.root, "herdr-calls.log");
  fs.writeFileSync(log, "");
  process.env.FAKE_HERDR_LOG = log;
  process.env.FAKE_HERDR_SCRIPT = "{}";
  let answer = `${JSON.stringify({ id: "x", result: { type: "pane_info", pane: { pane_id: "w1:p2", focused: true } } })}\n`;
  const sock = join(t.f.root, "herdr.sock");
  const server = createServer((c) => {
    c.on("error", () => {});
    c.on("data", () => c.write(answer));
  });
  await new Promise<void>((r) => server.listen(sock, r));
  process.env.HERDR_SOCKET_PATH = sock;
  try {
    await expect(paneFocus(sock, "w1:p1")).rejects.toThrow("about another pane");
    expect((await paneFocus(sock, "w1:p2")).focused).toBe(true);
    await watch(4, {}, { herdr: new Herdr({ bin: join(import.meta.dir, "fake-herdr.ts") }), paneId: "w1:p1" });
    expect(fs.readFileSync(log, "utf8")).toContain('["pane","get","w1:p1"]');
    answer = "x".repeat(3_000_000);
    await expect(paneFocus(sock, "w1:p1")).rejects.toThrow("too long");
  } finally {
    delete process.env.HERDR_SOCKET_PATH;
    server.close();
  }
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
  const c = new Changes(() => {}, () => key, 1000);
  expect([c.due(5000), c.due(5999), c.due(6000), c.due(6500)]).toEqual([true, false, true, false]);
  key = "b";
  expect([c.due(6600), c.due(6700), c.due(100)]).toEqual([true, false, true]);
});

test("a file edited to the same size, replaced, added or removed is seen; the board sees any play's record and a new play", async () => {
  t = await factoryAtGateA();
  const dir = playDir(t.f, P);
  const seen = (list: (see: See) => void, change: () => void) => {
    const c = new Changes(list);
    expect([c.due(), c.due()]).toEqual([true, false]);
    change();
    return c.due() && !c.due();
  };
  const play = (see: See) => seePlay(see, t.f, P);
  const plan = join(dir, "plan.md");
  expect(seen(play, () => fs.writeFileSync(plan, fs.readFileSync(plan, "utf8").replace("a", "b")))).toBe(true);
  expect(seen(play, () => fs.writeFileSync(join(dir, ".greenware", "asking.json"), "{}"))).toBe(true);
  expect(seen(play, () => fs.rmSync(join(dir, ".greenware", "asking.json")))).toBe(true);
  expect(seen(play, () => fs.writeFileSync(join(t.f.root, "clients", "acme", "standards.md"), "x"))).toBe(true);
  const rows = (see: See) => seeBoard(see, t.f, undefined, null);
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
