/** The audience map of a workspace as large as real ones: what it takes for an opt-out, how big its files get, and what a broken read costs (ORCHID-746). */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRetry } from "../src/clay/clayx.ts";
import { audienceMapPart, audienceMapWarnings, audiencesPart, loadAudienceMap, mapLost, recheckAudienceMap } from "../src/core/audience-map.ts";
import type { SheetSection } from "../src/core/client-facts.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { aud, type FakeClay, fakeWorkspace, largeWorkspace, type FakeWorkspace, messyWorkspace, person } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";
import { completeAudienceResolution, validateAudienceResolution } from "../src/core/audience-resolution.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import type { AudienceMap } from "../src/core/schemas.ts";
import { validateStage } from "../src/core/validate.ts";
import { readWorkspaceFacts } from "../src/core/workspace.ts";

setDefaultTimeout(300_000);
const before = process.env.GW_CLAY_BIN;
const waits = readRetry.waitsMs;
const undo: Array<() => void> = [];
afterAll(() => {
  if (before === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = before;
  readRetry.waitsMs = waits;
  for (const u of undo) u();
});
function given(w: FakeWorkspace) {
  readRetry.waitsMs = [1, 1, 1];
  const t = tempFactory();
  undo.push(t.cleanup);
  const f = loadFactory(t.f.root);
  f.config.clay = "live";
  const clay = fakeWorkspace(t.f.root, w);
  process.env.GW_CLAY_BIN = clay.bin;
  return { f, clay, file: (name: string) => join(t.f.root, "clients", "acme", name) };
}
const collect = (f: Factory) => audienceMapPart({}).collect(f, loadClient(f, "acme"));

let large: { f: Factory; clay: FakeClay; file: (name: string) => string };
let unread: string[];
let section: SheetSection;
let took = 0;
beforeAll(async () => {
  large = given(largeWorkspace());
  unread = await collect(large.f);
  const from = performance.now();
  section = audiencesPart.section(large.f, "acme")!;
  took = performance.now() - from;
}, 300_000);
const never = () => section.facts.filter((x) => x.key.startsWith("never_contact")).map((x) => `${x.says}\n${x.evidence}`).join("\n");
const entryOf = (map: AudienceMap) => map.entries.find((e) => e.key === "never_contact")!;
const entry = (key: string) => loadAudienceMap(large.f, "acme")!.entries.find((e) => e.key === key)!;

test("the files stay small: the map git takes has short lines, and no file holds a large filter", () => {
  const md = readFileSync(large.file("audience-map.md"), "utf8");
  expect(md.length).toBeLessThan(60_000);
  expect(Math.max(...md.split("\n").map((l) => l.length))).toBeLessThanOrEqual(300);
  const json = readFileSync(large.file("audience-map.json"), "utf8");
  expect(json.length).toBeLessThan(400_000);
  expect(Math.max(...json.split("\n").map((l) => l.length))).toBeLessThan(5_000);
  for (const text of [md, json]) expect(text).not.toContain("Step 9 of run");
  expect(took).toBeLessThan(5_000);
});

test("a list of the people who are none of those, and a cohort they were taken out of, are asked about with their share and leave nobody out", () => {
  expect(entry("never_contact").cut!.count).toBe(4);
  const says = never();
  expect(says).toContain('"Rough Draft - Partner Exclusions"');
  expect(says).toContain("177 of 300 people (59%)");
  expect(says).toContain("can't tell whether");
  expect((entry("never_contact").parts ?? []).map((p) => p.cut.source.kind === "audience" && p.cut.source.id).sort()).toEqual(["audseg_dnc", "audseg_oo"]);
});

test("a large audience is described in a few words, and counted by its id", () => {
  expect(unread).toEqual([]);
  expect(JSON.stringify(loadAudienceMap(large.f, "acme"))).toContain("a list of 1,250 records picked by hand");
  const calls = large.clay.calls();
  expect(calls).toContain("audiences records search-count --entity-type people --audience-id audseg_picked");
  expect(Math.max(...calls.map((c) => c.length))).toBeLessThan(101_000);
});

test("the next reading, and a yes to the page, read it as the same", async () => {
  const was = entry("never_contact");
  const map = await recheckAudienceMap(large.f, "acme", {});
  expect(map!.entries.find((e) => e.key === "never_contact")).toMatchObject({ state: was.state, cut: { count: 4 } });
  const page = audiencesPart.section(large.f, "acme")!;
  audiencesPart.accept(large.f, "acme", { expect: page.hash, never_contact: "without the rest" }, "dana");
  expect(entry("never_contact")).toMatchObject({ state: "confirmed", cut: { count: 4 } });
  expect(readFileSync(large.file("audience-map.md"), "utf8").length).toBeLessThan(60_000);
});

test("Research names a large audience with the target the map gives for it, and a plan that would copy it is told to use it as it is", () => {
  const { f, file } = large;
  const play = createPlay(f, "acme", "write to people", { id: "p-01" });
  prepareStageContext(f, loadPlay(f, play));
  const dir = playDir(f, play);
  const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"))!;
  const map = JSON.parse(readFileSync(join(dir, ".greenware", "context", "client", "audience-map.json"), "utf8")) as AudienceMap;
  const md = readFileSync(join(dir, ".greenware", "context", "client", "audience-map.md"), "utf8");
  expect([md.length < 60_000, Math.max(...md.split("\n").map((l) => l.length)) <= 300]).toEqual([true, true]);
  const stand = map.entries.find((e) => e.key === "never_contact")!.parts!.find((p) => p.cut.source.kind === "audience" && p.cut.source.id === "audseg_oo")!.cut.filter as Record<string, unknown>;
  const target = { type: "SavedFilter", audience: "audseg_oo", hash: stand.hash };
  const role = (name: string, target: unknown, chosen: string) => ({ role: name, entityType: "people", target, expected: null, chosen, reason: "the map says so" });
  const people = facts.audiences.people!;
  const resolve = (oo: unknown) => {
    writeFileSync(join(dir, "research.md"), "# Research\n\n## Existing data\n\nSaved audiences.\n");
    writeFileSync(join(dir, "audiences.json"), JSON.stringify({ roles: [
      { ...role("source", people.find((a) => a.id === "audseg_more1")!.filter, "audseg_more1"), whyNotMap: "Webinar guests aren't on the map" },
      role("suppression_dnc", people.find((a) => a.id === "audseg_dnc")!.filter, "audseg_dnc"),
      role("suppression_oo", oo, "audseg_oo"),
    ], leftIn: ["customers", "open_deals", "contacted_recently"].map((entry) => ({ entry, why: "An invitation that existing accounts asked to get" })) }));
    const errors = completeAudienceResolution(dir, facts, [], map);
    return errors.length ? errors : validateAudienceResolution(dir, facts, [], map);
  };
  expect(resolve(target)).toEqual([]);
  expect(readFileSync(join(dir, "audiences.json"), "utf8").length).toBeLessThan(200_000);
  // Another filter than the one that audience has now fits no audience.
  expect(resolve({ ...target, hash: "0".repeat(64) }).join()).toContain("suppression_oo");

  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ entityType: "people", name: "[GREENWARE] a", description: "x", query: "count from people", filter: target }], fields: [], records: [], external: [], triggers: [] }));
  expect(validateStage("plan", dir, f.config).join("\n")).toContain('audience "[GREENWARE] a" has the filter of audseg_oo, which is too large to write into a new one. Use that audience as it is');
});

