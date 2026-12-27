/** Words only suggest who opted out: a person sees everything that could say it once, and hears of what is new (ORCHID-746). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { owedExclusions } from "../src/core/audience-exclusions.ts";
import { audienceMapWarnings, audiencesPart, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import type { FieldNames } from "../src/core/audience-roles.ts";
import { type Factory, FactoryError, loadClient } from "../src/core/factory.ts";
import { saysOptOut } from "../src/core/opt-out-words.ts";
import { audienceItem, fieldItem, optOutEntries, optOutLines, optOutWarnings, settleOptOuts, standing } from "../src/core/audience-opt-outs.ts";
import type { OptOutItem, OptOuts, OptOutValue } from "../src/core/schemas.ts";
import { and, aud, company, fakeWorkspace, type FakeWorkspace, messyWorkspace, person } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);

const undo: Array<() => void> = [];
const env = { bin: process.env.GW_CLAY_BIN, world: process.env.GW_TWIN_WORKSPACE };
afterEach(() => {
  for (const [k, v] of [["GW_CLAY_BIN", env.bin], ["GW_TWIN_WORKSPACE", env.world]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  for (const u of undo.splice(0)) u();
});

test("names that say it are suggested, in any spelling; the rest are only not suggested", () => {
  for (const name of ["Email opt-outs", "Optout list", "Unsubscribes", "Don't contact", "Don’t contact", "Nicht kontaktieren", "Dо nоt соntасt", "DNCs", "DNC2024", "DNCList", "D.N.C.", "ＤＮＣ", "Unsubs", "Suppressions", "Blocklists", "Never email", "Do not mail", "Désinscrits", "Ne pas contacter", "No contactar", "hs_email_optout", "Legal: do not contact"]) expect([name, saysOptOut(name)]).toEqual([name, "yes"]);
  for (const name of ["Do not cont…", "Blocked contacts", "No contact", "Exclude - Unsubscribed", "Removed or unsubscribed", "Excluded: DNC", "Exclusions", "Never contacted", "Never emailed"]) expect([name, saysOptOut(name)]).toEqual([name, "likely"]);
  for (const name of ["VPs of Sales", "Customers - DO NOT USE", "Optical outfitters", "Don Taylor accounts", "No contact in 90 days", "No email", "Blockchain", "配信停止"]) expect([name, saysOptOut(name)]).toEqual([name, null]);
});

// The rules, on a client written here ---------------------------------------------------------------------------------

const NAMES: Record<string, string> = { dnc: "Do Not Contact", lead: "Lead Status", src: "Source", vip: "Speaker", flag: "Flag" };
const names: FieldNames = { name: (_, id) => NAMES[id] ?? null, concept: () => null };
const list = (id: string, name: string, filter: unknown, count: number | null = 10, entity: "people" | "companies" = "people"): OptOutItem => audienceItem({ id, name, filter, count, description: null } as never, entity, names);
const field = (id: string, dataType: string, held: Record<string, number> | number, name = NAMES[id]!): OptOutItem => {
  const values: OptOutValue[] = typeof held === "number" ? (held ? [{ value: true, count: held }] : []) : Object.entries(held).map(([value, count]) => ({ value, count }));
  return fieldItem({ id, name, dataType }, "people", { values, count: values.reduce((k, v) => k + v.count, 0) }, false);
};
const src = (value: string) => and(person("src", "Equal", value));
const of = (...items: OptOutItem[]): OptOuts => ({ items, passed: [] });
const bad = (why: string) => new FactoryError(why);
const settle = (o: OptOuts, answer?: string): OptOuts => settleOptOuts(o, answer, () => null, bad, "dana", "2026-12-20T10:00:00.000Z", undefined)!;
/** The same list on another day, against the answer it had. */
const later = (o: OptOuts, ...items: OptOutItem[]): OptOuts => ({ ...of(...items), settled: o.settled });
const reader = { count: () => 7, like: () => [] };
const entries = (o: OptOuts) => optOutEntries(o, reader, names, () => []);
const gate = (o: OptOuts) => optOutWarnings(o, entries(o)).join("\n");
const page = (o: OptOuts) => optOutLines(o, entries(o), "").map((x) => x.says);
const out = (o: OptOuts) => standing(o).outs.map((x) => [x.item.id.replace(/^was-.*/, "was"), ...(x.fresh ? ["until answered"] : [])].join(" "));
const conditions = (o: OptOuts, id: string) => ((standing(o).outs.find((x) => x.item.id === id)!.filter as { items: Array<{ operator: string; value?: unknown }> }).items ?? []).map((x) => [x.operator, x.value].filter((v) => v !== undefined));

