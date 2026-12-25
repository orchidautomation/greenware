/** A client's audience map, read from a workspace with the traps real ones have (ORCHID-746). */
import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommand, UsageError } from "../src/cli/args.ts";
import { audienceMapCommand } from "../src/cli/audience-map.ts";
import { audienceMapPart, audienceMapMarkdown, audienceMapWarnings, audiencesPart, loadAudienceMap, type ProfileCut, recheckAudienceMap } from "../src/core/audience-map.ts";
import { usableEntries } from "../src/core/audience-roles.ts";
import { saveRecipes } from "../src/core/audience-recipes.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { createPlay, loadPlay, readEvents, savePlay } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { AudienceRecipe } from "../src/core/schemas.ts";
import { loadStandards, setStandard } from "../src/core/standards.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { and, aud, company, deal, type FakeClay, fakeWorkspace, type FakeWorkspace, messyWorkspace, person, typedDeals } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);

const roots: string[] = [];
const before = process.env.GW_CLAY_BIN;
afterEach(() => {
  if (before === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = before;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function live(root: string, w: FakeWorkspace): { f: Factory; clay: FakeClay } {
  const f = loadFactory(root);
  f.config.clay = "live";
  const clay = fakeWorkspace(root, w);
  process.env.GW_CLAY_BIN = clay.bin;
  return { f, clay };
}
function fresh(w: FakeWorkspace) {
  const t = tempFactory();
  roots.push(t.f.root);
  return live(t.f.root, w);
}

const PROFILE: ProfileCut = { entityType: "companies", filter: and(company("audf_tier", "Equal", "A")), says: "tier A companies", confirmed: true };
const withProfile = audienceMapPart({ profile: () => PROFILE });

// The messy workspace, read once; each test gets its own copy of the factory.
let base = "";
let calls: string[] = [];
let unread: string[] = [];
beforeAll(async () => {
  const t = tempFactory();
  process.on("exit", t.cleanup);
  const { f, clay } = live(t.f.root, messyWorkspace());
  unread = await withProfile.collect(f, loadClient(f, "acme"));
  base = t.f.root;
  calls = clay.calls();
});
function messy() {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  roots.push(root);
  cpSync(base, root, { recursive: true });
  return live(root, messyWorkspace());
}

const map = (f: Factory) => loadAudienceMap(f, "acme")!;
const entry = (f: Factory, key: string) => map(f).entries.find((e) => e.key === key)!;
const facts = (f: Factory) => audiencesPart.section(f, "acme")!.facts;
const fact = (f: Factory, key: string) => facts(f).find((x) => x.key === key)!;
const hash = (f: Factory) => audiencesPart.section(f, "acme")!.hash;
const accept = (f: Factory, corrections: Record<string, string> = {}) => audiencesPart.accept(f, "acme", corrections, "dana");
const recipe = (over: Partial<AudienceRecipe> = {}): AudienceRecipe => ({
  key: "audience.source.eu-customers", name: "Customers EU", audienceId: "audseg_custeu", entityType: "companies", filter: and(company("audf_cust", "True"), company("audf_region", "Equal", "EU")),
  dsl: null, countAt: 4, countOn: "2026-12-01", role: "source", standards: [], functions: [], why: "EU customers only", play: "acme/eu-01", at: "2026-12-01T00:00:00.000Z", status: "active", ...over,
});

describe("proposing it from what exists", () => {
  test("each entry has its filter, count, date and evidence, and no name stands in for a filter", () => {
    const { f } = messy();
    expect(unread).toEqual([]);
    expect(Object.fromEntries(map(f).entries.map((e) => [e.key, [e.cut?.source.kind === "audience" ? e.cut.source.id : e.cut?.source.kind, e.cut?.count]]))).toEqual({
      customers: ["audseg_cust", 8],
      open_deals: ["filter", 3], // the only saved one is a draft
      recent_wins: ["audseg_wins30", 4], // not "Closed-won last 45d", which holds all 30
      lost_deals: ["filter", 4],
      fits_profile: ["filter", 16],
      never_contact: ["audseg_dnc", 4],
      contacted_recently: ["filter", 10],
    });
    const wins = fact(f, "recent_wins");
    expect(wins.says).toBe(`Recent wins: Greenware would use "Fresh logos", the 4 companies where a deal's Is Won is true and its Close Date is in the last 30 days. Clay's deals don't say which were new business.`);
    expect(wins.evidence).toMatch(/^the saved audience "Fresh logos" \(audseg_wins30\); counted \d{4}-\d\d-\d\d; /);
    expect([wins.state, fact(f, "fits_profile").state]).toEqual(["proposed", "confirmed"]);
  });

  test("tests, controls, drafts, single records and empty filters are set aside with the reason", () => {
    const { f } = messy();
    expect(Object.fromEntries(map(f).setAside.map((a) => [a.id, a.kind]))).toEqual({ audseg_wins: "empty", audseg_test: "test", audseg_ctl: "control", audseg_draft: "draft", audseg_one: "single", audseg_arm: "control" });
    expect(fact(f, "set_aside").evidence).toContain('Autumn mailing (audseg_arm): its filter picks one group of an experiment (Experiment Group is "treatment")');
    expect(fact(f, "set_aside").evidence).toContain("Closed-won last 45d (audseg_wins): its filter is empty, so it holds every record (30)");
    const used = JSON.stringify(map(f).entries);
    for (const a of map(f).setAside) expect([a.id, used.includes(`"${a.id}"`)]).toEqual([a.id, false]);
  });

  test("two definitions that disagree: who is in one and not the other, and one question with a recommendation", () => {
    const { f } = messy();
    expect(facts(f).filter((x) => x.ask).map((x) => x.key)).toEqual(["customers", "recent_wins"]);
    expect(fact(f, "customers").ask).toEqual({
      question: 'Which one is right? "All customers" (a deal\'s Is Won is true) holds 2 more than "Customers", like Example 9 and Example 10.',
      options: ["Customers", "All customers", "none of these"],
      recommended: "Customers",
    });
    expect(entry(f, "customers").notes).toEqual([
      "Current clients (audseg_custdup) has the same filter as Customers (audseg_cust)",
      'Customers EU (audseg_custeu) is a smaller cut: it also asks that Region is "EU"',
      // It asks for more, and still isn't part of the best one.
      'US accounts won (audseg_custus) also asks that Region is "US", yet holds 1 (Example 9) that Customers (audseg_cust) doesn\'t',
      "All customers (audseg_custwon), where a deal's Is Won is true (10) holds 2 (Example 9, Example 10) more",
    ]);
  });

  test("what one filter says plainly is settled: no question, and the questions come first", () => {
    const { f } = messy();
    expect(facts(f).slice(0, 3).map((x) => [x.key, Boolean(x.ask)])).toEqual([["customers", true], ["recent_wins", true], ["open_deals", false]]);
    expect(fact(f, "open_deals")).toMatchObject({ state: "proposed", says: "Open deals: Greenware will use the 3 companies where a deal's Is Closed is false." });
    expect(fact(f, "customers").says).toBe('Customers: Greenware would use "Customers", the 8 companies where Active Customer is true.');
    accept(f); // one yes covers both kinds
    expect(facts(f).filter((x) => x.state !== "confirmed" || x.ask)).toEqual([]);
    expect(fact(f, "open_deals").says).toStartWith("Open deals: Greenware uses the 3 companies");
  });

  test("weak evidence is a question even when nothing disagrees with it", async () => {
    const w = messyWorkspace();
    w.fields.companies = w.fields.companies!.filter((x) => x.id !== "audf_cust");
    w.audiences = [aud("custwon", "All customers", and(deal("is_won", "True"))), aud("dnceu", "Never mail", and(person("audf_dnc", "True"), person("audf_region", "Equal", "EU")), "people")];
    w.fields.people = [{ id: "audf_dnc", name: "Do Not Contact", dataType: "text" }, { id: "audf_region", name: "Region", dataType: "text" }];
    for (const r of w.records.people) r.fields.audf_region = "EU";
    const { f } = fresh(w);
    await audiencesPart.collect(f, loadClient(f, "acme"));
    expect(facts(f).filter((x) => x.ask).map((x) => [x.key, x.ask!.question])).toEqual([
      ["customers", "Is everyone who ever bought still a customer? No field says who is one now."],
      ["never_contact", 'Is that all of them? It also asks that Region is "EU", and nothing wider was found.'],
    ]);
  });

  test("recent wins say how many are new business, and offer only those when renewals are mixed in", async () => {
    const { f } = fresh(typedDeals());
    await audiencesPart.collect(f, loadClient(f, "acme"));
    const wins = fact(f, "recent_wins");
    expect(wins.says).toBe(`Recent wins: Greenware would use the 2 companies where a deal's Is Won is true and its Close Date is in the last 30 days and its Deal Type is "New Business".`);
    expect(wins.ask).toMatchObject({ recommended: "new business only", options: ["new business only", "Fresh logos", "New logos last 90 days", "none of these"] });
    expect(wins.ask!.question).toStartWith('Start from new business only? That is 2 of the 4 companies in "Fresh logos"; the rest renewed, expanded or have no known deal type. "New logos last 90 days"');
    accept(f, { recent_wins: "Fresh logos" });
    expect(fact(f, "recent_wins").says).toEndWith("in the last 30 days. 2 of them won new business.");
    await audiencesPart.collect(f, loadClient(f, "acme"));
    expect(fact(f, "recent_wins")).toMatchObject({ state: "confirmed", says: expect.stringContaining("2 of them won new business.") });
  });

  test("new business is what the client's deal types say, or what a person said they mean", async () => {
    // Every win is new business: nothing to choose about its kind.
    const pure = fresh(typedDeals({ 1: "New Business", 2: "New Logo", 3: "New Business", 9: "New Logo", 10: "New Logo", 4: "Upsell" }));
    await audiencesPart.collect(pure.f, loadClient(pure.f, "acme"));
    expect(fact(pure.f, "recent_wins").says).toEndWith("All of them won new business.");
    expect(fact(pure.f, "recent_wins").ask!.options[0]).toBe("Fresh logos");
    // A person named "Pilot", which no rule would guess; two types take one condition on the same deal.
    const named = fresh(typedDeals());
    const part = audienceMapPart({ dealTypes: () => ({ field: "deal_type", newBusiness: ["New Business", "Pilot"], other: ["Renewal"], unknown: [], byPerson: true }) });
    await part.collect(named.f, loadClient(named.f, "acme"));
    expect(entry(named.f, "recent_wins").cut).toMatchObject({ count: 3, says: expect.stringContaining('its Deal Type contains any of "New Business", "Pilot"') });
    // "New" is also inside "New - renewal": no one filter tells them apart, so it isn't guessed.
    const blurred = fresh(typedDeals({ 1: "New", 2: "New - renewal", 3: "New logo" }));
    const unread = await audiencesPart.collect(blurred.f, loadClient(blurred.f, "acme"));
    expect(unread).toContain('which wins are new business: one filter can\'t hold "New" and "New logo" without "New - renewal"');
    expect(entry(blurred.f, "recent_wins").cut!.newBusiness).toBeNull();
  });

  test("a saved audience that already holds only the new business is the one offered", async () => {
    const w = typedDeals();
    w.audiences.push(aud("newbiz", "Net new, last 30", and(deal("deal_type", "Equal", "New Business"), deal("is_won", "True"), deal("close_date", "WithinLast", 30, "day"))));
    const { f } = fresh(w);
    await audiencesPart.collect(f, loadClient(f, "acme"));
    expect(entry(f, "recent_wins").cut?.source).toEqual({ kind: "audience", id: "audseg_newbiz", name: "Net new, last 30" });
    expect(fact(f, "recent_wins").ask!.options.slice(0, 2)).toEqual(["Net new, last 30", "Fresh logos"]);
    expect(fact(f, "recent_wins").ask!.question).toStartWith("Start from new business only?");
    // Once a play that ran on it is approved, only the lists that still disagree are asked about.
    saveRecipes(f, "acme", [recipe({ key: "audience.source.net-new", audienceId: "audseg_newbiz", name: "Net new, last 30", filter: entry(f, "recent_wins").cut!.filter as Record<string, unknown>, countAt: 2 })]);
    await audiencesPart.collect(f, loadClient(f, "acme"));
    expect(entry(f, "recent_wins").recipe).toBe("audience.source.net-new");
    expect(fact(f, "recent_wins").ask!.question).toStartWith("Which one is right?");
  });

  test("lost deals always leave out customers, as part of the entry", async () => {
    const { f } = messy();
    expect(entry(f, "lost_deals")).toMatchObject({ leaveOut: [{ entry: "customers", count: 1 }], notes: ["1 of them is in an open deal now"] });
    expect(fact(f, "lost_deals").says).toEndWith("Customers are always left out: 1 of these today.");
    expect(audienceMapMarkdown(map(f))).toContain("- Always leave out everyone in `customers` (1 of these today): a play whose source is this entry needs them as its suppression audience.");
    accept(f, { customers: "All customers" });
    expect(entry(f, "lost_deals").leaveOut).toEqual([{ entry: "customers", count: null }]); // counted against another list
    await withProfile.collect(f, loadClient(f, "acme"));
    expect(entry(f, "lost_deals").leaveOut).toMatchObject([{ entry: "customers" }]);
    accept(f, { customers: "none: they launch in March" });
    expect(entry(f, "lost_deals").leaveOut).toBeUndefined();
  });

  test("a window is what the filter looks back, whatever the name promises", () => {
    const { f } = messy();
    expect(fact(f, "recent_wins").ask).toMatchObject({ recommended: "Fresh logos", options: ["Fresh logos", "New logos last 90 days", "none of these"] });
    expect(fact(f, "recent_wins").ask!.question).toContain('"New logos last 90 days" (a deal\'s Is Won is true and its Close Date is in the last 365 days) holds 1 more than "Fresh logos", like Example 10.');
    expect(entry(f, "recent_wins").notes[0]).toBe("New logos last 90 days (audseg_winsyear): its name says 90 days, but its filter looks back 365 days");
  });

  test("real companies on both sides, each with the reason", () => {
    const { f } = messy();
    expect(map(f).examples.map((x) => [x.recordId, x.side, x.entry])).toEqual([
      [9, "target", "fits_profile"], [10, "target", "fits_profile"], [14, "target", "fits_profile"], // 9 and 10 left long ago
      [5, "leave_out", "customers"], [11, "leave_out", "open_deals"], [6, "leave_out", "customers"], [12, "leave_out", "open_deals"],
      [21, "leave_out", "fits_profile"],
    ]);
    expect(fact(f, "example.14").says).toBe('Greenware would target Example 14: it fits the profile and nothing leaves it out.');
    expect(fact(f, "example.5").says).toBe("Greenware would leave out Example 5: it is already a customer, though it fits the profile.");
  });

  test("it only ever reads Clay", () => {
    expect(calls.length).toBeGreaterThan(20);
    expect(calls.filter((c) => !/^(?:whoami|audiences (?:list|get|fields list|records (?:search-count|search-ids|get))|signals list)\b/.test(c))).toEqual([]);
  });
});

describe("a person's yes", () => {
  test("yes takes what was recommended; a correction names an option, an audience or none", () => {
    const { f } = messy();
    accept(f, { customers: "All customers (audseg_custwon)", contacted_recently: "none: nothing was ever sent", recent_wins: "yes" });
    expect(entry(f, "customers")).toMatchObject({ state: "confirmed", by: "dana", cut: { source: { id: "audseg_custwon" }, count: 10 } });
    expect(fact(f, "customers").ask).toBeUndefined();
    expect(fact(f, "contacted_recently")).toMatchObject({ state: "confirmed", says: "Contacted recently: the client has none (nothing was ever sent)." });
    expect(facts(f).map((x) => x.state).filter((s) => s !== "confirmed")).toEqual([]);
    // Said again by id, and by an audience it never offered.
    accept(f, { customers: "audseg_custeu" });
    expect(entry(f, "customers").cut?.source).toMatchObject({ id: "audseg_custeu" });
  });

  test("what it can't take is refused by name, and nothing is saved", () => {
    const { f } = messy();
    const was = readFileSync(join(f.root, "clients/acme/audience-map.json"), "utf8");
    for (const [said, why] of [
      [{ customer: "yes" }, 'has no "customer"; it has customers, open_deals'],
      [{ customers: "audseg_nope" }, '"audseg_nope" isn\'t one of its options or a saved audience'],
      [{ customers: "audseg_wins" }, '"Closed-won last 45d" has an empty filter, so it holds every record'],
      [{ customers: "none" }, '"none" needs its reason'],
      [{ "example.14": "no" }, 'answer "yes", "target: <why>" or "leave out: <why>"'],
      [{ set_aside: "audseg_wins" }, "can't be used: its filter is empty"],
    ] as const) expect(() => accept(f, said as Record<string, string>)).toThrow(why);
    process.env.GW_STAGE = "research";
    try {
      expect(() => accept(f)).toThrow("needs a person's yes, outside a play stage");
    } finally {
      delete process.env.GW_STAGE;
    }
    expect(readFileSync(join(f.root, "clients/acme/audience-map.json"), "utf8")).toBe(was);
  });

  test("answers survive another read, and an audience brought back can stand for its role", async () => {
    const { f } = messy();
    accept(f, { customers: "audseg_custwon", set_aside: "audseg_draft" });
    const agreed = hash(f);
    await withProfile.collect(f, loadClient(f, "acme"));
    expect(entry(f, "customers")).toMatchObject({ state: "confirmed", cut: { source: { id: "audseg_custwon" } } });
    expect(entry(f, "customers").flag).toBeUndefined();
    expect(map(f).setAside.map((a) => a.id)).not.toContain("audseg_draft");
    expect(fact(f, "set_aside").state).toBe("confirmed");
    expect(hash(f)).toBe(agreed);
  });

  test("a correction becomes a golden record of the standard it is about, beside the ones already there", () => {
    const { f } = messy();
    setStandard(f, "acme", { key: "icp.company.default", rule: "Tier A companies", golden: [{ entityType: "companies", recordId: 99, expect: "kept" }, { entityType: "companies", recordId: 14, expect: "old" }] });
    accept(f, { "example.14": "leave out: they closed down", "example.5": "target: not a customer since May" });
    expect(loadStandards(f, "acme").find((s) => s.key === "icp.company.default")).toMatchObject({ version: 2, by: "dana", golden: [{ recordId: 99, expect: "kept" }, { recordId: 14, expect: "left out: they closed down" }] });
    // Its standard isn't written yet: the correction is kept, says so, and is filed once it is.
    expect(fact(f, "example.5").evidence).toContain("waiting for the standard customer.definition");
    setStandard(f, "acme", { key: "customer.definition", rule: "Pays us today" });
    accept(f);
    expect(loadStandards(f, "acme").find((s) => s.key === "customer.definition")!.golden).toEqual([{ entityType: "companies", recordId: 5, expect: "targeted: not a customer since May" }]);
    expect(fact(f, "example.5").evidence).toContain("a golden record of customer.definition");
    const versions = () => loadStandards(f, "acme").map((s) => s.version);
    const was = versions();
    accept(f);
    expect(versions()).toEqual(was);
  });
});

describe("keeping it true", () => {
  test("a changed filter, a large change in count and a deleted audience are flagged, and a yes settles the first two", async () => {
    const { f, clay } = messy();
    accept(f, { customers: "audseg_cust" });
    const agreed = hash(f);
    clay.edit((w) => {
      w.audiences.find((a) => a.id === "audseg_cust")!.filter = and();
      w.audiences = w.audiences.filter((a) => a.id !== "audseg_wins30");
      for (const p of w.records.people) p.fields.audf_dnc = p.id <= 12;
    });
    const m = (await recheckAudienceMap(f, "acme"))!;
    const flags = Object.fromEntries(m.entries.filter((e) => e.flag).map((e) => [e.key, e.flag!.kind]));
    expect(flags).toEqual({ customers: "filter", recent_wins: "gone", never_contact: "count" });
    expect(fact(f, "customers").says).toMatch(/^Customers: can't be used now\. Its filter changed since \d{4}-\d\d-\d\d: it was Active Customer is true, and is now empty, so it holds every record\.$/);
    expect(fact(f, "never_contact").says).toMatch(/Changed: its count moved from 4 on \d{4}-\d\d-\d\d to 12\.$/);
    // What a yes can settle is a question; what it can't is a gap.
    expect([fact(f, "customers").state, fact(f, "recent_wins").state, fact(f, "never_contact").state]).toEqual(["gap", "gap", "proposed"]);
    expect(facts(f).filter((x) => x.ask).map((x) => [x.key, x.ask!.question])).toEqual([["never_contact", "Is it still right as it is now?"]]);
    expect(hash(f)).not.toBe(agreed);
    // Neither the changed cut nor the missing one is offered to a play; the moved count still is.
    expect(usableEntries(m).map((e) => e.key)).toEqual(["open_deals", "lost_deals", "fits_profile", "never_contact", "contacted_recently"]);
    // An emptied filter is nobody's customers, and a plain yes can't make it so.
    expect(audienceMapWarnings(m)[0]).toMatch(/^Who is already a customer isn't known: its filter changed since .* now empty, so it holds every record$/);
    accept(f);
    expect(entry(f, "customers").flag?.kind).toBe("filter");
    expect(() => accept(f, { customers: "yes" })).toThrow("there is nothing to say yes to");
    accept(f, { customers: "audseg_custdup" });
    expect(map(f).entries.filter((e) => e.flag).map((e) => e.key)).toEqual(["recent_wins"]);
    const settled = hash(f);
    await recheckAudienceMap(f, "acme");
    expect(hash(f)).toBe(settled);
  });

  test("an agreed list that empties out is a gap again before the next play", async () => {
    const { f, clay } = messy();
    accept(f);
    expect(audienceMapWarnings(map(f))).toEqual([]);
    clay.edit((w) => { for (const p of w.records.people) p.fields.audf_dnc = false; });
    expect(audienceMapWarnings((await recheckAudienceMap(f, "acme"))!)).toEqual(['Who must never be contacted isn\'t known: "Do not contact" matches nobody']);
    accept(f);
    expect(fact(f, "never_contact")).toMatchObject({ state: "gap", says: `Never contact: can't be used now. "Do not contact" matches nobody.` });
  });

  test("a small change in count isn't one, and Clay being down never blocks or unsettles the map", async () => {
    const { f, clay } = messy();
    accept(f);
    const agreed = hash(f);
    clay.edit((w) => { w.records.companies[8]!.fields.audf_cust = true; }); // 8 → 9
    await recheckAudienceMap(f, "acme");
    expect(entry(f, "customers")).toMatchObject({ cut: { count: 9 }, base: { count: 8 } });
    expect(hash(f)).toBe(agreed);
    clay.edit((w) => { w.down = true; });
    await recheckAudienceMap(f, "acme");
    expect(entry(f, "customers").flag?.kind).toBe("unread");
    expect([hash(f), fact(f, "customers").state]).toEqual([agreed, "confirmed"]);
    expect(await withProfile.collect(f, loadClient(f, "acme"))).toEqual([expect.stringMatching(/^the client's audiences: /)]);
    expect(hash(f)).toBe(agreed);
  });

  test("an approved play's recipe joins the map before the next play, and leads its role", async () => {
    const { f } = messy();
    expect(usableEntries(map(f)).map((e) => e.key)).not.toContain("audience.source.eu-customers");
    saveRecipes(f, "acme", [recipe()]);
    await recheckAudienceMap(f, "acme");
    expect(entry(f, "audience.source.eu-customers")).toMatchObject({ state: "confirmed", by: "Gate B of acme/eu-01", cut: { source: { id: "audseg_custeu" }, count: 4 } });
    expect(usableEntries(map(f)).map((e) => e.key)).toContain("audience.source.eu-customers");
    // The won-deal reading loses to a customer field, until a play that ran on it was approved.
    saveRecipes(f, "acme", [recipe({ key: "audience.suppression.customers", role: "suppression", audienceId: "audseg_custwon", name: "All customers", filter: and(deal("is_won", "True")), countAt: 10 })]);
    await withProfile.collect(f, loadClient(f, "acme"));
    expect(entry(f, "customers")).toMatchObject({ recipe: "audience.suppression.customers", cut: { source: { id: "audseg_custwon" } } });
    expect(fact(f, "customers").evidence).toContain("approved with acme/eu-01 on 2026-12-01");
    expect(map(f).entries.map((e) => e.key)).not.toContain("audience.source.eu-customers"); // forgotten since
  });
});

describe("what isn't known", () => {
  test("no customer or never-contact data is a gap a person sees at Gate A, not an empty list", async () => {
    const w = messyWorkspace({ audiences: [aud("dnc", "Do not contact", and(person("audf_dnc", "True")), "people")] });
    w.fields.deals = [];
    for (const r of w.records.companies) r.fields.audf_cust = null;
    for (const r of w.records.people) r.fields.audf_dnc = null;
    const { f } = fresh(w);
    await audiencesPart.collect(f, loadClient(f, "acme"));
    expect(fact(f, "customers")).toMatchObject({ state: "gap", says: "Customers: not known. No saved audience, field or won deal says who is a customer: nobody has Active Customer is true." });
    expect(fact(f, "never_contact")).toMatchObject({ state: "gap", says: 'Never contact: not known. "Do not contact" matches nobody.' });
    accept(f); // a yes can't settle it
    expect([entry(f, "customers").state, entry(f, "never_contact").state]).toEqual(["gap", "gap"]);
    expect(() => accept(f, { customers: "yes" })).toThrow("there is nothing to say yes to");

    const play = createPlay(f, "acme", "x", { id: "p-01" });
    const shown = () => gateReviewLines(f, { ...loadPlay(f, play), deliverable: "workflow" }, "A").filter((l) => l.text.startsWith("Audience map:"));
    expect(shown()).toEqual([
      { text: "Audience map: Who is already a customer isn't known: no saved audience, field or won deal says who is a customer: nobody has Active Customer is true (gw client audience map acme)", tone: "warn" },
      { text: 'Audience map: Who must never be contacted isn\'t known: "Do not contact" matches nobody (gw client audience map acme)', tone: "warn" },
    ] as never);
    accept(f, { customers: "none: they launch in March", never_contact: "none: nobody has opted out" });
    expect(shown()).toEqual([]);
    rmSync(join(f.root, "clients/acme/audience-map.json"));
    expect(shown().map((l) => l.text)).toEqual([expect.stringContaining("this client has no audience map")]);
  });

  test("a plan with no Audiences gets its map from saved lists and tables, and a table is a question", async () => {
    const { f } = fresh(messyWorkspace({ noAudiences: true, tables: [{ id: "t_accounts", name: "Accounts", rows: 120, columns: ["Domain", "Is Customer", "Is Closed"] }, { id: "t_misc", name: "Customers", rows: 9, columns: ["Domain"] }] }));
    const csv = join(f.root, "dnc.csv");
    await Bun.write(csv, "domain\nnever.example\nneither.example\n");
    saveSuppressionList(f, "acme", readSuppressionCsv("dnc", csv), "dana");
    expect(await audiencesPart.collect(f, loadClient(f, "acme"))).toEqual([]);
    expect(entry(f, "never_contact_companies")).toMatchObject({ state: "proposed", cut: { source: { kind: "lists", names: ["dnc"] }, count: 2 } });
    expect(fact(f, "never_contact_companies").evidence).toContain("dnc: dnc.csv, saved by dana on ");
    // "Customers" is only a table's name; "Is Customer" is a column gw can point at, for a person to say.
    expect(fact(f, "customers")).toMatchObject({ state: "gap", ask: { question: "Where are this client's customers kept?", options: ["Accounts (t_accounts)", "dnc", "none of these"], recommended: "Accounts (t_accounts)" } });
    expect(audienceMapWarnings(map(f))).toEqual(['Who is already a customer isn\'t known: the table "Accounts" and dnc may hold it, and only a person can say']);
    accept(f, { customers: "Accounts (t_accounts)" });
    expect(fact(f, "customers")).toMatchObject({ state: "confirmed", says: 'Customers: Greenware uses the 120 rows of the table "Accounts", by its column "Is Customer".' });
    expect(audienceMapWarnings(map(f))).toEqual([]);
  });
});

test("a play's Research reads the map again first, and can't choose what it sets aside", async () => {
  const t = tempFactory();
  roots.push(t.f.root);
  delete process.env.GW_CLAY_BIN;
  const { f } = t; // the twin: its one saved audience, "Closed-won last 45d", has an empty filter
  const runner = new ScriptedRunner("lookalikes");
  await audiencesPart.collect(f, loadClient(f, "acme"));
  const read = map(f).entries.find((e) => e.key === "recent_wins")!.cut!.countedAt!;
  const ref = createPlay(f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
  await advance(f, ref, { runner });
  acceptAllDefaults(f, ref);
  const play = await advance(f, ref, { runner });
  expect(play.stage).toBe("research");
  expect(play.attempts.filter((a) => a.stage === "research").at(-1)!.errors.join()).toContain('audseg_closedwon45d ("Closed-won last 45d") is set aside in the client\'s audience map: its filter is empty');
  expect(entry(f, "recent_wins").cut!.countedAt! > read).toBe(true);
  expect(readEvents(f, ref).filter((e) => e.type === "note" && e.data.audienceMap).map((e) => e.data.audienceMap)[0]).toEqual([expect.stringContaining("Who must never be contacted isn't known")]);
});

test("what isn't known ends in a command with the real ids to choose from, and a blank pasted back is refused", async () => {
  const w = messyWorkspace();
  for (const r of w.records.people) r.fields.audf_dnc = r.id <= 2;
  w.audiences = w.audiences.filter((a) => a.id === "audseg_cust").concat(aud("left", "Asked to be left alone", and(person("email", "NotEmpty")), "people"));
  w.fields.people = [{ id: "email", name: "Email", dataType: "text" }];
  const { f } = fresh(w);
  await audiencesPart.collect(f, loadClient(f, "acme"));
  accept(f);
  const out: string[] = [];
  const log = console.log;
  console.log = (s: string) => void out.push(s);
  try {
    await audienceMapCommand(f, "acme", { accept: false, refresh: false, details: false, json: false, set: [] }, () => {});
  } finally {
    console.log = log;
  }
  expect(out.join(" ")).toContain("Saved audiences to choose from: audseg_left (Asked to be left alone)");
  expect(out.at(-1)).toBe('next: gw client audience map acme --accept --set "never_contact=<audience id>"');
  expect(() => parseCommand("client", ["audience", "map", "acme", "--accept", "--set", "never_contact=<audience id>"], () => new UsageError("no")).refuseBlanks()).toThrow("must be real text");
});

test("gw client audience map: short, the questions first, and the plays that need planning again", async () => {
  const { f } = messy();
  const width = process.env.COLUMNS;
  process.env.COLUMNS = "80";
  const out: string[] = [];
  const log = console.log;
  console.log = (s: string) => void out.push(...String(s).split("\n"));
  const run = (a: Partial<Parameters<typeof audienceMapCommand>[2]>) => ((out.length = 0), audienceMapCommand(f, "acme", { accept: false, refresh: false, details: false, json: false, set: [], ...a }, (v) => out.push(JSON.stringify(v))));
  try {
    expect(await run({})).toBe(0);
    expect(out[0]).toBe("acme's audience map: 2 questions");
    expect(out.at(-1)).toBe("next: gw client audience map acme --accept");
    expect(out.filter((l) => l.length > 80)).toEqual([]);
    expect(out[2]).toStartWith("? Customers: ");
    const text = out.join(" ").replace(/\s+/g, " ");
    expect(text).toContain("customers: Customers (recommended) · All customers · none of these");
    expect(out).toContain('  gw client audience map acme --accept --set "customers=All customers"');
    expect(text).toContain("Greenware would target Example 9, Example 10, Example 14. • Greenware would leave out Example 5 (already a customer), Example 11 (has an open deal)");
    // Ids, dates and what was compared are one flag away, with each company on its own line.
    expect(text).not.toMatch(/audseg_|counted \d{4}/);
    const short = out.length;
    await run({ details: true });
    const long = out.join(" ").replace(/\s+/g, " ");
    expect(long).toMatch(/customers: the saved audience "Customers" \(audseg_cust\); counted \d{4}/);
    expect(long).toContain("example.14: companies record 14");
    expect(long).toContain("The client's other saved audience is none of these, by its filter."); // "Europe"
    expect(out.length).toBeGreaterThan(short * 2);
    await run({ json: true });
    expect(JSON.parse(out[0]!)).toMatchObject({ client: "acme", id: "audiences", unread: [], other: 1, setAside: { length: 6 } });

    setStandard(f, "acme", { key: "icp.company.default", rule: "Tier A companies" });
    const waiting = createPlay(f, "acme", "x", { id: "p-01" });
    const later = createPlay(f, "acme", "y", { id: "p-02" });
    for (const p of [waiting, later]) prepareStageContext(f, loadPlay(f, p));
    savePlay(f, { ...loadPlay(f, waiting), stage: "gate_a", deliverable: "workflow" });
    savePlay(f, { ...loadPlay(f, later), stage: "research", deliverable: "workflow" });
    expect(accept(f)).toEqual([]); // nothing it was planned under changed
    await run({ accept: true, set: ["example.14=leave out: they closed down"] });
    expect(out[0]).toBe("✓ Saved acme's audience map: all confirmed");
    const saved = out.join(" ").replace(/\s+/g, " ");
    expect(saved).toContain("Added to the golden records of icp.company.default");
    expect(saved).toContain("acme/p-01 waits at Gate A with a plan written under older standards, so it needs planning again: gw reject acme/p-01 --gate A --to plan");
    expect(accept(f)).toEqual(["acme/p-01"]); // the sheet gets them from the part itself
    for (const [args, why] of [[{ set: ["customers=yes"] }, "add --accept"], [{ accept: true, set: ["customers"] }, "must look like"], [{ accept: true, refresh: true }, "run it without --accept"]] as const) {
      expect(() => run(args as never)).toThrow(why);
    }
  } finally {
    console.log = log;
    if (width === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = width;
  }
});
