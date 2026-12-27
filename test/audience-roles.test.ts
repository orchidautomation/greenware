/** What a saved audience is for, read from its filter, and Research's choice against the map (ORCHID-746). */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeAudienceResolution, takeBackAudienceResolution, validateAudienceResolution } from "../src/core/audience-resolution.ts";
import { asideReason, covers, type FieldNames, moving, readFilter, undated } from "../src/core/audience-roles.ts";
import type { AudienceMap, WorkspaceAudience, WorkspaceFacts } from "../src/core/schemas.ts";
import { audienceResolutionInputs } from "../src/core/validate.ts";
import { and, company, deal, person } from "./fake-workspace.ts";
import { wsFacts } from "./helpers.ts";

const FIELDS: Record<string, string> = { audf_cust: "Active Customer", audf_life: "Lifecycle Stage", audf_tier: "ICP Tier", audf_dnc: "Do Not Contact", audf_last: "Last Contacted", audf_since: "Customer Since", audf_owner: "Customer Success Owner", audf_x: "Segment 7" };
const names: FieldNames = { name: (_e, id) => FIELDS[id] ?? null, concept: (_e, id) => (id === "audf_x" ? "customer" : null) };
const role = (filter: unknown, entity = "companies") => readFilter(filter, entity, names).role;
const recent = deal("close_date", "WithinLast", 45, "day");

describe("a filter says what an audience is for", () => {
  test("each role is read from its own conditions", () => {
    const read: Array<[unknown, string, string | null]> = [
      [and(company("audf_cust", "True")), "companies", "customers"],
      [and(company("audf_life", "Equal", "Customer")), "companies", "customers"],
      [and(company("audf_x", "True")), "companies", "customers"], // a person mapped this field
      [and(deal("is_won", "True")), "companies", "customers"],
      [and(deal("is_won", "True"), recent), "companies", "recent_wins"],
      [and(deal("stage", "Equal", "Closed Won"), recent), "companies", "recent_wins"],
      [and(deal("is_closed", "False")), "companies", "open_deals"],
      [and(deal("is_closed", "True"), deal("is_won", "False")), "companies", "lost_deals"],
      [and(company("audf_tier", "Equal", "A")), "companies", "fits_profile"],
      [and(person("audf_dnc", "True")), "people", "never_contact"],
      [and({ ...person("audf_last", "WithinLast", 30), timeUnit: "day" }), "people", "contacted_recently"],
      [and({ type: "ColOp", dataPath: ["activities", "7"], operator: "AnyItems", condition: and({ type: "BinOp", dataPath: ["activities", "activity_timestamp"], operator: "WithinLast", value: 30, timeUnit: "day" }) }), "people", "contacted_recently"],
    ];
    for (const [filter, entity, want] of read) expect([JSON.stringify(filter), role(filter, entity)]).toEqual([JSON.stringify(filter), want] as never);
  });

  test("the opposite, the former and the unrelated are no role", () => {
    for (const filter of [
      and(company("audf_cust", "False")),
      and(company("audf_life", "Equal", "Former customer")),
      and(company("audf_life", "Equal", "Prospect")),
      and(company("audf_life", "NotEqual", "Customer")),
      and(company("audf_since", "True")),
      and(company("audf_owner", "Equal", "Dana")),
      and(person("audf_dnc", "False")),
      and(deal("is_won", "True"), deal("is_closed", "False")), // no deal is both
      and(company("audf_cust", "True"), company("audf_tier", "Equal", "A")), // two things at once
      and(),
      { type: "GroupOp", combinationMode: "Or", items: [company("audf_cust", "True"), company("audf_region", "Equal", "EU")] },
    ]) expect([JSON.stringify(filter), role(filter)]).toEqual([JSON.stringify(filter), null] as never);
  });

  test("a yes/no field: its yes, or everybody else, whichever way it is asked, and never that a no is recorded", () => {
    const typed: FieldNames = { ...names, type: (_e, id) => (id === "audf_dnc" ? "boolean" : null) };
    const says = (operator: string, value?: unknown) => readFilter(and(person("audf_dnc", operator, value)), "people", typed);
    for (const [op, value] of [["True"], ["NotEmpty"], ["Equal", true]] as const) expect(says(op, value)).toMatchObject({ says: '"Do Not Contact" is true', role: "never_contact" });
    for (const [op, value] of [["False"], ["Empty"], ["NotEqual", true], ["Equal", false]] as const) expect(says(op, value)).toMatchObject({ says: '"Do Not Contact" is no, or not filled in', role: null });
  });

  test("a smaller cut keeps its role and names what else it asks", () => {
    expect(readFilter(and(company("audf_cust", "True"), company("country", "Equal", "Canada")), "companies", names)).toMatchObject({ role: "customers", extras: ['country is "Canada"'] });
  });
});

