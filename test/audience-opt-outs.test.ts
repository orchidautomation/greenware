/** Words only suggest who opted out: a person sees everything that could say it once, and hears of what is new (ORCHID-746). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { owedExclusions } from "../src/core/audience-exclusions.ts";
import { parseArgs, SPECS } from "../src/cli/args.ts";
import { audienceMapCommand } from "../src/cli/audience-map.ts";
import { audienceMapNotes, audienceMapWarnings, audiencesPart, fieldValues, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import { covers, type FieldNames } from "../src/core/audience-roles.ts";
import { type Factory, FactoryError, loadClient } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { planLeavesOut } from "../src/core/leaves-out.ts";
import { gateReviewLines, notLeftOutLines, playsWithoutOptOuts } from "../src/core/review.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { readWorkspaceFacts, rereadAudiences } from "../src/core/workspace.ts";
import { saysOptOut } from "../src/core/opt-out-words.ts";
import { asksHalf, audienceItem, fieldItem, itemKey, keptValues, namedForIt, optOutEntries, optOutLines, optOutNote, optOutWarnings, overHalf, settledSays, settleOptOuts, standing, unshownFields } from "../src/core/audience-opt-outs.ts";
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
  for (const name of ["Email opt-outs", "Optout list", "Unsubscribes", "Don't contact", "Don’t contact", "Nicht kontaktieren", "Dо nоt соntасt", "DNCs", "DNC2024", "DNCList", "D.N.C.", "ＤＮＣ", "Unsubs", "Hard bounces", "Never email", "Do not mail", "Désinscrits", "Ne pas contacter", "No contactar", "hs_email_optout", "Legal: do not contact"]) expect([name, saysOptOut(name)]).toEqual([name, "yes"]);
  for (const name of ["Do not cont…", "Blocked contacts", "No contact", "Exclude - Unsubscribed", "Removed or unsubscribed", "Excluded: DNC", "Exclusions", "Never contacted", "Never emailed", "Suppressions", "Blocklists", "Bounced"]) expect([name, saysOptOut(name)]).toEqual([name, "likely"]);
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
/** A filter that says somebody asked: a name alone never leaves anybody out. */
const SAID = src("Opted out");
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
    const [first, check, cant, unread, people, companies, yes, ...more] = page(PEOPLE());
    expect(more).toEqual([]);
    // 13 can be read: 3 of them are left out, and 2 are asked about.
    expect(yes).toBe("A yes also says that the other 8 lists and fields aren't opt-outs.");
    expect(first).toBe('Never contact: until you answer, Greenware leaves out 7 of 100 people (7%), because a field or a filter says so: "Legal" (10 people, already on the others); the field "Lead Status" (left out: "Do Not Contact" (12); fine: "New" (400) and "Open" (31)); the field "Do Not Contact" (left out: "Yes" (4) and "No, do not call" (2); fine: "No" (30)). Only Clay Audiences was read: Clay tables, deal fields and the unsubscribe list of the tool that sends weren\'t checked. A number in brackets is how many people or companies that is.');
    expect(page(PEOPLE()).join(" ").split("A number in brackets")).toHaveLength(2);
    // Their names say it, and their filters don't: "Unsubscribed" is whoever has "b" as their source.
    expect(check).toBe('Greenware can\'t tell whether these mean it. Nobody is left out for them until you say "also <name>", and a plain yes leaves them open. If none of them does: "without the rest".\n  "Unsubscribed": 10 of 100 people (10%), where "Source" is "b";\n  "Never contacted": 10 of 100 people (10%), where "Source" is "c".');
    expect(cant).toBe('Sounds like it, and can\'t be left out: "Do not contact (everyone)" (10 people, can\'t be left out: its filter is empty, so it holds every record).');
    expect(unread).toBe('Couldn\'t be read, so no answer settles it yet: "Unread". --refresh reads the map again.');
    // One that says "Do Not Contact is false", one in words gw doesn't know and a company list are named too, each with what it holds.
    expect(people).toBe('People, not left out unless you say so.\nFields, with every value:\n  "Speaker": yes for nobody;\n  "Source": "b" (2) and "a" (1).\nLists: "Nurture 7", "配信停止", "Fine to mail", "Everyone".');
    expect(companies).toBe('Companies, not left out unless you say so.\nLists: "Partners".');
    for (const i of PEOPLE().items) expect([i.name, page(PEOPLE()).join("\n").includes(`"${i.name}"`)]).toEqual([i.name, true]);
  });

  test("what a filter asks and what a field holds suggest it as well as a name does", () => {
    NAMES.why = "Do Not Contact Reason";
    const audiences: Array<[string, unknown, string]> = [["Legal", and(person("why", "Equal", "Legal request")), "check"], ["Legal", and(person("lead", "Equal", "Do Not Contact")), "out"], ["Legal", and(person("dnc", "True")), "out"], ["Do not contact", src("b"), "check"], ["Unsubscribed, draft", and(person("dnc", "True")), "check"], ["Mailable", and(person("dnc", "False")), "rest"], ["Do not contact", and(person("dnc", "False")), "check"], ["Mailable", and(person("dnc", "Equal", "No")), "rest"], ["No email", and(person("mail", "Empty")), "rest"], ["Hot", and(person("lead", "NotEqual", "Do Not Contact")), "rest"]];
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
    expect(out(PEOPLE())).toEqual(["a9", "lead", "dnc"]);
    // A person sees "No" as fine; nothing longer than a plain no is even suggested.
    expect(conditions(PEOPLE(), "dnc")).toEqual([["NotEmpty"], ["NotEqual", "No"]]);
    expect(conditions(PEOPLE(), "lead")).toEqual([["NotEmpty"], ["NotEqual", "New"], ["NotEqual", "Open"]]);
    // It never says that nothing says it.
    expect(page(of(field("vip", "boolean", 2)))).toEqual(['Never contact: not settled, and nobody is left out. Nothing below looks like it to Greenware, which goes by names and values alone: say "also <name>" for each one that means it. Only Clay Audiences was read: Clay tables, deal fields and the unsubscribe list of the tool that sends weren\'t checked. A number in brackets is how many people or companies that is.', 'People, not left out unless you say so.\nFields, with every value:\n  "Speaker": yes (2).', "Your answer also says that the one list or field here isn't an opt-out, unless you name it."]);
  });

  test("until somebody answers, the gate of a play says that opt-outs aren't settled", () => {
    expect(gate(PEOPLE())).toBe("Opt-outs aren't settled: nobody has said yet which of the client's 10 saved audiences and 4 fields say that somebody must not be contacted. Until then Greenware leaves out 7 of 100 people (7%) on the 3 that say so. Couldn't be read: \"Unread\"\nOpt-outs: Greenware can't tell whether these 2 mean that somebody must not be contacted, and leaves nobody out for them until a person answers \"also <name>\" or \"without <name>\": \"Unsubscribed\": 10 of 100 people (10%), where \"Source\" is \"b\"; \"Never contacted\": 10 of 100 people (10%), where \"Source\" is \"c\"");
    expect(gate(of(field("vip", "boolean", 2)))).toEndWith("Nobody is left out for it");
  });
});

describe("only what positively says it is left out before a person answers", () => {
  const NOT = (...ids: string[]) => and(...ids.map((id) => person(id, "False")));
  const large = (...items: OptOutItem[]): OptOuts => ({ ...of(...items), totals: { people: 500_000, companies: 90_000 } });
  const counted = (o: OptOuts, k: number) => optOutEntries(o, { count: () => k, like: () => [] }, names, () => []);
  // Whoever is left after others were taken out, a list picked by hand, and what one campaign ended with.
  const TARGET = list("t", "Rough Draft - Partner Exclusions", NOT("vip", "flag"), 300_000);
  const PILOT = list("p", "First Wave | Partner-excluded", NOT("vip"), 700, "companies");
  const RESULT = field("res", "text", { Finished: 900, "Never replied": 400, Blocked: 20 }, "Spring result");
  const DNC = field("dnc", "boolean", 5_000);
  const BIG = field("big", "boolean", 90_000, "Opted out");

  test("a list whose name says excluded and whose filter doesn't leaves nobody out, before the answer and after a yes", () => {
    const o = large(DNC, TARGET, PILOT, RESULT);
    expect(out(o)).toEqual(["dnc"]);
    const check = optOutLines(o, counted(o, 5_000), "").find((x) => x.key === "never_contact.check")!.says;
    expect(check).toContain('and "without <name>" for "Rough Draft - Partner Exclusions", over a tenth each.');
    expect(check).toContain('\n  "Rough Draft - Partner Exclusions": 300,000 of 500,000 people (60%), where "Speaker" is no');
    expect(check).toContain('\n  "First Wave | Partner-excluded" (companies): 700 of 90,000 companies (under 1%), where ');
    expect(check).toContain('\n  the field "Spring result": "Blocked" (20), of 1,320 of 500,000 people (under 1%) it is filled in for');
    // A yes settles the rest of the page and none of these: the gate of a play still asks.
    const agreed = settle(o);
    expect(out(agreed)).toEqual(["dnc"]);
    for (const x of [o, agreed]) {
      const said = optOutWarnings(x, counted(x, 5_000)).join("\n");
      for (const name of ["Rough Draft - Partner Exclusions", "First Wave | Partner-excluded", "Spring result"]) expect([name, said.includes(`"${name}"`)]).toEqual([name, true]);
      expect(said).toContain("Greenware can't tell whether these 3 mean");
    }
    // What says no more of the small ones never settles one of over a tenth.
    expect(optOutWarnings(settle(o, "without the rest"), counted(o, 5_000)).join("\n")).toContain('whether this one means that somebody must not be contacted, and leaves nobody out for it until a person answers "also <name>" or "without <name>": "Rough Draft - Partner Exclusions": 300,000 of 500,000 people (60%)');
    const done = settle(o, optOutLines(o, counted(o, 5_000), "")[0]!.ask!.options[1]);
    expect([out(done), optOutWarnings(done, counted(done, 5_000))]).toEqual([["dnc"], []]);
    // One a person says is one leaves out everybody on it.
    expect(out(settle(o, "also First Wave | Partner-excluded"))).toEqual(["dnc", "p"]);
  });

  test("a list of over a tenth has a line and an answer of its own, and stays left out until then", () => {
    const o = large(DNC, BIG);
    expect(out(o)).toEqual(["dnc", "big"]);
    const own = (x: OptOuts) => optOutLines(x, counted(x, 95_000), "");
    expect(own(o).find((x) => x.key === "never_contact.big")!.says).toBe('Over a tenth of them each, so a plain yes doesn\'t confirm these. Left out until you answer "also <name>" or "without <name>":\n  the field "Opted out": yes for 90,000 of 500,000 people (18%).');
    expect(own(o)[0]!.says).toContain("leaves out 95,000 of 500,000 people (19%)");
    const agreed = settle(o);
    expect(out(agreed)).toEqual(["dnc", "big until answered"]);
    expect(settledSays(o, agreed, counted(agreed, 95_000))).toContain('Not settled, because a plain yes doesn\'t answer it: the field "Opted out".');
    expect(optOutWarnings(agreed, counted(agreed, 95_000)).join("\n")).toContain('over a tenth of them each, left out and not confirmed by a person yet: the field "Opted out": yes for 90,000 of 500,000 people (18%)');
    for (const [said, left] of [["also Opted out", ["dnc", "big"]], ["without Opted out", ["dnc"]]] as const) {
      const now = settle(o, said);
      expect([said, out(now), optOutWarnings(now, counted(now, 95_000))]).toEqual([said, [...left], []]);
    }
    // A tenth itself, or a client of under a hundred, isn't one.
    expect(standing(large(field("big", "boolean", 50_000, "Opted out"))).open).toEqual([]);
    expect(standing({ ...of(field("big", "boolean", 60, "Opted out")) }).open).toEqual([]);
  });

  test("each way onto a list has to say it, and a name that calls it a draft makes a question of it", () => {
    const either = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "Or", items });
    const guess = (name: string, filter: unknown) => list("x", name, filter).guess;
    expect(guess("Quiet", either(person("dnc", "True"), SAID))).toBe("out");
    expect(guess("Opted out", either(person("dnc", "True"), person("vip", "True")))).toBe("check");
    expect(guess("Quiet", and(either(person("dnc", "True"), SAID), person("vip", "True")))).toBe("out");
    for (const name of ["Opt-outs (draft)", "Test - Opt-outs"]) expect([name, guess(name, person("dnc", "True"))]).toEqual([name, "check"]);
  });
});

