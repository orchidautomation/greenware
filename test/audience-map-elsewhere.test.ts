/** The audience map of another Clay workspace is never this client's, and people without a company are never left out of a count in silence (ORCHID-746). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audienceMapCommand } from "../src/cli/audience-map.ts";
import { audienceMapNotes, audiencesPart as part, loadAudienceMap, mapElsewhere, recheckAudienceMap } from "../src/core/audience-map.ts";
import { isntOnCompany } from "../src/core/audience-roles.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { and, aud, company, fakeWorkspace, type FakeWorkspace, messyWorkspace, person } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const undo: Array<() => void> = [];
const before = process.env.GW_CLAY_BIN;
afterEach(() => {
  if (before === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = before;
  for (const u of undo.splice(0)) u();
});
async function read(w: FakeWorkspace = messyWorkspace()) {
  const t = tempFactory();
  undo.push(t.cleanup);
  const f = loadFactory(t.f.root);
  f.config.clay = "live";
  const clay = fakeWorkspace(f.root, w);
  process.env.GW_CLAY_BIN = clay.bin;
  await part.collect(f, loadClient(f, "acme"));
  return { f, clay };
}
const mapFile = (f: Factory) => join(f.root, "clients/acme/audience-map.json");
const says = (f: Factory) => part.section(f, "acme")!.facts.find((x) => x.key === "no_company")?.says;

test("a map read from another workspace, or that doesn't say which, is no map: no stage reads it, both gates say so, and a new one replaces it", async () => {
  const { f } = await read();
  const map = JSON.parse(readFileSync(mapFile(f), "utf8"));
  expect(map.workspace).toBe("ws_demo");
  const ref = createPlay(f, "acme", "write to people", { id: "p-01" });
  const context = join(playDir(f, ref), ".greenware/context/client");
  prepareStageContext(f, loadPlay(f, ref));
  expect(existsSync(join(context, "audience-map.json"))).toBe(true);
  for (const [workspace, why] of [["ws_other", "was read from another Clay workspace than the one acme uses now"], [undefined, "doesn't say that it was read from the one acme uses now"]] as const) {
    writeFileSync(mapFile(f), JSON.stringify({ ...map, workspace }));
    expect([loadAudienceMap(f, "acme"), part.section(f, "acme"), await recheckAudienceMap(f, "acme", {})]).toEqual([null, null, null]);
    expect(mapElsewhere(f, "acme")).toContain(why);
    prepareStageContext(f, loadPlay(f, ref));
    expect([existsSync(join(context, "audience-map.json")), existsSync(join(context, "audience-map.md"))]).toEqual([false, false]);
    for (const gate of ["A", "B"] as const) expect(gateReviewLines(f, { ...loadPlay(f, ref), deliverable: "workflow" }, gate).filter((l) => l.text.includes(why)).map((l) => l.tone)).toEqual(["warn"]);
  }
  const log = console.log;
  console.log = () => {};
  try {
    expect(await audienceMapCommand(f, "acme", { accept: false, refresh: false, details: false, json: false, set: [] }, () => {}, {})).toBe(0);
  } finally {
    console.log = log;
  }
  expect([loadAudienceMap(f, "acme")!.workspace, mapElsewhere(f, "acme")]).toEqual(["ws_demo", null]);
});

test("values that a stopped reading kept are used only for the workspace they came from", async () => {
  const run = async (workspace: string) => {
    const w = messyWorkspace();
    w.fields.companies!.push({ id: "audf_mood", name: "Mood", dataType: "text" });
    const { f, clay } = await read(w);
    const args = "audiences fields list-values audf_mood --entity-type companies";
    const asked = clay.calls().find((c) => c.startsWith("audiences fields list-values audf_mood"))!;
    expect(asked).toStartWith(args.slice(0, 40));
    Bun.spawnSync(["rm", mapFile(f)]);
    const kept = join(f.root, ".greenware/audience-reads/acme.json");
    Bun.spawnSync(["mkdir", "-p", join(f.root, ".greenware/audience-reads")]);
    writeFileSync(kept, JSON.stringify({ at: new Date().toISOString(), workspace, reads: [[asked.split(" "), { data: [{ value: "calm", count: 30 }] }]] }));
    const from = clay.calls().length;
    await part.collect(f, loadClient(f, "acme"));
    return clay.calls().slice(from).filter((c) => c === asked).length;
  };
  expect([await run("ws_demo"), await run("ws_other")]).toEqual([0, 1]);
});

const lists = [aud("notvip", "Not at a VIP", and(company("audf_kind", "NotEqual", "VIP")), "people"), aud("vip", "At a VIP", and(company("audf_kind", "Equal", "VIP")), "people")];
const linked = (without: number): FakeWorkspace => {
  const w = messyWorkspace({ audiences: lists });
  w.fields.companies!.push({ id: "audf_kind", name: "Kind", dataType: "text" });
  w.records.people.forEach((r, i) => { r.company = i < without ? null : { audf_kind: i % 2 ? "VIP" : null }; });
  return w;
};

test("a list of people that asks what their company isn't says how many have no company, on the page and at Gate A", async () => {
  const { f, clay } = await read(linked(3));
  expect(says(f)).toBe('3 people have no company in Clay. This list asks what somebody\'s company isn\'t, and never holds or counts somebody without one: "Not at a VIP".');
  expect(audienceMapNotes(loadAudienceMap(f, "acme")!)).toContain(says(f)!);
  expect(readFileSync(join(f.root, "clients/acme/audience-map.md"), "utf8")).toContain("3 people have no company in Clay");
  // A yes for what was read stands, and says it still.
  part.accept(f, "acme", { expect: part.section(f, "acme")!.hash }, "dana");
  expect(says(f)).toContain("3 people have no company");
  clay.edit((w) => { w.records.people[3]!.company = null; });
  await recheckAudienceMap(f, "acme", {});
  expect(says(f)).toContain("4 people have no company");
});

test("where Clay can't count them it says that, and where everybody has a company there is no line", async () => {
  const none = await read(linked(0));
  expect(says(none.f)).toBeUndefined();
  const w = linked(3);
  w.answers = [{ to: '"operator":"NotEmpty","entityType":"ACCOUNT"},{', exit: 2, code: "validation_error", message: "no" }];
  const { f } = await read(w);
  expect(says(f)).toStartWith("Clay couldn't say how many people have no company. This list asks");
});

test("only a condition that asks what a company isn't counts, however deep it stands", () => {
  const asks = (...x: unknown[]) => Boolean(isntOnCompany(and(...x)));
  for (const [op, value] of [["NotEqual", "x"], ["NotContain", "x"], ["Empty", undefined], ["Equal", null], ["False", undefined], ["NotWithinLast", 30]] as const) expect([op, asks(company("a", op, value))]).toEqual([op, true]);
  for (const [op, value] of [["Equal", "x"], ["NotEmpty", undefined], ["NotEqual", null], ["True", undefined], ["WithinLast", 30], ["ContainAny", ["x"]]] as const) expect([op, asks(company("a", op, value))]).toEqual([op, false]);
  expect([asks(person("a", "NotEqual", "x")), asks(person("a", "Equal", "x"), { type: "GroupOp", combinationMode: "Or", items: [and(company("a", "Empty"))] })]).toEqual([false, true]);
});