test("somebody added to a long list that was agreed isn't somebody lost, and the line says what can't be told", async () => {
  const ids = Array.from({ length: 300 }, (_, i) => i + 1);
  const picked = (of: number[]) => aud("legal", "Do not contact: legal", { type: "GroupOp", combinationMode: "Or", items: of.map((id) => person("record_id", "Equal", id)) }, "people");
  const w = messyWorkspace();
  w.fields.people!.push({ id: "record_id", name: "Record ID", dataType: "number" });
  w.records.people = Array.from({ length: 900 }, (_, i) => ({ id: i + 1, fields: { full_name: `Person ${i + 1}`, record_id: i + 1 } }));
  w.audiences.push(picked(ids));
  const { f, clay } = given(w);
  await collect(f);
  audiencesPart.accept(f, "acme", { expect: audiencesPart.section(f, "acme")!.hash, never_contact: "also audseg_legal" }, "dana");
  const lines = () => audienceMapWarnings(loadAudienceMap(f, "acme")!).filter((x) => x.includes("legal"));
  expect(lines()).toEqual([]);
  clay.edit((x) => { x.audiences = x.audiences.map((a) => (a.id === "audseg_legal" ? picked([...ids, 301]) : a)); });
  await recheckAudienceMap(f, "acme", {});
  const map = loadAudienceMap(f, "acme")!;
  expect(mapLost(map)).toEqual([]);
  const [said, ...more] = lines();
  expect(more).toEqual([]);
  expect(said).toContain("it is too long to ask Clay who it held when it was agreed, so Greenware can't tell whether somebody left it; whoever is on it now is left out");
  for (const untrue of ["holds fewer than it did", "refuses now", "no longer are"]) expect(said).not.toContain(untrue);
  expect(entryOf(map).cut!.count).toBe(301);
  // Another one in place of the last: the same words before and after say nothing, so they aren't said twice.
  audiencesPart.accept(f, "acme", { expect: audiencesPart.section(f, "acme")!.hash }, "dana");
  expect(lines()).toEqual([]);
  clay.edit((x) => { x.audiences = x.audiences.map((a) => (a.id === "audseg_legal" ? picked([...ids, 302]) : a)); });
  await recheckAudienceMap(f, "acme", {});
  expect(lines()).toHaveLength(1);
  expect(lines()[0]!.match(/a list of 301 records picked by hand/g)?.length ?? 0).toBeLessThan(2);
});

