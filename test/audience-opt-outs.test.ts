/** Words only suggest who opted out: a person sees everything that could say it once, and hears of what is new (ORCHID-746). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { owedExclusions } from "../src/core/audience-exclusions.ts";
import { audienceMapWarnings, audiencesPart, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import type { FieldNames } from "../src/core/audience-roles.ts";
import { type Factory, FactoryError, loadClient } from "../src/core/factory.ts";
import { saysOptOut } from "../src/core/opt-out-words.ts";
import { audienceItem, fieldItem, itemKey, keptValues, namedForIt, optOutEntries, optOutLines, optOutWarnings, overHalf, settledSays, settleOptOuts, standing } from "../src/core/audience-opt-outs.ts";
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
const field = (id: string, dataType: string, held: Record<string, number> | number, name = NAMES[id]!, entity: "people" | "companies" = "people"): OptOutItem => {
  const values: OptOutValue[] = typeof held === "number" ? (held ? [{ value: true, count: held }] : []) : Object.entries(held).map(([value, count]) => ({ value, count }));
  return fieldItem({ id, name, dataType }, entity, { ...(typeof held === "number" ? { values } : keptValues(values, namedForIt(name, false))), count: values.reduce((k, v) => k + v.count, 0) }, false);
};
const WINDOW = and({ ...person("last", "WithinLast", 30), timeUnit: "day" });
const src = (value: string) => and(person("src", "Equal", value));
const of = (...items: OptOutItem[]): OptOuts => ({ items, unread: [], totals: { people: 100, companies: 30 } });
const bad = (why: string) => new FactoryError(why);
const settle = (o: OptOuts, answer?: string): OptOuts => settleOptOuts(o, answer, (i) => i, bad, "dana", "2026-12-20T10:00:00.000Z", undefined)!;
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
    const [first, check, unread, people, companies, ...more] = page(PEOPLE());
    expect(more).toEqual([]);
    expect(first).toBe('Never contact: until you answer, Greenware leaves out 7 of 100 people on any of these. By name: "Unsubscribed" (10 people, where "Source" is "b"); the field "Do Not Contact" (left out: "Yes" (4) and "No, do not call" (2); fine: "No" (30)).');
    expect(check).toBe('Looks like it, please check. Left out until you answer: "Never contacted" (10 people, where "Source" is "c"); "Legal" (10 people, already on the others); the field "Lead Status" (left out: "Do Not Contact" (12); fine: "New" (400) and "Open" (31)). Not left out: "Do not contact (everyone)" (10 people, can\'t be left out: its filter is empty, so it holds every record).');
    expect(unread).toBe('Couldn\'t be read, so no answer settles it yet: "Unread". --refresh reads the map again.');
    // One that says "Do Not Contact is false", one in words gw doesn't know and a company list are named too, each with what it holds.
    expect(people).toBe('Not left out unless you say so. People lists: "Nurture 7", "配信停止", "Fine to mail", "Everyone". People fields: "Speaker" (yes for nobody), "Source" ("b", "a").');
    expect(companies).toBe('Not left out unless you say so. Company lists: "Partners".');
    for (const i of PEOPLE().items) expect([i.name, page(PEOPLE()).join("\n").includes(`"${i.name}"`)]).toEqual([i.name, true]);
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

  test("what is preselected is left out before any answer, and a client nothing looks like it for is told so", () => {
    expect(out(PEOPLE())).toEqual(["a2", "a3", "a9", "lead", "dnc"]);
    // A person sees "No" as fine; nothing longer than a plain no is even suggested.
    expect(conditions(PEOPLE(), "dnc")).toEqual([["NotEmpty"], ["NotEqual", "No"]]);
    expect(conditions(PEOPLE(), "lead")).toEqual([["NotEmpty"], ["NotEqual", "New"], ["NotEqual", "Open"]]);
    // It never says that nothing says it.
    expect(page(of(field("vip", "boolean", 2)))).toEqual(['Never contact: not settled, and nobody is left out. Nothing below looks like it to Greenware, which goes by names and values alone: say "also <name>" for each one that means it.', 'Not left out unless you say so. People fields: "Speaker" (yes for 2).']);
  });

  test("until somebody answers, the gate of a play says that opt-outs aren't settled", () => {
    expect(gate(PEOPLE())).toBe("Opt-outs aren't settled: nobody has said yet which of the client's 10 saved audiences and 4 fields say that somebody must not be contacted. Until then Greenware leaves out 7 of 100 people on the 5 that look like it. Couldn't be read: \"Unread\"");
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
    expect(settleOptOuts(quiet, undefined, (i) => i, bad, "dana", "2026-12-20", undefined)).toBeUndefined();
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
    ["a silenced list renamed", settled, [list("n7", "Legal: do not contact", src("a")), UN, LEAD, VIP, FLAG], ["un", "lead", "n7 until answered"], '"Nurture 7": it is called "Legal: do not contact" now; left out until a person answers. In all 7 of 100 people are left out. 2 other lists, settled on 2026-12-20'],
    ["renamed to something harmless", settled, [list("n7", "Nurture 8", src("a")), UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": it is called "Nurture 8" now; not left out.'],
    ["a new list", settled, [N7, UN, LEAD, VIP, FLAG, list("x", "Webinar", src("w"))], ["un", "lead"], '"Webinar" is new (10 people, where "Source" is "w"); not left out.'],
    ["a new list that looks like it", settled, [N7, UN, LEAD, VIP, FLAG, list("x", "Never emailed", src("w"))], ["un", "lead", "x until answered"], '"Never emailed" is new (10 people, where "Source" is "w"); left out until a person answers.'],
    ["a new list whose people are all left out already", settled, [N7, UN, LEAD, VIP, FLAG, list("x", "Opted out EU", and(person("src", "Equal", "b"), person("vip", "True")))], ["un", "lead"], ""],
    ["a new field", settled, [N7, UN, LEAD, VIP, FLAG, field("dnc", "boolean", 2)], ["un", "lead", "dnc until answered"], 'The field "Do Not Contact" is new (yes for 2 people); left out until a person answers.'],
    ["another filter", settled, [list("n7", "Nurture 7", src("z")), UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": its filter changed: it was "Source" is "a", and is "Source" is "z"; not left out.'],
    ["another filter on a list that is left out: both", settled, [N7, list("un", "Unsubscribed", src("z"), 40), LEAD, VIP, FLAG], ["un", "was", "lead"], '"Unsubscribed": its filter changed: it was "Source" is "b", and is "Source" is "z"; left out.'],
    ["a new value in a field that is left out", settled, [N7, UN, field("lead", "text", { New: 400, "Do Not Contact": 12, "Consent granted": 5 }), VIP, FLAG], ["un", "lead"], 'The field "Lead Status": a new value: "Consent granted" (5); left out.'],
    ["a harmless new value in a field a person refused", refusedLead, [N7, UN, field("lead", "text", { New: 400, "Do Not Contact": 12, Won: 5 }), VIP, FLAG], ["un"], ""],
    ["one that looks like it there", refusedLead, [N7, UN, field("lead", "text", { New: 400, "Do Not Contact": 12, "Opted out": 5 }), VIP, FLAG], ["un", "lead until answered"], 'The field "Lead Status": a new value: "Opted out" (5); left out until a person answers.'],
    ["the first yes in a yes/no field that isn't one", settled, [N7, UN, LEAD, field("vip", "boolean", 4), FLAG], ["un", "lead"], ""],
    ["a list that grew a lot", settled, [{ ...N7, count: 25 }, UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": it grew from 10 to 25; not left out.'],
    ["a list that emptied out", settled, [N7, { ...UN, count: 0 }, LEAD, VIP, FLAG], ["un", "lead"], '"Unsubscribed": it fell from 40 to 0; left out.'],
    ["a list that is gone", settled, [N7, LEAD, VIP, FLAG], ["was", "lead"], '"Unsubscribed": it is no longer in Clay; who it held (40 people) stays left out.'],
    ["a field that is gone", settled, [N7, UN, VIP, FLAG], ["un"], 'The field "Lead Status": it is no longer in Clay, so nobody is left out by it.'],
    ["a list whose filter was emptied", settled, [N7, { ...list("un", "Unsubscribed", and()), count: 900 }, LEAD, VIP, FLAG], ["was", "lead"], '"Unsubscribed": its filter is empty, so it holds every record; who it held (40 people) stays left out.'],
    ["a list over a moving window that grew a lot", settle(of(list("mv", "Demo requests", WINDOW), UN)), [list("mv", "Demo requests", WINDOW, 90), UN], ["un"], ""],
    ["an empty field that is filled in", settle(of(field("src", "text", {}), UN)), [field("src", "text", { Kein: 2, Chile: 3 }), UN], ["un"], 'The field "Source": it was empty, and is filled in for 5 now: "Chile" (3) and "Kein" (2); not left out.'],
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

  test("new, renamed and refiltered ones come first and are never cut; new values in fields that are left out can be", () => {
    const status = (i: number, more: Record<string, number> = {}) => ({ ...field("lead", "text", { "Do Not Contact": 1, ...more }), id: `s${i}`, name: `Status ${i}` });
    const was = settle(of(N7, ...Array.from({ length: 12 }, (_, i) => status(i))));
    const lists = Array.from({ length: 9 }, (_, i) => list(`x${i}`, `Webinar ${i}`, src(`w${i}`)));
    const said = gate(later(was, ...Array.from({ length: 12 }, (_, i) => status(i, { Chile: 3 })), list("n7", "Nurture 7", src("z")), ...lists, field("no", "text", { Ja: 2 }, "Kein Interesse")));
    const order = ['"Nurture 7": its filter changed', ...lists.map((x) => `"${x.name}" is new`), 'The field "Kein Interesse" is new (values "Ja" (2)); not left out', 'The field "Status 0": a new value: "Chile" (3); left out', "And 7 more with new values or more people"].map((x) => said.indexOf(x));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect(said).not.toContain('"Status 5"');
  });
});

describe("a field with many values", () => {
  const steps = (k: number, more: Record<string, number> = {}) => Object.fromEntries([...Array.from({ length: k }, (_, i) => [`Step ${i}`, 1]), ...Object.entries(more)]);
  test("is listed whatever its size when a value looks like it, and named with how many it has when none does", () => {
    const o = of(field("lead", "text", steps(30, { "Do Not Contact": 10 })), field("src", "text", steps(30)), field("rule", "number", { 1: 5, 9: 2 }, "Contact rule"), { ...field("at", "date", {}, "Abmeldedatum"), values: undefined, count: 3, plain: "date" });
    expect(page(o)[1]).toContain('the field "Lead Status" (left out: "Do Not Contact" (10); fine: "Step 0" (1), ');
    expect(page(o)[2]).toBe('Not left out unless you say so. People fields: "Source" (30 values), "Contact rule" ("1", "9"), "Abmeldedatum" (a date, on 3).');
    // Nobody reads the values of a field that isn't one, so they aren't kept on disk either.
    expect(o.items[1]).toMatchObject({ different: 30, plain: "many" });
    expect(o.items[1]!.values).toBeUndefined();
    const refused = settle(o, "without Lead Status; also Contact rule when 9");
    expect(gate(later(refused, ...o.items))).toBe("");
    expect(gate(later(refused, o.items[0]!, field("src", "text", steps(30, { "Opted out": 2 })), ...o.items.slice(2)))).toContain('The field "Source": a new value: "Opted out" (2); left out until a person answers.');
  });

  test("with too many to mark the rest as fine, only the values that look like it count, and a new one joins them", () => {
    const long = field("lead", "text", steps(300, { "Do Not Contact": 10 }));
    const was = settle(of(long));
    expect(page(of(long))[1]).toContain('the field "Lead Status" (301 different values; left out: only "Do Not Contact" (10))');
    expect(conditions(was, "lead")).toEqual([["Equal", "Do Not Contact"]]);
    const now = later(was, field("lead", "text", steps(310, { "Do Not Contact": 10, "Opted out": 4 })));
    expect(gate(now)).toContain('The field "Lead Status": a new value: "Opted out" (4); left out.');
    expect(conditions(settle(now), "lead")).toEqual([["Equal", "Do Not Contact"], ["Equal", "Opted out"]]);
    // Named by a person, it counts whole.
    expect(conditions(settle(of(long), "also Lead Status"), "lead")).toEqual([["NotEmpty"]]);
  });
});

test("people and company fields with one id are two fields, each with its own values and its own name to type", () => {
  const both = (p: Record<string, number>, c: Record<string, number>) => [field("status", "text", p, "Status"), field("status", "text", c, "Status", "companies")];
  const o = of(...both({ Active: 20, New: 20 }, { "Do not contact": 3, Active: 27 }));
  expect(standing(o).outs.map((x) => itemKey(x.item))).toEqual(["companies:field:status"]);
  expect(page(o)[1]).toContain('the field "Status" (companies) [companies:status]');
  const was = settle(o);
  expect(standing(was).outs.map((x) => itemKey(x.item))).toEqual(["companies:field:status"]);
  expect([gate(was), standing(was).outs[0]!.filter]).toEqual(["", standing(o).outs[0]!.filter]);
  expect(gate(later(was, ...both({ Active: 20, New: 20 }, { "Do not contact": 3, Active: 27, Gone: 1 })))).toContain('The field "Status" (companies): a new value: "Gone" (1); left out.');
  expect(() => settle(o, "also Status")).toThrow('"Status" is people:status, "Status" is companies:status');
  expect(standing(settle(o, "also people:status")).outs.map((x) => itemKey(x.item)).sort()).toEqual(["companies:field:status", "people:field:status"]);
});

describe("what Clay couldn't read is never settled", () => {
  const LOST = { ...field("un", "text", {}, "Unsubscribe Status"), values: undefined, plain: undefined, count: null, failed: "Clay is busy" };
  const VIP = field("vip", "boolean", 2);
  const DNC = field("dnc", "boolean", 4);
  test("it is named, no yes covers it, and once it can be read its values are asked about", () => {
    const o = { ...of(DNC, VIP, LOST), unread: [{ entityType: "companies" as const, kind: "field" as const }] };
    expect(page(o)).toContain('Couldn\'t be read, so no answer settles them yet: the company fields; the field "Unsubscribe Status". --refresh reads the map again.');
    for (const said of ["also Unsubscribe Status", "without Unsubscribe Status"]) expect(() => settle(o, said)).toThrow("couldn't be read, so it can't be settled yet");
    const was = settle(o);
    expect(was.settled!.items.map((i) => i.id)).toEqual(["dnc", "vip"]);
    for (const again of [was, settle(later(was, DNC, VIP, LOST), "right as shown")]) expect(gate({ ...later(again, DNC, VIP, LOST), unread: o.unread })).toContain('The company fields couldn\'t be read, so nothing new in them is known. The field "Unsubscribe Status" couldn\'t be read; left out until it is read.');
    // A yes to nothing but what couldn't be read is no yes.
    expect(settleOptOuts(later(was, DNC, VIP, LOST), undefined, (i) => i, bad, "dana", "2026-12-21", undefined)).toBeUndefined();
    const read = later(was, DNC, VIP, field("un", "text", { Global: 3, No: 30 }, "Unsubscribe Status"), field("org", "text", { a: 1 }, "Segment", "companies"));
    expect(gate(read)).toContain('The field "Unsubscribe Status" can be read now (left out: "Global" (3); fine: "No" (30)); left out until a person answers. The field "Segment" (companies) can be read now (values "a" (1)); not left out.');
    expect(conditions(read, "un")).toEqual([["NotEmpty"], ["NotEqual", "No"]]);
    expect(gate(later(settle(read), ...read.items))).toBe("");
  });

  test("an answer it had before stands until then", () => {
    const was = settle(of(DNC, field("un", "text", { Global: 3, Subscribed: 30 }, "Unsubscribe Status")), "also Unsubscribe Status except Subscribed");
    const now = settle(later(was, { ...DNC, count: 9 }, LOST), "right as shown");
    expect(conditions(now, "un")).toEqual([["NotEmpty"], ["NotEqual", "Subscribed"]]);
    expect(gate(now)).toContain('The field "Unsubscribe Status" couldn\'t be read; left out as before.');
    expect(gate(later(now, { ...DNC, count: 9 }, field("un", "text", { Global: 3, Subscribed: 30 }, "Unsubscribe Status")))).toBe("");
  });

  test("a list whose size is old, or whose filter is missing, isn't settled either", () => {
    const old = audienceItem({ id: "n7", name: "Nurture 7", filter: src("a"), count: 10, description: null } as never, "people", names, true);
    const was = settle(of(DNC, old, list("gone", "Legal hold", null)));
    expect(was.settled!.items.map((i) => i.id)).toEqual(["dnc"]);
    expect(gate(was)).toContain('"Nurture 7" couldn\'t be read; not left out. "Legal hold" couldn\'t be read; not left out.');
    // Nobody can say that no company opted out when a company list is missing.
    expect(entries(settle({ ...of(DNC), unread: [{ entityType: "companies", kind: "audience" }] }))[1]).toMatchObject({ state: "gap" });
  });
});

describe("a page that stays short", () => {
  const cut = (id: string, country: string, size: number | null) => list(id, size ? `${country} - under ${size}` : country, and(company("country", "Equal", country), ...(size ? [company("size", "LessThan", size)] : [])), 5, "companies");
  test("company lists whose name only repeats their filter are one count that says what it holds", () => {
    Object.assign(NAMES, { country: "Country", size: "Employee Count" });
    const o = of(field("vip", "boolean", 1), cut("a", "Germany", 200), cut("b", "Canada", 200), cut("c", "Chile", 200), cut("d", "Chile", null), list("e", "Partners", and(company("country", "Equal", "Peru"), company("size", "LessThan", 50)), 5, "companies"));
    const line = optOutLines(o, entries(o), "");
    expect(line.at(-1)!.says).toBe('Not left out unless you say so. Company lists: "Chile", "Partners", and 3 whose name only repeats their filter (3 by "Country" and "Employee Count"; --details names them).');
    for (const name of ["Germany - under 200", "Canada - under 200", "Chile - under 200"]) expect(line[0]!.evidence).toContain(`"${name}"`);
    // Every one of them is named at the gate all the same when it is new.
    expect(gate(later(settle(o, "also Speaker"), ...o.items, cut("f", "Peru", 200)))).toContain('"Peru - under 200" (companies) is new');
  });

  test("the same people are shown once, and one name can't let them back in while the other holds them", () => {
    const o = of(list("oo", "Email opt-outs", and(person("dnc", "True")), 4), field("dnc", "boolean", 4), list("sub", "Unsubscribed EU", and(person("dnc", "True"), person("src", "Equal", "EU")), 2));
    expect(page(o)[0]).toContain('By name: "Email opt-outs" and the field "Do Not Contact" (the same 4 people, where "Do Not Contact" is true); "Unsubscribed EU" (2 people, already on the others).');
    expect(() => settle(o, "without Email opt-outs; also Unsubscribed EU")).toThrow('"Email opt-outs" is the same people as the field "Do Not Contact", which would still leave them out');
    expect(out(settle(o, "without Email opt-outs; without Do Not Contact"))).toEqual(["sub"]);
  });

  test("an opt-out of more than half the client is asked about, on the page and once more when it grows past it", () => {
    const status = (k: number) => field("un", "text", { Subscribed: k, Global: 2 }, "Unsubscribe Status");
    const count = (k: number) => ({ count: () => k, like: () => [] });
    const o = { ...of(status(38)), totals: { people: 40, companies: 5 } };
    const es = (x: OptOuts, k: number) => optOutEntries(x, count(k), names, () => []);
    const [first] = optOutLines(o, es(o, 40), "");
    expect(first!.says).toContain("Greenware leaves out 40 of 40 people");
    expect(first!.ask).toEqual({ question: expect.stringContaining('That is more than half of the client\'s people, and the field "Unsubscribe Status" alone leaves out 40. Is that right, or are some of these no opt-out?'), options: ["right as shown", "also Unsubscribe Status except Subscribed"] });
    expect(optOutWarnings(o, es(o, 40))[0]).toContain("leaves out 40 of 40 people on the one that looks like it, more than half");
    const was = settle(o, "also Unsubscribe Status except Subscribed");
    expect(optOutWarnings(was, es(was, 2))).toEqual([]);
    expect(optOutWarnings(was, es(was, 21))[0]).toContain("That is more than half of the client's people. Is that right");
    expect(overHalf(was, es(was, 21))).toEqual(["people"]);
    expect(optOutWarnings({ ...was, settled: { ...was.settled!, most: ["people"] } }, es(was, 21))).toEqual([]);
  });

  test("a yes says what it settled", () => {
    const o = of(field("dnc", "boolean", 4), field("vip", "boolean", 1), list("n", "Nurture", src("a")), list("lost", "Legal hold", null));
    const now = settle(o);
    expect(settledSays(o, now, entries(now))).toBe('This also settled 3 opt-out lists and fields: 1 leaves out 7 of 100 people, and 2 aren\'t opt-outs. Not settled, because Clay couldn\'t be read: "Legal hold".');
    expect(settledSays(now, now, entries(now))).toBeNull();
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
    expect(lines(f)[2]!.says).toBe('Not left out unless you say so. People lists: "Webinar". People fields: "Email" (40 values), "Last Contacted" (a date, on 40), "Source" ("web", "fair"), "Bio" (40 values), "Nickname" (empty), "Score" (40 values). Made by Greenware: "[GREENWARE] score".');
    expect(lines(f)[3]!.says).toStartWith('Not left out unless you say so. Company lists: "Customers". Company fields: "Company Name" (30 values), "Active Customer" (yes for 8), ');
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
    expect(() => accept(f)).toThrow(/Now: Looks like it, please check\. .*"Legal request" \(1\)/);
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

/** The same numbers for the same seed. */
const dice = (seed: number) => () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32);
const NAMED_LIKE = ["Do not contact", "Kein Interesse", "Unsubscribe Status", "Lead Status", "Abmeldedatum", "Contact rule", "Region", "Nurture", "配信停止", "Legal", "Notes", "Never emailed"];
const HELD = ["Do Not Contact", "Opted out", "New", "Chile", "Subscribed", "No", "Kein Interesse", "Customer"];
/** A client nobody designed: lists and fields with any name, type and size, the same ids on people and companies, and reads that fail. */
function randomClient(seed: number): { w: FakeWorkspace; lost: Set<string> } {
  const next = dice(seed);
  const one = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const w = messyWorkspace({ audiences: [], fails: [] });
  const lost = new Set<string>();
  for (const [entity, make] of [["people", person], ["companies", company]] as const) {
    const fields = Array.from({ length: 7 }, (_, i) => ({ id: `f${i}`, name: `${one(NAMED_LIKE)} ${entity[0]}${i}`, dataType: one(["text", "text", "select", "boolean", "number", "date"]), size: one([0, 1, 4, 35]) }));
    w.fields[entity] = [w.fields[entity]![0]!, ...fields.map(({ size: _size, ...x }) => x)];
    for (const r of w.records[entity]) for (const x of fields) r.fields[x.id] = !x.size ? null : x.dataType === "boolean" ? r.id % (x.size + 1) === 0 : x.dataType === "number" ? r.id % x.size : x.dataType === "date" ? "2026-01-01" : r.id % x.size < 4 ? HELD[(r.id % x.size) + x.size % 5] : `Note ${r.id}`;
    const asks = (x: (typeof fields)[number]) => (x.dataType === "boolean" ? make(x.id, "True") : make(x.id, one(["NotEmpty", "Empty"])));
    for (let i = 0; i < 4; i++) w.audiences.push(aud(`${entity[0]}${i}`, `${one(NAMED_LIKE)} list ${entity[0]}${i}`, next() < 0.15 ? and() : and(asks(one(fields)), asks(one(fields))), entity));
    const fail = (call: string, ...names: string[]) => (w.fails!.push(call), names.forEach((x) => lost.add(x)));
    if (next() < 0.25) fail(`audiences fields list --entity-type ${entity}`, ...w.fields[entity]!.map((x) => x.name));
    else for (const x of fields) if (next() < 0.2 && !["boolean", "date"].includes(x.dataType)) fail(`list-values ${x.id} --entity-type ${entity}`, x.name);
    // An empty filter holds every record, however many Clay says that is.
    for (const a of w.audiences.filter((x) => x.entityType === entity)) if (next() < 0.2) fail(one([`audiences get ${a.id}`, ...((a.filter as { items: unknown[] }).items.length ? [`--audience-id ${a.id}`] : [])]), a.name);
  }
  return { w, lost };
}