describe("what is set aside", () => {
  const aud = (name: string, filter: unknown = and(company("audf_cust", "True")), count = 40): WorkspaceAudience => ({ id: "audseg_a", name, description: null, filter, count });
  const aside = (a: WorkspaceAudience) => asideReason(a, "companies", names, 500)?.kind ?? null;

  test("tests, controls, drafts, single records and empty filters, each with its kind", () => {
    const rows: Array<[WorkspaceAudience, string | null]> = [
      [aud("Test customers"), "test"], [aud("[TEST] ICP"), "test"], [aud("ICP test 2"), "test"], [aud("zz tmp"), "test"],
      [aud("ICP - control"), "control"], [aud("Holdout group"), "control"], [aud("Customers (draft)"), "draft"], [aud("Customers copy"), "draft"],
      [aud("Closed-won last 45d", and()), "empty"], [aud("Customers", null), "unreadable"],
      [aud("Northwind", and(company("org_name", "Equal", "Northwind")), 1), "single"],
      [aud("Oddity", and(company("country", "Equal", "Malta")), 1), "single"],
      // The word is part of what the audience is, not a label on it.
      [aud("Test Equipment Manufacturers"), null], [aud("Controllers"), null], [aud("Old Dominion region"), null], [aud("Customers"), null],
    ];
    for (const [a, want] of rows) expect([a.name, aside(a)]).toEqual([a.name, want]);
  });
});

// Research against the map -------------------------------------------------------------------------------------------

const CUST = and(company("audf_cust", "True"));
const WINS = and(deal("is_won", "True"), recent);
const inventory = wsFacts({
  audiences: {
    companies: [
      { id: "audseg_cust", name: "Customers", description: null, filter: CUST, count: 40 },
      { id: "audseg_test", name: "TEST customers", description: null, filter: CUST, count: 40 },
      { id: "audseg_wins", name: "Fresh logos", description: null, filter: WINS, count: 12 },
    ],
  },
}) as WorkspaceFacts;
const entry = (key: string, id: string, filter: unknown) => ({ key, title: key, entityType: "companies" as const, state: "confirmed" as const, cut: { source: { kind: "audience" as const, id, name: id }, entityType: "companies" as const, filter, says: "x", count: 40, countedAt: null, why: "x" }, notes: [] });
const MAP: AudienceMap = {
  collectedAt: "2026-12-20T00:00:00.000Z",
  entries: [entry("audience.source.fresh-logos", "audseg_wins", WINS)],
  setAside: [{ id: "audseg_test", name: "TEST customers", entityType: "companies", count: 40, kind: "test", why: "its name marks it as a test", confirmed: true }],
  keep: [], examples: [], unread: [],
};

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A play folder after Research's agent wrote `source`, with the client's files as its snapshot. */
function research(source: Record<string, unknown>, map: AudienceMap | null = MAP, others: Record<string, unknown>[] = [], more: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gw-map-"));
  dirs.push(dir);
  const client = join(dir, ".greenware", "context", "client");
  mkdirSync(client, { recursive: true });
  writeFileSync(join(client, "workspace.json"), JSON.stringify(inventory));
  if (map) writeFileSync(join(client, "audience-map.json"), JSON.stringify(map));
  writeFileSync(join(dir, "research.md"), "# Research\n\n## Existing data\n\nWhat I found.\n");
  writeFileSync(join(dir, "audiences.json"), JSON.stringify({ roles: [{ role: "source", entityType: "companies", expected: 12, reason: "because", ...source }, ...others], ...more }));
  const inputs = audienceResolutionInputs(dir);
  return { dir, inputs, errors: completeAudienceResolution(...inputs), role: () => JSON.parse(readFileSync(join(dir, "audiences.json"), "utf8")).roles[0], md: () => readFileSync(join(dir, "research.md"), "utf8") };
}

