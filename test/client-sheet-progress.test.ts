/** ORCHID-798: how the client's page is read. Progress on stderr, nothing read twice, parts side by side, and nothing half-read kept as read. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { approve, showSheet, sheetLines } from "../src/cli/client-sheet.ts";
import { showReading } from "../src/cli/progress.ts";
import { type ClientPart, factsHash, type SheetFact, type SheetSection } from "../src/core/client-facts.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { clientParts } from "../src/core/client-parts.ts";
import { approveSheet, buildSheet, collectSheet } from "../src/core/client-sheet.ts";
import { meaningsSnapshot } from "../src/core/field-meanings.ts";
import { loadClient, loadFactory } from "../src/core/factory.ts";
import { loadReps, MAX_DEALS } from "../src/core/reps.ts";
import { clayxReads } from "../src/clay/clayx.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
const bin = process.env.GW_CLAY_BIN;
beforeEach(() => { t = tempFactory(); });
afterEach(() => { t.cleanup(); if (bin === undefined) delete process.env.GW_CLAY_BIN; else process.env.GW_CLAY_BIN = bin; });

const guess = (key: string, over: Partial<SheetFact> = {}): SheetFact => ({ key, says: `About ${key}`, evidence: "12 of 40", state: "proposed", asOf: "2026-12-01T00:00:00Z", ...over });
const part = (id: SheetSection["id"], collect: ClientPart["collect"], over: Partial<ClientPart> = {}): ClientPart => ({ id, collect, accept: () => {}, section: () => { const facts = [guess("x")]; return { id, title: id, facts, hash: factsHash(facts) }; }, ...over });
const calls = () => (existsSync(join(t.f.root, "clay-calls.txt")) ? readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n") : []);
const live = () => {
  writeFileSync(join(t.f.root, "factory.yaml"), readFileSync(join(t.f.root, "factory.yaml"), "utf8").replace(/clay: twin/, "clay: live"));
  t.f = loadFactory(t.f.root);
};
const heard = () => { const out = { said: "", write: (x: string) => void (out.said += x) }; return out; };

test("what is being read and how far it is goes to stderr from the first moment, and stdout stays clean", async () => {
  const out = heard();
  live();
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"functions get") echo '{"id":"x"}';;`);
  const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode: "live" as const };
  let first = "";
  const reads = part("reps", async () => ((first = out.said), await clayxReads([["functions", "get", "t_1"], ["functions", "get", "t_2"]], o), []));
  await showReading("acme's Clay", () => collectSheet(t.f, "acme", { parts: [reads] }), out);
  expect(first).toBe("Reading acme's Clay: its reps\n");
  expect(out.said).toMatch(/^Reading acme's Clay: its reps\nRead acme's Clay in \d+ s \(2 reads\)\.\n$/);

  // On a terminal one line is written over, never wider than the window, and gone at the end.
  const tty = { ...heard(), isTTY: true, columns: 30 };
  tty.write = (x: string) => void (tty.said += x);
  await showReading("acme's Clay", () => collectSheet(t.f, "acme", { parts: [reads] }), tty);
  const drawn = tty.said.split("\r\x1b[2K").filter(Boolean);
  expect(drawn[0]).toBe("Reading acme's Clay: its reps");
  expect(tty.said).toContain("\r\x1b[2KRead acme's Clay in ");
  // Nothing to read, nothing said.
  const quiet = heard();
  await showReading("acme's Clay", () => collectSheet(t.f, "acme", { parts: [reads], onlyMissing: true }), quiet);
  expect(quiet.said).toBe("");
});

test("gw client sheet --json prints JSON alone on stdout, and its progress on stderr", () => {
  const json = () => spawnSync(process.execPath, [join(import.meta.dir, "../src/cli/main.ts"), "client", "sheet", "acme", "--json"], { cwd: t.f.root, env: { ...process.env, GW_CLAY: "twin" }, encoding: "utf8" });
  const r = json();
  expect(JSON.parse(r.stdout).readAt).toMatchObject({ fields: expect.any(String), icp: expect.any(String), reps: expect.any(String) });
  expect(r.stderr).toStartWith("Reading acme's Clay: ");
  // The second time only what failed is read: simulated Clay can't say which CRM owner its users are.
  expect(json().stderr).toStartWith("Reading acme's Clay: its reps\nRead ");
});

test("a part that needs nothing of the others is read beside them, and the others one after the other", async () => {
  const order: string[] = [];
  let arrived = () => {};
  const reps = new Promise<void>((go) => (arrived = go));
  await collectSheet(t.f, "acme", { parts: [
    // Read one after the other, this would wait for ever.
    part("fields", async () => (await reps, order.push("fields"), [])),
    part("icp", async () => (order.push("icp"), [])),
    part("reps", async () => (order.push("reps"), arrived(), []), { alone: true }),
  ] });
  expect(order).toEqual(["reps", "fields", "icp"]);
  expect(clientParts().filter((p) => p.alone).map((p) => p.id)).toEqual(["reps"]);
});

test("a correction that makes the counts out of date reads again what rests on it, and not what stands alone", () => {
  const parts = [part("fields", async () => [], { rereads: ["x"] }), part("icp", async () => []), part("reps", async () => [], { alone: true })];
  const o = approveSheet(t.f, "acme", { parts, expect: buildSheet(t.f, "acme", parts).hash, corrections: ["fields.x=other"], by: "dana" });
  expect(o.kind === "reread" ? o.parts.map((p) => p.id) : o.kind).toEqual(["fields", "icp"]);
});

test("a reading that is stopped halfway keeps what was read whole, and reads the rest the next time", async () => {
  const read: string[] = [];
  const parts = (stop: boolean) => [
    part("fields", async () => (read.push("fields"), [])),
    part("icp", async () => (read.push("icp"), stop ? new Promise<never>(() => {}) : [])),
  ];
  void collectSheet(t.f, "acme", { parts: parts(true), onlyMissing: true });
  while (!read.includes("icp")) await Bun.sleep(5);
  // The process is gone here: nothing says the profile was read.
  expect(buildSheet(t.f, "acme", parts(false)).readAt).toEqual({ fields: expect.any(String) });
  read.length = 0;
  await collectSheet(t.f, "acme", { parts: parts(false), onlyMissing: true });
  expect(read).toEqual(["icp"]);
});

test("a client with more deals than are read isn't read again each time, and the page says so and how old it is", async () => {
  live();
  const ids = JSON.stringify(Array.from({ length: MAX_DEALS }, (_, i) => i + 1));
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"audiences fields") echo '{"data":[{"id":"f_own","name":"Owner ID"}]}';;
  "audiences records") case "$*" in *search-ids*) echo '{"data":${ids},"cursor":"more"}';; *) echo '{"data":[{"recordId":1,"fields":{"f_own":"005SIM000000001AAA"}}]}';; esac;;
  "users list") echo '{"data":[]}';;`);
  const parts = clientParts().filter((p) => p.id === "reps");
  const first = await showSheet(t.f, "acme", { parts });
  // Each kind of deal is one page, not one for every hundred.
  expect(calls().filter((c) => c.includes("search-ids"))).toHaveLength(2);
  expect(first.unread.map((x) => x.why)).toEqual([`acme has more than ${MAX_DEALS} won or open deals: owners were counted on the first ${MAX_DEALS} of each`]);
  expect(sheetLines(t.f, first, 80).join("\n")).not.toContain("Read from Clay");
  rmSync(join(t.f.root, "clay-calls.txt"));
  await showSheet(t.f, "acme", { parts });
  expect(calls()).toEqual([]);

  const notes = join(t.f.root, ".greenware", "client-sheets", "acme.json");
  const old = JSON.parse(readFileSync(notes, "utf8"));
  old.read.reps.at = new Date(Date.now() - 3.5 * 3_600_000).toISOString();
  writeFileSync(notes, JSON.stringify(old));
  const again = await showSheet(t.f, "acme", { parts });
  expect(again.hash).toBe(first.hash);
  expect(sheetLines(t.f, again, 80).join("\n")).toContain("Read from Clay 3 hours ago. To read it again: gw client refresh acme");
  // Asked to read everything again, it does.
  await showSheet(t.f, "acme", { parts, again: true });
  expect(calls().length).toBeGreaterThan(20);
});

test("a refresh that fails, or misses something, leaves the page as old as its last good reading", async () => {
  const said: { now: Awaited<ReturnType<ClientPart["collect"]>> | Error } = { now: [] };
  const parts = [part("reps", async () => { if (said.now instanceof Error) throw said.now; return said.now; })];
  const notes = join(t.f.root, ".greenware", "client-sheets", "acme.json");
  const page = () => sheetLines(t.f, buildSheet(t.f, "acme", parts), 80).join("\n");
  await collectSheet(t.f, "acme", { parts });
  const old = JSON.parse(readFileSync(notes, "utf8"));
  old.read.reps.at = new Date(Date.now() - 3.5 * 86_400_000).toISOString();
  writeFileSync(notes, JSON.stringify(old));
  expect(page()).toContain("Read from Clay 3 days ago.");
  // Twice: the time of the first failure is no good reading either.
  for (const now of [new Error("the login has expired"), new Error("the login has expired"), ["the deals fields"]]) {
    said.now = now;
    await collectSheet(t.f, "acme", { parts });
    expect([String(now), page()]).toEqual([String(now), expect.stringContaining("Read from Clay 3 days ago.")]);
  }
  said.now = [];
  await collectSheet(t.f, "acme", { parts });
  expect(page()).not.toContain("Read from Clay");
  // One that never worked has no time to show.
  rmSync(notes);
  said.now = new Error("no login");
  await collectSheet(t.f, "acme", { parts });
  expect(buildSheet(t.f, "acme", parts).readAt).toEqual({});
});

const pin = (id: string) => {
  const file = join(t.f.root, "clients", "acme", "client.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^clayWorkspaceId:.*\n/m, "") + `clayWorkspaceId: ${id}\n`);
};

test("an approved meaning holds in another workspace, without what was counted for it in the old one", async () => {
  await collectSheet(t.f, "acme");
  const page = buildSheet(t.f, "acme");
  expect(approveSheet(t.f, "acme", { expect: page.hash }).kind).toBe("approved");
  const line = () => buildSheet(t.f, "acme").sections.find((s) => s.id === "fields")!.facts.find((x) => x.key === "closed_won")!;
  const stage = () => meaningsSnapshot(t.f, "acme", new Date().toISOString())!.meanings.closed_won!;
  const [was, held] = [line(), stage()];
  expect([was.state, was.evidence]).toEqual(["confirmed", expect.stringMatching(/^\d+ of \d+ deals/)]);
  expect(held.seen.length).toBeGreaterThan(0);

  pin("ws_new");
  expect(line()).toMatchObject({ says: was.says, state: "confirmed", evidence: "approved before, and not counted in this Clay workspace yet" });
  // The names of its values hold a plan to them; `counted` says that none was counted here.
  const names = held.seen.map(({ value }) => ({ value, count: 0 }));
  expect(stage()).toMatchObject({ values: held.values, field: held.field, seen: names, blank: 0, truncated: held.truncated, counted: { seen: names, truncated: true } });
  // Read there, it has that workspace's counts, and nothing beside them of the old one's.
  const readings = join(t.f.root, ".greenware", "client-readings", "acme", "field-meanings.json");
  const there = JSON.parse(readFileSync(readings, "utf8"));
  there.workspace = "ws_new";
  for (const v of there.meanings.closed_won.seen) v.count = 41;
  writeFileSync(readings, JSON.stringify(there));
  const [now, says] = [stage(), line()];
  expect([now.workspace, now.seen.map((v) => v.count), now.counted]).toEqual(["ws_new", held.seen.map(() => 41), undefined]);
  expect([says.state, says.evidence]).toEqual(["confirmed", expect.stringContaining(`41 of ${41 * held.seen.length} deals`)]);
});

test("a yes to a page whose reading doesn't count any more reads the client again, and asks for the yes on the new page", async () => {
  await showSheet(t.f, "acme");
  const printed = buildSheet(t.f, "acme");
  const owner = printed.sections.find((s) => s.id === "reps")!.facts[0]!.key;
  // As an older gw left it: no reading says which workspace it is of.
  const strip = (file: string) => writeFileSync(file, readFileSync(file, "utf8").replace(/,?\s*"workspace": ?"ws_demo"/g, ""));
  const old = () => {
    strip(join(t.f.root, ".greenware", "client-sheets", "acme.json"));
    strip(join(t.f.root, ".greenware", "client-readings", "acme", "field-meanings.json"));
    const { workspace: _, ...found } = loadReps(t.f, "acme").found!;
    writeSignedRecord(t.f, join(t.f.root, "clients", "acme", "reps", "reps.json"), "reps.json", { reps: [], found, versions: [] });
    expect(buildSheet(t.f, "acme").sections.map((s) => s.id)).not.toContain("reps");
  };
  for (const corrections of [[], [`reps.${owner}=Robin Quill, robin.quill@client.example, active`]]) {
    old();
    const { outcome, lines, next } = await approve(t.f, "acme", { expect: printed.hash, corrections, width: 2000 });
    const said = lines.join("\n");
    // The pretend Clay can't say who the reps are, so not all of it was read.
    expect([outcome.kind, said.includes("It tried to read acme again, and couldn't read all of it (\"Its reps\")"), said.includes("now: nothing")]).toEqual(["changed", true, false]);
    expect(said).toContain("Closed-won means");
    const now = buildSheet(t.f, "acme");
    // The command it gives is for the page it showed, with the same words, and goes through.
    expect(next).toStartWith(`gw client approve acme --expect ${now.hash}`);
    expect(next.includes("robin.quill@client.example")).toBe(corrections.length > 0);
    expect(["approved", "read"]).toContain((await approve(t.f, "acme", { expect: now.hash, corrections, width: 200 })).outcome.kind);
  }
});

test("when that reading fails, the page asked for a yes says so, and never that it read the client again", async () => {
  const works = part("fields", async () => []);
  await collectSheet(t.f, "acme", { parts: [works] });
  const { hash } = buildSheet(t.f, "acme", [works]);
  const said = async (collect: () => Promise<string[]>) => {
    pin("ws_demo");
    await collectSheet(t.f, "acme", { parts: [works] });
    pin("ws_new");
    return (await approve(t.f, "acme", { expect: hash, corrections: [], parts: [part("fields", collect)], width: 2000 })).lines.join("\n");
  };
  for (const collect of [async () => { throw new Error("Clay didn't answer"); }, async () => ["the deals fields"]]) {
    const lines = await said(collect);
    expect(lines).toContain(`It tried to read acme again, and couldn't read all of it ("What the client's fields mean")`);
    expect(lines).toContain("To try once more: gw client sheet acme.");
    expect(lines).not.toContain("It has read acme again");
  }
  expect(await said(async () => [])).toContain("It has read acme again. Approve this page instead:");
});

test("what was read from another workspace is never shown, and every part is read again", async () => {
  await collectSheet(t.f, "acme");
  const before = buildSheet(t.f, "acme");
  expect(before.sections.map((s) => s.id)).toEqual(expect.arrayContaining(["icp", "reps", "fields"]));
  const reads = clientParts().filter((p) => p.id !== "rules");
  pin("ws_new");
  const after = buildSheet(t.f, "acme", reads);
  expect([after.sections, after.unread, after.readAt, after.gaps.map((g) => [g.id, g.why])]).toEqual([[], [], {}, reads.map((p) => [p.id, "not read yet"])]);
  const read: string[] = [];
  await collectSheet(t.f, "acme", { parts: reads.map((p) => ({ ...p, collect: async () => (read.push(p.id), []) })), onlyMissing: true });
  expect(read.sort()).toEqual(["fields", "icp", "reps"]);
  // A page that stands on what a person approved is read again too: it isn't enough that there is something to show.
  const approvedOnly = [part("reps", async () => (read.push("approved"), []))];
  await collectSheet(t.f, "acme", { parts: approvedOnly, onlyMissing: true });
  pin("ws_third");
  await collectSheet(t.f, "acme", { parts: approvedOnly, onlyMissing: true });
  expect(read.filter((x) => x === "approved")).toHaveLength(1);
  // Pinned back, the old reading is this client's again only if nothing newer replaced it.
  pin("ws_demo");
  expect(buildSheet(t.f, "acme", reads).sections.map((s) => s.id).sort()).toEqual(["fields", "icp", "reps"]);
});