describe("on any client, every list and field Clay has is named, or named as unread, and nothing unread is settled", () => {
  for (const seed of [11, 23, 37, 41, 59]) {
    test(`client ${seed}`, async () => {
      const { w, lost } = randomClient(seed);
      const { f, clay } = await read(w);
      const shown = lines(f);
      const unread = shown.find((x) => x.key === "never_contact.unread")?.says ?? "";
      // The names behind a count of company lists are in --details.
      const others = shown.filter((x) => x.key !== "never_contact.unread").map((x) => x.says).join(" ") + shown[0]!.evidence;
      const everything = [...w.audiences.map((a) => ({ entity: a.entityType, kind: "audiences", name: a.name })), ...(["people", "companies"] as const).flatMap((entity) => w.fields[entity]!.map((x) => ({ entity, kind: "fields", name: x.name })))];
      for (const x of everything) {
        const whole = unread.includes(`the ${x.entity === "people" ? "people" : "company"} ${x.kind}`);
        expect([x.name, lost.has(x.name) ? unread.includes(`"${x.name}"`) || whole : others.includes(`"${x.name}"`)]).toEqual([x.name, true]);
      }
      // Whatever is said, only what was read is settled.
      const plain = everything.find((x) => !lost.has(x.name) && x.kind === "fields" && !/^(?:Email|Company Name)$/.test(x.name))!.name;
      try {
        accept(f, { never_contact: `also ${plain}` });
      } catch (e) {
        // A list it leaves out can't be counted again, so nothing at all was saved.
        expect((e as Error).message).toContain("Clay couldn't be read again");
        clay.edit((x) => { x.fails = []; });
        return;
      }
      expect(map(f).optOuts!.settled!.items.filter((i) => lost.has(i.name))).toEqual([]);
      const told = () => audienceMapWarnings(map(f)).filter((x) => x.startsWith("Opt-outs")).join(" ");
      const named = (text: string, name: string) => text.includes(`"${name}"`) || ["people", "companies"].some((t) => w.fields[t]!.some((x) => x.name === name) && text.includes(`The ${t === "people" ? "people" : "company"} fields couldn't be read`));
      for (const name of lost) expect([name, named(told(), name)]).toEqual([name, true]);
      // Once Clay can be read, each of them is asked about, and only then can a yes end it.
      clay.edit((x) => { x.fails = []; });
      await recheckAudienceMap(f, "acme", {});
      for (const name of lost) expect([name, told().includes(`"${name}" can be read now`) || told().includes(`"${name}" (companies) can be read now`)]).toEqual([name, true]);
      accept(f);
      await recheckAudienceMap(f, "acme", {});
      expect(told()).toBe("");
      expect(map(f).optOuts!.settled!.items.map((i) => i.name).sort()).toEqual(everything.map((x) => x.name).sort());
    });
  }
});

