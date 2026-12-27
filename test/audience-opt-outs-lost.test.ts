/** No reading of a client's Clay lets anybody back in without saying so first (ORCHID-746). The rules on their own are in audience-opt-outs.test.ts. */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { audienceMapWarnings, audiencesPart, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import { type Factory, loadClient } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { planLeavesOut } from "../src/core/leaves-out.ts";
import { gateReviewLines, playsWithoutOptOuts } from "../src/core/review.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { readWorkspaceFacts, rereadAudiences } from "../src/core/workspace.ts";
import { settledSays, standing } from "../src/core/audience-opt-outs.ts";
import { and, aud, company, fakeWorkspace, type FakeWorkspace, messyWorkspace, person } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);

const undo: Array<() => void> = [];
const env = { bin: process.env.GW_CLAY_BIN, world: process.env.GW_TWIN_WORKSPACE };
afterEach(() => {
  for (const [k, v] of [["GW_CLAY_BIN", env.bin], ["GW_TWIN_WORKSPACE", env.world]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  for (const u of undo.splice(0)) u();
});

async function read(w: FakeWorkspace) {
  const { f, cleanup } = tempFactory();
  undo.push(cleanup);
  f.config.clay = "live";
  const clay = fakeWorkspace(f.root, w);
  process.env.GW_CLAY_BIN = clay.bin;
  await audiencesPart.collect(f, loadClient(f, "acme"));
  return { f, clay };
}
const map = (f: Factory) => loadAudienceMap(f, "acme")!;
const never = (f: Factory) => map(f).entries.find((e) => e.key === "never_contact")!;
const accept = (f: Factory, said: Record<string, string> = {}) => audiencesPart.accept(f, "acme", { expect: audiencesPart.section(f, "acme")!.hash, ...said }, "dana");
const lines = (f: Factory) => audiencesPart.section(f, "acme")!.facts.filter((x) => x.key.startsWith("never_contact"));
function withFields(): FakeWorkspace {
  const w = messyWorkspace({ audiences: [aud("cust", "Customers", and(company("audf_cust", "True"))), aud("web", "Webinar", and(person("audf_src", "Equal", "web")), "people")] });
  w.fields.people!.push({ id: "audf_src", name: "Source", dataType: "text" }, { id: "audf_lead", name: "Lead Status", dataType: "text" }, { id: "audf_bio", name: "Bio", dataType: "text" }, { id: "audf_no", name: "Nickname", dataType: "text" }, { id: "audf_at", name: "Unsubscribed at", dataType: "date" }, { id: "audf_n", name: "Score", dataType: "number" }, { id: "gw", name: "[GREENWARE] score", dataType: "text" });
  for (const r of w.records.people) Object.assign(r.fields, { audf_src: r.id < 30 ? "web" : "fair", audf_lead: r.id > 37 ? "Do Not Contact" : "New", audf_bio: `Bio ${r.id}`, audf_at: r.id === 20 ? "2026-01-01" : null, audf_n: r.id, gw: "x" });
  return w;
}
const first = (f: Factory) => audienceMapWarnings(map(f))[0] ?? "";

describe("no reading of Clay lets anybody back in without saying so first", () => {
  /** 14 of 40 people: 4 on a yes/no field and 10 by their subscription. */
  const subscribed = (type: string) => {
    const w = messyWorkspace({ audiences: [] });
    w.fields.people!.push({ id: "sub", name: "Email Subscription Status", dataType: type });
    for (const r of w.records.people) r.fields.sub = r.id > 4 && r.id <= 14 ? "Unsubscribed" : r.id <= 30 ? "Subscribed" : null;
    return w;
  };
  const agreed = async (w: FakeWorkspace) => {
    const { f, clay } = await read(w);
    accept(f, { never_contact: "also Email Subscription Status except Subscribed" });
    expect([never(f).cut!.count, audienceMapWarnings(map(f))]).toEqual([14, []]);
    return { f, clay };
  };
  const sub = (w: FakeWorkspace) => w.fields.people!.find((x) => x.id === "sub")!;
  const type = (to: string) => (w: FakeWorkspace) => { sub(w).dataType = to; };
  const LOST = "10 people you agreed to leave out no longer are: the field \"Email Subscription Status\" (10 people)";
  const WAYS: Array<[string, (w: FakeWorkspace) => void, number | null, string]> = [
    ["it is a list field now", type("list"), 4, `${LOST} no longer gives its values, and Clay refuses the filter you agreed to, so it leaves nobody out. To keep leaving them out, save an audience in Clay that holds them and answer "also <its name>"`],
    ["it is gone", (w) => { w.fields.people = w.fields.people!.filter((x) => x.id !== "sub"); for (const r of w.records.people) delete r.fields.sub; }, 4, `${LOST} is no longer in Clay, so it leaves nobody out`],
    ["it is renamed", (w) => { sub(w).name = "Newsletter"; }, 14, 'it is called "Newsletter" now; left out'],
    ["it is text now", type("text"), 14, ""],
    ["it is a dropdown now", type("select"), 14, ""],
    ["it is a yes/no field now", (w) => { type("boolean")(w); for (const r of w.records.people) r.fields.sub = null; }, 4, "10 people you agreed to leave out no longer are"],
    ["it is a date now", (w) => { type("date")(w); for (const r of w.records.people) r.fields.sub = null; }, 4, "10 people you agreed to leave out no longer are"],
    ["Clay gives no values of it, and still takes its filter", (w) => { w.unlisted = ["sub"]; }, 14, "so nobody hears of a new one; left out as before"],
    ["its values can't be read just now", (w) => { w.fails = ["list-values sub"]; }, 14, "couldn't be read; left out as before"],
    ["people can't be counted just now", (w) => { w.fails = ["search-count --entity-type people --filter"]; }, null, "Clay couldn't count the people who opted out"],
    ["ten people were let back in in Clay", (w) => { for (const r of w.records.people) if (r.fields.sub === "Unsubscribed") r.fields.sub = "Subscribed"; }, 4, '10 people you agreed to leave out no longer are: the field "Email Subscription Status" holds 0 now, and held 10 when it was agreed'],
    ["Clay gives no audiences just now", (w) => { w.noAudiences = true; }, 14, "Couldn't check whether Clay still takes what was agreed (Audiences needs a higher plan), so it stands as it was"],
  ];
  for (const from of ["text", "select"]) {
    for (const [what, edit, count, says] of WAYS) {
      if (what === `it is ${from === "text" ? "text" : "a dropdown"} now`) continue;
      test(`${from === "text" ? "a text field" : "a dropdown"}: ${what}`, async () => {
        const { f, clay } = await agreed(subscribed(from));
        clay.edit(edit);
        await recheckAudienceMap(f, "acme", {});
        expect([never(f).cut!.count, says ? first(f) : ""]).toEqual([count, says ? expect.stringContaining(says) : ""]);
        if (count === 4) expect(first(f)).toContain("10 people you agreed to leave out no longer are");
        // Clay as it was again: so is the answer.
        clay.edit((w) => Object.assign(w, subscribed(from), { fails: [], unlisted: [], noAudiences: false }));
        await recheckAudienceMap(f, "acme", {});
        expect([never(f).cut!.count, audienceMapWarnings(map(f))]).toEqual([14, []]);
      });
    }
  }

  test("it is the first line of the page and of both gates, and only a person's yes ends it", async () => {
    const { f, clay } = await agreed(subscribed("select"));
    clay.edit(type("list"));
    await recheckAudienceMap(f, "acme", {});
    expect(lines(f)[0]!.says).toStartWith("Never contact: 10 people you agreed to leave out no longer are");
    const state = { ...createPlay(f, "acme", "x", { id: "p-01" }), deliverable: "workflow" as const };
    for (const gate of ["A", "B"] as const) expect(gateReviewLines(f, state, gate).find((l) => l.text.startsWith("Audience map:"))).toMatchObject({ text: expect.stringContaining("10 people you agreed to leave out no longer are"), tone: "bad" });
    expect(gateReviewLines(f, state, "A").some((l) => l.text.includes("left out as before"))).toBe(false);
    await recheckAudienceMap(f, "acme", {});
    expect(first(f)).toContain("10 people you agreed to leave out no longer are");
    accept(f);
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f))).toEqual([]);
  });

  test("a list that turns up in the same reading doesn't hide that fewer are left out", async () => {
    const { f, clay } = await agreed(subscribed("text"));
    clay.edit((w) => {
      for (const r of w.records.people) if (r.id > 5 && r.id <= 14) r.fields.sub = "Subscribed";
      w.fields.people!.push({ id: "vip", name: "Do Not Email", dataType: "boolean" });
      for (const r of w.records.people) r.fields.vip = r.id > 20 && r.id <= 35;
      w.audiences.push(aud("un", "Unsubscribed", and(person("vip", "True")), "people"));
    });
    await recheckAudienceMap(f, "acme", {});
    expect(never(f).cut!.count).toBe(20);
    expect(first(f)).toStartWith("9 people you agreed to leave out no longer are");
  });

  test("what Clay refused stays dropped, and said, while Clay can't be asked again", async () => {
    const { f, clay } = await agreed(subscribed("text"));
    clay.edit((w) => { w.refuses = ["sub"]; w.unlisted = ["sub"]; });
    await recheckAudienceMap(f, "acme", {});
    const { filter } = never(f).cut!;
    expect(JSON.stringify(filter)).not.toContain('"sub"');
    clay.edit((w) => { w.fails = ["search-count --entity-type people --filter"]; });
    await recheckAudienceMap(f, "acme", {});
    expect(never(f).cut!.filter).toEqual(filter);
    expect(first(f)).toContain("you agreed to leave out no longer");
    expect(audienceMapWarnings(map(f)).join(" ")).toMatch(/couldn't check whether Clay still takes what was agreed/i);
  });

  test("an answer refuses a list that Clay refuses to ask for", async () => {
    const { f, clay } = await agreed(subscribed("text"));
    clay.edit((w) => { w.audiences.push(aud("vip", "Speakers", and(person("nosuch", "True")), "people")); });
    await recheckAudienceMap(f, "acme", {});
    expect(never(f).cut!.count).toBe(14);
    expect(() => accept(f, { never_contact: "also Speakers" })).toThrow("Clay refuses its filter now");
  });

  test("a list over a window that moves says nothing when people age out of it, and does when Clay refuses it", async () => {
    const w = messyWorkspace({ audiences: [aud("un", "Unsubscribed lately", and({ ...person("audf_last", "WithinLast", 30), timeUnit: "day" }), "people")] });
    const { f, clay } = await read(w);
    accept(f, { never_contact: "also Unsubscribed lately" });
    expect(never(f).cut!.count).toBe(10);
    clay.edit((x) => { x.records.people[9]!.fields.audf_last = "2020-01-01"; });
    await recheckAudienceMap(f, "acme", {});
    expect([never(f).cut!.count, audienceMapWarnings(map(f))]).toEqual([9, []]);
    clay.edit((x) => { x.refuses = ["audf_last"]; });
    await recheckAudienceMap(f, "acme", {});
    expect(first(f)).toContain("you agreed to leave out no longer");
    expect(first(f)).toContain('"Unsubscribed lately"');
  });

  test("a value of a list over a window is renamed for ten of its fourteen: the page and both gates say so, and one yes makes it the number to compare with", async () => {
    const w = messyWorkspace({ audiences: [aud("un", "Unsubscribed - last 365 days", and(person("stage", "Equal", "Code 9"), { ...person("audf_last", "WithinLast", 365), timeUnit: "day" }), "people")] });
    w.fields.people!.push({ id: "stage", name: "Lifecycle", dataType: "text" });
    for (const r of w.records.people) r.fields.stage = r.id <= 14 ? "Code 9" : "Lead";
    const { f, clay } = await read(w);
    accept(f, { never_contact: "only audseg_un" });
    expect(never(f).cut!.count).toBe(14);
    const reads = async (edit: (x: FakeWorkspace) => void) => {
      clay.edit(edit);
      await recheckAudienceMap(f, "acme", {});
      return audienceMapWarnings(map(f)).filter((x) => x.includes("you agreed to leave out"));
    };
    const says = '10 people you agreed to leave out no longer are: "Unsubscribed - last 365 days" holds 4 now, and held 14 when it was agreed, and fewer without its date as well: 4, and 14 then';
    expect(await reads((x) => { for (const r of x.records.people) if (r.id <= 10) r.fields.stage = "Code nine"; })).toEqual([expect.stringContaining(says)]);
    expect(first(f)).toContain(says);
    accept(f, { never_contact: "right as shown" });
    // The four are what it is measured against now: one who ages out is no news, and one whose date is cleared is.
    expect(await reads((x) => { x.records.people[10]!.fields.audf_last = "2020-01-01"; })).toEqual([]);
    expect(await reads((x) => { x.records.people[11]!.fields.audf_last = null; })).toEqual([expect.stringContaining("holds 2 now, and held 4 when it was agreed, and fewer of them have a date: 3, and 4 then")]);
  });

  test("a map from before a window was counted without its date can't tell who aged out, and says that", async () => {
    const { f, clay } = await read(messyWorkspace({ audiences: [aud("un", "Unsubscribed lately", and({ ...person("audf_last", "WithinLast", 30), timeUnit: "day" }), "people")] }));
    accept(f, { never_contact: "also Unsubscribed lately" });
    const path = join(f.root, "clients/acme/audience-map.json");
    const m = map(f);
    for (const i of m.optOuts!.settled!.items) delete i.undated;
    writeFileSync(path, JSON.stringify(m));
    clay.edit((x) => { x.records.people[9]!.fields.audf_last = "2020-01-01"; });
    await recheckAudienceMap(f, "acme", {});
    expect(first(f)).toContain('"Unsubscribed lately" holds 9 now, and held 10 when it was agreed; couldn\'t check whether these only aged out');
    accept(f, { never_contact: "right as shown" });
    clay.edit((x) => { x.records.people[8]!.fields.audf_last = "2020-01-01"; });
    await recheckAudienceMap(f, "acme", {});
    expect([never(f).cut!.count, audienceMapWarnings(map(f))]).toEqual([8, []]);
  });

  test("a dropdown that Clay stops asking for its blanks is asked for today's values, and the line gives the answer that keeps it", async () => {
    const { f, clay } = await agreed(subscribed("select"));
    expect(JSON.stringify(never(f).cut!.filter)).toContain('"value":null');
    clay.edit((w) => { w.notNull = "refused"; });
    await recheckAudienceMap(f, "acme", {});
    expect(never(f).cut!.count).toBe(14);
    expect(JSON.stringify(never(f).cut!.filter)).not.toContain('"value":null');
    const said = audienceMapWarnings(map(f)).join(" ");
    expect(said).toContain("Say never_contact=right as shown to keep it so");
    expect(said).not.toContain("you agreed to leave out no longer");
    accept(f, { never_contact: "right as shown" });
    await recheckAudienceMap(f, "acme", {});
    expect([never(f).cut!.count, audienceMapWarnings(map(f)).filter((x) => x.includes("isn't blank"))]).toEqual([14, []]);
  });

  test("a field that stops giving its values says so until a person's yes, and its people stay left out", async () => {
    const { f, clay } = await agreed(subscribed("text"));
    clay.edit((w) => { w.unlisted = ["sub"]; });
    for (let i = 0; i < 2; i++) {
      await recheckAudienceMap(f, "acme", {});
      expect(audienceMapWarnings(map(f)).join(" ")).toContain('The field "Email Subscription Status": Clay no longer gives its values, so nobody hears of a new one; left out as before');
    }
    accept(f);
    await recheckAudienceMap(f, "acme", {});
    expect([never(f).cut!.count, audienceMapWarnings(map(f))]).toEqual([14, []]);
  });

  test("the audience a play's setup made: deleted in Clay it leaves nobody out, and one of a kind that couldn't be read isn't taken for deleted", async () => {
    const { f, clay } = await agreed(subscribed("text"));
    const filter = never(f).cut!.filter;
    clay.edit((w) => { w.audiences.push(aud("made", "[GREENWARE] Opted out", filter, "people")); });
    const play = createPlay(f, "acme", "x", { id: "p-live" });
    savePlay(f, { ...loadPlay(f, play), deliverable: "workflow", stage: "document" });
    const dir = playDir(f, play);
    writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n| suppression | `[GREENWARE] Opted out` |\n");
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ fields: [], audiences: [{ name: "[GREENWARE] Opted out", entityType: "people", description: "Who opted out", query: "count from people where sub is not null", filter }] }));
    writeFileSync(join(dir, "setup.json"), JSON.stringify(signRecord(f.root, { appliedAt: new Date().toISOString(), workspaceId: "ws_demo", fields: {}, audiences: { "[GREENWARE] Opted out": "audseg_made" }, records: {}, external: [] })));
    await recheckAudienceMap(f, "acme", {});
    expect(planLeavesOut(f, play).filters).toEqual([{ entityType: "people", filter, id: "audseg_made" }]);
    writeFileSync(join(dir, "published.json"), JSON.stringify({ leavesOut: planLeavesOut(f, play), publishedAt: new Date().toISOString() }));
    expect(playsWithoutOptOuts(f, "acme").published).toEqual([]);
    clay.edit((w) => { w.fails = ["audiences list --entity-type people"]; });
    await recheckAudienceMap(f, "acme", {});
    expect(playsWithoutOptOuts(f, "acme").published).toEqual([]);
    clay.edit((w) => { w.fails = []; w.audiences = []; });
    await recheckAudienceMap(f, "acme", {});
    expect(planLeavesOut(f, play).filters).toEqual([]);
    expect(playsWithoutOptOuts(f, "acme").published).toEqual(["acme/p-live"]);
  });

  test("a yes given while Clay gives no audiences lets nobody go either", async () => {
    const { f, clay } = await agreed(subscribed("select"));
    clay.edit((w) => { w.noAudiences = true; });
    await recheckAudienceMap(f, "acme", {});
    try {
      accept(f);
    } catch (e) {
      expect((e as Error).message).toContain("Nothing was saved");
    }
    clay.edit((w) => { w.noAudiences = false; });
    await recheckAudienceMap(f, "acme", {});
    expect([never(f).cut!.count, map(f).optOuts!.settled!.items.filter((i) => i.out).map((i) => i.id)]).toEqual([14, ["audf_dnc", "sub"]]);
  });

  test("a saved audience that keeps them ends it with nobody let back in", async () => {
    const { f, clay } = await agreed(subscribed("text"));
    clay.edit((w) => { type("list")(w); w.audiences.push(aud("keep", "Kept opt-outs", and(person("audf_last", "WithinLast", 30)), "people")); for (const r of w.records.people) if (r.id <= 14) r.fields.audf_last = new Date().toISOString().slice(0, 10); });
    await recheckAudienceMap(f, "acme", {});
    expect(first(f)).toContain("no longer");
    accept(f, { never_contact: "also Kept opt-outs" });
    expect(never(f).cut!.count).toBeGreaterThanOrEqual(14);
    expect(audienceMapWarnings(map(f)).join(" ")).not.toContain("no longer");
  });
});

