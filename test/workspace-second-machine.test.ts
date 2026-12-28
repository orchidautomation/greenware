import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lostRecipes, recipesHere, saveRecipes } from "../src/core/audience-recipes.ts";
import type { Factory } from "../src/core/factory.ts";
import { clientDir, loadClient } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import type { WorkspaceFacts } from "../src/core/schemas.ts";
import { ensureWorkspaceFacts, readWorkspaceFacts, refreshWorkspace, rereadAudiences, saveReread } from "../src/core/workspace.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

/**
 * A second machine has the factory's repository and its secret, and none of the filters: git ignores them. Reading Clay
 * there brings them back, and whatever Clay doesn't answer never costs the file, or the first machine, one of them (ORCHID-798).
 */
setDefaultTimeout(60_000);

const leaf = (key: string, operator: string, value: unknown) => ({ type: "BinOp", dataPath: [key], key, operator, value });
const CUT = { type: "GroupOp", combinationMode: "And", items: [leaf("employees", "GreaterThan", 100), leaf("domain", "NotEqual", "stop-us.example")] };
const OTHER = { type: "GroupOp", combinationMode: "And", items: [leaf("country", "Equal", "Germany")] };
const KEY = "audience.source.fit";

let t: TempFactory;
let first: Factory;
let second: Factory;
const oldBin = process.env.GW_CLAY_BIN;
const path = (f: Factory, name = "workspace.json") => join(clientDir(f, "acme"), name);
const text = (f: Factory) => readFileSync(path(f), "utf8");
const committed = (f: Factory) => (JSON.parse(text(f)) as WorkspaceFacts).audiences.companies!;
const filters = (facts: WorkspaceFacts | null) => facts!.audiences.companies!.map((a) => a.filter);
/** What git carries from one machine to the other. */
const pull = (from: Factory, to: Factory) => cpSync(clientDir(from, "acme"), clientDir(to, "acme"), { recursive: true, filter: (src) => !src.includes(".clay") });
const gets = () => {
  const file = join(t.f.root, "clay-calls.txt");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("audiences get")).length : 0;
};
/** Clay with two saved audiences that nobody edits, and what doesn't answer now. `filter`: what it says audseg_1 has. */
function clay(o: { down?: "all" | "list" | "get"; filter?: unknown; edited?: boolean } = {}) {
  const at = (id: string) => (o.edited && id === "audseg_1" ? "2026-12-20T00:00:00.000Z" : "2026-12-10T00:00:00.000Z");
  const row = (id: string) => ({ id, name: `List ${id}`, entityType: "companies", description: null, updatedAt: at(id) });
  const say = (x: object) => `echo '${JSON.stringify({ workspace: { id: "ws_demo" }, ...x })}'`;
  const fails = `echo '{"error":{"code":"network_error","message":"reset"}}' >&2; exit 5`;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
    o.down === "all" ? `  audiences*) ${fails};;` : "",
    `  "audiences list") case "$*" in *companies*) ${o.down === "list" ? fails : say({ data: [row("audseg_1"), row("audseg_2")] })};; *) ${say({ data: [] })};; esac;;`,
    `  "audiences get") case "$3" in audseg_1) ${o.down === "get" ? fails : say({ ...row("audseg_1"), filter: o.filter === undefined ? CUT : o.filter })};; *) ${say({ ...row("audseg_2"), filter: OTHER })};; esac;;`,
    `  "audiences records") ${say({ count: 42 })};;`,
    `  "audiences fields"|"signals list") ${say({ data: [] })};;`,
  ].join("\n"));
}

beforeEach(async () => {
  t = tempFactory();
  first = t.f;
  first.config.clay = "live";
  clay();
  signRecord(first.root, {}); // the factory's secret
  await refreshWorkspace(first, "acme");
  saveRecipes(first, "acme", [{ key: KEY, name: "Fit", audienceId: "audseg_1", entityType: "companies", filter: CUT, dsl: null, countAt: 42, countOn: null, role: "source", standards: [], functions: [], why: "x", play: "acme/p-00", at: "2026-12-01", status: "active" } as unknown as Parameters<typeof saveRecipes>[2][number]]);
  const root = mkdtempSync(join(tmpdir(), "gw-second-"));
  cpSync(first.root, root, { recursive: true });
  second = { ...first, root };
  for (const dir of ["workspace", "filters"]) rmSync(join(root, ".greenware", dir), { recursive: true });
  // The start of every case: the second machine knows neither filter, and the recipe can't be used there.
  expect(filters(readWorkspaceFacts(path(second)))).toEqual([null, null]);
  expect(lostRecipes(second, "acme")?.keys).toEqual([KEY]);
});
afterEach(() => {
  if (oldBin === undefined) delete process.env.GW_CLAY_BIN; else process.env.GW_CLAY_BIN = oldBin;
  t.cleanup();
  rmSync(second.root, { recursive: true, force: true });
});