describe("what a person is shown", () => {
  const PEOPLE = () => of(
    list("a1", "Nurture 7", src("a")), list("a2", "Unsubscribed", src("b")), list("a3", "Never contacted", src("c")), list("a4", "配信停止", src("d")),
    list("a5", "Fine to mail", and(person("dnc", "False"))), list("a6", "Unread", null), list("a7", "Everyone", and()), list("a8", "Do not contact (everyone)", and()),
    list("a9", "Legal", and(person("lead", "Equal", "Do Not Contact"))), list("c1", "Partners", and(company("org", "Equal", "x")), 3, "companies"),
    field("lead", "text", { New: 400, Open: 31, "Do Not Contact": 12 }), field("vip", "boolean", 0), field("src", "text", { a: 1, b: 2 }), field("dnc", "text", { Yes: 4, No: 30, "No, do not call": 2 }),
  );

  test("every list and field is there once, whatever its name: suggested, to check, or named on one line", () => {
    const [first, check, rest, ...more] = page(PEOPLE());
    expect(more).toEqual([]);
    expect(first).toBe('Never contact: until you answer, Greenware leaves out the 7 people on any of these. By name: "Unsubscribed" (10 people, where "Source" is "b"); the field "Do Not Contact" (left out: "Yes" (4) and "No, do not call" (2); fine: "No" (30)).');
    expect(check).toBe('Looks like it, please check (left out until you answer): "Never contacted" (10 people, where "Source" is "c"); "Do not contact (everyone)" (10 people, can\'t be left out: its filter is empty, so it holds every record); "Legal" (10 people, where "Lead Status" is "Do Not Contact"); the field "Lead Status" (left out: "Do Not Contact" (12); fine: "New" (400) and "Open" (31)).');
    // One that says "Do Not Contact is false", one in words gw doesn't know, one it couldn't read and a company list are named too.
    expect(rest).toBe('Not left out unless you say so: people audiences: "Nurture 7", "配信停止", "Fine to mail", "Unread" (couldn\'t be read), "Everyone"; people fields: "Speaker", "Source"; company audiences: "Partners".');
    for (const i of PEOPLE().items) expect([i.name, page(PEOPLE()).join("\n").split(`"${i.name}" `).length + page(PEOPLE()).join("\n").split(`"${i.name}"`).length > 2]).toEqual([i.name, true]);
  });

  test("what a filter asks and what a field holds suggest it as well as a name does", () => {
    NAMES.why = "Do Not Contact Reason";
    const audiences: Array<[string, unknown, string]> = [["Legal", and(person("why", "Equal", "Legal request")), "out"], ["Mailable", and(person("dnc", "False")), "rest"], ["Do not contact", and(person("dnc", "False")), "check"], ["Mailable", and(person("dnc", "Equal", "No")), "rest"], ["No email", and(person("mail", "Empty")), "rest"], ["Hot", and(person("lead", "NotEqual", "Do Not Contact")), "rest"]];
    for (const [name, filter, guess] of audiences) expect([name, list("x", name, filter).guess]).toEqual([name, guess]);
    const fields: Array<[string, string, Record<string, number>, string, OptOutItem["fine"]]> = [
      ["hs_email_optout", "text", { true: 11, false: 29 }, "out", ["false"]], ["Unsubscribe Status", "text", { Global: 7, Subscribed: 1 }, "out", undefined], ["Contact status", "text", { Granted: 2, "No, do not call": 1 }, "check", ["Granted"]],
      ["Unsubscribe link", "text", { "https://example.com": 9 }, "rest", ["https://example.com"]], ["Blocked", "select", {}, "check", undefined],
    ];
    for (const [name, type, held, guess, fine] of fields) expect(field("x", type, held, name)).toMatchObject({ name, guess, ...(fine ? { fine } : {}) });
    // Whatever a person mapped to it is one.
    expect(fieldItem({ id: "x", name: "Ruhezeit", dataType: "boolean" }, "people", { count: 1 }, true).guess).toBe("out");
  });

  test("what is preselected is left out before any answer, and what isn't on the list is counted", () => {
    expect(out(PEOPLE())).toEqual(["a2", "a3", "a9", "lead", "dnc"]);
    // A person sees "No" as fine; nothing longer than a plain no is even suggested.
    expect(conditions(PEOPLE(), "dnc")).toEqual([["NotEmpty"], ["NotEqual", "No"]]);
    expect(conditions(PEOPLE(), "lead")).toEqual([["NotEmpty"], ["NotEqual", "New"], ["NotEqual", "Open"]]);
    const some = { ...of(field("vip", "boolean", 2)), passed: [{ id: "x", entityType: "people" as const, name: "Bio", why: "many" as const }, { id: "y", entityType: "people" as const, name: "Birthday", why: "date" as const }] };
    expect(page(some).join(" ")).toContain("Not on this list: 1 field with more than 25 different values and 1 date or number field.");
    // It never says that nothing says it.
    expect(page(some)[0]).toBe('Never contact: not settled, and nobody is left out. Nothing below looks like it to Greenware, which goes by names and values alone: say "also <name>" for each one that means it. Not left out unless you say so: people fields: "Speaker". Not on this list: 1 field with more than 25 different values and 1 date or number field.');
  });

  test("until somebody answers, the gate of a play says that opt-outs aren't settled", () => {
    expect(gate(PEOPLE())).toBe("Opt-outs aren't settled: nobody has said yet which of the client's 10 saved audiences and 4 fields say that somebody must not be contacted. Until then Greenware leaves out the 7 people on the 5 that look like it");
    expect(gate(of(field("vip", "boolean", 2)))).toEndWith("Nobody is left out for it");
  });
});