describe("a list that Clay can no longer count", () => {
  const start = async () => {
    const w = messyWorkspace();
    w.fields.people!.push({ id: "un", name: "Mail state", dataType: "text" });
    w.audiences.push(aud("un", "Unsubscribed", and(person("un", "Equal", "Opted out")), "people"));
    const got = await read(w);
    got.clay.edit((x) => { x.fails = ["--audience-id audseg_un"]; });
    await audiencesPart.collect(got.f, loadClient(got.f, "acme"));
    expect(lines(got.f).find((x) => x.key === "never_contact.unread")!.says).toContain('"Unsubscribed"');
    return got;
  };
  const gateOf = async (f: Factory) => (await recheckAudienceMap(f, "acme", {}), audienceMapWarnings(map(f)).join(" "));

  test("refuses no answer that doesn't rest on it, and stays named until it is read", async () => {
    for (const said of [{}, { never_contact: "only Do not contact" }, { never_contact: "none: nobody was ever emailed" }, { customers: "without All customers" }] as Record<string, string>[]) {
      const { f } = await start();
      accept(f, said);
      expect([said, map(f).optOuts!.settled!.items.some((i) => i.name === "Unsubscribed")]).toEqual([said, false]);
      expect([said, await gateOf(f)]).toEqual([said, expect.stringContaining('"Unsubscribed" couldn\'t be read; left out until it is read')]);
    }
  });

  test("a person can leave it out by its name, and nothing is said of it until it changes", async () => {
    const { f, clay } = await start();
    accept(f, { never_contact: "without Unsubscribed" });
    expect(settledSays(undefined, map(f).optOuts, map(f).entries)).toEndWith('Not left out, as you said, though Clay couldn\'t be read: "Unsubscribed".');
    expect(await gateOf(f)).toBe("");
    expect(standing(map(f).optOuts!).outs.map((x) => x.item.name)).not.toContain("Unsubscribed");
    clay.edit((x) => { x.fails = []; });
    expect(await gateOf(f)).toBe("");
    clay.edit((x) => { x.audiences.at(-1)!.name = "Unsubscribed (legal)"; });
    expect(await gateOf(f)).toContain('it is called "Unsubscribed (legal)" now');
  });

  test("one that could be read on the page still stops the yes", async () => {
    const { f, clay } = await read(messyWorkspace());
    clay.edit((x) => { x.fails = ["--audience-id audseg_dnc"]; });
    expect(() => accept(f)).toThrow("Clay couldn't be read again just now");
    expect(map(f).optOuts!.settled).toBeUndefined();
    // Only one the caller knows to be unread keeps its old count, and it keeps that count's date.
    const facts = readWorkspaceFacts(join(f.root, "clients/acme/workspace.json"))!;
    const again = (...unread: string[]) => rereadAudiences(f, loadClient(f, "acme"), facts, new Set(["audseg_dnc"]), new Set(unread));
    expect(again("audseg_other")).toEqual({ unread: expect.stringContaining("Do not contact") });
    const had = facts.audiences.people!.find((a) => a.id === "audseg_dnc")!;
    expect((again("audseg_dnc") as { facts: typeof facts }).facts.audiences.people!.find((a) => a.id === "audseg_dnc")).toMatchObject({ count: had.count, countedAt: had.countedAt });
  });

  test("a field let go before anybody saw its values is asked about once they can be read", async () => {
    const { f, clay } = await read({ ...withFields(), fails: ["list-values audf_lead"] });
    accept(f, { never_contact: "without Lead Status" });
    expect(await gateOf(f)).toBe("");
    clay.edit((x) => { x.fails = []; });
    expect(await gateOf(f)).toContain('The field "Lead Status" can be read now');
  });
});
