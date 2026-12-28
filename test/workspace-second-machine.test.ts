import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lostRecipes, recipeAudienceKeep, recipesHere, saveRecipes } from "../src/core/audience-recipes.ts";
import type { Factory } from "../src/core/factory.ts";
import { clientDir, loadClient } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { inventoryCandidate } from "../src/core/audience-resolution.ts";
import { createPlay, playDir } from "../src/core/play.ts";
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
const pull = (from: Factory, to: Factory) => {
  for (const name of ["workspace.json", "audience-recipes.json", "audiences.md"]) copyFileSync(path(from, name), path(to, name));
  expect(text(to)).toBe(text(from));
};
const gets = () => {
  const file = join(t.f.root, "clay-calls.txt");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("audiences get")).length : 0;
};
/** Clay with two saved audiences that nobody edits, and what doesn't answer now. `filter`: what it says audseg_1 has. */
function clay(o: { down?: "all" | "list" | "get"; filter?: unknown; edited?: boolean; texts?: { name: string; description: string; field: string; signal: string } } = {}) {
  const at = (id: string) => (o.edited && id === "audseg_1" ? "2026-12-20T00:00:00.000Z" : "2026-12-10T00:00:00.000Z");
  const row = (id: string) => ({ id, name: id === "audseg_1" && o.texts ? o.texts.name : `List ${id}`, entityType: "companies", description: id === "audseg_1" && o.texts ? o.texts.description : null, updatedAt: at(id) });
  const say = (x: object) => `echo '${JSON.stringify({ workspace: { id: "ws_demo" }, ...x })}'`;
  const fails = `echo '{"error":{"code":"network_error","message":"reset"}}' >&2; exit 5`;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
    o.down === "all" ? `  audiences*) ${fails};;` : "",
    `  "audiences list") case "$*" in *companies*) ${o.down === "list" ? fails : say({ data: [row("audseg_1"), row("audseg_2")] })};; *) ${say({ data: [] })};; esac;;`,
    `  "audiences get") case "$3" in audseg_1) ${o.down === "get" ? fails : say({ ...row("audseg_1"), filter: o.filter === undefined ? CUT : o.filter })};; *) ${say({ ...row("audseg_2"), filter: OTHER })};; esac;;`,
    `  "audiences records") ${say({ count: 42 })};;`,
    `  "audiences fields") ${say({ data: o.texts ? [{ id: "audf_1", name: o.texts.field, dataType: "text" }] : [] })};;`,
    `  "signals list") ${say({ data: o.texts ? [{ id: "sig_1", name: o.texts.signal, input: { audiences: { segmentIds: ["audseg_1"] } } }] : [] })};;`,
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

describe("what people wrote in Clay about an audience", () => {
  const WHO = /jo@northwind|555-0132/;
  const TEXTS = { name: "Fit, for jo@northwind.example", description: "Asked for by jo@northwind.example, 415-555-0132.\nOnly large ones", field: "Owner (jo@northwind.example)", signal: "New hires for jo@northwind.example, 415-555-0132" };
  const SIGNAL = `sig_1 (${TEXTS.signal})`;
  const audience = (f: Factory) => readWorkspaceFacts(path(f))!.audiences.companies!.find((a) => a.id === "audseg_1")!;

  test("the committed file has no address and no phone number in any text; the machine that read them knows them, by the ids", async () => {
    clay({ texts: TEXTS, edited: true });
    await refreshWorkspace(first, "acme");
    expect(text(first)).not.toMatch(WHO);
    expect(committed(first)[0]).toMatchObject({ id: "audseg_1", name: "Fit, for [hidden-by-greenware: email]", description: "Asked for by [hidden-by-greenware: email], [hidden-by-greenware: phone number].\nOnly large ones", pinnedBy: ["sig_1 (New hires for [hidden-by-greenware: email], [hidden-by-greenware: phone number])"] });
    expect(audience(first)).toMatchObject({ name: TEXTS.name, description: TEXTS.description, pinnedBy: [SIGNAL] });
    expect(readWorkspaceFacts(path(first))!.fields.companies).toEqual([{ id: "audf_1", name: TEXTS.field, dataType: "text" }]);

    // Another machine has them hidden until it reads Clay itself.
    pull(first, second);
    expect(audience(second)).toMatchObject({ description: expect.stringContaining("Only large ones"), pinnedBy: [expect.stringContaining("sig_1 (")] });
    expect(JSON.stringify(audience(second))).not.toMatch(WHO);
    await refreshWorkspace(second, "acme");
    expect(audience(second)).toMatchObject({ name: TEXTS.name, description: TEXTS.description, pinnedBy: [SIGNAL] });

    // A play's audiences.json is committed too.
    const found = inventoryCandidate(readWorkspaceFacts(path(first))!, [], { role: "source", entityType: "companies", target: CUT, expected: null }, "audseg_1");
    expect(JSON.stringify(found)).toContain("sig_1 (");
    expect(JSON.stringify(found)).not.toMatch(WHO);
  });

  test("a file an earlier gw wrote with them is clean after one refresh, though nothing changed in Clay", async () => {
    clay({ texts: TEXTS });
    await refreshWorkspace(first, "acme");
    const facts = JSON.parse(text(first)) as WorkspaceFacts;
    Object.assign(facts.audiences.companies![0]!, { name: TEXTS.name, description: TEXTS.description, pinnedBy: [SIGNAL] });
    writeFileSync(path(first), JSON.stringify(facts));
    const before = gets();
    await refreshWorkspace(first, "acme");
    expect(gets()).toBe(before);
    expect(text(first)).not.toMatch(WHO);
    expect(audience(first)).toMatchObject({ description: TEXTS.description, pinnedBy: [SIGNAL] });
  });

  test("a signal that a play set up and the file has with its name hidden is one signal", async () => {
    clay({ texts: TEXTS });
    await refreshWorkspace(first, "acme");
    pull(first, second);
    const play = createPlay(second, "acme", "watch for new hires", { id: "p-01" });
    const input = { entityType: "ACCOUNT", segmentIds: ["audseg_1"] };
    writeFileSync(join(playDir(second, play), "prereqs.json"), JSON.stringify({ fields: [], audiences: [], records: [], external: [{ key: "signal.hires", what: "New hires", neededBy: "build" }], signals: [{ key: "signal.hires", type: "NewHire", name: `[GREENWARE] ${TEXTS.signal}`, input }] }));
    writeSignedRecord(second, join(playDir(second, play), "setup.json"), "setup.json", { appliedAt: "2026-12-10T00:00:00.000Z", fields: {}, audiences: {}, audienceFilters: {}, existingAudiences: [], audienceCounts: {}, records: {}, external: [{ key: "signal.hires", what: "New hires", neededBy: "build", status: "done", value: "sig_1" }] });
    expect(recipeAudienceKeep(second, "acme", "audseg_1")).toContain(`still used by signal sig_1 ([GREENWARE] ${TEXTS.signal}); retire or replan it first`);
  });

  test("Clay's own words for a plan without Audiences are kept without who asked", async () => {
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  audiences*) echo '{"error":{"code":"plan_upgrade_required","message":"The plan of jo@northwind.example has no Audiences"}}' >&2; exit 1;;`);
    expect((await refreshWorkspace(first, "acme")).audiencesUnavailable).toContain("has no Audiences");
    expect(text(first)).not.toMatch(WHO);
  });
});