describe("Clay that can't be read", () => {
  test("the people fields: the map says so, a yes doesn't cover them, and who is marked there is found once they can be read", async () => {
    const w = messyWorkspace();
    w.fields.people = [{ id: "email", name: "Email", dataType: "text" }, { id: "audf_un", name: "Mail status", dataType: "text" }];
    for (const r of w.records.people) r.fields.audf_un = r.id <= 10 ? "Unsubscribed" : "Active";
    const { f, clay } = await read({ ...w, fails: ["audiences fields list --entity-type people"] });
    expect(lines(f).find((x) => x.key === "never_contact.unread")!.says).toStartWith("Couldn't be read, so no answer settles it yet: the people fields.");
    accept(f);
    expect(audienceMapWarnings(map(f)).join(" ")).toContain("The people fields couldn't be read, so nothing new in them is known");
    clay.edit((x) => { x.fails = []; });
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f)).join(" ")).toContain('The field "Mail status" can be read now (left out: "Unsubscribed" (10); fine: "Active" (30)); left out until a person answers.');
    expect(never(f).cut!.count).toBe(10);
  });

  test("how many are on a list: its old number isn't taken for today's", async () => {
    const { f, clay } = await read(messyWorkspace());
    accept(f);
    clay.edit((x) => { x.fails = ["--audience-id audseg_eu"]; });
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f)).join(" ")).toContain('"Europe" (companies) couldn\'t be read; not left out.');
    clay.edit((x) => { x.fails = []; });
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f)).join(" ")).not.toContain("Europe");
  });
});