describe("one answer settles the whole list", () => {
  const base = () => of(list("n7", "Nurture 7", src("a")), list("un", "Unsubscribed", SAID), field("lead", "text", { New: 400, Open: 31, "Do Not Contact": 12 }), field("vip", "boolean", 3), field("src", "text", { "a, b": 1, b: 2 }));

  test("a yes keeps each one exactly: its id, name, filter and values, and which values are fine", () => {
    const o = settle(base());
    expect(o.settled).toMatchObject({ by: "dana", items: [{ id: "n7", name: "Nurture 7", filter: src("a"), out: false }, { id: "un", filter: SAID, out: true }, { id: "lead", out: true, fine: ["New", "Open"], values: [{ value: "New" }, { value: "Open" }, { value: "Do Not Contact" }] }, { id: "vip", out: false }, { id: "src", out: false }] });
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
    // Clay counts a no and an empty field as one, so no answer can leave out a "no".
    for (const answer of ["also Speaker except yes", "also Speaker when no"]) expect(() => settle(base(), answer)).toThrow('Clay counts a "no" in the field "Speaker" and an empty one as the same');
    expect(standing(settle(of(field("dnc", "number", {}), { ...field("dnc", "number", {}, "Opt outs"), id: "n", values: [{ value: 0, count: 3 }, { value: 2, count: 1 }] }), "only n except 0")).outs[0]!.filter).toMatchObject({ combinationMode: "Or", items: [{ operator: "LessThan", value: 0 }, { operator: "GreaterThan", value: 0 }] });
    // What a person refused though it looks like one stays named.
    expect(page(settle(base(), "without Unsubscribed"))[1]).toBe('4 other lists, settled by dana on 2026-12-20, among them "Unsubscribed" (10 people), which a person said isn\'t one.');
    const none = settle(base(), "none: nobody was ever emailed");
    expect([out(none), gate(none)]).toEqual([[], ""]);
  });

  test("several values are one condition each, whatever the field's type: Clay's help gives a list to ContainAny alone", () => {
    const held = { Fine: 9, Good: 8, Stop: 2, Never: 1 };
    expect(conditions(settle(of(field("f", "text", held, "Speaker")), "also Speaker except Fine, Good"), "f")).toEqual([["NotEmpty"], ["NotEqual", "Fine"], ["NotEqual", "Good"]]);
    expect(conditions(settle(of(field("f", "select", held, "Speaker")), "also Speaker except Fine, Good"), "f").sort()).toEqual([["Equal", "Never"], ["Equal", "Stop"]]);
    expect(conditions(settle(of(field("f", "select", held, "Speaker")), "also Speaker"), "f")).toHaveLength(4);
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
  const UN = list("un", "Unsubscribed", SAID, 40);
  const LEAD = field("lead", "text", { New: 400, "Do Not Contact": 12 });
  const VIP = field("vip", "boolean", 0);
  const FLAG = list("fl", "Flagged", and(person("flag", "True")));
  const settled = settle(of(N7, UN, LEAD, VIP, FLAG));
  const refusedLead = settle(of(N7, UN, LEAD, VIP, FLAG), "without Lead Status");
  const CASES: Array<[string, OptOuts, OptOutItem[], string[], string]> = [
    ["nothing", settled, [N7, UN, LEAD, VIP, FLAG], ["un", "lead"], ""],
    ["more people on a list that is left out, and fewer on one that isn't", settled, [{ ...N7, count: 2 }, { ...UN, count: 43 }, LEAD, VIP, FLAG], ["un", "lead"], ""],
    ["a silenced list renamed", settled, [list("n7", "Legal: do not contact", src("a")), UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": it is called "Legal: do not contact" now; nobody is left out for it until a person answers. In all 7 of 100 people (7%) are left out. 2 other lists, settled on 2026-12-20'],
    ["renamed to something harmless", settled, [list("n7", "Nurture 8", src("a")), UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": it is called "Nurture 8" now; not left out.'],
    ["a new list", settled, [N7, UN, LEAD, VIP, FLAG, list("x", "Webinar", src("w"))], ["un", "lead"], '"Webinar" is new (10 people, where "Source" is "w"); not left out.'],
    ["a new list that looks like it", settled, [N7, UN, LEAD, VIP, FLAG, list("x", "Never emailed", src("w"))], ["un", "lead"], '"Never emailed" is new (10 people, where "Source" is "w"); nobody is left out for it until a person answers.'],
    ["a new list whose people are all left out already", settled, [N7, UN, LEAD, VIP, FLAG, list("x", "Opted out EU", and(person("src", "Equal", "Opted out"), person("vip", "True")))], ["un", "lead"], ""],
    ["a new field", settled, [N7, UN, LEAD, VIP, FLAG, field("dnc", "boolean", 2)], ["un", "lead", "dnc until answered"], 'The field "Do Not Contact" is new (yes for 2 people); left out until a person answers.'],
    ["another filter", settled, [list("n7", "Nurture 7", src("z")), UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": its filter changed: it was "Source" is "a", and is "Source" is "z"; not left out.'],
    ["another filter on a list that is left out: both", settled, [N7, list("un", "Unsubscribed", src("z"), 40), LEAD, VIP, FLAG], ["un", "was", "lead"], '"Unsubscribed": its filter changed: it was "Source" is "Opted out", and is "Source" is "z"; left out.'],
    ["a new value in a field that is left out", settled, [N7, UN, field("lead", "text", { New: 400, "Do Not Contact": 12, "Consent granted": 5 }), VIP, FLAG], ["un", "lead"], 'The field "Lead Status": a new value: "Consent granted" (5); left out.'],
    ["a harmless new value in a field a person refused", refusedLead, [N7, UN, field("lead", "text", { New: 400, "Do Not Contact": 12, Won: 5 }), VIP, FLAG], ["un"], 'New values in fields that aren\'t opt-outs, where nobody is left out for them: "Lead Status": "Won" (5).'],
    ["one that looks like it there", refusedLead, [N7, UN, field("lead", "text", { New: 400, "Do Not Contact": 12, "Opted out": 5 }), VIP, FLAG], ["un", "lead until answered"], 'The field "Lead Status": a new value: "Opted out" (5); left out until a person answers.'],
    ["the first yes in a yes/no field that isn't one", settled, [N7, UN, LEAD, field("vip", "boolean", 4), FLAG], ["un", "lead"], 'New values in fields that aren\'t opt-outs, where nobody is left out for them: "Speaker": yes (4).'],
    ["a list that grew a lot", settled, [{ ...N7, count: 25 }, UN, LEAD, VIP, FLAG], ["un", "lead"], '"Nurture 7": it grew from 10 to 25; not left out.'],
    ["a list that emptied out", settled, [N7, { ...UN, count: 0 }, LEAD, VIP, FLAG], ["un", "lead"], '"Unsubscribed" holds 0 now, and held 40 when it was agreed. Accept the map again only if that is right'],
    ["a list that is gone", settled, [N7, LEAD, VIP, FLAG], ["was", "lead"], '"Unsubscribed": it is no longer in Clay; who it held (40 people) stays left out.'],
    ["a field that is gone", settled, [N7, UN, VIP, FLAG], ["un"], 'the field "Lead Status" (12 people) is no longer in Clay, so it leaves nobody out. To keep leaving them out, save an audience in Clay that holds them and answer "also <its name>".'],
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
      // The page asks about exactly what the gate names. One yes ends it, but for a list Greenware can't tell of: that takes the answer the page has for it.
      const lines = optOutLines(now, entries(now), "");
      expect(Boolean(lines[0]!.ask)).toBe(Boolean(says));
      if (says) {
        const doubt = standing(now).open.length > 0;
        expect(lines[0]!.ask!.options.includes("right as shown; without the rest")).toBe(doubt);
        if (doubt) expect(gate(later(settle(now), ...items))).toContain("until a person answers");
        const agreed = later(settle(now, doubt ? "right as shown; without the rest" : undefined), ...items);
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

  test("whoever is no longer left out comes before anything new, on the page and at the gate", () => {
    const now = later(settled, list("n7", "Legal: do not contact", src("a")), { ...UN, count: 3 }, LEAD, VIP, FLAG, field("dnc", "boolean", 2));
    for (const said of [gate(now), page(now)[0]!]) {
      const at = ['"Unsubscribed" holds 3 now, and held 40', '"Nurture 7": it is called', 'he field "Do Not Contact" is new'].map((x) => said.indexOf(x));
      expect([at, at.includes(-1)]).toEqual([[...at].sort((x, y) => x - y), false]);
    }
  });

  test("a related field that turns up later is on the page, and no gate holds a play for it", () => {
    const related = (name: string) => ({ ...field("rel", "related", {}, name), values: undefined, count: null, failed: "Clay never gives the values of some kinds of field (a list, a related field, a source or a sync status)", unlisted: true as const });
    const now = later(settled, N7, UN, LEAD, VIP, FLAG, related("Company"));
    expect(gate(now)).toBe("");
    expect(page(now).join("\n")).toContain('the field "Company"');
    expect(gate(later(settled, N7, UN, LEAD, VIP, FLAG, related("Do not contact list")))).toContain('answer "without Do not contact list"');
  });

  test("one value of a dropdown is inside everybody who has a value that isn't fine", () => {
    const wide = [and(person("sel", "NotEqual", null), person("sel", "NotEqual", "Email"))];
    for (const [value, inside] of [["Unsubscribed", true], ["Email", false], ["", false], [null, false]] as const) expect([value, covers(wide, and(person("sel", "Equal", value)))]).toEqual([value, inside]);
  });

  test("a list left out as it was can be let back in by the id it is shown with", () => {
    const now = later(settled, N7, LEAD, VIP, FLAG);
    const id = /\[(was-[0-9a-f]{8})\]/.exec(page(now)[0]!)![1]!;
    expect(out(settle(now, `without ${id}`))).toEqual(["lead"]);
  });

  test("new, renamed and refiltered ones come first and are never cut; so are new values; lists that grew can be", () => {
    const status = (i: number, more: Record<string, number> = {}) => ({ ...field("lead", "text", { "Do Not Contact": 1, ...more }), id: `s${i}`, name: `Status ${i}` });
    const grew = Array.from({ length: 8 }, (_, i) => list(`g${i}`, `Grows ${i}`, src(`g${i}`)));
    const was = settle(of(N7, ...grew, ...Array.from({ length: 12 }, (_, i) => status(i))));
    const lists = Array.from({ length: 9 }, (_, i) => list(`x${i}`, `Webinar ${i}`, src(`w${i}`)));
    const said = gate(later(was, ...Array.from({ length: 12 }, (_, i) => status(i, { Chile: 3 })), list("n7", "Nurture 7", src("z")), ...lists, ...grew.map((x) => ({ ...x, count: 90 })), field("no", "text", { Ja: 2 }, "Kein Interesse")));
    const order = ['"Nurture 7": its filter changed', ...lists.map((x) => `"${x.name}" is new`), 'The field "Kein Interesse" is new (values "Ja" (2)); not left out', 'The field "Status 0": a new value: "Chile" (3); left out', 'The field "Status 11": a new value: "Chile" (3); left out', '"Grows 0": it grew from 10 to 90', "And 3 more that grew"].map((x) => said.indexOf(x));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect(said).not.toContain('"Grows 5"');
  });
});

describe("a field with many values", () => {
  const steps = (k: number, more: Record<string, number> = {}) => Object.fromEntries([...Array.from({ length: k }, (_, i) => [`Step ${i}`, 1]), ...Object.entries(more)]);
  test("is listed whatever its size when a value looks like it, and named with how many it has when none does", () => {
    const o = of(field("lead", "text", steps(30, { "Do Not Contact": 10 })), field("src", "text", steps(30)), field("rule", "number", { 1: 5, 9: 2 }, "Contact rule"), { ...field("at", "date", {}, "Abmeldedatum"), values: undefined, count: 3, plain: "date" });
    expect(page(o)[0]).toContain('the field "Lead Status" (left out: "Do Not Contact" (10); fine: "Step 0" (1), ');
    expect(page(o)[1]).toBe('People, not left out unless you say so.\nFields, with every value:\n  "Contact rule": "1" (5) and "9" (2).\nDates: "Abmeldedatum" (3).\nNot shown, too many values (how many each has): "Source" 30. --values "<field>" lists them.');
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
    expect(page(of(long))[0]).toContain('the field "Lead Status" (301 different values; left out: only "Do Not Contact" (10); the others aren\'t shown, and --values lists them)');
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
  expect(page(o)[0]).toContain('the field "Status" (companies) [companies:status]');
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
    for (const said of ["also Unsubscribe Status", "only Unsubscribe Status"]) expect(() => settle(o, said)).toThrow("couldn't be read, so it can't be settled yet");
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

describe("a yes settles no value that nobody was told of", () => {
  const held = (common: Record<string, number>, own: number, from = 0) => ({ ...common, ...Object.fromEntries(Array.from({ length: own }, (_, i) => [`note ${i + from}`, 1])) });
  const fact = (o: OptOuts, key: string) => optOutLines(o, entries(o), "").find((x) => x.key === `never_contact.${key}`)?.says ?? "";

  test("a field of up to 25 values shows all of them on a line of its own; any other is named with how many it has, the shortest first", () => {
    const o = of(field("mail", "text", held({}, 4000), "Email"), field("src", "text", held({ Partner: 5, "Asked us to stop": 1 }, 23)), field("lead", "text", held({ Partner: 900 }, 25)), field("vip", "boolean", 2), { ...field("at", "date", {}, "Met on"), values: undefined, count: 3, plain: "date" }, list("n", "Nurture", src("a")));
    const [head, title, source, speaker, dates, long, lists, ...more] = fact(o, "people").split("\n");
    expect([head, title, more]).toEqual(["People, not left out unless you say so.", "Fields, with every value:", []]);
    expect(source).toStartWith('  "Source": "Partner" (5), "Asked us to stop" (1), "note 0" (1), ');
    for (let i = 0; i < 23; i++) expect(source).toContain(`"note ${i}" (1)`);
    expect([speaker, dates, long, lists]).toEqual(['  "Speaker": yes (2).', 'Dates: "Met on" (3).', 'Not shown, too many values (how many each has): "Lead Status" 26, "Email" 4,000. --values "<field>" lists them.', 'Lists: "Nurture".']);
    expect(unshownFields(o, "people")).toEqual([["Not shown, too many values", "Lead Status"]]);
    expect(fact(o, "yes")).toBe('Your answer also says that whatever you don\'t name of these 6 lists and fields isn\'t an opt-out. In 2 fields you haven\'t seen every value; --values "<field>" lists them. Greenware found no other opt-out it recognises there, and it can miss one. Later values there are named only if it recognises them.');
    // Every value is shown, so there is nothing to look up.
    expect(fact(of(field("src", "text", { a: 3, b: 2 })), "yes")).not.toContain("--values");
  });

  test("the sentence above the yes has the number the yes then settles", () => {
    const o = of(field("dnc", "boolean", 4), list("n", "Nurture", src("a")), field("src", "text", held({}, 50)), field("vip", "boolean", 1), list("lost", "Legal hold", null));
    const now = settle(o);
    expect(fact(o, "yes")).toStartWith("A yes also says that the other 3 lists and fields aren't opt-outs. In 1 field you haven't seen every value");
    expect(settledSays(o, now, entries(now))).toContain("and 3 aren't opt-outs.");
    // What couldn't be read is left out meanwhile, but no plain yes answers it.
    expect(fact(of(list("lost", "Unsubscribed", null), field("vip", "boolean", 1), field("src", "text", { a: 1 })), "yes")).toStartWith("Your answer also says that whatever you don't name of these 2");
    // Settled, with nothing new: no yes is asked for, so nothing is said of one.
    expect(fact(now, "yes")).toBe("");
  });

  test("a field with more values than Clay gives is never said to be no opt-out, and is one quiet line at the gate", () => {
    const long = { ...field("src", "text", held({ Partner: 900 }, 200)), partly: true };
    const o = of(field("dnc", "boolean", 4), long);
    expect(fact(o, "people")).toContain('"Source" 201 or more, not all read.');
    expect(fact(o, "yes")).toEndWith('"Source" has more values than Clay gives, so no yes covers the rest.');
    expect(fact(o, "yes")).not.toContain("A yes also says");
    const now = settle(o);
    expect(settledSays(o, now, entries(now))).toBe("This also settled 1 opt-out list or field: 1 leaves out 7 of 100 people (7%). Not settled, because Clay gives no more of their values: the rest of \"Source\".");
    expect([gate(now), optOutNote(now)]).toEqual(["", 'Not all values of the field "Source" could be read, so Greenware can\'t say whether one of them is an opt-out']);
    expect(out(now)).toEqual(["dnc"]);
    expect(fact(now, "partly")).toContain("Not all values of the field");
    expect(optOutNote(o)).toBeNull();
  });

  test("a new value in a field whose values were all shown is named, whatever it says, and holds nobody", () => {
    const was = settle(of(field("dnc", "boolean", 4), field("src", "text", { Chile: 3, Peru: 2, Spain: 1 })));
    const now = later(was, field("dnc", "boolean", 4), field("src", "text", { Chile: 3, Peru: 2, Spain: 1, "Bitte nicht mehr": 2, Cuba: 1 }));
    expect(gate(now)).toContain('New values in fields that aren\'t opt-outs, where nobody is left out for them: "Source": "Bitte nicht mehr" (2) and "Cuba" (1).');
    expect(out(now)).toEqual(["dnc"]);
    expect(gate(later(settle(now), ...now.items))).toBe("");
    // Seen whole then and now, so the next one is named too.
    expect(gate(later(settle(now), now.items[0]!, field("src", "text", { Chile: 3, Peru: 2, Spain: 1, "Bitte nicht mehr": 2, Cuba: 1, Nein: 1 })))).toContain('"Source": "Nein" (1)');
    // One whose values were only counted stays quiet, as the page said it would.
    const long = settle(of(field("dnc", "boolean", 4), field("src", "text", held({ Partner: 900 }, 30))));
    expect(gate(later(long, field("dnc", "boolean", 4), field("src", "text", held({ Partner: 900, Cuba: 4 }, 30))))).toBe("");
  });

  test("new values are one line at the gate that names every field, each with its first three", () => {
    const fields = (more: Record<string, number>) => Array.from({ length: 8 }, (_, i) => ({ ...field("src", "text", { a: 1, ...more }), id: `f${i}`, name: `Field ${i}` }));
    const was = settle(of(field("dnc", "boolean", 4), ...fields({})));
    const said = gate(later(was, field("dnc", "boolean", 4), ...fields({ b: 6, c: 5, d: 4, e: 3, ["f".repeat(50)]: 9 }), list("w", "Webinar", src("w"))));
    expect(said.indexOf('"Webinar" is new')).toBeLessThan(said.indexOf("New values in fields"));
    for (let i = 0; i < 8; i++) expect(said).toContain(`"Field ${i}": "${"f".repeat(39)}…" (9), "b" (6) and "c" (5), and 2 more`);
    // The page has each of them whole.
    expect(page(later(was, field("dnc", "boolean", 4), ...fields({ b: 6, c: 5, d: 4, e: 3 })))[0]).toContain('"Field 7": "b" (6), "c" (5), "d" (4) and "e" (3)');
  });
});

test("a field with one very long value says that is why its values aren't shown", () => {
  const o = of(field("src", "text", { Partner: 5, Fair: 3, ["a note ".repeat(40)]: 1 }), field("lead", "text", Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`Step ${i}`, 1]))));
  const people = page(o).find((x) => x.startsWith("People"))!;
  expect(people).toContain('\nNot shown, too many values (how many each has): "Lead Status" 30. --values "<field>" lists them.');
  expect(people).toContain('\nNot shown, a value of over 200 characters (how many each has): "Source" 3. --values "<field>" lists them.');
  expect(unshownFields(o, "people")).toEqual([["Not shown, too many values", "Lead Status"], ["Not shown, a value of over 200 characters", "Source"]]);
});

describe("more than half the client", () => {
  const es = (x: OptOuts, k: number) => optOutEntries(x, { count: () => k, like: () => [] }, names, () => []);
  const asks = (held: Record<string, number>, name = "Unsubscribe Status") => {
    const o = { ...of(field("un", "text", held, name)), totals: { people: 40, companies: 5 } };
    return { o, ask: optOutLines(o, es(o, 40), "")[0]!.ask! };
  };
  test("it offers no value to let back in: the values are on the page, and the person types the ones that are fine", () => {
    for (const held of [{ "Unsubscribed by email": 30, "Do not call": 10 }, { Subscribed: 38, Global: 2 }] as Record<string, number>[]) expect(asks(held).ask).toMatchObject({ options: ["right as shown"], open: true });
    // It is dropped by its name only where somebody else is still left out, and nobody else holds the same people.
    const o = { ...of(field("un", "text", { Subscribed: 38, Global: 2 }, "Unsubscribe Status"), field("dnc", "boolean", 4), list("same", "Do not contact", and(person("dnc", "True")), 4)), totals: { people: 40, companies: 5 } };
    const { ask } = optOutLines(o, es(o, 40), "")[0]!;
    expect(ask!.options).toEqual(["right as shown", "without Unsubscribe Status"]);
    expect(out(settle(o, ask!.options[1]))).toEqual(["dnc", "same"]);
  });
  test("a value can be typed whatever is in it, and a name that would read as something else by its id", () => {
    for (const value of ["Subscribed; newsletter", "a, b", "$HOME `id`", "it's fine", "x except y"]) {
      const { o } = asks({ [value]: 38, Global: 2 });
      expect(conditions(settle(o, `also Unsubscribe Status except "${value}"`), "un")).toEqual([["NotEmpty"], ["NotEqual", value]]);
    }
    for (const name of ["Opted out; old", 'Opted out "EU"', "Opted out except EU"]) {
      const { o } = asks({ Fine: 38, Global: 2 }, name);
      expect(optOutLines(o, es(o, 40), "")[0]!.says).toContain("[un]");
      expect(conditions(settle(o, "also un except Fine"), "un")).toEqual([["NotEmpty"], ["NotEqual", "Fine"]]);
    }
  });
  test("a question that nobody answered is asked again", () => {
    const list40 = (count: number) => list("un", "Unsubscribed", SAID, count);
    const was = { ...settle({ ...of(list40(10)), totals: { people: 40, companies: 5 } }) };
    const now = { ...later(was, list40(30)), totals: { people: 40, companies: 5 } };
    expect(asksHalf(now, es(now, 30))).toBe(true);
    expect(settleOptOuts(now, "right as shown", (i) => i, bad, "dana", "2026-12-21", undefined)!.settled!.most).toEqual([]);
  });
});

describe("a page that stays short", () => {
  const cut = (id: string, country: string, size: number | null) => list(id, size ? `${country} - under ${size}` : country, and(company("country", "Equal", country), ...(size ? [company("size", "LessThan", size)] : [])), 5, "companies");
  test("company lists whose name only repeats their filter are one count that says what it holds", () => {
    Object.assign(NAMES, { country: "Country", size: "Employee Count" });
    const o = of(field("vip", "boolean", 1), cut("a", "Germany", 200), cut("b", "Canada", 200), cut("c", "Chile", 200), cut("d", "Chile", null), list("e", "Partners", and(company("country", "Equal", "Peru"), company("size", "LessThan", 50)), 5, "companies"));
    const line = optOutLines(o, entries(o), "");
    expect(line.find((x) => x.key === "never_contact.companies")!.says).toBe('Companies, not left out unless you say so.\nLists: "Chile", "Partners", and 3 whose name only repeats their filter (3 by "Country" and "Employee Count"; --details names them).');
    for (const name of ["Germany - under 200", "Canada - under 200", "Chile - under 200"]) expect(line[0]!.evidence).toContain(`"${name}"`);
    // Every one of them is named at the gate all the same when it is new.
    expect(gate(later(settle(o, "also Speaker"), ...o.items, cut("f", "Peru", 200)))).toContain('"Peru - under 200" (companies) is new');
  });

  test("a list whose name says the opposite of its filter is named, and one that asks for a blank value repeats it", () => {
    Object.assign(NAMES, { country: "Region", size: "Employee Count" });
    const by = (id: string, name: string, ...conditions: unknown[]) => list(id, name, and(...conditions), 5, "companies");
    const is = (name: string) => company("country", "Equal", name);
    const plain = [by("a", "Austria", is("Austria")), by("b", "Chile", is("Chile")), by("c", "Peru", is("Peru"))];
    const said = (...more: OptOutItem[]) => page(of(field("vip", "boolean", 1), ...plain, ...more)).find((x) => x.startsWith("Companies"))!;
    for (const [name, filter] of [["No Austria", is("Austria")], ["Missing Austria", is("Austria")], ["Only Austria", is("Austria")], ["Over 200", company("size", "LessThan", 200)], ["Under 200", company("size", "GreaterThan", 200)], ["Austria", company("country", "NotEqual", "Austria")], ["Region", company("country", "Empty")]] as const) expect([name, said(by("x", name, filter), by("y", `${name} `, filter), by("z", ` ${name}`, filter)).includes(`"${name}"`)]).toEqual([name, true]);
    const blank = ["No Region", "Missing Region", "Region missing"].map((name, k) => by(`n${k}`, name, company("country", "Empty")));
    expect(said(...blank)).toContain('6 whose name only repeats their filter (6 by "Region"');
  });

  test("the same people are shown once, and one name can't let them back in while the other holds them", () => {
    const o = of(list("oo", "Email opt-outs", and(person("dnc", "True")), 4), field("dnc", "boolean", 4), list("sub", "Unsubscribed EU", and(person("dnc", "True"), person("src", "Equal", "EU")), 2));
    expect(page(o)[0]).toContain('because a field or a filter says so: "Email opt-outs" and the field "Do Not Contact" (the same 4 people, where "Do Not Contact" is true); "Unsubscribed EU" (2 people, already on the others).');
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
    expect(first!.ask).toEqual({ question: expect.stringContaining('That is more than half of the client\'s people, and the field "Unsubscribe Status" alone leaves out 40. Is that right, or are some of these no opt-out?'), options: ["right as shown"], open: true });
    expect(optOutWarnings(o, es(o, 40))[0]).toContain("leaves out 40 of 40 people on the one that says so, more than half");
    const was = settle(o, "also Unsubscribe Status except Subscribed");
    expect(optOutWarnings(was, es(was, 2))).toEqual([]);
    expect(optOutWarnings(was, es(was, 21))[0]).toContain("That is more than half of the client's people. Is that right");
    expect(overHalf(was, es(was, 21))).toEqual(["people"]);
    expect(optOutWarnings({ ...was, settled: { ...was.settled!, most: ["people"] } }, es(was, 21))).toEqual([]);
  });

  test("a yes says what it settled", () => {
    const o = of(field("dnc", "boolean", 4), field("vip", "boolean", 1), list("n", "Nurture", src("a")), list("lost", "Legal hold", null));
    const now = settle(o);
    expect(settledSays(o, now, entries(now))).toBe('This also settled 3 opt-out lists and fields: 1 leaves out 7 of 100 people (7%), and 2 aren\'t opt-outs. Not settled, because Clay couldn\'t be read: "Legal hold".');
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
    expect(lines(f)[0]!.says).toContain('the field "Lead Status" (left out: "Do Not Contact" (3); fine: "New" (37))');
    expect(lines(f)[1]!.says).toBe('People, not left out unless you say so.\nFields, with every value:\n  "Source": "web" (29) and "fair" (11);\n  "Nickname": empty.\nDates: "Last Contacted" (40).\nNot shown, too many values (how many each has): "Email" 40, "Bio" 40, "Score" 40. --values "<field>" lists them.\nLists: "Webinar".\nMade by Greenware: "[GREENWARE] score".');
    expect(lines(f)[2]!.says).toStartWith('Companies, not left out unless you say so.\nFields, with every value:\n  "Active Customer": yes (8);\n');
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
    expect(() => accept(f, { never_contact: "also Bio" })).toThrow("that leaves out 40 of 40 people, more than half. Nothing was saved.");
    accept(f, { never_contact: "also Bio (leaves out 40 of 40 people)" });
    await recheckAudienceMap(f, "acme", {});
    expect(never(f).cut!.count).toBe(40);
    expect(audienceMapWarnings(map(f))).toEqual([]);
  });

  test("a value that turned up between the page and the yes stops the yes", async () => {
    const { f, clay } = await read(withFields());
    clay.edit((w) => { w.records.people[0]!.fields.audf_lead = "Legal request"; });
    expect(() => accept(f)).toThrow(/Now: Never contact: .*"Legal request" \(1\)/);
    expect(map(f).optOuts!.settled).toBeUndefined();
  });

  test("so does one that is only counted among \"more values\"", async () => {
    const w = withFields();
    for (const r of w.records.people) if (r.id <= 37) r.fields.audf_lead = `Step ${Math.min(r.id, 29)}`;
    const { f, clay } = await read(w);
    expect(lines(f)[0]!.says).toContain("and 4 more values (4)");
    const last = Array.from({ length: 28 }, (_, k) => `Step ${k + 1}`).find((x) => !lines(f)[0]!.says.includes(`"${x}"`))!;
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
    const said = "Greenware compares how many are on a list, not who: when as many people leave it as join it, nothing says so. Nor can it tell somebody whose date was set back from somebody who aged out. On a list of over 20,000 that also holds between your reading this and your yes (never contact).";
    expect(JSON.stringify(audiencesPart.section(f, "acme"))).not.toContain("over 20,000");
    const m = JSON.parse(readFileSync(path, "utf8"));
    m.entries.find((e: { key: string }) => e.key === "never_contact").cut.count = 20_001;
    writeFileSync(path, JSON.stringify(m));
    expect(audiencesPart.section(f, "acme")!.facts.filter((x) => x.key === "totals").map((x) => x.says)).toEqual([said]);
  });
});

/** The same numbers for the same seed. */
const dice = (seed: number) => () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32);
const NAMED_LIKE = ["Do not contact", "Kein Interesse", "Unsubscribe Status", "Lead Status", "Abmeldedatum", "Contact rule", "Region", "Nurture", "配信停止", "Legal", "Notes", "Never emailed"];
const HELD = ["Do Not Contact", "Opted out", "New", "Chile", "Subscribed", "No", "Kein Interesse", "Customer"];
/** A client nobody designed: lists and fields with any name, type and size, the same ids on people and companies, and reads that fail. */
function randomClient(seed: number): { w: FakeWorkspace; lost: Set<string>; never: Set<string> } {
  const next = dice(seed);
  const one = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const w = messyWorkspace({ audiences: [], fails: [] });
  const lost = new Set<string>();
  /** Fields of a kind whose values Clay never gives. */
  const never = new Set<string>();
  for (const [entity, make] of [["people", person], ["companies", company]] as const) {
    const fields = Array.from({ length: 7 }, (_, i) => ({ id: `f${i}`, name: `${one(NAMED_LIKE)} ${entity[0]}${i}`, dataType: one(["text", "text", "select", "boolean", "number", "date", "list"]), size: one([0, 1, 4, 9, 20, 35]) }));
    w.fields[entity] = [w.fields[entity]![0]!, ...fields.map(({ size: _size, ...x }) => x)];
    for (const r of w.records[entity]) for (const x of fields) r.fields[x.id] = !x.size ? null : x.dataType === "boolean" ? r.id % (x.size + 1) === 0 : x.dataType === "number" ? r.id % x.size : x.dataType === "date" ? "2026-01-01" : r.id % x.size < 4 ? HELD[(r.id % x.size) + x.size % 5] : `Note ${r.id}`;
    for (const x of fields) if (x.dataType === "list") never.add(x.name);
    const asks = (x: (typeof fields)[number]) => (x.dataType === "boolean" ? make(x.id, "True") : x.dataType === "select" ? make(x.id, "NotEqual", "Chile") : make(x.id, one(["NotEmpty", "Empty"])));
    const asked = fields.filter((x) => x.dataType !== "list");
    for (let i = 0; i < 4; i++) w.audiences.push(aud(`${entity[0]}${i}`, `${one(NAMED_LIKE)} list ${entity[0]}${i}`, next() < 0.15 ? and() : and(asks(one(asked)), asks(one(asked))), entity));
    const fail = (call: string, ...names: string[]) => (w.fails!.push(call), names.forEach((x) => lost.add(x)));
    if (next() < 0.25) fail(`audiences fields list --entity-type ${entity}`, ...w.fields[entity]!.map((x) => x.name));
    else for (const x of fields) if (next() < 0.2 && !["boolean", "date", "list"].includes(x.dataType)) fail(`list-values ${x.id} --entity-type ${entity}`, x.name);
    // An empty filter holds every record, however many Clay says that is.
    for (const a of w.audiences.filter((x) => x.entityType === entity)) if (next() < 0.2) fail(one([`audiences get ${a.id}`, ...((a.filter as { items: unknown[] }).items.length ? [`--audience-id ${a.id}`] : [])]), a.name);
  }
  return { w, lost, never };
}

describe("on any client, every list and field Clay has is named, or named as unread, and nothing unread is settled", () => {
  for (const seed of [11, 23, 37, 41, 59]) {
    test(`client ${seed}`, async () => {
      const { w, lost, never } = randomClient(seed);
      const { f, clay } = await read(w);
      const shown = lines(f);
      const unread = shown.find((x) => x.key === "never_contact.unread")?.says ?? "";
      // The names behind a count of company lists are in --details.
      const others = shown.filter((x) => x.key !== "never_contact.unread").map((x) => x.says).join(" ") + shown[0]!.evidence;
      const everything = [...w.audiences.map((a) => ({ entity: a.entityType, kind: "audiences", name: a.name })), ...(["people", "companies"] as const).flatMap((entity) => w.fields[entity]!.map((x) => ({ entity, kind: "fields", name: x.name })))];
      for (const x of everything) {
        const whole = unread.includes(`the ${x.entity === "people" ? "people" : "company"} ${x.kind}`);
        expect([x.name, lost.has(x.name) || never.has(x.name) ? unread.includes(`"${x.name}"`) || whole : others.includes(`"${x.name}"`)]).toEqual([x.name, true]);
      }
      // Every value read is on the page, or in a line that says how many aren't and then in what the printed command lists.
      const yes = shown.find((x) => x.key === "never_contact.yes")!.says;
      for (const x of everything.filter((y) => y.kind === "fields" && !lost.has(y.name) && !never.has(y.name))) {
        const { id, dataType } = w.fields[x.entity]!.find((y) => y.name === x.name)!;
        const held = [...new Set(w.records[x.entity].map((y) => y.fields[id]).filter((v) => v !== null && v !== undefined && v !== ""))].map(String);
        if (dataType === "date" || dataType === "boolean" || !held.length) continue;
        // Its own line, or what is said of it in brackets where it is left out.
        const own = shown.flatMap((y) => y.says.split("\n")).find((l) => l.startsWith(`  "${x.name}": `));
        const long = shown.flatMap((y) => y.says.split("\n")).find((l) => l.startsWith("Not shown") && l.includes(`"${x.name}" `));
        const at = others.indexOf(`the field "${x.name}"`);
        const says = own ?? long ?? others.slice(at, others.indexOf(";", others.indexOf("fine: ", at)) + 1 || undefined);
        const seen = long ? 0 : held.filter((v) => says.includes(`"${v}"`)).length;
        expect([x.name, says, long ? long.includes(`"${x.name}" ${held.length}`) && held.length > 25 : seen === held.length || held.length > 25]).toEqual([x.name, says, true]);
        if (seen === held.length) continue;
        const listed = fieldValues(f, "acme", x.name);
        expect([x.name, listed.values.map((v) => String(v.value)).sort()]).toEqual([x.name, held.sort()]);
        expect(yes).toContain('--values "<field>" lists them');
      }
      // Whatever is said, only what was read is settled.
      const empty = (x: { entity: "people" | "companies"; name: string }) => w.records[x.entity].every((y) => (y.fields[w.fields[x.entity]!.find((z) => z.name === x.name)!.id] ?? "") === "");
      const plain = everything.find((x) => !lost.has(x.name) && !never.has(x.name) && x.kind === "fields" && !/^(?:Email|Company Name)$/.test(x.name) && !empty(x))!.name;
      try {
        accept(f, { never_contact: `also ${plain}` });
      } catch (e) {
        // Its own words leave out more than half, and it is asked once. What the page showed as unread refuses nothing.
        const again = /never_contact=([^"]*)"/.exec((e as Error).message)?.[1];
        expect([(e as Error).message, again]).toEqual([expect.stringContaining("more than half. Nothing was saved."), expect.stringContaining("(leaves out ")]);
        accept(f, { never_contact: again! });
      }
      // A list or related field whose name says nothing is settled as one nobody can read, never as one that was.
      const says = [...never].filter((name) => map(f).optOuts!.items.some((i) => i.name === name && i.guess !== "rest"));
      expect(map(f).optOuts!.settled!.items.filter((i) => lost.has(i.name) || says.includes(i.name) || (never.has(i.name) && (i.out || !i.failed)))).toEqual([]);
      const told = () => audienceMapWarnings(map(f)).filter((x) => x.startsWith("Opt-outs")).join(" ");
      const named = (text: string, name: string) => text.includes(`"${name}"`) || ["people", "companies"].some((t) => w.fields[t]!.some((x) => x.name === name) && text.includes(`The ${t === "people" ? "people" : "company"} fields couldn't be read`));
      for (const name of [...lost, ...says]) expect([name, named(told(), name)]).toEqual([name, true]);
      // Once Clay can be read, each of them is asked about, and only then can a yes end it.
      clay.edit((x) => { x.fails = []; });
      await recheckAudienceMap(f, "acme", {});
      for (const name of lost) if (!never.has(name)) expect([name, told().includes(`"${name}" can be read now`) || told().includes(`"${name}" (companies) can be read now`)]).toEqual([name, true]);
      const ask = lines(f)[0]!.ask;
      const rest = ask?.options.find((x) => x.includes("without the rest"));
      accept(f, rest || (ask && !ask.recommended) ? { never_contact: rest ?? "right as shown" } : {});
      await recheckAudienceMap(f, "acme", {});
      for (const name of says) expect([name, named(told(), name)]).toEqual([name, true]);
      // What can never be read is ended by its name alone, with the words the line gives.
      const words = /answer "((?:without [^"]+)+)"/.exec(told())?.[1];
      expect(Boolean(words)).toBe(says.length > 0);
      if (words) accept(f, { never_contact: words });
      await recheckAudienceMap(f, "acme", {});
      expect(told()).toBe("");
      expect(map(f).optOuts!.settled!.items.map((i) => i.name).sort()).toEqual(everything.map((x) => x.name).sort());
    });
  }
});

/** What the command prints, and the words a shell makes of each command in it. */
async function printed(f: Factory, more: Partial<Parameters<typeof audienceMapCommand>[2]> = {}): Promise<{ text: string; commands: string[][] }> {
  const out: string[] = [];
  const log = console.log;
  console.log = (s: string) => void out.push(...String(s).split("\n"));
  try {
    await audienceMapCommand(f, "acme", { accept: false, refresh: false, details: false, json: false, set: [], ...more }, () => {});
  } finally {
    console.log = log;
  }
  return { text: out.join(" ").replace(/\s+/g, " "), commands: out.map((l) => /^(?: +|next: )(gw (?:client|pause) .*)$/.exec(l)?.[1]).filter((l) => l !== undefined && !/<[^>]*>/.test(l)).map((l) => words(l!)) };
}
const words = (line: string): string[] => Bun.spawnSync(["sh", "-c", `gw() { printf '%s\\0' "$@"; }\n${line}`]).stdout.toString().split("\0").slice(0, -1);
/** Runs one as the command line would. */
async function runs(f: Factory, args: string[]): Promise<string> {
  const p = parseArgs("client audience map", SPECS["client audience map"]!, args.slice(3));
  return (await printed(f, { accept: p.bool("accept"), expect: p.str("expect"), values: p.str("values"), set: p.list("set") })).text;
}

describe("a client most of whom look opted out", () => {
  const most = () => {
    const w = withFields();
    w.fields.people!.push({ id: "audf_st", name: "Unsubscribe Status", dataType: "text" }, { id: "audf_note", name: "Account $Note; old", dataType: "text" });
    for (const r of w.records.people) Object.assign(r.fields, { audf_st: r.id > 6 ? "Subscribed; newsletter" : "Global", audf_note: r.id > 20 ? "ok" : `Note ${r.id}` });
    return w;
  };
  test("nothing is recommended, a plain yes leaves it open, and every command printed runs as pasted", async () => {
    const { f } = await read(most());
    const { text, commands } = await printed(f);
    expect(text).not.toContain("right as shown (recommended)");
    expect(text).toContain("never_contact has no recommended answer, and a plain yes leaves it open.");
    expect(text).toContain("Your answer also says that the other ");
    // Its values are there to pick from, and no exception is offered ready to paste.
    expect(text).toContain('"Subscribed; newsletter" (34) and "Global" (6)');
    expect(commands.some((c) => c.join(" ").includes(" except "))).toBe(false);
    expect(commands.some((c) => c.includes("--values"))).toBe(true);
    expect(commands.filter((c) => c.some((x) => x.startsWith("never_contact="))).map((c) => c.at(-1))).toEqual(["never_contact=right as shown", "never_contact=without Unsubscribe Status"]);
    cpSync(join(f.root, "clients"), join(f.root, "clients-kept"), { recursive: true });
    for (const c of commands) {
      cpSync(join(f.root, "clients-kept"), join(f.root, "clients"), { recursive: true });
      expect([c.join(" "), await runs(f, c)]).toEqual([c.join(" "), expect.stringMatching(/Saved acme's audience map|A number in brackets/)]);
      if (c.some((x) => x.startsWith("never_contact="))) expect(map(f).optOuts!.settled).toBeDefined();
    }
    cpSync(join(f.root, "clients-kept"), join(f.root, "clients"), { recursive: true });
    accept(f);
    expect(map(f).optOuts!.settled).toBeUndefined();
  });

  test("an answer of one's own that leaves out more than half is asked about once, with a command that says yes to it", async () => {
    const { f } = await read(withFields());
    const said = (() => { try { accept(f, { never_contact: "also Source" }); } catch (e) { return (e as Error).message; } return ""; })();
    expect(said).toStartWith("never_contact: that leaves out 40 of 40 people, more than half. Nothing was saved.");
    expect(map(f).optOuts!.settled).toBeUndefined();
    await runs(f, words(said.split("\n")[1]!.trim()));
    expect(never(f).cut!.count).toBe(40);
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f))).toEqual([]);
    // Less than half is saved at once, and so is more of a half that was agreed.
    accept(f, { never_contact: "also Webinar" });
    // The number it was asked with has to be the one it leaves out.
    const { f: other } = await read(withFields());
    expect(() => accept(other, { never_contact: "also Source (leaves out 21 of 40 people)" })).toThrow("that leaves out 40 of 40 people");
  });

  test("a field whose values were only counted can be named, and another answer can follow at once", async () => {
    const w = messyWorkspace({ audiences: [] });
    const person = w.records.people[0]!;
    w.records.people = Array.from({ length: 250 }, (_, i) => ({ ...person, id: i + 1, fields: { email: `p${i}@example.com`, audf_note: i < 60 ? `note ${i}` : null } }));
    w.fields.people = [{ id: "email", name: "Email", dataType: "text" }, { id: "audf_note", name: "Account Note", dataType: "text" }];
    const { f } = await read(w);
    accept(f, { never_contact: "also Account Note" });
    expect(never(f).cut!.count).toBe(60);
    accept(f, { never_contact: "also Email when p200@example.com" });
    expect(never(f).cut!.count).toBe(61);
  });

  test("--values lists every value of a field that the page only counts, and marks what looks like it", async () => {
    const w = most();
    w.records.people[0]!.fields.audf_note = "Kein Interesse";
    w.records.people[1]!.fields.audf_note = "Do not contact";
    const { f, clay } = await read(w);
    // The page has the command under the line that names the field.
    expect((await printed(f, {})).text).toMatch(/Not shown, too many values[^]*?lists them\. gw client audience map acme --values \S/);
    const { text } = await printed(f, { values: "audf_note" });
    expect(text).toStartWith('"Account $Note; old": 21 values. A number in brackets is how many people have it.');
    for (const v of ['"ok" (20)', '"Kein Interesse" (1)', '"Do not contact" (1) looks like an opt-out', '"Note 20" (1)']) expect(text).toContain(v);
    // As many as Clay gives.
    expect(clay.calls().at(-1)).toContain("--limit 24999");
    expect(clay.calls().filter((c) => c.includes("list-values") && c.includes("--entity-type people")).every((c) => c.includes("--limit 24999"))).toBe(true);
    await expect(printed(f, { values: "Nobody" })).rejects.toThrow("isn't a people or company field of acme");
    await expect(printed(f, { values: "audf_note", accept: true, expect: "x" })).rejects.toThrow("use it by itself");
    clay.edit((x) => { x.fails = ["list-values audf_note"]; });
    await expect(printed(f, { values: "audf_note" })).rejects.toThrow("Clay couldn't give the values");
  });
});

describe("what Clay's reference allows", () => {
  const withSelect = () => {
    const w = messyWorkspace({ audiences: [] });
    w.fields.people = [{ id: "email", name: "Email", dataType: "text" }, { id: "sel", name: "Contact Preference", dataType: "select" }, { id: "tags", name: "Tags", dataType: "list" }];
    for (const r of w.records.people) Object.assign(r.fields, { sel: r.id <= 3 ? "Do not contact" : r.id <= 5 ? "Unsubscribed" : r.id <= 30 ? "Email" : null });
    return w;
  };
  test("a select field is asked for everybody but the fine values, so one added later is left out, and a plan that names today's values isn't enough", async () => {
    const { f, clay } = await read(withSelect());
    expect(never(f).cut).toMatchObject({ count: 5, filter: { combinationMode: "And", items: [{ operator: "NotEqual", value: null }, { operator: "NotEqual", value: "Email" }] } });
    accept(f);
    expect(never(f).cut!.count).toBe(5);
    const plan = (combinationMode: "And" | "Or", ...items: unknown[]) => owedExclusions(map(f), { filters: [{ entityType: "people", filter: { type: "GroupOp", combinationMode, items } }], lists: [], leftIn: [] }).map((d) => d.entry.key).filter((x) => x === "never_contact");
    expect(plan("And", person("sel", "NotEqual", null), person("sel", "NotEqual", "Email"))).toEqual([]);
    expect(plan("And", person("sel", "NotEqual", null))).toEqual([]);
    expect(plan("Or", person("sel", "Equal", "Do not contact"), person("sel", "Equal", "Unsubscribed"))).toEqual(["never_contact"]);
    expect(plan("And", person("sel", "NotEqual", null), person("sel", "NotEqual", "Email"), person("sel", "NotEqual", "Unsubscribed"))).toEqual(["never_contact"]);
    // A value nobody had used yet is left out as well, once it is there.
    clay.edit((w) => { w.records.people[39]!.fields.sel = "Legal hold"; });
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f)).join(" ")).toContain('The field "Contact Preference": a new value: "Legal hold" (1); left out.');
    expect(never(f).cut!.count).toBe(6);
    // Clay not saying what it holds today changes nobody.
    clay.edit((w) => { w.fails = ["list-values sel"]; });
    await recheckAudienceMap(f, "acme", {});
    expect(never(f).cut!.count).toBe(6);
    expect(audienceMapWarnings(map(f)).join(" ")).toContain("couldn't be read; left out as before");
  });

  test("an empty select field can't be left out, and is asked about when it is filled in", async () => {
    const w = withSelect();
    for (const r of w.records.people) r.fields.sel = null;
    const { f, clay } = await read(w);
    expect(() => accept(f, { never_contact: "also Contact Preference" })).toThrow("holds no value yet that would mean it");
    accept(f, { never_contact: "none: nobody was ever emailed" });
    clay.edit((x) => { x.records.people[0]!.fields.sel = "Do not contact"; });
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f)).join(" ")).toContain('it was empty, and is filled in for 1 now: "Do not contact" (1); left out until a person answers');
  });

  test("a field whose values Clay never gives is said to be one, and ends with the person's word, not with another reading", async () => {
    const { f } = await read(withSelect());
    const unread = lines(f).find((x) => x.key === "never_contact.unread")!.says;
    expect(unread).toBe('Clay never gives the values of some kinds of field (a list, a related field, a source or a sync status), so nobody can tell whether one of these says it: the field "Tags"; not left out. If it doesn\'t, answer "without Tags"; if one does, save an audience in Clay for it.');
    expect(() => accept(f, { never_contact: "also Tags" })).toThrow("Clay never gives the values of some kinds of field (a list, a related field, a source or a sync status), so it can't be left out by itself; save an audience in Clay for who it says it of");
    await expect(printed(f, { values: "Tags" })).rejects.toThrow('Clay never gives the values of some kinds of field (a list, a related field, a source or a sync status), like "Tags"');
    accept(f);
    await recheckAudienceMap(f, "acme", {});
    // Nothing in its name says it, so the page says it once and no gate does.
    expect(audienceMapWarnings(map(f))).toEqual([]);
  });

  test("one whose name says it stays at the gate until a person lets it go by its name", async () => {
    const w = withSelect();
    w.fields.people!.find((x) => x.id === "tags")!.name = "Do not contact tags";
    const { f } = await read(w);
    accept(f);
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f)).join(" ")).toContain('answer "without Do not contact tags"');
    accept(f, { never_contact: "without Do not contact tags" });
    await recheckAudienceMap(f, "acme", {});
    expect(audienceMapWarnings(map(f))).toEqual([]);
  });

  test("opt-outs that Clay can't count are said to be uncounted at the gate, whatever the field", async () => {
    for (const type of ["text", "boolean", "number", "date"]) {
      const w = messyWorkspace({ audiences: [] });
      w.fields.people = [{ id: "opt", name: "Unsubscribed", dataType: type }];
      for (const r of w.records.people) r.fields.opt = type === "boolean" ? r.id < 5 : r.id < 5 ? (type === "number" ? 1 : type === "date" ? "2026-01-01" : "Yes") : null;
      const { f, clay } = await read(w);
      accept(f);
      expect([type, never(f).cut!.count, audienceMapWarnings(map(f))]).toEqual([type, 4, []]);
      clay.edit((x) => { x.fails = ["search-count --entity-type people --filter"]; });
      await recheckAudienceMap(f, "acme", {});
      expect([type, audienceMapWarnings(map(f)).join(" ")]).toEqual([type, expect.stringContaining("Clay couldn't count the people who opted out, so Greenware can't say how many a play has to leave out")]);
    }
  });
});

