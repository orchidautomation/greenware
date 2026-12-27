/** Who is a customer when Clay only hints at it, and what a yes and a plan are held to (ORCHID-746). Opting out is in audience-opt-outs.test.ts. */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audienceMapCommand } from "../src/cli/audience-map.ts";
import { type Applied, debtError, isReason, owedExclusions } from "../src/core/audience-exclusions.ts";
import { audienceMapMarkdown, audienceMapPart, audienceMapWarnings, audiencesPart, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import { MADE_FROM } from "../src/core/client-facts.ts";
import { type Factory, loadClient } from "../src/core/factory.ts";
import { planApplies } from "../src/core/validate.ts";
import type { AudienceMap, Prereqs } from "../src/core/schemas.ts";
import { and, aud, company, deal, fakeWorkspace, type FakeWorkspace, messyWorkspace } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);

const undo: Array<() => void> = [];
const before = process.env.GW_CLAY_BIN;
afterEach(() => {
  if (before === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = before;
  for (const u of undo.splice(0)) u();
});

type Field = [id: string, name: string, dataType: string, value: (id: number) => unknown];
/** 40 people with only these audiences and fields, beside a client whose customers are plain. */
function people(audiences: FakeWorkspace["audiences"], fields: Field[]): FakeWorkspace {
  const w = messyWorkspace({ audiences: [aud("cust", "Customers", and(company("audf_cust", "True"))), ...audiences] });
  w.fields.people = [{ id: "email", name: "Email", dataType: "text" }, ...fields.map(([id, name, dataType]) => ({ id, name, dataType }))];
  for (const r of w.records.people) r.fields = { full_name: r.fields.full_name, email: r.fields.email, ...Object.fromEntries(fields.map(([id, , , value]) => [id, value(r.id)])) };
  return w;
}
/** 30 companies with these fields instead of "Active Customer", and no saved audience. */
function companies(fields: Field[], keepDeals = true): FakeWorkspace {
  const w = messyWorkspace({ audiences: [] });
  w.fields.companies = [{ id: "org_name", name: "Company Name", dataType: "text" }, ...fields.map(([id, name, dataType]) => ({ id, name, dataType }))];
  for (const r of w.records.companies) r.fields = { org_name: r.fields.org_name, ...Object.fromEntries(fields.map(([id, , , value]) => [id, value(r.id)])) };
  if (!keepDeals) w.fields.deals = [];
  return w;
}
async function read(w: FakeWorkspace, part = audiencesPart) {
  const { f, cleanup } = tempFactory();
  undo.push(cleanup);
  f.config.clay = "live";
  const clay = fakeWorkspace(f.root, w);
  process.env.GW_CLAY_BIN = clay.bin;
  await part.collect(f, loadClient(f, "acme"));
  return { f, clay };
}
const map = (f: Factory) => loadAudienceMap(f, "acme")!;
const entry = (f: Factory, key: string) => map(f).entries.find((e) => e.key === key)!;
const fact = (f: Factory, key: string) => audiencesPart.section(f, "acme")!.facts.find((x) => x.key === key)!;
const hash = (f: Factory) => audiencesPart.section(f, "acme")!.hash;
const accept = (f: Factory, said: Record<string, string> = {}) => audiencesPart.accept(f, "acme", { expect: hash(f), ...said }, "dana");
const again = (f: Factory) => recheckAudienceMap(f, "acme", {});
function refused(f: Factory, said: Record<string, string> = {}): string {
  try {
    accept(f, said);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("it was saved");
}
async function screen(f: Factory, details = false): Promise<string> {
  const out: string[] = [];
  const log = console.log;
  console.log = (s: string) => void out.push(s);
  try {
    await audienceMapCommand(f, "acme", { accept: false, refresh: false, details, json: false, set: [] }, () => {});
  } finally {
    console.log = log;
  }
  return out.join("\n");
}

describe("who is a customer now", () => {
  test("a lifecycle stage and a client field nobody mapped say it, beside won deals", async () => {
    const { f } = await read(companies([["audf_life", "Lifecycle Stage", "text", (id) => (id > 17 ? "Customer" : "Lead")], ["audf_client", "Is Client", "boolean", (id) => id > 17], ["audf_partner", "Partner", "boolean", (id) => id === 12]]));
    // 13 by the fields, 10 others who won a deal.
    expect(entry(f, "customers").cut!.count).toBe(23);
    const says = `${fact(f, "customers").says} ${fact(f, "customers").ask?.question}`;
    expect(says).toContain('"Lifecycle Stage" is "Customer" (13)');
    expect(says).toContain('"Is Client" is true (13), because only its name suggests it');
    expect(says).toContain('the field "Partner" (yes for 1)');
    expect(says).not.toContain("says who is one now");
  });

  test("a field a person was shown with the map isn't named again at Gate A; a new one is", async () => {
    // Nobody knows who the customers are, and that alone stays a line.
    const { f, clay } = await read(companies([["audf_partner", "Partner", "boolean", (id) => id === 12]], false));
    const told = () => audienceMapWarnings(map(f)).filter((x) => x.includes("can't tell"));
    expect(told()).toEqual([expect.stringContaining('the field "Partner" (yes for 1)')]);
    accept(f);
    await again(f);
    expect(told()).toEqual([]);
    clay.edit((w) => { w.fields.companies!.push({ id: "audf_bought", name: "Bought before", dataType: "boolean" }); });
    await again(f);
    expect(told()).toEqual([expect.stringMatching(/the field "Bought before" \(yes for 0\)\.$/)]);
    expect(told()[0]).not.toContain("Partner");
  });

  test("a stage in words gw doesn't know is named, and the question doesn't claim there is no field", async () => {
    const { f } = await read(companies([["audf_status", "Account Status", "text", (id) => (id < 5 ? "Gold" : null)]]));
    expect(fact(f, "customers").says).toContain('the field "Account Status" (filled in for 4, with values like "Gold")');
    expect(fact(f, "customers").ask!.question).toBe("Is everyone who ever bought still a customer? Greenware found no field it can read that says who is one now.");
  });

  test("a company isn't said to be on no list while nobody knows who the customers are", async () => {
    const w = companies([["audf_tier", "ICP Tier", "text", (id) => (id < 9 ? "A" : "C")]], false);
    const part = audienceMapPart({ profile: () => ({ entityType: "companies", filter: and(company("audf_tier", "Equal", "A")), says: "tier A", confirmed: true }) });
    const { f } = await read(w, part);
    expect(entry(f, "customers").state).toBe("gap");
    const shown = await screen(f, true);
    expect(shown.replace(/\s+/g, " ")).toContain("Greenware would target Example 1: it fits the profile; whether it is a customer isn't known.");
    expect(shown).not.toContain("nothing leaves it out");
  });
});

describe("a yes, and what happens after it", () => {
  test("a filter that holds nobody today can be confirmed, by the very command that is printed", async () => {
    const w = people([], [["audf_dnc", "Do Not Contact", "boolean", (id) => id < 3]]);
    for (const r of w.records.companies) r.deals = r.deals?.map((d) => ({ ...d, is_closed: true }));
    const { f, clay } = await read(w);
    expect(entry(f, "open_deals")).toMatchObject({ state: "proposed", cut: { count: 0 } });
    accept(f);
    expect(entry(f, "open_deals")).toMatchObject({ state: "confirmed", by: "dana" });
    accept(f, { open_deals: "yes" });
    clay.edit((x) => { x.records.companies[20]!.deals = [{ is_closed: false, is_won: false }]; });
    await again(f);
    expect(entry(f, "open_deals")).toMatchObject({ state: "confirmed", cut: { count: 1 } });
  });

  test("a list of customers let back in is asked about again once it would let in more than was said", async () => {
    const w = people([], [["audf_dnc", "Do Not Contact", "boolean", (id) => id < 3]]);
    w.audiences.push(aud("won", "All customers", and(deal("is_won", "True"))));
    const { f, clay } = await read(w);
    accept(f, { customers: "without All customers" });
    expect(fact(f, "customers").says).toContain('Not left out, because a person said so: "All customers" (audseg_won) (2).');
    // Another win by a company that is left out anyway lets nobody else in.
    clay.edit((x) => { x.records.companies[1]!.deals!.push({ is_closed: true, is_won: true }); });
    await again(f);
    expect(entry(f, "customers").flag).toBeUndefined();
    clay.edit((x) => { for (const r of x.records.companies) if (r.id > 20) r.deals = [{ is_closed: true, is_won: true }]; });
    for (let check = 0; check < 2; check++) {
      await again(f);
      expect(entry(f, "customers")).toMatchObject({ cut: { count: 20 }, flag: { kind: "new" } });
      expect(fact(f, "customers").ask!.options).toEqual(["everyone on any of these", "without All customers (lets 12 back in)"]);
    }
    expect(fact(f, "customers").says).toContain("it was 2 when a person let these back in, and is 12 now");
  });

  test("a name that can't be typed back is given as its id", async () => {
    const w = people([], []);
    w.audiences.push(aud("won", "Bought; once", and(deal("is_won", "True"))));
    const two = await read(w);
    const option = fact(two.f, "customers").ask!.options.find((o) => o.startsWith("without"))!;
    expect(option).toBe("without audseg_won (lets 2 back in)");
    accept(two.f, { customers: option });
    expect(entry(two.f, "customers").cut!.count).toBe(8);
    // A field's own words can hold one too, and have no id to fall back on.
    const odd = people([], []);
    odd.fields.deals![0]!.name = "Is Won; ever";
    const three = await read(odd);
    const coded = fact(three.f, "customers").ask!.options.find((o) => o.startsWith("without"))!;
    expect(coded).toMatch(/^without list-[0-9a-f]{8} \(lets 2 back in\)$/);
    accept(three.f, { customers: coded });
    expect(entry(three.f, "customers").cut!.count).toBe(8);
  });
});

describe("a yes counts only for what was shown", () => {
  const start = () => read(people([], [["audf_dnc", "Do Not Contact", "boolean", (id) => id <= 4]]));

  test("an opt-out field somebody added between the reading and the yes", async () => {
    const { f, clay } = await start();
    clay.edit((w) => {
      w.fields.people!.push({ id: "audf_gdpr", name: "GDPR Opt Out", dataType: "boolean" });
      for (const r of w.records.people) r.fields.audf_gdpr = r.id === 40;
    });
    expect(refused(f)).toMatch(/^Not saved: [\s\S]*Now: Never contact: .*"GDPR Opt Out" \(yes for 1 person\)/);
    expect(entry(f, "never_contact")).toMatchObject({ state: "proposed", cut: { count: 5 } });
  });

  test("as many people, but other ones", async () => {
    const { f, clay } = await start();
    clay.edit((w) => { for (const r of w.records.people) r.fields.audf_dnc = r.id > 36; });
    expect(refused(f)).toContain("It reads the same, but the saved audience or filter behind it isn't the one you read, or other records are on it.");
    expect(entry(f, "never_contact").state).toBe("proposed");
    accept(f);
  });

  test("what a page showed is what is saved, never a map that took its place since", async () => {
    const { f, clay } = await start();
    const page = audiencesPart.section(f, "acme")!;
    expect(page[MADE_FROM]).toEqual(map(f));
    clay.edit((w) => { w.records.people[20]!.fields.audf_dnc = true; });
    await audiencesPart.collect(f, loadClient(f, "acme"));
    const was = readFileSync(join(f.root, "clients/acme/audience-map.json"), "utf8");
    // The page hands back the section it showed, and even with today's code it is the map behind that page that counts.
    for (const said of [{ expect: page.hash }, {}, { expect: hash(f) }] as Record<string, string>[]) expect(() => audiencesPart.accept(f, "acme", said, "dana", page)).toThrow("isn't the one you read");
    expect(readFileSync(join(f.root, "clients/acme/audience-map.json"), "utf8")).toBe(was);
    const now = audiencesPart.section(f, "acme")!;
    audiencesPart.accept(f, "acme", {}, "dana", now);
    expect(entry(f, "never_contact")).toMatchObject({ state: "confirmed", cut: { filter: (now[MADE_FROM] as AudienceMap).entries.find((e) => e.key === "never_contact")!.cut!.filter, count: 5 } });
  });

  test("each line carries a code for the filter and the records its words leave out", async () => {
    const { f, clay } = await start();
    const was = fact(f, "never_contact");
    clay.edit((w) => { for (const r of w.records.people) r.fields.audf_dnc = r.id > 36; });
    await audiencesPart.collect(f, loadClient(f, "acme"));
    expect(fact(f, "never_contact").says).toBe(was.says);
    expect(fact(f, "never_contact").words).not.toBe(was.words);
  });
});

describe("what a plan and a person are held to", () => {
  const CUST = and(company("audf_cust", "True"));
  const cut = { source: { kind: "filter" as const }, entityType: "companies" as const, filter: CUST, says: "x", count: 40, countedAt: null, why: "x" };
  const MAP: AudienceMap = { collectedAt: "2026-12-20T00:00:00.000Z", entries: [{ key: "customers", title: "Customers", entityType: "companies", state: "confirmed", by: "dana", cut, parts: [{ cut, alone: 40 }], notes: [] }], setAside: [], keep: [], examples: [], unread: [] };

  test("an audience that is only in prereqs.json leaves nobody out: plan.md has to use it", () => {
    const { f, cleanup } = tempFactory();
    undo.push(cleanup);
    const prereqs = { audiences: [{ name: "[GREENWARE] p: customers", role: "suppression", entityType: "companies", filter: CUST }] } as unknown as Prereqs;
    const plan = (row: string) => writeFileSync(join(f.root, "plan.md"), `# Plan\n\n## Audiences\n\n| Role | Audience | Key | Origin | Expected count | Justification |\n|---|---|---|---|---|---|\n${row}`);
    plan("");
    expect(owedExclusions(MAP, planApplies(f.root, null, prereqs)).map((d) => d.entry.key)).toEqual(["customers"]);
    plan("| suppression | [GREENWARE] p: customers | audience.suppression.customers | new | 40 | no candidate fits: none |\n");
    expect(owedExclusions(MAP, planApplies(f.root, null, prereqs))).toEqual([]);
  });

  test("Research is told the new role needs a reason, and saying again that they may be reached is none", () => {
    const applied: Applied = { filters: [], lists: [], leftIn: [{ entry: "customers", why: "We may reach them" }] };
    const [debt] = owedExclusions(MAP, applied);
    expect(debtError(debt!, "research")).toContain("add a suppression_customers role (companies) with its expected count and a one-sentence reason, whose target is");
    for (const why of ["We may reach them", "This play may contact these people", "It is fine to email customers"]) expect([why, isReason(why)]).toEqual([why, false]);
    for (const why of ["This play is an upsell to customers.", "It only writes a score back to Clay.", "They asked for a renewal reminder."]) expect([why, isReason(why)]).toEqual([why, true]);
  });

  test("names of companies, people and fields stand in quotes in the file every stage reads", async () => {
    const w = people([], [["audf_dnc", "Do Not Contact", "boolean", (id) => id < 3]]);
    w.records.people[8]!.fields.email = "p1@example.com";
    const { f } = await read(w, audienceMapPart({ profile: () => ({ entityType: "companies", filter: and(company("audf_tier", "Equal", "A")), says: "tier A", confirmed: true }) }));
    const md = audienceMapMarkdown(map(f));
    for (const name of ["Example 14", "Person 9", "Do Not Contact", "Is Won"]) {
      expect(md).toContain(`"${name}"`);
      expect(md.replaceAll(`"${name}"`, "")).not.toMatch(new RegExp(`${name}(?!\\d)`));
    }
  });
});