// #350's simulated client with dozens of real-looking lists. The test starts to run on the branch that has both.
test.skipIf(!existsSync(join(import.meta.dir, "../fixtures/twin/realistic")))("the realistic client: three lines about opt-outs to read, and none at the next gate", async () => {
  process.env.GW_TWIN_WORKSPACE = "realistic";
  const { f, cleanup } = tempFactory();
  undo.push(cleanup);
  await audiencesPart.collect(f, loadClient(f, "acme"));
  const items = map(f).optOuts!.items;
  expect(items.length).toBeGreaterThan(80);
  expect(lines(f).map((x) => x.key)).toEqual(["never_contact", "never_contact.people", "never_contact.companies"]);
  // It has a "country" on people and on companies: each has its own values, and naming one leaves out nobody of the other.
  expect(items.filter((i) => i.id === "country").map((i) => itemKey(i))).toEqual(["people:field:country", "companies:field:country"]);
  expect(lines(f)[2]!.says).toContain("whose name only repeats their filter");
  expect(audienceMapWarnings(map(f)).filter((x) => x.startsWith("Opt-outs aren't settled"))).toHaveLength(1);
  accept(f);
  await recheckAudienceMap(f, "acme", {});
  expect(audienceMapWarnings(map(f))).toEqual([]);
  accept(f, { never_contact: "also companies:country except United States" });
  expect(map(f).entries.find((e) => e.key === "never_contact")!.cut!.count).toBe(never(f).cut!.count);
  expect(map(f).optOuts!.settled!.items.filter((i) => i.id === "country").map((i) => i.out)).toEqual([false, true]);
  await recheckAudienceMap(f, "acme", {});
  expect(standing(map(f).optOuts!).outs.filter((x) => x.item.id === "country").map((x) => itemKey(x.item))).toEqual(["companies:field:country"]);
});