describe("one answer settles the whole list", () => {
  const base = () => of(list("n7", "Nurture 7", src("a")), list("un", "Unsubscribed", src("b")), field("lead", "text", { New: 400, Open: 31, "Do Not Contact": 12 }), field("vip", "boolean", 3), field("src", "text", { "a, b": 1, b: 2 }));

  test("a yes keeps each one exactly: its id, name, filter and values, and which values are fine", () => {
    const o = settle(base());
    expect(o.settled).toMatchObject({ by: "dana", items: [{ id: "n7", name: "Nurture 7", filter: src("a"), out: false }, { id: "un", filter: src("b"), out: true }, { id: "lead", out: true, fine: ["New", "Open"], values: [{ value: "New" }, { value: "Open" }, { value: "Do Not Contact" }] }, { id: "vip", out: false }, { id: "src", out: false }] });
    expect(gate(o)).toBe("");
    expect(page(o)[1]).toBe("3 other lists, settled by dana on 2026-12-20.");
    expect(entries(o).map((e) => [e.key, e.state, e.none])).toEqual([["never_contact", "confirmed", undefined], ["never_contact_companies", "confirmed", "nothing on the list says it of a company"]]);
  });

  test("an answer names lists, fields and the values that are fine", () => {
    expect(out(settle(base(), "without Unsubscribed; also Speaker"))).toEqual(["lead", "vip"]);
    expect(out(settle(base(), "only Nurture 7"))).toEqual(["n7"]);
    // In a field a person chose every value counts, but the ones they mark.
    expect(conditions(settle(base(), "also Source"), "src")).toEqual([["NotEmpty"]]);
    expect(conditions(settle(base(), 'also Source except "a, b"'), "src")).toEqual([["NotEmpty"], ["NotEqual", "a, b"]]);
    expect(conditions(settle(base(), "also Lead Status when Open"), "lead")).toEqual([["NotEmpty"], ["NotEqual", "New"], ["NotEqual", "Do Not Contact"]]);
    expect(conditions(settle(base(), "also Speaker except yes"), "vip")).toEqual([["False"]]);
    expect(standing(settle(of(field("dnc", "number", {}), { ...field("dnc", "number", {}, "Opt outs"), id: "n", values: [{ value: 0, count: 3 }, { value: 2, count: 1 }] }), "only n except 0")).outs[0]!.filter).toMatchObject({ combinationMode: "Or", items: [{ operator: "LessThan", value: 0 }, { operator: "GreaterThan", value: 0 }] });
    // What a person refused though it looks like one stays named.
    expect(page(settle(base(), "without Unsubscribed"))[1]).toBe('4 other lists, settled by dana on 2026-12-20, among them "Unsubscribed" (10 people), which a person said isn\'t one.');
    const none = settle(base(), "none: nobody was ever emailed");
    expect([out(none), gate(none)]).toEqual([[], ""]);
  });

  test("what isn't a clear answer is refused", () => {
    for (const [said, why] of [
      ["none", '"none" needs its reason'], ["none of these", "isn't an answer here"], ["Unsubscribed", "isn't an answer here"], ["also Nobody", "isn't one of the saved audiences and fields here"],
      ["without Speaker", "isn't left out as it is"], ["without Unsubscribed; without Lead Status", "that leaves nobody out"], ["also unsubscribed", "isn't exactly a name here"],
      ["also Source except c", 'has no value "c"; it has "b" (2) and "a, b" (1)'], ["also Nurture 7 except b", "is a saved audience, so it has no values"], ['also Source except b, "a, b"', "marks every value"],
    ] as const) expect(() => settle(base(), said)).toThrow(why);
    expect(() => settle(of(list("e", "Everyone", and())), "also Everyone")).toThrow("can't be left out: its filter is empty");
    // Nothing looks like one, so a bare yes to the page says nothing about it.
    const quiet = of(field("vip", "boolean", 2));
    expect(settleOptOuts(quiet, undefined, () => null, bad, "dana", "2026-12-20", undefined)).toBeUndefined();
    expect(() => settle(quiet, "yes")).toThrow("nothing here is left out yet");
  });
});