describe("Research starts from the map", () => {
  test("a choice the map holds says which entry it came from, saved or built new", () => {
    for (const chosen of ["audseg_wins", "new"]) {
      const r = research({ target: WINS, chosen });
      expect([chosen, r.errors]).toEqual([chosen, []]);
      expect(r.role().mapEntry).toBe("audience.source.fresh-logos");
      expect(r.md()).toContain("- from the client's audience map: audience.source.fresh-logos");
      expect(validateAudienceResolution(...r.inputs)).toEqual([]);
    }
  });

  test("a repeat play that ignores the approved play's audience is refused until it says why", () => {
    const silent = research({ target: CUST, chosen: "audseg_cust" });
    expect(silent.errors).toEqual([expect.stringContaining("source chose none of the client's audience map entries for companies (audience-map.md: audience.source.fresh-logos): use the one that fits, or say in whyNotMap why none does")]);
    const said = research({ target: CUST, chosen: "audseg_cust", whyNotMap: "This play is about every customer, not new ones." });
    expect(said.errors).toEqual([]);
    expect(said.md()).toContain("- not from the client's audience map: This play is about every customer, not new ones.");
    expect(validateAudienceResolution(...said.inputs)).toEqual([]);
    // The engine's words are taken back before the agent runs again; its own stay.
    takeBackAudienceResolution(said.dir, inventory);
    expect(said.role()).toMatchObject({ whyNotMap: "This play is about every customer, not new ones." });
    expect(said.md()).not.toContain("audience map");
  });

  const LOST = and(deal("is_closed", "True"), deal("is_won", "False"));
  const FROM_LOST = { role: "source", entityType: "companies", expected: 12, reason: "because", target: LOST, chosen: "new" };
  const suppression = (over: Record<string, unknown> = {}) => ({ role: "suppression_customers", entityType: "companies", expected: 40, reason: "because", target: CUST, chosen: "audseg_cust", ...over });

  test("a confirmed exclusion needs a suppression role that holds everyone on it, or a reason", () => {
    const m = { ...MAP, entries: [entry("customers", "audseg_cust", CUST), entry("lost_deals", "audseg_none", LOST)] } as AudienceMap;
    const without = /audiences\.json doesn't leave out customers \(customers: 40 companies\).*add a suppression_customers role/;
    expect(research(FROM_LOST, m).errors).toEqual([expect.stringMatching(without)]);
    // Something else called a suppression, with a word for a reason, covers nobody.
    expect(research(FROM_LOST, m, [suppression({ target: WINS, chosen: "audseg_wins", whyNotMap: "n/a" })]).errors).toEqual([expect.stringMatching(without)]);
    const ok = research(FROM_LOST, m, [suppression()]);
    expect(ok.errors).toEqual([]);
    expect(validateAudienceResolution(...ok.inputs)).toEqual([]);
    // A file edited afterwards is held to it too.
    const file = join(ok.dir, "audiences.json");
    writeFileSync(file, JSON.stringify({ roles: JSON.parse(readFileSync(file, "utf8")).roles.slice(0, 1) }));
    expect(validateAudienceResolution(...ok.inputs)).toEqual([expect.stringMatching(without)]);
    // A gap is Gate A's to say; it can't be a suppression audience. A play that starts from customers says so: they may only be its seeds.
    const gap = { ...m, entries: [{ ...m.entries[0]!, state: "gap" as const, cut: null }, m.entries[1]!] };
    expect(research(FROM_LOST, gap as AudienceMap).errors).toEqual([]);
    expect(research({ target: CUST, chosen: "audseg_cust" }, m).errors).toEqual([expect.stringMatching(without)]);
    expect(research({ target: CUST, chosen: "audseg_cust" }, m, [], { leftIn: [{ entry: "customers", why: "This play is an upsell to customers." }] }).errors).toEqual([]);
  });

  test("the rule outlives a changed filter, and holds for lost deals before anybody confirmed who is a customer", () => {
    const changed = { ...entry("customers", "audseg_cust", CUST), flag: { kind: "new" as const, says: "its filter changed", at: "2026-12-21" } };
    const lost = { ...entry("lost_deals", "audseg_none", LOST), leaveOut: [{ entry: "customers", count: 8 }] };
    expect(research(FROM_LOST, { ...MAP, entries: [changed, lost] } as AudienceMap).errors).toEqual([expect.stringContaining("doesn't leave out customers")]);
    const proposed = { ...entry("customers", "audseg_cust", CUST), state: "proposed" as const };
    expect(research(FROM_LOST, { ...MAP, entries: [proposed, lost] } as AudienceMap).errors).toEqual([expect.stringContaining("doesn't leave out customers")]);
    // From anywhere else, what nobody confirmed is Gate A's to show.
    expect(research({ target: WINS, chosen: "audseg_wins" }, { ...MAP, entries: [proposed, ...MAP.entries] } as AudienceMap).errors).toEqual([]);
  });

  test("a reason why the play may reach them is kept in research.md and taken back before the agent runs again", () => {
    const m = { ...MAP, entries: [entry("customers", "audseg_cust", CUST), ...MAP.entries] } as AudienceMap;
    const why = "This play thanks new customers.";
    const r = research({ target: WINS, chosen: "audseg_wins" }, m, [], { leftIn: [{ entry: "customers", why }] });
    expect(r.errors).toEqual([]);
    expect(r.md()).toContain(`- not left out: customers: ${why}`);
    expect(validateAudienceResolution(...r.inputs)).toEqual([]);
    takeBackAudienceResolution(r.dir, inventory);
    expect(r.md()).not.toContain("not left out");
    expect(JSON.parse(readFileSync(join(r.dir, "audiences.json"), "utf8")).leftIn).toEqual([{ entry: "customers", why }]);
    expect(research({ target: WINS, chosen: "audseg_wins" }, m, [], { leftIn: [{ entry: "customers", why: "n/a" }] }).errors).toEqual([expect.stringContaining("doesn't leave out customers")]);
  });

  test("an audience set aside is never offered, and choosing it is refused with the reason", () => {
    const r = research({ target: CUST, chosen: "audseg_cust", whyNotMap: "every customer" });
    expect(r.role().candidates.map((c: { id: string | null }) => c.id)).toEqual(["audseg_cust", null]);
    expect(research({ target: CUST, chosen: "audseg_test", whyNotMap: "x" }).errors.join()).toContain('audseg_test ("TEST customers") is set aside in the client\'s audience map: its name marks it as a test');
  });

  test("set aside is about sources: a control group can be left out, an empty filter can't be anything", () => {
    const aside = (kind: "control" | "empty") => ({ ...MAP, setAside: [{ ...MAP.setAside[0]!, kind, why: "x" }] });
    const out = suppression({ role: "suppression", chosen: "audseg_test" });
    expect(research({ target: WINS, chosen: "audseg_wins" }, aside("control"), [out]).errors).toEqual([]);
    expect(research({ target: WINS, chosen: "audseg_wins" }, aside("empty"), [out]).errors.join()).toContain("suppression candidate audseg_test (\"TEST customers\") is set aside");
  });

  test("a claim about the map the choice doesn't bear out is refused", () => {
    const r = research({ target: WINS, chosen: "audseg_wins" });
    const file = JSON.parse(readFileSync(join(r.dir, "audiences.json"), "utf8"));
    file.roles[0].mapEntry = "customers";
    writeFileSync(join(r.dir, "audiences.json"), JSON.stringify(file));
    expect(validateAudienceResolution(...r.inputs).join()).toContain("says its choice came from the audience map's customers, but it is the map's audience.source.fresh-logos");
  });

  test("an entry that changed or isn't known can't be relied on, so nothing is owed to it", () => {
    const flagged = { ...MAP, entries: [{ ...MAP.entries[0]!, flag: { kind: "filter" as const, says: "its filter changed", at: "2026-12-21" } }] };
    expect(research({ target: CUST, chosen: "audseg_cust" }, flagged).errors).toEqual([]);
    expect(research({ target: WINS, chosen: "audseg_wins" }, flagged).role().mapEntry).toBeUndefined();
  });

  test("a play already in flight, whose client has no map, is judged as before", () => {
    const r = research({ target: CUST, chosen: "audseg_test" }, null);
    expect(r.errors).toEqual([]);
    expect(Object.keys(r.role())).not.toContain("mapEntry");
    expect(validateAudienceResolution(...r.inputs)).toEqual([]);
  });
});