/** What stands first at a play's gate about the client's audience map. */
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
    const m = JSON.parse(readFileSync(path, "utf8"));
    for (const i of m.optOuts.settled.items) delete i.undated;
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

describe("a value added after the answer", () => {
  const opted = (type: string, more: Partial<FakeWorkspace> = {}) => {
    const w = messyWorkspace({ audiences: [], ...more });
    w.fields.people = [{ id: "email", name: "Email", dataType: "text" }, { id: "sub", name: "Email Subscription Status", dataType: type }];
    for (const r of w.records.people) r.fields.sub = r.id <= 9 ? "Unsubscribed" : r.id <= 20 ? "Subscribed" : null;
    return w;
  };
  const dnc = (w: FakeWorkspace) => { for (const r of w.records.people) if (r.id > 35) r.fields.sub = "Do not call"; };
  const optedOut = (f: Factory) => ({ name: "[GREENWARE] Opted out", entityType: "people", description: "Who opted out", query: "count from people where sub is not null", filter: never(f).cut!.filter });
  /** What Gate B warns of the people who opted out. */
  const owes = (f: Factory, play: Parameters<typeof notLeftOutLines>[1]) => notLeftOutLines(f, play, "B").filter((l) => l.tone === "warn" && /never contact|today's values/.test(l.text));
  /** A play whose plan leaves out exactly what the map says today. */
  const planned = (f: Factory, id: string, stage: "gate_a" | "build" | "document", published = false) => {
    const play = createPlay(f, "acme", "x", { id });
    savePlay(f, { ...loadPlay(f, play), deliverable: "workflow", stage });
    const dir = playDir(f, play);
    writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n| suppression | `[GREENWARE] Opted out` |\n");
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ fields: [], audiences: [optedOut(f)] }));
    if (published) writeFileSync(join(dir, "published.json"), JSON.stringify({ leavesOut: planLeavesOut(f, play) }));
    return loadPlay(f, play);
  };
  const TODAY = "For \"Email Subscription Status\" this leaves out only today's values. A value added later is contacted until the play is planned again.";

  for (const type of ["text", "select"]) {
    test(`a ${type} field: whoever gets it is left out by the map, and by a plan and a published play from before`, async () => {
      const { f, clay } = await read(opted(type));
      accept(f);
      const plan = never(f).cut!.filter;
      const live = planned(f, "p-live", "document", true);
      const built = planned(f, "p-built", "build");
      expect(JSON.stringify(lines(f))).not.toContain("only today's values");
      clay.edit(dnc);
      await recheckAudienceMap(f, "acme", {});
      expect(never(f).cut!.count).toBe(14);
      expect(never(f).cut!.filter).toEqual(plan);
      expect(first(f)).toContain('a new value: "Do not call" (5); left out');
      expect(playsWithoutOptOuts(f, "acme")).toEqual({ published: [], pastGateA: [], refused: [], today: [], others: {} });
      for (const play of [live, built]) expect(owes(f, play)).toEqual([]);
    });
  }

  for (const notNull of ["refused", "nobody"] as const) {
    test(`a dropdown where Clay takes "isn't null" for ${notNull === "refused" ? "an error" : "something else"} is asked for today's values, which the page and both gates say`, async () => {
      const { f, clay } = await read(opted("select", { notNull }));
      accept(f);
      expect(never(f).cut).toMatchObject({ count: 9, filter: { items: [{ operator: "Equal", value: "Unsubscribed" }] } });
      expect(lines(f)[0]!.says).toContain(TODAY);
      const live = planned(f, "p-live", "document", true);
      const built = planned(f, "p-built", "build");
      const waiting = planned(f, "p-wait", "gate_a");
      for (const gate of ["A", "B"] as const) expect(gateReviewLines(f, waiting, gate).filter((l) => l.text === `Audience map: ${TODAY}`)).toEqual([{ text: `Audience map: ${TODAY}`, tone: "warn" }]);
      expect((await printed(f)).text).not.toContain("still sending");
      // The next reading finds the value: what doesn't leave it out is named before anybody has answered.
      clay.edit(dnc);
      await recheckAudienceMap(f, "acme", {});
      expect(never(f).cut!.count).toBe(14);
      expect(playsWithoutOptOuts(f, "acme")).toEqual({ published: ["acme/p-live"], pastGateA: ["acme/p-built"], refused: [], today: [], others: {} });
      const { text } = await printed(f);
      expect(text).toContain("Published and still sending to people who opted out, because what was published doesn't leave them all out: acme/p-live.");
      expect(text).toContain("Past Gate A with a plan that doesn't leave out everyone who opted out: acme/p-built.");
      const at = gateReviewLines(f, waiting, "A").map((l) => l.text).join("\n");
      expect(at).toContain("doesn't leave them all out: acme/p-live.");
      expect(at).toContain("everyone who opted out: acme/p-built.");
      for (const play of [live, built]) expect(owes(f, play).map((l) => l.text).join(" ")).toContain("this plan doesn't leave out never contact: 14 people");
    });
  }

  test("a play that leaves out only a dropdown's values of today leaves out everybody there is, and is said to do just that", async () => {
    const { f } = await read(opted("select"));
    accept(f);
    const cut = never(f).cut!;
    expect(cut.today).toBeDefined();
    const plan = (id: string, stage: "build" | "document") => {
      const play = planned(f, id, stage);
      const dir = playDir(f, play);
      const p = JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8"));
      p.audiences[0].filter = cut.today;
      writeFileSync(join(dir, "prereqs.json"), JSON.stringify(p));
      if (stage === "document") writeFileSync(join(dir, "published.json"), JSON.stringify({ leavesOut: planLeavesOut(f, play), publishedAt: new Date().toISOString() }));
      return play;
    };
    plan("p-live", "document");
    const built = plan("p-built", "build");
    expect(playsWithoutOptOuts(f, "acme")).toEqual({ published: [], pastGateA: [], refused: [], today: ["acme/p-live", "acme/p-built"], others: {} });
    const { text } = await printed(f);
    expect(text).toContain("Leaving out only the values a field had when they were planned, so whoever gets one added later is contacted: acme/p-live, acme/p-built.");
    expect(text).not.toContain("still sending");
    const said = notLeftOutLines(f, built, "B").map((l) => l.text).join(" ");
    expect(said).toContain('this plan leaves out only the values the field "Email Subscription Status" has today, so whoever gets one added later is contacted');
    expect(said).not.toContain("doesn't leave out never contact");
  });

  test("a dropdown is asked for the values a person named, where they named those that count", async () => {
    const { f } = await read(opted("select"));
    accept(f, { never_contact: "only Email Subscription Status when Unsubscribed" });
    expect(never(f).cut!.count).toBe(9);
    expect(never(f).cut!.filter).toMatchObject({ items: [{ operator: "NotEqual", value: null }, { operator: "NotEqual", value: "Subscribed" }] });
  });

  test("a published play that is being planned again is judged by what is published", async () => {
    const { f } = await read(opted("text"));
    accept(f, { never_contact: "none: nobody was ever emailed" });
    const live = createPlay(f, "acme", "x", { id: "p-live" });
    savePlay(f, { ...loadPlay(f, live), deliverable: "workflow", stage: "document" });
    writeFileSync(join(playDir(f, live), "plan.md"), "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n");
    writeFileSync(join(playDir(f, live), "published.json"), JSON.stringify({ leavesOut: planLeavesOut(f, live) }));
    accept(f, { never_contact: "only Email Subscription Status except Subscribed" });
    expect(playsWithoutOptOuts(f, "acme").published).toEqual(["acme/p-live"]);
    // The new plan leaves them out, and nothing of it is published yet.
    writeFileSync(join(playDir(f, live), "plan.md"), "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n| suppression | `[GREENWARE] Opted out` |\n");
    writeFileSync(join(playDir(f, live), "prereqs.json"), JSON.stringify({ fields: [], audiences: [optedOut(f)] }));
    savePlay(f, { ...loadPlay(f, live), stage: "build" });
    expect(owes(f, loadPlay(f, live))).toEqual([]);
    expect(playsWithoutOptOuts(f, "acme").published).toEqual(["acme/p-live"]);
    // One published before Greenware recorded it can't be judged by a plan written since.
    writeFileSync(join(playDir(f, live), "published.json"), "{}");
    expect(playsWithoutOptOuts(f, "acme").published).toEqual(["acme/p-live"]);
    savePlay(f, { ...loadPlay(f, live), stage: "document" });
    expect(playsWithoutOptOuts(f, "acme").published).toEqual([]);
  });
});