describe("after the answer only what is new is named", () => {
  const N7 = list("n7", "Nurture 7", src("a"));
  const UN = list("un", "Unsubscribed", src("b"), 40);
  const LEAD = field("lead", "text", { New: 400, "Do Not Contact": 12 });
  const VIP = field("vip", "boolean", 0);
  const FLAG = list("fl", "Flagged", and(person("flag", "True")));
  const settled = settle(of(N7, UN, LEAD, VIP, FLAG));
  const refusedLead = settle(of(N7, UN, LEAD, VIP, FLAG), "without Lead Status");
  const CASES: Array<[string, OptOuts, OptOutItem[], string[], string]> = [
    ["nothing", settled, [N7, UN, LEAD, VIP, FLAG], ["un", "lead"], ""],
    ["more people on a list that is left out, and fewer on one that isn't", settled, [{ ...N7, count: 2 }, { ...UN, count: 43 }, LEAD, VIP, FLAG], ["un", "lead"], ""],
    ["a silenced list renamed", settled, [list("n7", "Legal: do not contact", src("a")), UN, LEAD, VIP, FLAG], ["un", "lead", "n7 until answered"], '"Nurture 7": it is called "Legal: do not contact" now; left out until a person answers. 2 other lists, settled on 2026-12-20'],
    ["renamed to something harmless", settled, [list("n7", "Nurture 8", src("a")), UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": it is called "Nurture 8" now; not left out.'],
    ["a new list", settled, [N7, UN, LEAD, VIP, FLAG, list("x", "Webinar", src("w"))], ["un", "lead"], '"Webinar" is new (10 people, where "Source" is "w"); not left out.'],
    ["a new list that looks like it", settled, [N7, UN, LEAD, VIP, FLAG, list("x", "Never emailed", src("w"))], ["un", "lead", "x until answered"], '"Never emailed" is new (10 people, where "Source" is "w"); left out until a person answers.'],
    ["a new list whose people are all left out already", settled, [N7, UN, LEAD, VIP, FLAG, list("x", "Opted out EU", and(person("src", "Equal", "b"), person("vip", "True")))], ["un", "lead"], ""],
    ["a new field", settled, [N7, UN, LEAD, VIP, FLAG, field("dnc", "boolean", 2)], ["un", "lead", "dnc until answered"], 'The field "Do Not Contact" is new (yes for 2 people); left out until a person answers.'],
    ["another filter", settled, [list("n7", "Nurture 7", src("z")), UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": its filter changed: it was "Source" is "a", and is "Source" is "z"; not left out.'],
    ["another filter on a list that is left out: both", settled, [N7, list("un", "Unsubscribed", src("z"), 40), LEAD, VIP, FLAG], ["un", "was", "lead"], '"Unsubscribed": its filter changed: it was "Source" is "b", and is "Source" is "z"; left out.'],
    ["a new value in a field that is left out", settled, [N7, UN, field("lead", "text", { New: 400, "Do Not Contact": 12, "Consent granted": 5 }), VIP, FLAG], ["un", "lead"], 'The field "Lead Status": a new value: "Consent granted" (5); left out.'],
    ["a harmless new value in a field a person refused", refusedLead, [N7, UN, field("lead", "text", { New: 400, "Do Not Contact": 12, Won: 5 }), VIP, FLAG], ["un"], 'The field "Lead Status": a new value: "Won" (5); not left out.'],
    ["one that looks like it there", refusedLead, [N7, UN, field("lead", "text", { New: 400, "Do Not Contact": 12, "Opted out": 5 }), VIP, FLAG], ["un", "lead until answered"], 'The field "Lead Status": a new value: "Opted out" (5); left out until a person answers.'],
    ["the first yes in a yes/no field", settled, [N7, UN, LEAD, field("vip", "boolean", 4), FLAG], ["un", "lead"], 'The field "Speaker": it says yes for 4 now, and said it for nobody; not left out.'],
    ["a list that grew a lot", settled, [{ ...N7, count: 25 }, UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": it grew from 10 to 25; not left out.'],
    ["a list that emptied out", settled, [N7, { ...UN, count: 0 }, LEAD, VIP, FLAG], ["un", "lead"], '"Unsubscribed": it fell from 40 to 0; left out.'],
    ["a list that is gone", settled, [N7, LEAD, VIP, FLAG], ["was", "lead"], '"Unsubscribed": it is no longer in Clay; who it held (40 people) stays left out.'],
    ["a field that is gone", settled, [N7, UN, VIP, FLAG], ["un"], 'The field "Lead Status": it is no longer in Clay, so nobody is left out by it.'],
    ["a list whose filter was emptied", settled, [N7, { ...list("un", "Unsubscribed", and()), count: 900 }, LEAD, VIP, FLAG], ["was", "lead"], '"Unsubscribed": its filter is empty, so it holds every record; who it held (40 people) stays left out.'],
    ["a field that can't be read", settled, [N7, UN, LEAD, { ...VIP, values: undefined, count: null, failed: "Clay is busy" }, FLAG], ["un", "lead"], 'The field "Speaker": it couldn\'t be read just now (Clay is busy); not left out.'],
  ];
  for (const [what, was, items, left, says] of CASES) {
    test(what, () => {
      const now = later(was, ...items);
      expect(out(now)).toEqual(left);
      if (says) expect(gate(now)).toContain(says);
      else expect(gate(now)).toBe("");
      // The page asks about exactly what the gate names, and one yes ends it.
      const lines = optOutLines(now, entries(now), "");
      expect(Boolean(lines[0]!.ask)).toBe(Boolean(says));
      if (says) {
        const agreed = later(settle(now), ...items);
        expect(gate(agreed)).toBe("");
        expect(out(agreed).sort()).toEqual(left.map((x) => x.replace(" until answered", "")).sort());
      }
    });
  }

  test("a field a filter asks about was renamed", () => {
    NAMES.flag = "DNC flag";
    try {
      const now = later(settled, N7, UN, LEAD, VIP, list("fl", "Flagged", and(person("flag", "True"))));
      expect(gate(now)).toContain('"Flagged": the field "Flag" its filter asks about is called "DNC flag" now; left out until a person answers.');
    } finally {
      NAMES.flag = "Flag";
    }
  });

  test("a field a person mapped to it since", () => {
    const mapped = fieldItem({ id: "vip", name: "Speaker", dataType: "boolean" }, "people", { values: [], count: 0 }, true);
    expect(gate(later(settled, N7, UN, LEAD, mapped, FLAG))).toContain('The field "Speaker": it is mapped to "do not contact" now; left out until a person answers.');
  });

  test("a list left out as it was can be let back in by the id it is shown with", () => {
    const now = later(settled, N7, LEAD, VIP, FLAG);
    const id = /\[(was-[0-9a-f]{8})\]/.exec(page(now)[0]!)![1]!;
    expect(out(settle(now, `without ${id}`))).toEqual(["lead"]);
  });

  test("a long list of news is cut with the number left", () => {
    const many = Array.from({ length: 15 }, (_, i) => list(`x${i}`, `Webinar ${i}`, src(`w${i}`)));
    expect(gate(later(settled, N7, UN, LEAD, VIP, FLAG, ...many))).toContain("And 3 more. 3 other lists, settled on 2026-12-20");
  });
});

// Through Clay ------------------------------------------------------------------------------------------------------------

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

describe("on a client's Clay", () => {
  test("every audience and field that could say it is read, the plan owes what is preselected, and a yes settles it", async () => {
    const { f, clay } = await read(withFields());
    // 4 by the field, 1 by the date, 3 by a status nobody would call an opt-out field.
    expect(never(f)).toMatchObject({ state: "proposed", cut: { count: 8 } });
    expect(lines(f)[1]!.says).toContain('the field "Lead Status" (left out: "Do Not Contact" (3); fine: "New" (37))');
    expect(lines(f)[2]!.says).toBe('Not left out unless you say so: people audiences: "Webinar"; people fields: "Source"; company audiences: "Customers"; company fields: "Active Customer", "ICP Tier", "Region". Not on this list: 3 fields with more than 25 different values, 2 empty text fields, 2 date or number fields and 1 that Greenware made.');
    expect(owedExclusions(map(f), { filters: [], lists: [], leftIn: [] }).map((d) => d.entry.key)).toEqual(["never_contact"]);
    const before = clay.calls().length;
    accept(f);
    // The answer reads again what it leaves out, not every field of the page.
    expect(clay.calls().slice(before).filter((c) => c.includes("list-values") && c.includes("audf_src"))).toEqual([]);
    expect(clay.calls().slice(before).some((c) => c.includes("list-values") && c.includes("audf_lead"))).toBe(true);
    expect(audienceMapWarnings(map(f))).toEqual([]);
    clay.edit((w) => { w.records.people[0]!.fields.audf_lead = "Legal request"; });
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f))).toEqual([expect.stringContaining('The field "Lead Status": a new value: "Legal request" (1); left out.')]);
    // A field too long to list can still be named, and is read and kept from then on.
    accept(f, { never_contact: "also Bio" });
    await recheckAudienceMap(f, "acme", {});
    expect(never(f).cut!.count).toBe(40);
    expect(audienceMapWarnings(map(f))).toEqual([]);
  });

  test("a value that turned up between the page and the yes stops the yes", async () => {
    const { f, clay } = await read(withFields());
    clay.edit((w) => { w.records.people[0]!.fields.audf_lead = "Legal request"; });
    expect(() => accept(f)).toThrow(/Now: Looks like it, please check .*"Legal request" \(1\)/);
    expect(map(f).optOuts!.settled).toBeUndefined();
  });

  test("so does one that is only counted among \"more values\"", async () => {
    const w = withFields();
    for (const r of w.records.people) if (r.id <= 37) r.fields.audf_lead = `Step ${Math.min(r.id, 14)}`;
    const { f, clay } = await read(w);
    expect(lines(f)[1]!.says).toContain("and 4 more values (4)");
    const last = ["Step 10", "Step 11", "Step 12", "Step 13", "Step 9"].find((x) => !lines(f)[1]!.says.includes(`"${x}"`))!;
    clay.edit((x) => { x.records.people.find((r) => r.fields.audf_lead === last)!.fields.audf_lead = "Step 99"; });
    expect(() => accept(f)).toThrow("isn't the one you read");
  });

  test("a client whose lists and fields suggest nothing is settled only by somebody's word", async () => {
    const w = withFields();
    w.fields.people = [{ id: "audf_src", name: "Source", dataType: "text" }];
    const { f } = await read(w);
    accept(f);
    expect(audienceMapWarnings(map(f))).toEqual([expect.stringContaining("Opt-outs aren't settled")]);
    accept(f, { never_contact: "none: nobody was ever emailed" });
    expect(audienceMapWarnings(map(f))).toEqual([]);
  });

  test("a map of over 20,000 records says once that a swap at the same count isn't noticed", async () => {
    const { f } = await read(withFields());
    const path = join(f.root, "clients/acme/audience-map.json");
    const said = "On a list of over 20,000 Greenware notices that the number changed, not that somebody was swapped for somebody else (never contact).";
    expect(JSON.stringify(audiencesPart.section(f, "acme"))).not.toContain("swapped");
    const m = JSON.parse(readFileSync(path, "utf8"));
    m.entries.find((e: { key: string }) => e.key === "never_contact").cut.count = 20_001;
    writeFileSync(path, JSON.stringify(m));
    expect(audiencesPart.section(f, "acme")!.facts.filter((x) => x.says.includes("swapped")).map((x) => x.says)).toEqual([said]);
  });
});

// #350's simulated client with dozens of real-looking lists. The test starts to run on the branch that has both.
test.skipIf(!existsSync(join(import.meta.dir, "../fixtures/twin/realistic")))("the realistic client: two lines about opt-outs to read, and none at the next gate", async () => {
  process.env.GW_TWIN_WORKSPACE = "realistic";
  const { f, cleanup } = tempFactory();
  undo.push(cleanup);
  await audiencesPart.collect(f, loadClient(f, "acme"));
  expect(map(f).optOuts!.items.length).toBeGreaterThan(50);
  expect(lines(f).map((x) => x.key)).toEqual(["never_contact", "never_contact.rest"]);
  expect(audienceMapWarnings(map(f)).filter((x) => x.startsWith("Opt-outs aren't settled"))).toHaveLength(1);
  accept(f);
  await recheckAudienceMap(f, "acme", {});
  expect(audienceMapWarnings(map(f))).toEqual([]);
});