test("a list under an operator that Clay's help gives one value is never said to hold or leave out anybody", () => {
  const email = (operator: string, value: unknown) => and(person("email", operator, value));
  const names: FieldNames = { name: (_, id) => id, concept: () => null } as FieldNames;
  for (const operator of ["Equal", "NotEqual", "NotContain"]) {
    const { says } = readFilter(email(operator, ["a@x.example", "b@x.example"]), "people", names);
    expect(says).toBe(`"email" is compared (${operator}) with a list, "a@x.example", "b@x.example", which Clay's help describes only for ContainAny`);
  }
  expect(readFilter(email("ContainAny", ["a", "b"]), "people", names).says).toBe('"email" contains any of "a", "b"');
  // A plan with one doesn't leave out who the map says, even with one value in the list.
  const both = { type: "GroupOp", combinationMode: "Or", items: [email("Equal", "a"), email("Equal", "b")] };
  expect(covers([email("ContainAny", ["a", "b"])], both)).toBe(true);
  expect(covers([email("NotEqual", "c")], both)).toBe(true);
  for (const wide of [email("Equal", ["a", "b"]), email("NotEqual", ["c"]), email("NotEqual", ["c", "d"])]) expect(covers([wide], both)).toBe(false);
  expect(covers([email("NotEmpty", undefined)], email("Equal", ["a"]))).toBe(false);
});

