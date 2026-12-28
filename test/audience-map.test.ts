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
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { AudienceRecipe } from "../src/core/schemas.ts";
import { loadStandards, setStandard } from "../src/core/standards.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { and, aud, company, deal, type FakeClay, fakeWorkspace, type FakeWorkspace, messyWorkspace, person, typedDeals } from "./fake-workspace.ts";
import { gateText, tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);

let part = audiencesPart;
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
  part = audiencesPart;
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
  part = withProfile;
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
/** The yes of somebody who read the map as it is on file now. */
const accept = (f: Factory, corrections: Record<string, string> = {}) => part.accept(f, "acme", { expect: hash(f), ...corrections }, "dana");
const file = (f: Factory) => readFileSync(join(f.root, "clients/acme/audience-map.json"), "utf8");
/** What a refused yes says. */
function refused(f: Factory, corrections: Record<string, string> = {}): string {
  try {
    accept(f, corrections);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("it was saved");
}
const recipe = (over: Partial<AudienceRecipe> = {}): AudienceRecipe => ({
  key: "audience.source.eu-customers", name: "Customers EU", audienceId: "audseg_custeu", entityType: "companies", filter: and(company("audf_cust", "True"), company("audf_region", "Equal", "EU")),
  dsl: null, countAt: 4, countOn: "2026-12-01", role: "source", standards: [], functions: [], why: "EU customers only", play: "acme/eu-01", at: "2026-12-01T00:00:00.000Z", status: "active", ...over,
});

describe("proposing it from what exists", () => {
  test("each entry has its filter, count, date and evidence, and no name stands in for a filter", () => {
    const { f } = messy();
    expect(unread).toEqual([]);
    expect(Object.fromEntries(map(f).entries.map((e) => [e.key, [e.cut?.source.kind === "audience" ? e.cut.source.id : e.cut?.source.kind, e.cut?.count]]))).toEqual({
      customers: ["filter", 10], // everyone on "Customers" or "All customers"
      open_deals: ["filter", 3], // the only saved one is a draft
      recent_wins: ["audseg_wins30", 4], // not "Closed-won last 45d", which holds all 30
      lost_deals: ["filter", 4],
      fits_profile: ["filter", 16],
      never_contact: ["audseg_dnc", 4],
      never_contact_companies: [undefined, undefined],
      contacted_recently: ["filter", 10],
    });
    const wins = fact(f, "recent_wins");
    expect(wins.says).toBe(`Recent wins: Greenware would use "Fresh logos", the 4 companies where a deal's "Is Won" is true and its "Close Date" is in the last 30 days. Clay's deals don't say which were new business.`);
    expect(wins.evidence).toMatch(/^the saved audience "Fresh logos" \(audseg_wins30\); counted \d{4}-\d\d-\d\d; /);
    expect([wins.state, fact(f, "fits_profile").state]).toEqual(["proposed", "confirmed"]);
  });

  test("tests, controls, drafts, single records and empty filters are set aside with the reason", () => {
    const { f } = messy();
    expect(Object.fromEntries(map(f).setAside.map((a) => [a.id, a.kind]))).toEqual({ audseg_wins: "empty", audseg_test: "test", audseg_ctl: "control", audseg_draft: "draft", audseg_one: "single", audseg_arm: "control" });
    expect(fact(f, "set_aside").evidence).toContain('"Autumn mailing" (audseg_arm): its filter picks one group of an experiment ("Experiment Group" is "treatment")');
    expect(fact(f, "set_aside").evidence).toContain("\"Closed-won last 45d\" (audseg_wins): its filter is empty, so it holds every record (30)");
    const used = JSON.stringify(map(f).entries);
    for (const a of map(f).setAside) expect([a.id, used.includes(`"${a.id}"`)]).toEqual([a.id, false]);
  });

  test("lists of customers that disagree: everyone on any of them, and dropping one is a named choice", () => {
    const { f } = messy();
    expect(facts(f).filter((x) => x.ask).map((x) => x.key)).toEqual(["never_contact", "customers", "recent_wins"]);
    expect(fact(f, "customers").says).toBe('Customers: Greenware would leave out the 10 companies on any of these: "Customers" (8, where "Active Customer" is true); "All customers" (10, where a deal\'s "Is Won" is true). A won deal says that they bought, not that their contract still runs: the 2 companies only "All customers" has may be former customers.');
    expect(fact(f, "customers").ask).toEqual({
      question: "The lists don't agree: only All customers has Example 9 and Example 10. Leave out everyone on any of them?",
      options: ["everyone on any of these", "without All customers (lets 2 back in)", "none of these"],
      recommended: "everyone on any of these",
    });
    expect(entry(f, "customers").notes).toEqual(expect.arrayContaining(['"Current clients" (audseg_custdup) adds nobody: its conditions are already in the others', '"Customers EU" (audseg_custeu) adds nobody: its conditions are already in the others']));
  });

  test("what one filter says plainly is settled: no question; who opted out comes first, then the questions", () => {
    const { f } = messy();
    expect(facts(f).slice(0, 5).map((x) => [x.key, Boolean(x.ask), x.state])).toEqual([["never_contact", true, "proposed"], ["never_contact.people", false, "proposed"], ["never_contact.companies", false, "proposed"], ["never_contact.yes", false, "proposed"], ["customers", true, "proposed"]]);
    expect(fact(f, "open_deals").says).toBe("Open deals: Greenware will leave out the 3 companies where a deal's \"Is Closed\" is no, or not filled in.");
    accept(f); // one yes covers both kinds, and never what isn't known
    expect(facts(f).filter((x) => x.state !== "confirmed" || x.ask).map((x) => x.key)).toEqual([]);
    expect(fact(f, "open_deals").says).toStartWith("Open deals: Greenware leaves out the 3 companies");
  });

  test("weak evidence is a question even when nothing disagrees with it", async () => {
    const w = messyWorkspace();
    w.fields.companies = w.fields.companies!.filter((x) => x.id !== "audf_cust");
    w.audiences = [aud("custwon", "All customers", and(deal("is_won", "True")))];
    const { f } = fresh(w);
    await audiencesPart.collect(f, loadClient(f, "acme"));
    expect(fact(f, "customers").ask!.question).toBe("Is everyone who ever bought still a customer? Greenware found no field it can read that says who is one now.");
  });

  test("recent wins say how many are new business, and offer only those when renewals are mixed in", async () => {
    const { f } = fresh(typedDeals());
    await audiencesPart.collect(f, loadClient(f, "acme"));
    const wins = fact(f, "recent_wins");
    expect(wins.says).toBe(`Recent wins: Greenware would use the 2 companies where a deal's "Is Won" is true and its "Close Date" is in the last 30 days and its "Deal Type" is "New Business".`);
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
    expect(entry(named.f, "recent_wins").cut).toMatchObject({ count: 3, says: expect.stringContaining('its "Deal Type" contains any of "New Business", "Pilot"') });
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
    const { f, clay } = messy();
    expect(entry(f, "lost_deals")).toMatchObject({ leaveOut: [{ entry: "customers", count: 1 }], notes: ["1 of them is in an open deal now"] });
    expect(fact(f, "lost_deals").says).toEndWith("Customers are left out: 1 of these today.");
    expect(audienceMapMarkdown(map(f))).toContain("- Leave out everyone in `customers` (1 of these today): a play whose source is this entry needs them as its suppression audience.");
    accept(f, { customers: "none: they launch in March" });
    expect(entry(f, "lost_deals").leaveOut).toBeUndefined();
    await part.collect(f, loadClient(f, "acme"));
    expect(entry(f, "lost_deals").leaveOut).toBeUndefined();
    // One more turned up than the lists they said none over, so the rule is back with the question.
    clay.edit((w) => { w.records.companies[24]!.fields.audf_cust = true; });
    await part.collect(f, loadClient(f, "acme"));
    expect(fact(f, "customers").ask!.question).toBe("Leave them out?");
    expect(entry(f, "lost_deals").leaveOut).toEqual([{ entry: "customers", count: 1 }]);
  });

  test("a window is what the filter looks back, whatever the name promises", () => {
    const { f } = messy();
    expect(fact(f, "recent_wins").ask).toMatchObject({ recommended: "Fresh logos", options: ["Fresh logos", "New logos last 90 days", "none of these"] });
    expect(fact(f, "recent_wins").ask!.question).toContain('"New logos last 90 days" (a deal\'s "Is Won" is true and its "Close Date" is in the last 365 days) holds 1 more than "Fresh logos", like Example 10.');
    expect(entry(f, "recent_wins").notes[0]).toBe('"New logos last 90 days" (audseg_winsyear): its name says 90 days, but its filter looks back 365 days');
  });

  test("real companies on both sides, each with the reason", () => {
    const { f } = messy();
    expect(map(f).examples.map((x) => [x.recordId, x.side, x.entry])).toEqual([
      [14, "target", "fits_profile"], [15, "target", "fits_profile"], [16, "target", "fits_profile"], // 9 and 10 bought once, so they may be customers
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
  test("yes takes what was recommended; a correction names a list to drop, an audience or none", () => {
    const { f } = messy();
    accept(f, { customers: "without All customers (lets 2 back in)", contacted_recently: "none: nothing was ever sent", recent_wins: "audseg_winsyear" });
    expect(entry(f, "customers")).toMatchObject({ state: "confirmed", by: "dana", cut: { source: { id: "audseg_cust" }, count: 8 }, dropped: [{ id: "audseg_custwon", count: 2 }] });
    expect(fact(f, "customers").says).toBe('Customers: Greenware leaves out the 8 companies in "Customers", where "Active Customer" is true. Not left out, because a person said so: "All customers" (audseg_custwon) (2).');
    expect(fact(f, "contacted_recently")).toMatchObject({ state: "confirmed", says: "Contacted recently: the client has none (nothing was ever sent). Not left out, because a person said so: \"Last Contacted\" is in the last 30 days (10)." });
    expect(entry(f, "recent_wins").cut?.source).toMatchObject({ id: "audseg_winsyear" });
    expect(facts(f).map((x) => x.state).filter((s) => s !== "confirmed")).toEqual([]);
    // Taken back, by its name.
    accept(f, { customers: "also All customers" });
    expect(entry(f, "customers")).toMatchObject({ cut: { count: 10 } });
    expect(entry(f, "customers").dropped).toBeUndefined();
  });

  test("what it can't take is refused by name, and nothing is saved", () => {
    const { f, clay } = messy();
    clay.edit((w) => w.audiences.push(aud("yes", "Yes", and(company("audf_region", "Equal", "EU"))), aud("noneeu", "None-EU customers", and(company("audf_region", "Equal", "US")))));
    refused(f); // two audiences appeared, which nobody had read
    const was = file(f);
    for (const [said, why] of [
      [{ customer: "yes" }, 'has no "customer"; it has never_contact, customers, open_deals'],
      [{ customers: "audseg_nope" }, '"audseg_nope" isn\'t one of its options, a saved audience or a field'],
      [{ customers: "also audseg_wins" }, '"Closed-won last 45d" has an empty filter, so it holds every record'],
      [{ customers: "none" }, '"none" needs its reason'],
      [{ customers: "none of them really" }, '"none of them really" isn\'t one of its options'],
      [{ recent_wins: "none that I know" }, '"none that I know" isn\'t one of its options'],
      [{ customers: "none: n/a" }, '"none" needs its reason'],
      [{ customers: "customers" }, '"customers" isn\'t exactly a name here: "Customers" is audseg_cust'],
      [{ customers: "yes" }, '"yes" is an answer and also the name of a saved audience: use its id ("Yes" is audseg_yes)'],
      [{ recent_wins: "yes" }, '"yes" is an answer and also the name of a saved audience'],
      [{ recent_wins: "fresh logos" }, 'isn\'t exactly a name here: "Fresh logos" is audseg_wins30'],
      // Not "none", and not a guess at whether the other lists stay.
      [{ customers: "None-EU customers" }, 'say "also None-EU customers" to leave them out as well, or "only None-EU customers" to let everyone else back in'],
      [{ customers: "Customers" }, 'say "only Customers" to let everyone else back in, or "without Customers" to let these back in'],
      [{ customers: "also Do not contact" }, '"Do not contact" holds people, and this is about companies'],
      [{ recent_wins: "Do not contact" }, '"Do not contact" holds people, and this is about companies'],
      [{ customers: "also ICP Tier" }, 'the field "ICP Tier" isn\'t yes/no or a date'],
      [{ "example.14": "no" }, 'answer "yes", "target: <why>" or "leave out: <why>"'],
      [{ set_aside: "audseg_wins" }, "can't be used: its filter is empty"],
    ] as const) expect(refused(f, said as Record<string, string>)).toContain(why);
    process.env.GW_STAGE = "research";
    try {
      expect(refused(f)).toBe("The audience map needs a person's yes, outside a play stage.");
      expect(part.collect(f, loadClient(f, "acme"))).rejects.toThrow("is read again by a person or before Research, outside a play stage");
    } finally {
      delete process.env.GW_STAGE;
    }
    expect(file(f)).toBe(was);
  });

  test("none of these is not known, never that there are none", async () => {
    const { f } = messy();
    accept(f, { customers: "none of these", recent_wins: "none of these" });
    for (let read = 0; read < 2; read++) {
      expect(entry(f, "customers")).toMatchObject({ state: "gap", gap: "a person said none of the lists found is right" });
      expect(entry(f, "customers").none).toBeUndefined();
      expect(fact(f, "recent_wins")).toMatchObject({ state: "gap" });
      expect(audienceMapWarnings(map(f))[0]).toBe("Who is already a customer isn't known: a person said none of the lists found is right");
      expect(entry(f, "lost_deals").leaveOut).toMatchObject([{ entry: "customers" }]);
      await part.collect(f, loadClient(f, "acme")); // the same lists aren't offered again
    }
  });

  test("answers survive another read, and an audience brought back is weighed", async () => {
    const { f } = messy();
    accept(f, { customers: "without All customers", set_aside: "audseg_draft" });
    expect(map(f).setAside.map((a) => a.id)).not.toContain("audseg_draft");
    const agreed = hash(f);
    await part.collect(f, loadClient(f, "acme"));
    expect(entry(f, "customers")).toMatchObject({ state: "confirmed", cut: { source: { id: "audseg_cust" } } });
    expect(entry(f, "customers").flag).toBeUndefined();
    expect(fact(f, "set_aside").state).toBe("confirmed");
    expect(hash(f)).toBe(agreed);
    accept(f); // and the code printed after a yes is good for the next one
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

describe("a yes counts only for the map that was read", () => {
  const edits: Array<[string, (w: FakeWorkspace) => void, RegExp]> = [
    ["edited", (w) => { w.audiences.find((a) => a.id === "audseg_wins30")!.filter = and(deal("is_won", "True"), deal("close_date", "WithinLast", 400, "day")); }, /You read: Recent wins: .*in the last 30 days[\s\S]*Now: Recent wins: /],
    ["renamed", (w) => { w.audiences.find((a) => a.id === "audseg_dnc")!.name = "Opted out"; }, /You read: Never contact: .*"Do not contact"[\s\S]*Now: Never contact: .*"Opted out"/],
    ["emptied", (w) => { w.audiences.find((a) => a.id === "audseg_custwon")!.filter = and(); }, /Now: Customers: .*a deal's "Is Won" is true \(10\)/],
    ["deleted", (w) => { w.audiences = w.audiences.filter((a) => a.id !== "audseg_wins30"); }, /You read: Recent wins: .*"Fresh logos"[\s\S]*Now: Recent wins: /],
    ["counted differently", (w) => { w.records.people[20]!.fields.audf_dnc = true; }, /Now: Never contact: until you answer, Greenware leaves out 5 of 40 people/],
  ];
  for (const [how, change, says] of edits) {
    test(`an audience ${how} between the reading and the yes: nothing is saved, and it says what changed`, () => {
      const { f, clay } = messy();
      const read = hash(f);
      clay.edit(change);
      const why = refused(f, { customers: "without All customers" });
      expect(why).toStartWith("Not saved: acme's audience map isn't the one you read. What changed:\n- ");
      expect(why).toMatch(says);
      expect(map(f).entries.filter((e) => e.by)).toEqual([]);
      expect(hash(f)).not.toBe(read);
      // The command it prints is for the map as it is now, with the answer they gave.
      expect(why.split("\n").at(-1)).toBe(`  gw client audience map acme --accept --expect ${hash(f)} --set "customers=without All customers"`);
      if (how !== "emptied") accept(f, { customers: "without All customers" });
    });
  }

  test("two people at once: the second hears of the first, whichever answer they gave", () => {
    const { f } = messy();
    const read = hash(f);
    accept(f);
    const why = refused(f, { expect: read, customers: "without All customers" });
    expect(why).toContain("- dana said yes to ");
    expect(why).toContain(`--accept --expect ${hash(f)} --set "customers=without All customers"`);
    expect(entry(f, "customers").cut!.count).toBe(10);
  });

  test("two people in the same moment: the lock lets one in, and the other is told", async () => {
    const { f } = messy();
    const read = hash(f);
    const go = ["one", "two"].map((by) => Bun.spawn(["bun", "-e", `
      const { audiencesPart } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/audience-map.ts"))});
      const { loadFactory } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/factory.ts"))});
      const f = loadFactory(${JSON.stringify(f.root)}); f.config.clay = "live";
      try { audiencesPart.accept(f, "acme", { expect: process.env.READ, open_deals: "none: asked by ${by}" }, "${by}"); console.log("saved"); } catch (e) { console.log(e.message); }`], { env: { ...process.env, READ: read } }));
    const said = await Promise.all(go.map((p) => new Response(p.stdout).text()));
    expect(said.filter((x) => x.trim() === "saved")).toHaveLength(1);
    expect(said.find((x) => x.trim() !== "saved")).toMatch(/isn't the one you read[\s\S]*said yes to/);
    const winner = said[0]!.trim() === "saved" ? "one" : "two";
    expect(entry(f, "open_deals")).toMatchObject({ none: `asked by ${winner}`, by: winner });
  });

  test("no yes without the code, a wrong one or an old one", () => {
    const { f } = messy();
    const was = file(f);
    expect(() => part.accept(f, "acme", {}, "dana")).toThrow("Not saved: say which map you read, with --expect <code>");
    expect(() => part.accept(f, "acme", { set_aside: "audseg_draft" }, "dana")).toThrow("say which map you read");
    expect(refused(f, { expect: "yes" })).toContain("--expect wants the 12-character code");
    expect(refused(f, { expect: "0123456789ab" })).toBe("Not saved: 0123456789ab isn't the code of a map Greenware has shown for acme here. Read the map, then use the command it prints: gw client audience map acme");
    expect(file(f)).toBe(was);
    expect(hash(f)).toMatch(/^[0-9a-f]{12}$/);
  });

  test("Clay can't be read: nothing is saved, and the same command works later", () => {
    const { f, clay } = messy();
    const was = file(f);
    clay.edit((w) => { w.down = true; });
    expect(refused(f)).toMatch(/^Not saved: Clay couldn't be read again just now, so nothing shows acme's audience map is still the one you read \(.*\)\. Nothing changed; run the same command again in a moment\.$/);
    expect(file(f)).toBe(was);
    clay.edit((w) => { w.down = false; });
    accept(f);
  });

  test("the profile's own yes, given first on the same page, doesn't make the map look changed", async () => {
    const { f } = messy();
    const as = (confirmed: boolean) => audienceMapPart({ profile: () => ({ ...PROFILE, confirmed }) });
    part = as(false);
    await part.collect(f, loadClient(f, "acme"));
    const read = hash(f);
    part = as(true);
    accept(f, { expect: read });
    expect(fact(f, "fits_profile").state).toBe("confirmed");
  });
});

describe("keeping it true", () => {
  test("an exclusion holds whatever happens to its lists in Clay, and only what is new is asked about", async () => {
    const { f, clay } = messy();
    accept(f);
    clay.edit((w) => {
      w.audiences.find((a) => a.id === "audseg_cust")!.filter = and(company("audf_region", "Equal", "EU"));
      w.audiences = w.audiences.filter((a) => a.id !== "audseg_dnc" && a.id !== "audseg_wins30");
      for (const p of w.records.people) p.fields.audf_dnc = p.id <= 12;
    });
    const m = (await recheckAudienceMap(f, "acme", { profile: () => PROFILE }))!;
    expect(Object.fromEntries(m.entries.filter((e) => e.flag).map((e) => [e.key, e.flag!.kind]))).toEqual({ customers: "new", recent_wins: "gone" });
    // Both what it held and what it holds now; the eight people who opted out since need no question.
    expect(entry(f, "customers").parts!.map((p) => [p.cut.says, Boolean(p.new)])).toEqual([['"Active Customer" is true', false], ['"Region" is "EU"', true], ["a deal's \"Is Won\" is true", false]]);
    expect(fact(f, "customers").says).toContain('Changed: "Customers" (audseg_cust) is new here (its filter changed: it was "Active Customer" is true). Left out until you answer.');
    expect(entry(f, "never_contact")).toMatchObject({ state: "confirmed", cut: { count: 12, why: 'who "Do not contact" held when it was agreed' } });
    expect(fact(f, "recent_wins").state).toBe("gap");
    expect(usableEntries(m).map((e) => e.key)).toEqual(["customers", "open_deals", "lost_deals", "fits_profile", "never_contact", "contacted_recently"]);
    accept(f, { customers: 'without Customers' });
    expect(entry(f, "customers").parts!.map((p) => p.cut.says)).toEqual(['"Active Customer" is true', "a deal's \"Is Won\" is true"]);
  });

  test("a list renamed DO NOT USE after the yes is a question, for a source and for an exclusion", async () => {
    const { f, clay } = messy();
    accept(f);
    clay.edit((w) => { for (const id of ["audseg_dnc", "audseg_wins30"]) w.audiences.find((a) => a.id === id)!.name += " - DO NOT USE"; });
    const m = (await recheckAudienceMap(f, "acme", { profile: () => PROFILE }))!;
    expect(m.entries.filter((e) => e.flag).map((e) => [e.key, e.flag!.kind])).toEqual([["recent_wins", "name"]]);
    expect(fact(f, "never_contact").says).toContain('"Do not contact": it is called "Do not contact - DO NOT USE" now; left out.');
    expect(fact(f, "never_contact").ask!.question).toBe("Is it still right?");
    expect(fact(f, "recent_wins").says).toContain('Changed: it was called "Fresh logos" when it was agreed, and is "Fresh logos - DO NOT USE" now.');
    expect(usableEntries(m).map((e) => e.key)).toContain("never_contact");
    expect(usableEntries(m).map((e) => e.key)).not.toContain("recent_wins");
    await recheckAudienceMap(f, "acme", { profile: () => PROFILE });
    expect(entry(f, "recent_wins").flag?.kind).toBe("name"); // it stays one until somebody answers
  });

  test("a list that empties out is a gap again before the next play", async () => {
    const { f, clay } = messy();
    accept(f);
    expect(audienceMapWarnings(map(f))).toEqual([]);
    clay.edit((w) => { for (const p of w.records.people) p.fields.audf_dnc = false; for (const c of w.records.companies) Object.assign(c, { fields: { ...c.fields, audf_cust: false }, deals: [] }); });
    const says = audienceMapWarnings((await recheckAudienceMap(f, "acme", { profile: () => PROFILE }))!);
    expect(says).toContain("Who is already a customer isn't known: nobody is on any of its lists now");
    expect(says[0]).toContain('4 people you agreed to leave out no longer are: "Do not contact" holds 0 now, and held 4 when it was agreed');
    accept(f);
    expect(fact(f, "customers")).toMatchObject({ state: "gap", says: "Customers: can't be used now. Nobody is on any of its lists now." });
  });

  test("Clay being down never blocks or unsettles the map, and it is said in one plain sentence", async () => {
    const { f, clay } = messy();
    accept(f);
    clay.edit((w) => { w.down = true; });
    await recheckAudienceMap(f, "acme");
    expect(entry(f, "customers")).toMatchObject({ state: "confirmed", flag: { kind: "unread", says: "it couldn't be read just now (Clay can't be reached just now)" } });
    expect(audienceMapWarnings(map(f))).toContain("Never contact: couldn't check it just now (Clay can't be reached just now), so it stands as it was");
    expect(await part.collect(f, loadClient(f, "acme"))).toEqual(["Clay can't be reached just now"]);
    clay.edit((w) => { w.down = false; });
    await part.collect(f, loadClient(f, "acme"));
    expect(map(f).entries.filter((e) => e.flag)).toEqual([]);
  });

  test("an approved play's recipe joins the map before the next play, and leads its role", async () => {
    const { f } = messy();
    expect(usableEntries(map(f)).map((e) => e.key)).not.toContain("audience.source.eu-customers");
    saveRecipes(f, "acme", [recipe()]);
    await recheckAudienceMap(f, "acme");
    expect(entry(f, "audience.source.eu-customers")).toMatchObject({ state: "confirmed", by: "Gate B of acme/eu-01", cut: { source: { id: "audseg_custeu" }, count: 4 } });
    expect(usableEntries(map(f)).map((e) => e.key)).toContain("audience.source.eu-customers");
    saveRecipes(f, "acme", [recipe({ key: "audience.suppression.customers", role: "suppression", audienceId: "audseg_custwon", name: "All customers", filter: and(deal("is_won", "True")), countAt: 10 })]);
    await withProfile.collect(f, loadClient(f, "acme"));
    expect(entry(f, "customers").cut!.count).toBe(10); // one list of the customers entry already, not a second entry
    expect(map(f).entries.map((e) => e.key)).not.toContain("audience.suppression.customers");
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
    expect(fact(f, "customers")).toMatchObject({ state: "gap", says: "Customers: not known. No saved audience, field or won deal says who is a customer: nobody is on the list where \"Active Customer\" is true." });
    expect(entry(f, "never_contact")).toMatchObject({ state: "proposed", cut: { count: 0 } });
    expect(() => accept(f, { customers: "yes" })).toThrow("there is nothing to say yes to");

    const play = createPlay(f, "acme", "x", { id: "p-01" });
    const shown = () => gateText(f, { ...loadPlay(f, play), deliverable: "workflow" }, "A").filter((l) => l.text.startsWith("Audience map:") && !l.text.includes("Clay was read for it on"));
    expect(shown()).toEqual([
      { text: "Audience map: Opt-outs aren't settled: nobody has said yet which of the client's 1 saved audience and 8 fields say that somebody must not be contacted. Until then Greenware leaves out whoever is (nobody today) on the 2 that say so (gw client audience map acme)", tone: "warn" },
      { text: "Audience map: Who is already a customer isn't known: no saved audience, field or won deal says who is a customer: nobody is on the list where \"Active Customer\" is true (gw client audience map acme)", tone: "warn" },
    ] as never);
    accept(f); // a yes settles the list of who opted out, and can't settle who is a customer
    expect(shown()).toEqual([{ text: expect.stringContaining("Who is already a customer isn't known"), tone: "warn" }] as never);
    accept(f, { customers: "none: they launch in March" });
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
    const people = "Which people must never be contacted isn't known: this Clay plan has no Audiences, and no saved list or table column says it";
    expect(audienceMapWarnings(map(f))).toEqual(['Who is already a customer isn\'t known: the table "Accounts" and dnc may hold it, and only a person can say', people]);
    accept(f, { customers: "Accounts (t_accounts)" });
    expect(fact(f, "customers")).toMatchObject({ state: "confirmed", says: 'Customers: Greenware leaves out the 120 rows of the table "Accounts", by its column "Is Customer".' });
    expect(audienceMapWarnings(map(f))).toEqual([people]);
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
  expect(readEvents(f, ref).filter((e) => e.type === "note" && e.data.audienceMap).map((e) => e.data.audienceMap)[0]).toBe("1 thing to look at before this play reaches anybody: Gate A names it, and so does gw client audience map acme");
});

test("what isn't known ends in a command with the real ids to choose from, and a blank pasted back is refused", async () => {
  const w = messyWorkspace();
  w.audiences = [aud("key", "Key accounts", and(company("audf_region", "Equal", "EU"))), aud("left", "Asked to be left alone", and(person("email", "NotEmpty")), "people")];
  w.fields.people = [{ id: "email", name: "Email", dataType: "text" }];
  w.fields.companies = w.fields.companies!.filter((x) => x.id !== "audf_cust");
  w.fields.deals = [];
  const { f } = fresh(w);
  await audiencesPart.collect(f, loadClient(f, "acme"));
  accept(f);
  const screen = async () => {
    const out: string[] = [];
    const log = console.log;
    console.log = (s: string) => void out.push(s);
    try {
      await audienceMapCommand(f, "acme", { accept: false, refresh: false, details: false, json: false, set: [] }, () => {});
    } finally {
      console.log = log;
    }
    return out;
  };
  // Nothing looked like an opt-out list, so the yes didn't settle it and it comes first.
  expect((await screen()).at(-1)).toBe(`next: gw client audience map acme --accept --expect ${hash(f)} --set "never_contact=<your answer>"`);
  accept(f, { never_contact: "also Asked to be left alone (leaves out 40 of 40 people)" });
  const out = await screen();
  expect(out.join(" ")).toContain("Saved audiences to choose from: audseg_key (Key accounts)");
  expect(out.at(-1)).toBe(`next: gw client audience map acme --accept --expect ${hash(f)} --set "customers=<audience id>"`);
  accept(f, { customers: "audseg_key" });
  expect(map(f).choices).toBeUndefined();
  expect(() => parseCommand("client", ["audience", "map", "acme", "--accept", "--set", "never_contact=<your answer>"], () => new UsageError("no")).refuseBlanks()).toThrow("must be real text");
});

test("gw client audience map: short, the questions last while every list is named, and the plays that need planning again", async () => {
  const { f } = messy();
  const width = process.env.COLUMNS;
  process.env.COLUMNS = "80";
  const out: string[] = [];
  const log = console.log;
  console.log = (s: string) => void out.push(...String(s).split("\n"));
  const run = (a: Partial<Parameters<typeof audienceMapCommand>[2]>) => ((out.length = 0), audienceMapCommand(f, "acme", { accept: false, refresh: false, details: false, json: false, set: [], ...a }, (v) => out.push(JSON.stringify(v))));
  try {
    expect(await run({})).toBe(0);
    expect(out[0]).toBe("acme's audience map: 3 questions");
    expect(out.at(-1)).toBe(`next: gw client audience map acme --accept --expect ${hash(f)}`);
    expect(out.filter((l) => l.length > 80 && !l.includes("--expect"))).toEqual([]); // a wrapped command doesn't paste
    // The long lists of names come first, then what is settled, then every question, right above the command that answers them.
    const starts = out.filter((l) => /^[?!•✓] /.test(l));
    const names = starts.filter((l) => l.includes("not left out unless you say so"));
    const asks = starts.filter((l) => l.startsWith("? "));
    expect(names).toEqual(["• People, not left out unless you say so.", "• Companies, not left out unless you say so."]);
    expect(starts.slice(0, 2)).toEqual(names);
    expect(asks.map((l) => l.split(":")[0])).toEqual(["? Never contact", "? Customers", "? Recent wins"]);
    expect(starts.slice(-3)).toEqual(asks);
    // Each line is there once, whichever order it stands in, and the code is of all of them.
    for (const x of part.section(f, "acme")!.facts.filter((x) => !x.key.startsWith("example."))) {
      const said = x.says.split("\n")[0]!.slice(0, 40);
      expect([said, out.join(" ").replace(/\s+/g, " ").split(said).length - 1]).toEqual([said, 1]);
    }
    const text = out.join(" ").replace(/\s+/g, " ");
    expect(text).toContain("customers: everyone on any of these (recommended) · without All customers (lets 2 back in) · none of these");
    expect(out).toContain(`  gw client audience map acme --accept --expect ${hash(f)} --set "customers=without All customers"`);
    expect(text).toContain("Greenware would target Example 14, Example 15, Example 16. • Greenware would leave out Example 5 (already a customer), Example 11 (has an open deal)");
    // Ids, dates and what was compared are one flag away, with each company on its own line.
    expect(text).not.toMatch(/audseg_|counted \d{4}/);
    const short = out.length;
    await run({ details: true });
    const long = out.join(" ").replace(/\s+/g, " ");
    expect(long).toMatch(/customers: "Customers" \(audseg_cust\), 8 and "All customers" \(audseg_custwon\), 10, 2 only there; counted \d{4}/);
    expect(long).toContain("example.14: companies record 14");
    expect(long).toContain('"Do not contact" [audseg_dnc] (4 people, where "Do Not Contact" is true)');
    expect(out.length).toBeGreaterThan(short * 2);
    await run({ json: true });
    expect(JSON.parse(out[0]!)).toMatchObject({ client: "acme", id: "audiences", unread: [], setAside: { length: 6 } });

    setStandard(f, "acme", { key: "icp.company.default", rule: "Tier A companies" });
    const waiting = createPlay(f, "acme", "x", { id: "p-01" });
    const later = createPlay(f, "acme", "y", { id: "p-02" });
    for (const p of [waiting, later]) prepareStageContext(f, loadPlay(f, p));
    savePlay(f, { ...loadPlay(f, waiting), stage: "gate_a", deliverable: "workflow" });
    savePlay(f, { ...loadPlay(f, later), stage: "research", deliverable: "workflow" });
    expect(accept(f)).toEqual([]); // nothing it was planned under changed
    await run({ accept: true, expect: hash(f), set: ["example.14=leave out: they closed down"] });
    expect(out[0]).toBe("✓ Saved acme's audience map: all confirmed");
    const saved = out.join(" ").replace(/\s+/g, " ");
    expect(saved).toContain("Added to the golden records of icp.company.default");
    expect(saved).toContain("acme/p-01 waits at Gate A with a plan written under older standards, so it needs planning again: gw reject acme/p-01 --gate A --to plan --comment \"the client's standards changed\"");
    expect(accept(f)).toEqual(["acme/p-01"]); // the sheet gets them from the part itself
    for (const [args, why] of [[{ set: ["customers=yes"] }, "add --accept"], [{ accept: true, set: ["customers"] }, "must look like"], [{ expect: "0123456789ab" }, "add --accept"], [{ accept: true, set: ["expect=0123456789ab"] }, "a flag of its own"], [{ accept: true }, "say which map you read"], [{ accept: true, refresh: true }, "run it without --accept"]] as const) {
      expect(() => run(args as never)).toThrow(why);
    }
  } finally {
    console.log = log;
    if (width === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = width;
  }
});