test("the question about more than half stays open until somebody answers it", async () => {
  const w = messyWorkspace();
  w.fields.people!.push({ id: "un", name: "Mail state", dataType: "text" });
  for (const r of w.records.people) r.fields.un = r.id <= 10 ? "Opted out" : null;
  w.audiences = [...w.audiences.filter((a) => a.entityType === "companies"), aud("un", "Unsubscribed", and(person("un", "Equal", "Opted out")), "people")];
  const { f, clay } = await read(w);
  accept(f);
  clay.edit((x) => { for (const r of x.records.people) if (r.id <= 30) r.fields.un = "Opted out"; });
  await recheckAudienceMap(f, "acme", {});
  const asked = () => audienceMapWarnings(map(f)).join(" ");
  expect(asked()).toContain("That is more than half of the client's people");
  accept(f, { customers: "without All customers" });
  expect(map(f).optOuts!.settled!.most).toEqual([]);
  expect(asked()).toContain("That is more than half of the client's people");
  await recheckAudienceMap(f, "acme", {});
  expect(lines(f)[0]!.ask!.recommended).toBe("");
  accept(f, { never_contact: "right as shown" });
  expect(asked()).not.toContain("more than half");
});

test("opt-outs agreed after a play was built are named at Gate B, and when they are agreed if it is published", async () => {
  const w = messyWorkspace();
  const { f } = await read(w);
  const play = createPlay(f, "acme", "x", { id: "p-01" });
  const dir = playDir(f, play);
  writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n");
  const state = { ...loadPlay(f, play), deliverable: "workflow" as const };
  const at = (gate: "A" | "B") => gateReviewLines(f, state, gate).filter((l) => l.text.includes("doesn't leave out never contact"));
  accept(f);
  for (const gate of ["A", "B"] as const) {
    expect(at(gate)).toEqual([{ text: expect.stringContaining(`this plan doesn't leave out never contact: 4 people. To leave them out: gw reject acme/p-01 --gate ${gate} --to plan --comment "leave out never_contact"`), tone: "warn" }]);
    expect(notLeftOutLines(f, state, gate)).toEqual(expect.arrayContaining(at(gate)));
  }
  expect(notLeftOutLines(f, { ...state, deliverable: "function" as never }, "B")).toEqual([]);
  // Both gates say how old what they say is, once; it is no warning.
  for (const gate of ["A", "B"] as const) expect(gateReviewLines(f, state, gate).filter((l) => l.text.includes("Clay was read for it on"))).toEqual([{ text: expect.stringMatching(/^Audience map: Clay was read for it on \d{4}-\d\d-\d\d at \d\d:\d\d UTC$/), tone: "dim" }]);

  savePlay(f, state);
  const agree = (answer: string) => printed(f, { accept: true, expect: audiencesPart.section(f, "acme")!.hash, set: [`never_contact=${answer}`] });
  expect((await agree("also Email (leaves out 40 of 40 people)")).text).not.toContain("still sending");
  // Published before Greenware recorded whom a version leaves out: its plan is what went live.
  savePlay(f, { ...state, stage: "document" });
  writeFileSync(join(dir, "published.json"), "{}");
  expect(playsWithoutOptOuts(f, "acme").published).toEqual(["acme/p-01"]);
  // A plan that says why it may reach them owes nobody a word.
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ fields: [], audiences: [], leftIn: [{ entry: "never_contact", why: "It only writes a score back to Clay." }] }));
  expect(playsWithoutOptOuts(f, "acme").published).toEqual([]);
  rmSync(join(dir, "prereqs.json"));
  // It is said for as long as it is so, not only when they are agreed.
  expect((await agree("without Email")).text).toContain("still sending");
  expect((await printed(f)).text).toContain("still sending");
  const { text, commands } = await agree("also Last Contacted (leaves out 40 of 40 people)");
  expect(text).toContain("Published and still sending to people who opted out, because what was published doesn't leave them all out: acme/p-01.");
  // Only a Greenware that has the command names it.
  expect(commands.filter((c) => c[0] === "pause")).toEqual(Object.hasOwn(SPECS, "pause") ? [["pause", "acme/p-01"]] : []);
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

