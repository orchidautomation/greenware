/**
 * ORCHID-757: a command that looks at every play reads each one a few times, however many there are. Finding the other
 * half of a move used to read every play again for each held one, so 300 of them took `gw status` 11 seconds. Counted in
 * files read, not in seconds: a busy machine changes the seconds.
 */
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heldPlays, inOnePass } from "../src/core/hold.ts";
import { addClient, type Factory, initFactory } from "../src/core/factory.ts";
import { damagedPlays, listInbox } from "../src/core/inbox.ts";
import { createPlay, listPlays } from "../src/core/play.ts";
import { detailLines, gateItems, inboxItems, loadBoard } from "../src/tui/model.ts";

setDefaultTimeout(60_000);

let dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "gw-many-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** `n` plays that wait for a person to say whose they are: half as typed, a quarter with a move cut short, and what that made. */
function factoryWith(n: number): Factory {
  const f = initFactory(join(tmp(), "factory"), { runner: "scripted", clay: "twin" });
  addClient(f, { id: "acme", name: "Acme", clayWorkspaceId: "ws_demo" });
  addClient(f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_demo_1" });
  for (let i = 0; i < n; i += 4) {
    for (const k of [0, 1, 2]) createPlay(f, "acme", `lookalikes of Globex ${i + k}`, { id: `p-${i + k}`, namesClients: [{ id: "globex", name: "Globex" }] });
    createPlay(f, "globex", `lookalikes of Globex ${i}`, { id: `g-${i}`, movedFrom: { client: "acme", id: `p-${i}` } });
  }
  return f;
}

/** Counts the files a gw command reads, and says how many on its last line of stderr. */
const COUNTER = `import { spyOn } from "bun:test"; import * as fs from "node:fs";
const reads = spyOn(fs, "readFileSync"); const write = fs.writeSync;
process.on("exit", () => write(2, "\\nreads: " + reads.mock.calls.length + "\\n"));`;

function reads(f: Factory, args: string[]): { count: number; out: string } {
  const counter = join(f.root, "..", "counter.ts");
  writeFileSync(counter, COUNTER);
  const r = Bun.spawnSync(["bun", "--preload", counter, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    stdin: "ignore",
    env: { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "..", "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } as Record<string, string>,
  });
  const count = /\nreads: (\d+)\n/.exec(r.stderr.toString())?.[1];
  if (!count) throw new Error(`no count: ${r.stderr}`);
  return { count: Number(count), out: r.stdout.toString() };
}

test("the reads of every command that looks at all plays grow with the plays, never with their square, and each play is shown", () => {
  const [few, many] = [factoryWith(20), factoryWith(80)];
  for (const args of [["status"], ["status", "--json"], ["inbox"], ["inbox", "--json"], ["run"], ["run", "--json"]]) {
    const [a, b] = [reads(few, args), reads(many, args)];
    expect([args, (b.count - a.count) / 60 <= 20]).toEqual([args, true]);
    for (let i = 0; i < 80; i++) expect(b.out).toContain(i % 4 === 3 ? `globex/g-${i - 3}` : `acme/p-${i}`);
  }
});

test("the lists themselves, and all the board loads every second: a few reads a play, and one pass inside another is still one pass", () => {
  const f = factoryWith(80);
  const spy = spyOn(fs, "readFileSync");
  try {
    for (const [name, look] of [["held", () => heldPlays(f)], ["damaged", () => damagedPlays(f)], ["inbox", () => listInbox(f)], ["both", () => inOnePass(f, () => [heldPlays(f), listInbox(f)])], ["the board", () => loadBoard(f)], ["the board's inbox", () => inboxItems(f)], ["its gates", () => gateItems(f)], ["one client's board", () => [loadBoard(f, Date.now(), "acme"), inboxItems(f, "acme")]], ["the play beside them", () => inOnePass(f, () => detailLines(f, listPlays(f)[0]!, "Now", 100))]] as const) {
      spy.mockClear();
      look();
      expect([name, spy.mock.calls.length <= 80 * 15]).toEqual([name, true]);
    }
  } finally {
    spy.mockRestore();
  }
});

test("what one pass found is forgotten with it: a move finished in between is seen", () => {
  const f = factoryWith(4);
  expect(heldPlays(f).filter((h) => h.cutShort).map((h) => h.ref).sort()).toEqual(["acme/p-0", "globex/g-0"]);
  rmSync(join(f.root, "plays", "globex"), { recursive: true });
  expect(heldPlays(f).filter((h) => h.cutShort)).toEqual([]);
  expect(() => inOnePass(f, () => { throw new Error("stop"); })).toThrow("stop");
  createPlay(f, "globex", "lookalikes of Globex", { id: "again", movedFrom: { client: "acme", id: "p-1" } });
  expect(heldPlays(f).filter((h) => h.cutShort).map((h) => h.ref).sort()).toEqual(["acme/p-1", "globex/again"]);
});