test("one that Clay breaks on once is asked again, and one it always breaks on is named, with the rest of the map read", async () => {
  const once = given(messyWorkspace({ breaks: [{ to: "list-values", times: 1 }, { to: "--audience-id audseg_dnc", times: 1 }] }));
  expect(await collect(once.f)).toEqual([]);
  const always = given(messyWorkspace({ breaks: [{ to: "list-values audf_tier", times: 99 }] }));
  const [line, ...more] = await collect(always.f);
  expect(more).toEqual([]);
  expect(line).toContain('"ICP Tier"');
  expect(line).not.toContain('"Region"');
  const map = loadAudienceMap(always.f, "acme")!;
  expect(map.entries.find((e) => e.key === "never_contact")!.cut!.count).toBe(4);
  expect(JSON.stringify(map)).not.toContain("can't be reached");
});

test("a kind of field Clay never lists is said as that, whatever Clay calls the refusal, and not as Clay that couldn't be read", async () => {
  const { f } = given(messyWorkspace({ answers: [{ to: "list-values audf_region", exit: 2, code: "validation_error", message: "invalid field id: audf_region" }] }));
  expect(await collect(f)).toEqual([]);
  const item = loadAudienceMap(f, "acme")!.optOuts!.items.find((i) => i.id === "audf_region")!;
  expect(item).toMatchObject({ unlisted: true, failed: expect.stringContaining("Clay never gives the values of some kinds of field") });
});

test("a first reading that was stopped goes on from the values it had read", async () => {
  const { f, clay, file } = given(messyWorkspace({ waits: [{ to: "search-ids", ms: 3_000 }] }));
  const bin = join(import.meta.dir, "../src/cli/main.ts");
  const p = Bun.spawn([process.execPath, bin, "client", "audience", "map", "acme"], { env: { ...process.env, GW_HOME: f.root, GW_CLAY: "live", GW_CLAY_BIN: clay.bin, GW_NO_UPDATE_CHECK: "1" }, stdout: "pipe", stderr: "pipe" });
  while (!clay.calls().some((c) => c.includes("search-ids"))) await Bun.sleep(50);
  p.kill("SIGKILL");
  const said = await new Response(p.stderr).text();
  expect(said).toMatch(/Read and kept: the values of \d+ fields\. Still missing: who the lists hold\. No audience map is saved until all of it is read\./);
  expect([existsSync(file("audience-map.json")), existsSync(file("workspace.json"))]).toEqual([false, true]);
  clay.edit((w) => { delete w.waits; });
  const from = clay.calls().length;
  await collect(f);
  const again = clay.calls().slice(from);
  expect(again.filter((c) => c.includes("list-values") || c.startsWith("audiences get "))).toEqual([]);
  expect(loadAudienceMap(f, "acme")!.entries.length).toBeGreaterThan(3);
  expect(existsSync(join(f.root, ".greenware", "audience-reads", "acme.json"))).toBe(false);
});
