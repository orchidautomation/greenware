/** How the audience map reads a large workspace: what it says meanwhile, what it asks, and what a stopped one leaves behind (ORCHID-746). */
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audienceMapCommand } from "../src/cli/audience-map.ts";
import { showReading } from "../src/cli/progress.ts";
import { audienceMapMarkdown, audienceMapPart, audiencesPart, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { readBack, readingPart, readsAsked } from "../src/core/reading-progress.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { fakeWorkspace, type FakeWorkspace, messyWorkspace } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const before = process.env.GW_CLAY_BIN;
const undo: Array<() => void> = [];
afterEach(() => {
  if (before === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = before;
  for (const u of undo.splice(0)) u();
});
function given(over: Partial<FakeWorkspace> = {}) {
  const t = tempFactory();
  undo.push(t.cleanup);
  const f = loadFactory(t.f.root);
  f.config.clay = "live";
  const clay = fakeWorkspace(t.f.root, messyWorkspace(over));
  process.env.GW_CLAY_BIN = clay.bin;
  let from = 0;
  const asked = () => { const all = clay.calls(); const now = all.slice(from); from = all.length; return now; };
  return { f, clay, asked, mapFile: join(t.f.root, "clients", "acme", "audience-map.json"), factsFile: join(t.f.root, "clients", "acme", "workspace.json") };
}
const collect = (f: Factory, o?: Parameters<typeof audienceMapPart>[1]) => audienceMapPart({}, o).collect(f, loadClient(f, "acme"));
const twice = (calls: string[]) => calls.filter((c, i) => calls.indexOf(c) !== i);
const opened = (calls: string[]) => calls.filter((c) => c.startsWith("audiences get "));
const sized = (calls: string[]) => calls.filter((c) => c.includes("--audience-id") && c.includes("search-count"));
const LISTS = messyWorkspace().audiences.length;

/** What a person sees on stderr while `run` reads. */
async function shown(run: () => Promise<unknown>, isTTY = false): Promise<string> {
  let text = "";
  await showReading("acme's Clay", run, { write: (x) => (text += x), isTTY, columns: 200 });
  return text;
}

test("says at once what it is reading and how far it is, as each part is done what is kept and what is missing, and asks Clay nothing twice", async () => {
  const { f, asked } = given();
  const notes: string[] = [];
  const text = await shown(() => collect(f, { note: (line) => notes.push(line) }), true);
  const calls = asked();
  expect(twice(calls)).toEqual([]);
  expect(text).toStartWith("\r\x1b[2KReading acme's Clay: its fields and saved audiences");
  expect(text).toContain("who the lists hold (");
  expect(notes).toEqual([
    expect.stringMatching(/^Read and kept: acme's fields and saved audiences\. Still missing: the values of \d+ fields, and who the lists hold\. No audience map is saved until all of it is read\.$/),
    expect.stringMatching(/^Read and kept: the values of \d+ fields\. Still missing: who the lists hold\. No audience map is saved/),
  ]);
});

test("a first map takes what gw read in the last day, --refresh counts again, and only an edited audience is opened again", async () => {
  const { f, clay, asked, factsFile, mapFile } = given();
  await refreshWorkspace(f, "acme");
  expect([opened(asked()).length, twice(clay.calls())]).toEqual([LISTS, []]);
  await collect(f);
  const first = asked();
  expect([opened(first), sized(first), twice(first)]).toEqual([[], [], []]);
  expect(loadAudienceMap(f, "acme")!.optOuts!.items.filter((i) => i.failed)).toEqual([]);

  rmSync(mapFile);
  await collect(f, { again: true });
  expect(sized(asked()).length).toBeGreaterThan(10);

  // Read longer ago than a day: counted again, not taken.
  rmSync(mapFile);
  writeFileSync(factsFile, readFileSync(factsFile, "utf8").replace(/"countedAt": "[^"]+"/g, '"countedAt": "2026-01-01T00:00:00.000Z"'));
  await collect(f);
  expect(sized(asked()).length).toBeGreaterThan(10);

  // With a map there, a reading is there to find what changed.
  clay.edit((w) => { w.audiences.find((a) => a.id === "audseg_eu")!.name = "Europe now"; });
  await recheckAudienceMap(f, "acme", {});
  const again = asked();
  expect(opened(again)).toContain("audiences get audseg_eu");
  expect(opened(again).length).toBeLessThan(LISTS / 2);
  expect([sized(again).length > 10, twice(again)]).toEqual([true, []]);

  // Also when onboarding asks for one, which doesn't say --refresh.
  await collect(f);
  expect(sized(asked()).length).toBeGreaterThan(10);

  audiencesPart.accept(f, "acme", { expect: audiencesPart.section(f, "acme")!.hash }, "dana");
  expect(twice(asked())).toEqual([]);
});

test("no more than two counts are under way at once, and one that fails is told and never a 0", async () => {
  const two = given({ countsAtOnce: 2 });
  await collect(two.f);
  expect(loadAudienceMap(two.f, "acme")!.unread).toEqual([]);

  const none = given({ fails: ["search-count --entity-type people --audience-id audseg_dnc", "search-count --entity-type companies --audience-id audseg_cust"] });
  await collect(none.f);
  const map = loadAudienceMap(none.f, "acme")!;
  expect(map.optOuts!.items.find((i) => i.id === "audseg_dnc")).toMatchObject({ count: null, failed: expect.any(String) });
  expect(map.entries.find((e) => e.key === "customers")!.parts!.find((p) => p.cut.source.kind === "audience" && p.cut.source.id === "audseg_cust")!.cut.count).toBeNull();
  expect(audienceMapMarkdown(map)).not.toMatch(/"(?:Do not contact|Customers)"[^,;]{0,20}\(0\b/);
});

const run = (f: Factory, bin: string, ...args: string[]) =>
  Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "client", "audience", "map", "acme", ...args], { env: { ...process.env, GW_HOME: f.root, GW_CLAY: "live", GW_CLAY_BIN: bin, GW_NO_UPDATE_CHECK: "1" }, stdout: "pipe", stderr: "pipe" });

test("--json is one value on stdout, and how far it is goes to stderr", async () => {
  const { f, clay } = given();
  const p = run(f, clay.bin, "--json");
  const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  expect(JSON.parse(out).client).toBe("acme");
  expect(err).toStartWith("Reading acme's Clay: its fields and saved audiences\n");
  expect(err).toContain("Read and kept: acme's fields and saved audiences. Still missing: ");
  expect(err).toMatch(/Read acme's Clay in \d+ s \(\d+ reads\)\.\n$/);
});

for (const [where, to] of [["while it opens the audiences", "audiences get"], ["while it reads the fields", "list-values"], ["while it compares them", "search-ids"]] as const) {
  test(`stopped ${where}: no map is saved, and the next one starts as a first one`, async () => {
    const { f, clay, asked, mapFile } = given({ waits: [{ to, ms: 4_000 }] });
    const p = run(f, clay.bin);
    while (!clay.calls().some((c) => c.includes(to))) await Bun.sleep(50);
    p.kill("SIGINT");
    expect(await p.exited).not.toBe(0);
    expect(existsSync(mapFile)).toBe(false);
    clay.edit((w) => { delete w.waits; });
    asked();
    await collect(f);
    expect(loadAudienceMap(f, "acme")!.entries.length).toBeGreaterThan(3);
  });
}

test("stopped while it reads again: the map that was there stands as it was", async () => {
  const { f, clay, mapFile } = given();
  await collect(f);
  const was = readFileSync(mapFile, "utf8");
  clay.edit((w) => { w.waits = [{ to: "list-values", ms: 4_000 }]; w.audiences[0]!.name = "Customers of another kind"; });
  const from = clay.calls().length;
  const p = run(f, clay.bin, "--refresh");
  while (!clay.calls().slice(from).some((c) => c.includes("list-values"))) await Bun.sleep(50);
  p.kill("SIGINT");
  await p.exited;
  expect(readFileSync(mapFile, "utf8")).toBe(was);
});

test("one read after another, with no turn for a timer between them, still says how far it is", async () => {
  const clock = spyOn(Date, "now");
  const text = await shown(async () => {
    const done = readingPart("who the lists hold");
    // Each read takes six seconds on this clock.
    let at = 1_800_000_000_000;
    clock.mockImplementation(() => at);
    for (let i = 0; i < 5; i++) { readsAsked(1); at += 6_000; readBack(); }
    done();
  });
  clock.mockRestore();
  expect(text.match(/who the lists hold/g)!.length).toBeGreaterThanOrEqual(3);
});

test("--values of a yes/no field: its yes, and everybody else as no, or not filled in", async () => {
  const { f, clay } = given();
  await collect(f);
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((x) => void said.push(String(x)));
  const of = (json: boolean, emit: (v: unknown) => void = () => {}) => audienceMapCommand(f, "acme", { accept: false, values: "Do Not Contact", refresh: false, json, details: false, set: [] }, emit);
  try {
    await of(false);
    let out: { values?: unknown } = {};
    await of(true, (v) => (out = v as typeof out));
    expect(out.values).toEqual([{ value: "yes", count: 4, looksLikeOptOut: false }, { value: "no, or not filled in", count: 36, looksLikeOptOut: false }]);
    clay.edit((w) => { w.fails = ["search-count"]; });
    await expect(of(false)).rejects.toThrow("Clay couldn't count");
  } finally {
    log.mockRestore();
  }
  expect(said.slice(1)).toEqual(['  "yes" (4)', '  "no, or not filled in" (36)']);
});