const whole = (f: Factory) => {
  expect(filters(readWorkspaceFacts(path(f)))).toEqual([CUT, OTHER]);
  expect(recipesHere(f, "acme").recipes).toMatchObject([{ key: KEY, status: "active", filter: CUT }]);
  expect(lostRecipes(f, "acme")).toBeNull();
};
const keepsBoth = (f: Factory) => {
  for (const a of committed(f)) expect(JSON.stringify(a.filter)).toContain("hidden-by-greenware");
  expect(text(f)).not.toMatch(/stop-us|Germany/);
};

test("one refresh on the second machine reads every filter again, though nothing changed in Clay, and the first keeps them when it pulls that", async () => {
  const before = gets();
  expect(filters(await refreshWorkspace(second, "acme"))).toEqual([CUT, OTHER]);
  expect(gets()).toBe(before + 2);
  whole(second);
  keepsBoth(second);

  pull(second, first);
  expect(lostRecipes(first, "acme")).toBeNull(); // its recipe's own cut is still here
  await ensureWorkspaceFacts(first, "acme");
  whole(first);
  // Known here and unchanged in Clay: nothing is opened again.
  const known = gets();
  await refreshWorkspace(first, "acme");
  expect(gets()).toBe(known);
});

test("the check before a stage does the same", async () => {
  await ensureWorkspaceFacts(second, "acme");
  whole(second);
  keepsBoth(second);
});

test("Clay down, or its list of audiences: the file stays as it was, by a refresh and by the check before a stage", async () => {
  const was = text(second);
  for (const down of ["all", "list"] as const) {
    clay({ down });
    await expect(refreshWorkspace(second, "acme")).rejects.toThrow(/Couldn't read acme's .*udiences.*reset/);
    await ensureWorkspaceFacts(second, "acme");
    expect([down, text(second)]).toEqual([down, was]);
  }
  expect(recipesHere(second, "acme").recipes[0]!.status).toBe("active");
  clay();
  await ensureWorkspaceFacts(second, "acme");
  whole(second);
});

test("Clay doesn't answer for one audience: it stays hidden in the file and unknown here, and the next refresh brings it", async () => {
  clay({ down: "get" });
  for (const read of [() => refreshWorkspace(second, "acme"), () => ensureWorkspaceFacts(second, "acme")]) {
    await read();
    expect(filters(readWorkspaceFacts(path(second)))).toEqual([null, OTHER]);
    keepsBoth(second);
    expect(recipesHere(second, "acme").recipes[0]!.status).toBe("active");
  }
  pull(second, first);
  clay();
  for (const f of [second, first]) {
    await ensureWorkspaceFacts(f, "acme");
    whole(f);
  }
});

test("the machine that knows the filter keeps it while Clay doesn't answer, unless the audience was edited since", async () => {
  // As a count that failed leaves it: read again at the next refresh.
  const facts = JSON.parse(text(first)) as WorkspaceFacts;
  facts.audiences.companies![0]!.countError = "timed out";
  writeFileSync(path(first), JSON.stringify(facts));
  clay({ down: "get" });
  expect(filters(await refreshWorkspace(first, "acme"))).toEqual([CUT, OTHER]);
  clay({ down: "get", edited: true });
  expect(filters(await refreshWorkspace(first, "acme"))).toEqual([null, OTHER]);
  keepsBoth(first);
});

test("a file that lost its filters this way has them again after one refresh", async () => {
  const facts = JSON.parse(text(second)) as WorkspaceFacts;
  writeFileSync(path(second), JSON.stringify({ ...facts, audiences: { companies: facts.audiences.companies!.map((a) => ({ ...a, filter: null })) } }));
  await refreshWorkspace(second, "acme");
  whole(second);
  keepsBoth(second);
});

test("an audience Clay says has no filter now is written without one", async () => {
  clay({ filter: null, edited: true });
  expect(filters(await refreshWorkspace(second, "acme"))).toEqual([null, OTHER]);
  expect(committed(second)[0]!.filter).toBeNull();
});

test("the reading before a yes keeps what the file has too, for an audience Clay doesn't open", () => {
  clay({ down: "get" });
  const facts = readWorkspaceFacts(path(second))!;
  const read = rereadAudiences(second, loadClient(second, "acme"), facts, new Set());
  if ("unread" in read) throw new Error(read.unread);
  saveReread(second, "acme", read.facts);
  expect(filters(readWorkspaceFacts(path(second)))).toEqual([null, OTHER]);
  keepsBoth(second);
});

test("a list Clay didn't give says nothing about its audiences: a recipe on one stays", async () => {
  // Only the names are left in this file, so there is no filter to lose.
  const facts = JSON.parse(text(second)) as WorkspaceFacts;
  writeFileSync(path(second), JSON.stringify({ ...facts, audiences: { companies: facts.audiences.companies!.map((a) => ({ ...a, filter: null })) } }));
  clay({ down: "list" });
  expect((await refreshWorkspace(second, "acme")).audiences.companies).toBeUndefined();
  expect(recipesHere(second, "acme").recipes[0]!.status).toBe("active");
});