test("a field that couldn't be read to its end is a quiet line where a plan is approved", async () => {
  const { f } = await read(withFields());
  accept(f);
  const path = join(f.root, "clients/acme/audience-map.json");
  const m = JSON.parse(readFileSync(path, "utf8"));
  m.optOuts.items.find((i: OptOutItem) => i.name === "Bio").partly = true;
  writeFileSync(path, JSON.stringify(m));
  expect(audienceMapWarnings(map(f))).toEqual([]);
  expect(audienceMapNotes(map(f)).join(" ")).toContain('Not all values of the field "Bio" could be read');
  const play = createPlay(f, "acme", "x", { id: "p-01" });
  const said = gateReviewLines(f, { ...loadPlay(f, play), deliverable: "workflow" }, "A").filter((l) => l.text.startsWith("Audience map: Not all"));
  expect(said.map((l) => l.tone)).toEqual(["dim"]);
});

describe("Clay that can't be read", () => {
  test("the people fields: the map says so, a yes doesn't cover them, and who is marked there is found once they can be read", async () => {
    const w = messyWorkspace();
    w.fields.people = [{ id: "email", name: "Email", dataType: "text" }, { id: "audf_dnc", name: "Do Not Contact", dataType: "boolean" }, { id: "audf_un", name: "Mail status", dataType: "text" }];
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
test.skipIf(!existsSync(join(import.meta.dir, "../fixtures/twin/realistic")))("the realistic client: three lines about opt-outs to read and one above the yes, and none at the next gate", async () => {
  process.env.GW_TWIN_WORKSPACE = "realistic";
  const { f, cleanup } = tempFactory();
  undo.push(cleanup);
  await audiencesPart.collect(f, loadClient(f, "acme"));
  const items = map(f).optOuts!.items;
  expect(items.length).toBeGreaterThan(80);
  expect(lines(f).map((x) => x.key)).toEqual(["never_contact", "never_contact.people", "never_contact.companies", "never_contact.yes"]);
  // It has a "country" on people and on companies: each has its own values, and naming one leaves out nobody of the other.
  expect(items.filter((i) => i.id === "country").map((i) => itemKey(i))).toEqual(["people:field:country", "companies:field:country"]);
  expect(lines(f)[2]!.says).toContain("whose name only repeats their filter");
  expect(audienceMapWarnings(map(f)).filter((x) => x.startsWith("Opt-outs aren't settled"))).toHaveLength(1);
  accept(f);
  await recheckAudienceMap(f, "acme", {});
  expect(audienceMapWarnings(map(f))).toEqual([]);
  accept(f, { never_contact: "also companies:country except United States, Canada" });
  expect(map(f).entries.find((e) => e.key === "never_contact")!.cut!.count).toBe(never(f).cut!.count);
  expect(map(f).optOuts!.settled!.items.filter((i) => i.id === "country").map((i) => i.out)).toEqual([false, true]);
  await recheckAudienceMap(f, "acme", {});
  expect(standing(map(f).optOuts!).outs.filter((x) => x.item.id === "country").map((x) => itemKey(x.item))).toEqual(["companies:field:country"]);
});