test("a list over a window is asked without its date and for whoever has one, and says so where a date can't be taken out", () => {
  const p = (id: string, operator: string, value?: unknown) => ({ type: "BinOp", key: id, dataPath: ["contact_entity_field_values", "field", id], operator, ...(value === undefined ? {} : { value }) });
  const lately = { ...p("last", "WithinLast", 365), timeUnit: "day" };
  const some = p("last", "NotEmpty");
  const group = (combinationMode: string, ...items: unknown[]) => ({ type: "GroupOp", combinationMode, items });
  const code = p("stage", "Equal", "Code 9");
  expect(undated(group("And", code, lately))).toEqual({ without: group("And", code), dated: group("And", code, some) });
  // A date that is all there is has nothing to be left without, alone or as one of several ways in.
  expect(undated(group("And", lately))).toEqual({ without: group("And", some), dated: group("And", some) });
  expect(undated(group("Or", code, group("And", lately)))).toEqual({ without: group("Or", code, group("And", some)), dated: group("Or", code, group("And", some)) });
  const activity = { type: "BinOp", dataPath: ["activities"], operator: "AnyItem", condition: group("And", { type: "BinOp", dataPath: ["activity_timestamp"], operator: "WithinLast", value: 30, timeUnit: "day" }) };
  expect([moving(activity), undated(group("And", code, activity))]).toEqual([true, null]);
  expect(["WithinLast", "NotWithinLast", "WithinNext", "NotWithinNext", "After", "NotEmpty"].map((x) => moving(group("And", p("last", x))))).toEqual([true, true, true, true, false, false]);
});
