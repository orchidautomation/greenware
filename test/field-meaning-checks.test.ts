/** ORCHID-763: a plan's cuts are held to what the client's fields mean. Certain breaks are refused, unsure ones are shown at Gate A. */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFieldMeanings, checkQuerySpelling, checkSettledQuestions, meaningLines } from "../src/core/field-meaning-checks.ts";
import type { Mapped, Meaning } from "../src/core/field-meanings.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { loadPlay, playDir } from "../src/core/play.ts";
import type { QuestionsFile } from "../src/core/schemas.ts";
import { validateStage } from "../src/core/validate.ts";
import { factoryAtGateA, wsFacts } from "./helpers.ts";

setDefaultTimeout(60_000);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "gw-test-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const meaning = (entityType: Meaning["entityType"], id: string, name: string, values: string[], others: string[] = [], over: Partial<Meaning> = {}): Meaning => ({
  entityType, field: { id, name }, values, seen: [...values, ...others].map((value) => ({ value, count: 10 })), truncated: false, blank: 0, asOf: "2026-12-01", ...over,
});
const flagged = (m: Meaning, of: (value: string) => [number, number]): Meaning => ({
  ...m,
  flag: { id: "is_won", name: "Is Won" },
  seen: m.seen.map((v) => { const [wonYes, wonNo] = of(v.value); return { ...v, wonYes, wonNo, won: wonYes === v.count ? "all" as const : wonNo === v.count ? "none" as const : "mixed" as const }; }),
});
const MEANINGS: Record<string, Meaning> = {
  closed_won: meaning("deals", "stage", "Stage", ["Closed Won", "Signed"], ["Demo", "Negotiation", "Closed Lost"]),
  closed_lost: meaning("deals", "stage", "Stage", ["Closed Lost"], ["Closed Won", "Signed", "Demo", "Negotiation"]),
  open_deal: meaning("deals", "stage", "Stage", ["Demo", "Negotiation"], ["Closed Won", "Signed", "Closed Lost"]),
  customer_value: meaning("companies", "status", "Status", ["Customer", "VIP"], ["Lead"]),
  do_not_contact_value: meaning("people", "status", "Email Status", ["Unsubscribed", "Never email"], ["OK"]),
};
let mapped: Record<string, Mapped> | undefined;
afterEach(() => { mapped = undefined; });
let dealFields: Array<{ id: string; name: string; dataType?: string }> | undefined;
afterEach(() => { dealFields = undefined; });
function given(meanings: Record<string, Meaning> = MEANINGS): void {
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "field-meanings.json"), JSON.stringify({ approvedAt: "2026-12-01", meanings, mapped, dealFields }));
}
const prereqs = (query: string) => writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "[GREENWARE] a", query }] }));
const cut = (query: string, meanings?: Record<string, Meaning>) => { given(meanings); prereqs(query); return checkFieldMeanings(dir); };
const shown = () => meaningLines(dir).join("\n");
const deals = (body: string) => `count from companies where opportunities.exists(${body})`;

describe("a cut that means it only in part is refused", () => {
  const broken: Record<string, [string, string]> = {
    "one of two values": [deals('stage = "Closed Won"'), 'leaves out "Signed"'],
    "a value added": [deals('stage in ("Closed Won", "Signed", "Demo")'), 'counts "Demo" as closed-won too'],
    "half, negated": ['count from people where status != "Unsubscribed"', 'leaves out "Never email"'],
    "half, not in": ['count from people where headcount > 5 and status not_in ("Unsubscribed")', 'leaves out "Never email"'],
    "half, behind a not": ['count from people where not (status = "Unsubscribed" or status = "OK")', 'leaves out "Never email"'],
    "companies without a won deal, by half": ['count from companies where not opportunities.exists(stage = "Closed Won")', 'leaves out "Signed"'],
    "the wrong capitals": [deals('stage in ("closed won", "Signed")'), 'writes "closed won", but the stored value is "Closed Won"'],
    "the wrong capitals, negated": ['count from people where status not_in ("unsubscribed", "Never email")', 'writes "unsubscribed"'],
    "two halves joined with and": [deals('stage = "Closed Won" and stage = "Signed"'), "matches nothing"],
    "two halves, each its own deal": ['count from companies where opportunities.exists(stage = "Closed Won") and opportunities.exists(stage = "Signed")', "leaves out"],
    "a company field asked of people": ['count from people where account.status = "Customer"', 'leaves out "VIP"'],
  };
  for (const [name, [query, why]] of Object.entries(broken)) test(name, () => expect(cut(query).join("\n")).toContain(why));
});

test("a plan, segment or search with `not in (…)` is told that Clay refuses it and how to write it, before anybody approves it", () => {
  const refused = 'Clay refuses "industry not in (…)". Write industry not_in (…), or not (industry in (…))';
  const bad = 'count from companies where industry not in ("Software")';
  const only = (files: Record<string, unknown>) => {
    for (const f of ["prereqs.json", "segment.json", "search.json", "plan.md"]) rmSync(join(dir, f), { force: true });
    for (const [f, x] of Object.entries(files)) writeFileSync(join(dir, f), typeof x === "string" ? x : JSON.stringify(x));
    return checkQuerySpelling(dir);
  };
  expect(only({ "prereqs.json": { audiences: [{ name: "a", query: bad }, { name: "b", query: bad.replace("not in", "not_in") }] } })).toEqual([`prereqs.json "a": ${refused}`]);
  expect(only({ "segment.json": { query: bad } })).toEqual([`segment.json: ${refused}`]);
  expect(only({ "search.json": { query: bad.replace("count", "select") } })).toEqual([`search.json: ${refused}`]);
  expect(only({ "plan.md": `## Audiences\n\n\`${bad}\`\n` })).toEqual([`plan.md: ${refused}`]);
  expect(only({ "plan.md": `## Audiences\n\n\`\`\`\n${bad.replace(" where", "\nwhere").replace("industry", "size > 5\n  and industry")}\n\`\`\`\n` })).toEqual([`plan.md: ${refused}`]);
  // Over several lines, and by the other names Clay's records go by.
  expect(only({ "plan.md": `## Audiences\n\n\`\`\`\n${bad.replace("count from companies where", "count\nfrom companies\nwhere")}\n\`\`\`\n` })).toEqual([`plan.md: ${refused}`]);
  for (const name of ["accounts", "contacts", "company", "opportunity"]) expect(only({ "plan.md": `## Audiences\n\n\`${bad.replace("companies", name)}\`\n` })).toEqual([`plan.md: ${refused}`]);
  // Talk about it, Python and Salesforce's own NOT IN are none of Clay's search language.
  expect(only({ "plan.md": `## Risks\n\n\`${bad}\` is refused.\n\n## Primitives\n\n\`\`\`\ncount from companies where size > 5\nif row not in ("a"): pass\n\`\`\`\n\n\`SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Opportunity)\`\n` })).toEqual([]);
  // Snowflake and Salesforce name columns, and `not in` is right there, also on objects called what Clay's are.
  expect(only({ "plan.md": `## Primitives\n\n\`\`\`sql\nselect id, name\nfrom companies\nwhere industry not in ('x')\n\`\`\`\n\n\`select id from people where title not in ('x')\`\n\n\`SELECT Id, (SELECT Id FROM Opportunities WHERE StageName NOT IN ('Lost')) FROM Account\`\n` })).toEqual([]);
  expect(only({ "plan.md": `## Audiences\n\n\`${bad.replace("industry", '"industry"')}\`\n` })).toEqual([`plan.md: ${refused}`]);
  // A column called count, and a note in backticks, are no query of Clay's.
  for (const code of [
    "SELECT id, count FROM companies WHERE region NOT IN ('US')",
    "select region, count\n  from accounts\n  where region not in ('US')",
    "with x as (select max(day), count from people where team not in ('a')) select 1",
    "count from accounts not in Salesforce",
    "count from accounts where the owner not in Salesforce",
  ]) expect([code, only({ "plan.md": `## Primitives\n\n\`\`\`\n${code}\n\`\`\`\n${code.includes("\n") ? "" : `\n\`${code}\`\n`}` })]).toEqual([code, []]);
  // Clay's own after one of those is still read.
  expect(only({ "plan.md": `## Primitives\n\n\`\`\`\nselect id, count from companies;\n${bad}\n\`\`\`\n` })).toEqual([`plan.md: ${refused}`]);
  // What a comment says is no SQL.
  for (const comment of ["# select the companies", "// select the companies", "-- select the companies; then count", "/* select\n the companies */"]) expect([comment, only({ "plan.md": `## Primitives\n\n\`\`\`\n${comment}\n${bad}\n\`\`\`\n` })]).toEqual([comment, [`plan.md: ${refused}`]]);
  expect(only({ "plan.md": `## Primitives\n\n\`\`\`sql\nselect region, -- the region\n  count from accounts where region not in ('US')\n\`\`\`\n` })).toEqual([]);
  // However the field and the lines are written.
  for (const name of ['"account"."industry"', "[industry]", "\`industry\`", "account.industry"]) expect(only({ "segment.json": { query: bad.replace("industry", name) } })).toEqual([`segment.json: ${refused.replaceAll("industry", name)}`]);
  for (const query of [bad.replace(" where", "\n\nwhere"), bad.replace("industry", "(\n  industry") + ")", bad.replace("where ", "where\n  "), bad.replace("industry", 'country in (\n  "US",\n  "UK"\n) and industry')]) expect([query, only({ "plan.md": `## Audiences\n\n\`\`\`\n${query}\n\`\`\`\n` })]).toEqual([query, [`plan.md: ${refused}`]]);
  // Every kind of play is stopped at the stage that writes the query.
  const config = {} as Parameters<typeof validateStage>[2];
  only({ "prereqs.json": { audiences: [{ name: "a", query: bad }] }, "plan.md": "## Audiences\n" });
  expect(validateStage("plan", dir, config)).toContainEqual(expect.stringContaining(refused));
});

test("a meaning whose values weren't counted in this workspace refuses what it refused before, and Gate A says what isn't known", () => {
  const customer = meaning("companies", "cust", "Cust", ["Customer"], ["Active client", "Lead"]);
  const none = { seen: customer.seen.map(({ value }) => ({ value, count: 0 })), blank: 0 };
  const uncounted = { ...customer, ...none, counted: { ...none, truncated: true, asOf: customer.asOf } } as Meaning;
  const cuts = ['cust in ("Customer", "Active client")', 'cust in ("customer")', 'cust not_in ("Customer", "Lead")', 'cust = "Customer" and cust = "Lead"', 'cust = "Customer"'].map((x) => `count from companies where ${x}`);
  const refusals = (m: Meaning) => cuts.map((x) => cut(x, { customer_value: m }));
  expect(refusals(uncounted)).toEqual(refusals(customer));
  expect(refusals(uncounted)[0]!.join("\n")).toContain('counts "Active client" as a current customer too');
  expect(cut('count from companies where cust != "Customer"', { customer_value: uncounted })).toEqual([]);
  expect(shown()).toContain('lets in every value of "Cust" that gw didn\'t read');
  // No count stands behind the CRM's own flag either.
  const won = flagged(MEANINGS.closed_won!, (v) => (["Closed Won", "Signed"].includes(v) ? [10, 0] : [0, 10]));
  const bare = { seen: won.seen.map(({ value }) => ({ value, count: 0 })), blank: 0 };
  cut(deals("is_won = true"), { closed_won: { ...won, ...bare, counted: { ...bare, truncated: true, asOf: won.asOf } } as Meaning });
  expect(shown()).toContain('whether "Is Won" fits the client\'s closed-won deals hasn\'t been counted in this Clay workspace yet');
});

describe("a cut in one of the exact shapes passes with nothing to say", () => {
  const fine: Record<string, string> = {
    "every value": deals('stage in ("Signed", "Closed Won") and close_date >= today() - interval 45 day'),
    "every value, beside conditions that say nothing about how a deal stands": deals('stage in ("Signed", "Closed Won") and (amount > 5 or close_date between "2026-01-01" and "2026-03-31") and owner = "Sam"'),
    "no won deal": 'count from companies where headcount > 5 and not opportunities.exists(stage in ("Closed Won", "Signed"))',
    "every value left out": 'count from people where status not_in ("Never email", "Unsubscribed")',
    "a people field that shares the company field's id": 'count from people where status not_in ("Unsubscribed", "Never email") and account.status in ("Customer", "VIP")',
    "nothing about how a deal stands": 'count from companies where opportunities.exists(amount > 5) and opportunities.exists(close_date > today())',
  };
  for (const [name, query] of Object.entries(fine)) test(name, () => { expect(cut(query)).toEqual([]); expect(shown()).toBe(""); });
});

describe("the same meaning in any other shape is a line, and isn't refused", () => {
  const lines: Record<string, [string, string]> = {
    "spelled out": [deals('(stage = "Closed Won" or stage = "Signed") and amount > 5'), 'cuts by "Stage": takes "Closed Won", "Signed" only.'],
    "over two tests": ['count from companies where opportunities.exists(stage = "Closed Won") or opportunities.exists(stage = "Signed")', "in one of 2 separate conditions on deals"],
    "over two tests, negated": ['count from companies where not opportunities.exists(stage = "Closed Won") and not opportunities.exists(stage = "Signed")', 'keeps out "Closed Won" only'],
    "two pairs that differ, joined with or": ['count from companies where opportunities.exists(stage = "Closed Won" and amount > 9) or opportunities.exists(stage = "Signed" and amount < 9)', "in one of 2 separate conditions on deals"],
    "two pairs that differ, joined with and": ['count from companies where not opportunities.exists(stage = "Closed Won" and amount > 9) and not opportunities.exists(stage = "Signed" and amount < 9)', 'lets in "Closed Won" in part: `amount > 9` decides who'],
    "with another deal open": ['count from companies where opportunities.exists(stage in ("Closed Won", "Signed")) and opportunities.exists(stage = "Demo")', 'akes "Demo" only'],
    "beside another condition on deals": ['count from companies where opportunities.exists(stage in ("Closed Won", "Signed")) and opportunities.exists(amount > 9)', "in one of 2 separate conditions on deals"],
    "or something else": ['count from companies where opportunities.exists(stage in ("Closed Won", "Signed")) or headcount > 5', "Its other conditions decide too"],
    "left out one by one": ['count from people where status != "Never email" and status != "Unsubscribed"', 'takes any value but "Never email", "Unsubscribed"'],
    "won or lost": [deals('stage in ("Closed Won", "Signed", "Closed Lost")'), 'takes "Closed Won", "Signed", "Closed Lost" only.'],
    "a count of the deals themselves": ['count from opportunities where stage in ("Closed Won", "Signed")', 'takes "Closed Won", "Signed" only.'],
    "a stage's name in another field": [deals('next_step = "Closed Won"'), 'uses "next_step"'],
    "a signal's own field": ['count from companies where signals.news.exists(stage = "Closed Won")', "gw doesn't read"],
  };
  for (const [name, [query, why]] of Object.entries(lines)) test(name, () => { expect(cut(query)).toEqual([]); expect(shown()).toContain(why); });

  test("a cut on one open stage says only what it takes", () => {
    expect(cut(deals('stage = "Demo" and amount > 5'))).toEqual([]);
    expect(shown()).toBe('prereqs.json "[GREENWARE] a" cuts by "Stage": takes "Demo" only.');
  });
});

describe("a deal field that says how a deal stands is a line, whatever its id and type", () => {
  const WHOLE = 'stage in ("Closed Won", "Signed")';
  const NAMED = [{ id: "stage", name: "Stage" }, { id: "amount", name: "Amount" }, { id: "closedate", name: "Close Date" }, { id: "audf_t1", name: "Is Closed Won" }, { id: "audf_t2", name: "Region" }, { id: "is_won", name: "Is Won" }];
  test("an id that says nothing is known by its field's name", () => {
    dealFields = NAMED;
    for (const q of [deals('audf_t1 = "Yes"'), deals(`${WHOLE} and audf_t1 = "Yes"`), deals("audf_t1 = 1"), deals("audf_t1 is not null")]) {
      expect(cut(q)).toEqual([]);
      expect(shown()).toContain('uses "Is Closed Won" (`audf_t1');
    }
    expect(cut(deals(`${WHOLE} and audf_t2 = "EMEA"`))).toEqual([]);
    expect(shown()).toContain('also uses "Region" (`audf_t2');
    expect(cut(deals(`${WHOLE} and owner_id = "U1" and closedate > today() - interval 30 day`))).toEqual([]);
    expect(shown()).toBe("");
    cut(deals(`${WHOLE} and audf_t9 = "x"`));
    expect(shown()).toContain("a deal field gw doesn't know the name of (`audf_t9");
  });
  test("without the names, an id that could be anything is a line too", () => {
    cut(deals(`${WHOLE} and audf_t1 = "Yes"`));
    expect(shown()).toContain("a deal field gw doesn't know the name of (`audf_t1");
  });
  for (const field of ["is_won = 1", "is_won = 0", 'hs_is_closed_won = "true"', "closedwon = 1", 'deal_status = "active"', "lastStageChange > 5", 'lost_reason != "price"', "is_open = true", "closed_date > today()", 'win_loss = "Win"', "probability > 90", 'outcome = "Success"', "signed = true", 'forecast_category = "Commit"', 'amount = "Closed Won"', "next_step is not null"]) test(field, () => {
    expect(cut(deals(`${WHOLE} and ${field}`))).toEqual([]);
    expect(shown()).toContain(field.split(" ")[0]!);
  });
  test("one line names several, and a plain date, amount or owner is known by its id and its type", () => {
    dealFields = [...NAMED, { id: "win_loss", name: "Win/Loss", dataType: "text" }, { id: "audf_t3", name: "Probability", dataType: "number" }];
    cut(deals(`${WHOLE} and win_loss = "Win" and audf_t3 > 90 and amount > 5`));
    expect(shown().split("\n")).toHaveLength(1);
    expect(shown()).toContain('It also uses "Win/Loss" (`win_loss = "Win"`) and "Probability" (`audf_t3 > 90`), which nobody compared');
    dealFields = [{ id: "stage", name: "Stage", dataType: "text" }, { id: "amount", name: "Amount", dataType: "text" }, { id: "close_date", name: "Close Date", dataType: "date" }];
    cut(deals(`${WHOLE} and close_date > today() and amount = "Big"`));
    expect(shown()).toContain('uses "Amount" (`amount = "Big"`)');
    expect(shown()).not.toContain("close_date");
  });
  test("a field with an approved meaning of its own is named too", () => {
    const type = meaning("deals", "type", "Type", ["New"], ["Renewal"]);
    expect(cut(deals(`${WHOLE} and type = "New"`), { ...MEANINGS, new_business: type })).toEqual([]);
    expect(shown()).toBe('prereqs.json "[GREENWARE] a" cuts by "Stage": takes "Closed Won", "Signed" only. It also uses "type" (`type = "New"`).');
  });
  test("another record's field that holds an approved value is a line", () => {
    for (const q of ['count from companies where last_deal_stage like "%Won%"', 'count from companies where last_deal_stage ilike "sign%"', 'count from companies where last_deal_stage contains "negot"', 'count from companies where last_deal_status = "won"', 'count from companies where last_deal_status = "LOST"', 'count from companies where last_deal_stage = "closedwon"', 'count from companies where last_deal_stage = "Closed Won"', 'count from people where account.last_deal_stage in ("closed won")', 'count from companies where account_kind = "Customer"', 'count from companies where last_deal_stage like "%Closed Won%"']) {
      expect(cut(q)).toEqual([]);
      expect(shown()).toContain("which nobody compared with the approved values");
    }
    cut('count from companies where industry = "Software" and is_hiring = "Yes"', { ...MEANINGS, customer_value: meaning("companies", "status", "Status", ["Yes"], ["No"]) });
    expect(shown()).toBe("");
    cut('count from companies where lower(last_deal_stage) = "closed won"');
    expect(shown()).toContain("in a way gw doesn't read");
    // Part of a word in a job title, or a pattern that finds no approved value.
    for (const q of ['count from people where title like "%Customer%"', 'count from companies where industry like "%Sign%"', 'count from companies where name like "%Software%"', 'count from companies where notes like "%Yes%"']) { expect(cut(q)).toEqual([]); expect(shown()).toBe(""); }
  });
  for (const odd of ['lower(stage) = "closed won"', "amount * 2 > 9", '"stage" = "Closed Won"', "amount > (select 5)", 'contacts.exists(title = "CEO")', "étape = 5", "days_since(close_date) < 9"]) test(`${odd} isn't read`, () => {
    expect(cut(deals(`${WHOLE} and ${odd}`))).toEqual([]);
    expect(shown()).not.toBe("");
  });
});

describe("what gw can't be sure of is shown at Gate A and refuses nothing", () => {
  const unsure: Record<string, [string, string]> = {
    "a comparison gw doesn't read": [deals('stage contains "Won"'), "can't tell"],
    "a count of related records": ['count from companies where opportunities.count(stage = "Closed Won") > 0', "can't tell"],
    "a field name in quotes": ['count from people where "status" != "Unsubscribed"', "can't tell"],
    "a query that doesn't parse": ['count from companies where opportunities.exists(stage = "Closed Won"', "can't tell"],
    "a value nobody saw": [deals('stage = "Won"'), '"Won" is not a value'],
    "any stage at all": [deals("stage != null"), "takes any value but an empty one"],
    "more than the meaning, left out": ['count from companies where not opportunities.exists(stage in ("Closed Won", "Signed", "Negotiation"))', '"Negotiation"'],
  };
  for (const [name, [query, why]] of Object.entries(unsure)) test(name, () => { expect(cut(query)).toEqual([]); expect(shown()).toContain(why); });
});

describe("the CRM's own flag", () => {
  const won = MEANINGS.closed_won!;
  const agree = flagged(won, (v) => (won.values.includes(v) ? [10, 0] : [0, 10]));
  test("stands in for the values where every deal agrees", () => {
    expect(cut(deals("is_won = true"), { closed_won: agree })).toEqual([]);
    expect(shown()).toContain("fitted exactly the client's closed-won deals (counted 2026-12-01)");
  });
  test("a deal with no stage doesn't refuse it: Gate A is told", () => {
    expect(cut(deals("is_won = true"), { closed_won: { ...agree, blank: 1 } })).toEqual([]);
    expect(shown()).toContain('"Is Won"');
  });
  test("beside the values it adds nothing to, or completes, it is fine", () => {
    const one = (yes: Record<string, [number, number]>) => ({ closed_won: flagged(won, (v) => yes[v] ?? [0, 10]) });
    const either = deals('(stage = "Closed Won" or is_won = true) and close_date >= today() - interval 45 day');
    // "Signed" comes in by the flag, and the flag is on for no other stage.
    expect(cut(either, one({ "Closed Won": [3, 7], Signed: [10, 0] }))).toEqual([]);
    expect(shown()).toContain('on for 3 of 10 "Closed Won" deals');
    expect(cut(deals('not (stage = "Closed Won" or is_won = true)'), one({ "Closed Won": [3, 7], Signed: [10, 0] }))).toEqual([]);
    // One Demo deal is marked won, or one Signed deal isn't: then it picks other deals.
    expect(cut(either, one({ "Closed Won": [3, 7], Signed: [10, 0], Demo: [1, 9] }))).not.toEqual([]);
    expect(cut(either, one({ "Closed Won": [3, 7], Signed: [9, 1] }))).not.toEqual([]);
    // Deals with no stage may be marked won too: nothing is refused, and Gate A is told.
    expect(cut(either, { closed_won: { ...one({ "Closed Won": [3, 7], Signed: [10, 0] }).closed_won, blank: 2 } })).toEqual([]);
    expect(shown()).toContain("Not every deal could be compared");
  });
  test("is refused where its counts are known to differ", () => {
    expect(cut(deals("is_won = true"), { closed_won: flagged(won, (v) => (v === "Closed Won" ? [10, 0] : v === "Signed" ? [1, 0] : [0, 10])) })[0]).toContain('cuts by "Is Won", which doesn\'t pick the same deals');
  });
});

/** Every shape a planner may write for won, lost, open and do-not-contact: refused, a line at Gate A, or one of the exact shapes. */
describe("no cut by a settled field passes in silence unless it is one of the exact shapes", () => {
  type Deal = [value: string, count: number, won: number, closed: "all" | "none"];
  const STAGES: Deal[] = [["Closed Won", 40, 40, "all"], ["Contract Signed", 10, 10, "all"], ["Closed Lost", 30, 0, "all"], ["Demo", 20, 0, "none"], ["Legal", 5, 0, "none"]];
  const seen = (stages: Deal[]): Meaning["seen"] => stages.map(([value, count, yes, closed]) => ({ value, count, won: yes === count ? "all" : yes ? "mixed" : "none", wonYes: yes, wonNo: count - yes, closed }));
  const marks = { won: { id: "is_won", name: "Is Won" }, closed: { id: "is_closed", name: "Is Closed" } };
  const stage = (stages: Deal[], values: string[], over: object = {}) => ({ entityType: "deals", field: { id: "stage", name: "Stage" }, values, seen: seen(stages), truncated: false, blank: 0, marks, asOf: "2026-12-01", ...over }) as Meaning;
  const client = (stages = STAGES, over: object = {}): Record<string, Meaning> => ({
    closed_won: stage(stages, ["Closed Won", "Contract Signed"], { flag: marks.won, ...over }),
    closed_lost: stage(stages, ["Closed Lost"], over),
    open_deal: stage(stages, ["Demo", "Legal"], over),
    // A field of numbers: its values aren't read, and a person named the one that counts.
    do_not_contact_value: { entityType: "people", field: { id: "dnc", name: "DNC Code" }, values: ["1"], seen: [], truncated: true, blank: 0, asOf: "2026-12-01" },
  });
  const none = (body: string) => `count from companies where not opportunities.exists(${body})`;
  const people = (body: string) => `count from people where ${body}`;
  const WON = '"Closed Won", "Contract Signed"';
  const SHAPES: Array<[query: string, verdict: "refused" | "equal" | string]> = [
    // Won
    [deals(`stage in (${WON})`), "exact"],
    [none(`stage in (${WON})`), "exact"],
    [deals(`stage not_in (${WON})`), 'takes any value but "Closed Won", "Contract Signed"'],
    [deals('not (stage = "Closed Won") and not (stage = "Contract Signed")'), 'takes any value but "Closed Won", "Contract Signed"'],
    [deals(`STAGE in (${WON}) and (amount > 9 or close_date > today())`), "exact"],
    [deals(`stage in (${WON}) and stage is not null`), 'takes "Closed Won", "Contract Signed" only'],
    ['count from companies where (opportunities.exists(stage = "Closed Won") or opportunities.exists(stage = "Contract Signed")) and opportunities.exists(stage in ("Demo", "Legal"))', "in one of 3 separate conditions on deals"],
    [deals('stage != "Closed Won"'), "refused"],
    [deals(`stage in (${WON}, "Legal")`), "refused"],
    [deals('stage in ("CLOSED WON", "Contract Signed")'), "refused"],
    ['count from companies where opportunities.exists(stage in ("Closed Won", "Demo")) or opportunities.exists(stage = "Contract Signed")', "refused"],
    ['count from companies where not opportunities.exists(stage = "Closed Won") or not opportunities.exists(stage = "Contract Signed")', "refused"],
    [deals(`stage in (${WON}) or amount > 9`), 'takes "Closed Won", "Contract Signed", and by its other conditions any other value'],
    [none(`stage in (${WON}) or amount > 9`), 'keeps out "Closed Won", "Contract Signed", and by its other conditions any other value'],
    [deals(`not (stage in (${WON}) and amount > 9)`), 'lets in "Closed Won", "Contract Signed" in part: `amount > 9` decides who'],
    [`count from companies where opportunities.count(stage in (${WON})) = 0`, "can't tell"],
    // The won flag, with and without values
    [deals(`stage in (${WON}, "Legal") or is_won = true`), "refused"],
    [deals('stage = "Legal" or is_won = true'), "refused"],
    [deals('(stage = "Legal" and amount > 9) or is_won'), "refused"],
    [deals('stage = "Closed Won" and is_won = true'), "refused"],
    [none(`stage in (${WON}, "Legal") or is_won = true`), 'keeps out "Closed Won", "Contract Signed", "Legal"'],
    [none('stage = "Legal" or is_won = true'), 'keeps out "Legal"'],
    [deals("is_won = true or amount > 9"), "Its other conditions decide too"],
    [none("is_won = true or amount > 9"), "Its other conditions decide too"],
    ...[deals("is_won = true"), deals("is_won"), deals("IS_WON = TRUE"), deals("is_won != false"), deals("is_won = false"), deals("not is_won"), deals("is_won != true"), none("is_won = true"), deals('stage = "Closed Won" or is_won = true'), none('stage = "Closed Won" or is_won = true'), 'count from companies where opportunities.exists(stage = "Closed Won") or opportunities.exists(is_won = true)', 'count from companies where not opportunities.exists(stage = "Closed Won") and not opportunities.exists(is_won = true)', "count from opportunities where is_won = true"].map((q): [string, string] => [q, "(counted 2026-12-01)"]),
    [deals("is_won is null"), "cuts by `is_won is null`"],
    [deals("is_won is not null"), "cuts by `is_won is not null`"],
    [deals(`stage in (${WON}) and is_won = false`), "and `is_won = false`"],
    [deals('is_won = "true"'), "can't tell"],
    ["count from companies where opportunities.count(is_won = true) = 0", "can't tell"],
    ["count from companies where opportunities.exists(is_won = true", "can't tell"],
    // A condition beside the values lets in whoever doesn't meet it too.
    [none(`stage in (${WON}) and close_date >= today() - interval 45 day`), 'lets in "Closed Won", "Contract Signed" in part: `close_date >= today() - interval 45 day` decides who'],
    [none(`stage in (${WON}) and amount > 100000`), "in part: `amount > 100000` decides who"],
    [none(`stage not_in ("Demo", "Legal") and amount > 9`), 'lets in "Closed Won", "Contract Signed", "Closed Lost" in part'],
    ['count from companies where not people.exists(dnc = 1 and title = "CEO")', 'lets in "1" in part: `title = "CEO"` decides who'],
    [people('not (dnc = 1 and title = "CEO")'), 'lets in "1" in part: `title = "CEO"` decides who'],
    // Lost
    [deals('stage = "Closed Lost"'), "exact"],
    [deals('stage != "Closed Lost"'), 'takes any value but "Closed Lost"'],
    [deals(`(stage in (${WON}) and amount > 9) or stage = "Closed Lost"`), 'takes "Closed Won", "Contract Signed", "Closed Lost" only'],
    [deals("is_closed = true and is_won = false"), "(counted 2026-12-01)"],
    [deals(`is_closed = true and stage not_in (${WON})`), "(counted 2026-12-01)"],
    // Open
    [deals('stage in ("Demo", "Legal")'), "exact"],
    [deals(`stage not_in (${WON}, "Closed Lost")`), 'takes any value but "Closed Won", "Contract Signed", "Closed Lost"'],
    [deals(`not (stage in (${WON}) or stage = "Closed Lost")`), 'takes any value but "Closed Won", "Contract Signed", "Closed Lost"'],
    [deals('stage = "Demo"'), 'takes "Demo" only.'],
    ...[deals("is_closed = false"), deals("not is_closed"), deals("is_closed != true"), deals("is_closed = true"), none("is_closed = false")].map((q): [string, string] => [q, "(counted 2026-12-01)"]),
    [deals("is_closed is null"), "cuts by `is_closed is null`"],
    ["count from companies where opportunities.count(is_closed = false) > 0", "can't tell"],
    [deals("stage is null"), 'takes records with no "Stage" only'],
    [deals("stage is not null"), "takes any value but an empty one"],
    // Do not contact
    [people("dnc != 1"), 'lets in every value of "DNC Code" that gw didn\'t read'],
    [people("not dnc = 1"), 'lets in every value of "DNC Code" that gw didn\'t read'],
    [people("dnc = 1"), 'lets in people a person approved as do not contact ("1")'],
    [people("dnc is null or dnc != 1"), "takes any value but \"1\""],
    [people("dnc != 2"), 'takes any value but "2"'],
    ["count from companies where people.exists(dnc != 2)", 'takes any value but "2"'],
    [people("dnc = 0"), 'takes "0" only'],
    [people("dnc in (1, 2)"), 'takes "2" and those above only'],
    [people("dnc not_in (1, 2)"), 'takes any value but "1", "2"'],
    [people("dnc != 1 or amount > 3"), 'lets in "1" in part: `amount > 3` decides who'],
    [people("dnc is null"), 'takes records with no "DNC Code" only'],
    [people("dnc is not null"), "takes any value but an empty one"],
    [people("dnc < 1"), "can't tell"],
    [people("dnc != true"), "can't tell"],
    ["count from companies where people.count(dnc = 1) = 0", "can't tell"],
  ];
  for (const [query, verdict] of SHAPES) {
    test(`${query.replace(/^count from companies where /, "")}: ${verdict}`, () => {
      const refused = cut(query, client());
      const lines = shown();
      if (verdict === "refused") return expect(refused).not.toEqual([]);
      expect(refused).toEqual([]);
      if (verdict === "exact") expect(lines).toBe("");
      else expect(lines.toLowerCase()).toContain(verdict.toLowerCase());
    });
  }

  test("2,000 random cuts: only one meaning, whole, is silent, and nothing equal is refused", () => {
    let seed = 763;
    const pick = <T>(of: readonly T[]): T => { seed = (seed * 48271) % 2147483647; return of[seed % of.length]!; };
    interface Row { stage: string; won: boolean; closed: boolean; big: boolean }
    type Made = { text: string; holds: (r: Row) => boolean; flag: boolean };
    const names = STAGES.map(([value]) => value);
    const atom = (): Made => {
      const kind = pick(["in", "in", "in", "not in", "won", "closed", "amount"] as const);
      if (kind === "amount") return { text: "amount > 9", holds: (r) => r.big, flag: false };
      if (kind === "won" || kind === "closed") { const on = pick([true, false]); return { text: `is_${kind} = ${on}`, holds: (r) => r[kind] === on, flag: true }; }
      const values = pick([names.slice(0, 2), names.slice(0, 2), names.slice(2, 3), names.slice(3), [pick(names)], [pick(names), pick(names)]]);
      return { text: `stage ${kind} (${values.map((v) => `"${v}"`).join(", ")})`, holds: (r) => values.includes(r.stage) === (kind === "in"), flag: false };
    };
    const tree = (deep: number): Made => {
      const kind = deep ? pick(["and", "or", "not", "atom"] as const) : "atom";
      if (kind === "atom") return atom();
      const a = tree(deep - 1);
      if (kind === "not") return { ...a, text: `not (${a.text})`, holds: (r) => !a.holds(r) };
      const b = tree(deep - 1);
      return { text: `(${a.text}) ${kind} (${b.text})`, holds: (r) => (kind === "and" ? a.holds(r) && b.holds(r) : a.holds(r) || b.holds(r)), flag: a.flag || b.flag };
    };
    const meanings = client();
    const groups = [["Closed Won", "Contract Signed"], ["Closed Lost"], ["Demo", "Legal"]];
    const row = (value: string, big: boolean): Row => { const [, , won, closed] = STAGES.find(([v]) => v === value)!; return { stage: value, won: won > 0, closed: closed === "all", big }; };
    const tally = { silent: 0, refused: 0, line: 0 };
    for (let i = 0; i < 2000; i++) {
      const { text, holds, flag } = tree(3);
      const refused = cut(deals(text), meanings).length > 0;
      const silent = !refused && shown() === "";
      const takes = [true, false].map((big) => groups.map((g) => g.map((v) => holds(row(v, big)))));
      if (silent && (/stage/.test(text) || flag)) {
        const met = groups.map((_, g) => takes.flatMap((of) => of[g]!));
        // One meaning's stages, each alike, and no deal at any other stage.
        expect([text, flag, met.filter((x) => x.some(Boolean)).length <= 1 && takes.every((of) => of.every((g) => new Set(g).size === 1))]).toEqual([text, false, true]);
      }
      // Exactly the won deals, whatever their size, is what was approved, however it is written.
      const won = takes.every((of) => of[0]!.every(Boolean) && !of[1]![0] && of[2]!.every((x) => !x));
      if (won) expect([text, refused]).toEqual([text, false]);
      tally[refused ? "refused" : silent ? "silent" : "line"]++;
    }
    for (const n of Object.values(tally)) expect(n).toBeGreaterThan(50);
  });

  describe("a flag that gw counted again since is given with its latest count and what moved", () => {
    const later = (...changed: Deal[]) => ({ seen: seen([...STAGES.filter(([v]) => !changed.some(([x]) => x === v)), ...changed]), truncated: false, blank: 0, asOf: "2026-12-20" });
    test("won deals at a stage approved as open", () => {
      const counted = later(["Demo", 20, 6, "none"]);
      for (const q of [deals('stage = "Closed Won" or is_won = true'), deals("is_won = true"), none("is_won = true"), deals("is_won = false")]) {
        expect(cut(q, client(STAGES, { counted }))).toEqual([]);
        expect(shown()).toContain('"Is Won" doesn\'t fit the client\'s closed-won deals (counted 2026-12-20): on for 6 of 20 "Demo" deals, changed since approval');
      }
      // The approved values themselves don't move with the counts.
      expect(cut(deals(`stage in (${WON})`), client(STAGES, { counted }))).toEqual([]);
      expect(shown()).toBe("");
    });
    test("won and closed are told apart, and neither hides the other", () => {
      cut(deals("is_closed = false and is_won = false"), client(STAGES, { counted: later(["Demo", 20, 6, "none"], ["Legal", 5, 0, "all"]) }));
      expect(shown()).toContain('"Is Won" doesn\'t fit the client\'s closed-won deals (counted 2026-12-20): on for 6 of 20 "Demo" deals, changed since approval');
      expect(shown()).toContain('"Is Closed" doesn\'t fit the deals approved as won or lost (counted 2026-12-20): on for 5 of 5 "Legal" deals, changed since approval');
    });
    test("one that fits now but didn't then says both", () => {
      const then = [...STAGES.filter(([v]) => v !== "Demo"), ["Demo", 20, 6, "none"] as Deal];
      expect(cut(deals("is_won = true"), client(then, { counted: later() }))).toEqual([]);
      expect(shown()).toContain('fitted exactly the client\'s closed-won deals (counted 2026-12-20), but "Demo" changed since approval');
    });
    test("a new stage, a blank flag and one that wasn't counted each have their reason", () => {
      cut(deals("is_won = true"), client(STAGES, { counted: later(["Paid", 3, 3, "all"]) }));
      expect(shown()).toContain('on for 3 of 3 "Paid" deals, changed since approval');
      const blank = seen(STAGES).map((v) => (v.value === "Demo" ? { ...v, won: "mixed" as const, wonYes: 0, wonNo: 15 } : v));
      cut(deals("is_won = false"), client(STAGES, { counted: { ...later(), seen: blank } }));
      // Clay counts a blank flag as off, so five blank ones say nothing against the client's closed-won deals.
      expect(shown()).toContain('"Is Won" fitted exactly the client\'s closed-won deals (counted 2026-12-20)');
      const uncounted = seen(STAGES).map((v) => (v.value === "Demo" ? { value: v.value, count: 20 } : v));
      cut(deals("is_won = true"), client(STAGES, { counted: { ...later(), seen: uncounted } }));
      expect(shown()).toContain('"Demo" deals (20, not counted), changed since approval. Not every deal could be compared');
    });
  });

  test("an ordinary play gets two lines at most", () => {
    dealFields = [{ id: "stage", name: "Stage" }, { id: "is_won", name: "Is Won" }, { id: "is_closed", name: "Is Closed" }, { id: "close_date", name: "Close Date" }, { id: "amount", name: "Amount" }];
    const read: Record<string, Meaning> = { ...client(), do_not_contact_value: meaning("people", "dnc", "DNC Code", ["1"], ["0"]) };
    const suppress = people("dnc not_in (1) and headcount > 50");
    const plays: Array<[lines: number, ...cuts: string[]]> = [
      // Lookalikes off recent wins; win-back of lost deals; a nudge for deals at one open stage; outbound that keeps customers and open deals out.
      [0, deals(`stage in (${WON}) and close_date >= today() - interval 45 day`), suppress],
      [0, deals('stage = "Closed Lost" and close_date >= today() - interval 90 day'), suppress],
      [1, deals('stage = "Demo" and amount > 5000'), suppress],
      [1, `count from companies where not opportunities.exists(stage in (${WON})) and not opportunities.exists(is_closed = false)`, suppress],
    ];
    for (const [lines, ...cuts] of plays) {
      given(read);
      writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: cuts.map((query, i) => ({ name: `a${i}`, query })) }));
      // plan.md quotes the same cuts, as Plan writes them.
      writeFileSync(join(dir, "plan.md"), `## Audiences\n${cuts.map((q) => `- \`${q}\``).join("\n")}\n`);
      expect(checkFieldMeanings(dir)).toEqual([]);
      expect([cuts[0], meaningLines(dir).length]).toEqual([cuts[0], lines]);
    }
  });

  test("a closed stage in no meaning is named wherever a cut keeps won deals out", () => {
    const signed = client([...STAGES, ["Signed", 9, 0, "all"]]);
    for (const q of [none(`stage in (${WON})`), deals(`stage not_in (${WON})`), deals(`stage not_in (${WON}, "Closed Lost")`), deals("is_won = false"), none("is_won = true")]) {
      expect(cut(q, signed)).toEqual([]);
      expect(shown()).toContain('ets in "Signed" (9 deals): nobody has said whether that is won, lost or open');
      expect(shown().split("\n").length).toBeLessThanOrEqual(2);
    }
    cut(deals(`stage in (${WON})`), signed);
    expect(shown()).toBe("");
  });
});

describe("who gets past a cut that keeps an approved meaning out", () => {
  const again = (m: Meaning, ...added: Meaning["seen"]) => ({ ...m, counted: { seen: [...m.seen, ...added], truncated: false, blank: 0, asOf: "2026-12-20" } }) as Meaning;
  const line = (query: string, meanings: Record<string, Meaning>) => { expect(cut(query, meanings)).toEqual([]); return shown(); };
  const people = 'count from people where status not_in ("Unsubscribed", "Never email")';
  test("a value that is new since it was approved, with its number", () => {
    const dnc = again(MEANINGS.do_not_contact_value!, { value: "Do Not Email", count: 7 });
    expect(line(people, { do_not_contact_value: dnc })).toBe('prereqs.json "[GREENWARE] a" cuts by "Email Status": lets in "Do Not Email" (7 people): nobody has said what that value means.');
    const customer = again(MEANINGS.customer_value!, { value: "Paying Customer", count: 6 });
    expect(line('count from people where account.status not_in ("Customer", "VIP")', { customer_value: customer })).toContain('lets in "Paying Customer" (6 companies)');
    // One the cut names isn't let in, and one that was on the page when it was approved was judged there.
    expect(cut('count from people where status not_in ("Unsubscribed", "Never email", "Do Not Email")', { do_not_contact_value: dnc })).toEqual([]);
    expect(shown()).not.toContain("nobody has said");
    expect(line(people, MEANINGS)).toBe("");
  });
  test("a stage nobody gave a meaning, whether or not the CRM has a closed flag", () => {
    const won = meaning("deals", "stage", "Stage", ["Closed Won"], ["Signed", "Discovery", "Demo"]);
    const none = 'count from companies where not opportunities.exists(stage = "Closed Won")';
    expect(line(none, { closed_won: won })).toContain('lets in "Signed" (10 deals), "Discovery" (10 deals), "Demo" (10 deals): nobody has said whether those are won, lost or open');
    const open = { ...won, values: ["Signed", "Discovery", "Demo"] };
    const added = [{ value: "Partner", count: 9, won: "all" as const, wonYes: 9, wonNo: 0 }, { value: "Paid", count: 6 }];
    expect(line(none, { closed_won: won, open_deal: open })).toBe("");
    expect(line(none, { closed_won: again(won, ...added), open_deal: again(open, ...added) })).toContain('lets in "Partner" (9 deals, all marked won), "Paid" (6 deals)');
    // However many other conditions there are, and for the stages a person left unclear too.
    const many = Array.from({ length: 14 }, (_, i) => (i % 2 ? `size_${i} > ${i}` : `not size_${i} > ${i}`)).join(" and ");
    expect(line(`count from people where status not_in ("Unsubscribed", "Never email") and ${many}`, { do_not_contact_value: again(MEANINGS.do_not_contact_value!, { value: "Do Not Email", count: 7 }) })).toContain('lets in "Do Not Email" (7 people)');
    expect(line(`count from people where not (status in ("Unsubscribed", "Never email") and ${many})`, MEANINGS)).toContain("in part: its other conditions decide who");
    expect(line('count from companies where not opportunities.exists(stage = "Signed")', { closed_won: won, closed_unclear: { ...won, values: ["Signed"] } })).toContain('keeps out "Signed" only');
    // A cut that takes won deals only lets neither in.
    expect(line(deals('stage = "Closed Won"'), { closed_won: again(won, ...added), open_deal: again(open, ...added) })).toBe("");
  });
  test("values gw couldn't list, and blanks when most records have none", () => {
    const m = MEANINGS.do_not_contact_value!;
    expect(line(people, { do_not_contact_value: { ...m, leftOut: 3 } })).toContain('lets in 3 people whose "Email Status" gw can\'t show');
    expect(line(people, { do_not_contact_value: { ...m, blank: 4000 } })).toContain('leaves values out by "Email Status", blank for 4,000 of 4,030 people: Clay lets the blank ones through on a text field, and gw hasn\'t checked a dropdown one.');
    expect(line(people, { do_not_contact_value: { ...m, blank: 30 } })).toBe("");
  });
  test("an audience of people nobody may contact is a line, unless the play suppresses it", () => {
    const only = 'count from people where status in ("Unsubscribed", "Never email")';
    expect(line(only, MEANINGS)).toContain('lets in people a person approved as do not contact ("Unsubscribed", "Never email")');
    const suppress = (query: string, meanings = MEANINGS) => { given(meanings); writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", role: "suppression", query }] })); writeFileSync(join(dir, "plan.md"), `## Audiences\n\`${query}\`\n`); expect(checkFieldMeanings(dir)).toEqual([]); return shown(); };
    expect(suppress(only)).toBe("");
    expect(suppress(deals('stage in ("Closed Won", "Signed")'))).toBe("");
    // What isn't in a list the play suppresses is who gets in.
    expect(suppress(only, { do_not_contact_value: again(MEANINGS.do_not_contact_value!, { value: "Do Not Email", count: 7 }) })).toContain('lets in "Do Not Email" (7 people)');
    expect(suppress(`${only} and title = "CEO"`)).toContain('lets in "Unsubscribed", "Never email" in part: `title = "CEO"` decides who is left out, and everyone else still gets in');
    expect(suppress(deals('stage in ("Closed Won", "Signed") and close_date >= today() - interval 45 day'))).toContain('lets in "Closed Won", "Signed" in part');
  });
  test("a sentence after a full stop starts with a capital, and what doesn't fit in one line gets another", () => {
    expect(line(deals('stage in ("Closed Won", "Signed") and win_loss = "x"'), MEANINGS)).toContain('takes "Closed Won", "Signed" only. It also uses "win_loss"');
    const won = flagged(MEANINGS.closed_won!, (v) => (["Closed Won", "Signed"].includes(v) ? [10, 0] : [0, 10]));
    const now = flagged(MEANINGS.closed_won!, (v) => (v === "Demo" ? [4, 6] : ["Closed Won", "Signed"].includes(v) ? [10, 0] : [0, 10]));
    expect(line(deals('is_won = true and deal_status = "x"'), { closed_won: { ...won, counted: { seen: now.seen, truncated: false, blank: 0, asOf: "2026-12-20" } } as Meaning }).split("\n")).toEqual([
      'prereqs.json "[GREENWARE] a" cuts by `is_won = true`: "Is Won" doesn\'t fit the client\'s closed-won deals (counted 2026-12-20): on for 4 of 10 "Demo" deals, changed since approval.',
      'prereqs.json "[GREENWARE] a" also, by `is_won = true`: uses "deal_status" (`deal_status = "x"`), which nobody compared with the approved values.',
    ]);
  });
  test("a list a play leaves out says who it misses when it stops early or asks for more than the values", () => {
    const only = 'count from people where status in ("Unsubscribed", "Never email")';
    const suppress = (query: string) => { given(); writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", role: "suppression", query }] })); return shown(); };
    expect(suppress(only)).toBe("");
    for (const [more, by] of [["limit 10", "`limit 10` decides"], ['and region = "EMEA"', '`region = "EMEA"` decides'], ['and region = "EMEA" order by name limit 10', '`region = "EMEA"` and `limit 10` decide']] as const) expect(suppress(`${only} ${more}`)).toBe(`prereqs.json "a" cuts by "Email Status": lets in "Unsubscribed", "Never email" in part: ${by} who is left out, and everyone else still gets in.`);
    expect(suppress('count from people where status contains "Unsub" limit 10')).toContain("lets in everyone past `limit 10`, which is all it leaves out");
    // Whom a play reaches may be as few as it likes.
    expect(cut(`${people} limit 10`)).toEqual([]);
    expect(shown()).toBe("");
  });
  test("a condition anywhere in a list a play leaves out decides who is left out", () => {
    const WON = 'stage in ("Closed Won", "Signed")';
    const flag = { ...flagged(MEANINGS.closed_won!, (v) => (["Closed Won", "Signed"].includes(v) ? [10, 0] : [0, 10])) };
    const suppress = (query: string, meanings: Record<string, Meaning> = MEANINGS) => { given(meanings); writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", role: "suppression", query }] })); return shown(); };
    const says = (by: string, start = '"Stage"') => `prereqs.json "a" cuts by ${start}: lets in "Closed Won", "Signed" in part: ${by} who is left out, and everyone else still gets in.`;
    expect(suppress(deals(WON))).toBe("");
    expect(suppress(`${deals(WON)} and region = "EMEA"`)).toBe(says('`region = "EMEA"` decides'));
    expect(suppress(`count from people where account.opportunities.exists(${WON}) and title = "CEO"`)).toBe(says('`title = "CEO"` decides'));
    expect(suppress(`${deals(`${WON} and amount > 9`)} and region = "EMEA"`)).toBe(says('`amount > 9` and `region = "EMEA"` decide'));
    expect(suppress(`${deals(WON)} and people.exists(title = "CEO")`)).toBe(says("a condition on its people decides"));
    expect(suppress(`${deals("is_won = true")} and region = "EMEA"`, { closed_won: flag })).toContain(says('`region = "EMEA"` decides', "`is_won = true`"));
    // One that only adds to the list lets nobody past, and one that can never hold leaves it empty.
    expect(suppress(`${deals(WON)} or region = "EMEA"`)).toBe('prereqs.json "a" cuts by "Stage": keeps out "Closed Won", "Signed" only. Its other conditions decide too.');
    expect(suppress(`${deals(WON)} and region = "EMEA" and not region = "EMEA"`)).toBe('prereqs.json "a" cuts by "Stage": keeps nobody out, because its conditions never hold together.');
    // Whom a play reaches may be as few as it likes.
    expect(cut(`${deals(WON)} and region = "EMEA"`)).toEqual([]);
    expect(shown()).toBe("");
    // More conditions than can be tried are taken together, and the line still says it is only in part.
    expect(suppress(`${deals(WON)} and ${Array.from({ length: 14 }, (_, i) => `size_${i} > ${i}`).join(" and ")}`)).toBe(says("its other conditions decide"));
  });
  test("a long list names what is dangerous however small, and ends with how much it hides and where", () => {
    const dnc = again(MEANINGS.do_not_contact_value!, ...(["Newsletter", "Weekly", "Monthly", "Events", "Product", "Webinar"].map((value, i) => ({ value, count: 200 - i }))), { value: "Do Not Email", count: 7 }, { value: "GDPR erasure request", count: 3 });
    expect(line(people, { do_not_contact_value: dnc })).toBe('prereqs.json "[GREENWARE] a" cuts by "Email Status": lets in 8 values nobody gave a meaning: "Do Not Email" (7), "GDPR erasure request" (3), "Newsletter" (200), "Weekly" (199), "Monthly" (198) and 3 more, 588 people: `gw client sheet tmp --all`.');
    const stages = again(flagged(MEANINGS.closed_won!, (v) => (["Closed Won", "Signed"].includes(v) ? [10, 0] : [0, 10])), ...["Trial", "Pilot", "Paused", "Legal", "Review"].map((value, i) => ({ value, count: 15 - i, won: "none" as const, wonYes: 0, wonNo: 15 - i })), { value: "Partner Deal", count: 4, won: "all", wonYes: 4, wonNo: 0 }, { value: "Upsell", count: 2, won: "mixed", wonYes: 1, wonNo: 1 });
    const said = line('count from companies where not opportunities.exists(stage in ("Closed Won", "Signed"))', { closed_won: stages });
    for (const one of ['"Partner Deal" (4, all won)', '"Upsell" (2, 1 won)', "`gw client sheet tmp --all`"]) expect(said).toContain(one);
    expect(said).toMatch(/ and \d+ more, \d+ deals: `/);
    // More than five of them take more lines, and none is left out.
    const many = Array.from({ length: 12 }, (_, i) => `Do not contact ${i}`);
    const all = line(people, { do_not_contact_value: again(MEANINGS.do_not_contact_value!, { value: "Newsletter", count: 900 }, ...many.map((value) => ({ value, count: 1 }))) });
    for (const v of many) expect(all).toContain(`"${v}"`);
    expect(all).toContain(" and 1 more, 900 people: `gw client sheet tmp --all`");
  });
  test("the first line of everything comes before any line that goes on from one", () => {
    const partners = Array.from({ length: 64 }, (_, i) => ({ value: `Partner ${i}`, count: 100 - i, won: "all" as const, wonYes: 100 - i, wonNo: 0 }));
    const won = again(flagged(MEANINGS.closed_won!, (v) => (["Closed Won", "Signed"].includes(v) ? [10, 0] : [0, 10])), ...partners);
    given({ closed_won: won, do_not_contact_value: again(MEANINGS.do_not_contact_value!, { value: "GDPR erasure request", count: 3 }) });
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", query: 'count from companies where not opportunities.exists(stage in ("Closed Won", "Signed"))' }, { name: "b", query: people }] }));
    const lines = shown().split("\n");
    expect(lines.length).toBeGreaterThan(10);
    expect(lines[1]).toContain('"GDPR erasure request" (3 people)');
    expect(lines.map((x) => / also, by "Stage": /.test(x))).toEqual(lines.map((_, i) => i > 1));
    for (const { value } of partners) expect(shown()).toContain(`"${value}"`);
    expect(shown().match(/all marked won/g)).toHaveLength(1);
  });
  test("a few stages that are all marked won say so once", () => {
    const stage = (value: string, count: number, yes: number) => ({ value, count, won: yes === count ? "all" as const : yes ? "mixed" as const : "none" as const, wonYes: yes, wonNo: count - yes });
    const base = flagged(MEANINGS.closed_won!, (v) => (["Closed Won", "Signed"].includes(v) ? [10, 0] : [0, 10]));
    const said = (...more: ReturnType<typeof stage>[]) => line('count from companies where not opportunities.exists(stage in ("Closed Won", "Signed"))', { closed_won: { ...base, counted: { ...base, seen: [...base.seen.filter((x) => ["Closed Won", "Signed"].includes(x.value)), ...more] } } as Meaning });
    expect(said(stage("Paid", 9, 9), stage("Partner", 4, 4), stage("Legal", 6, 2))).toContain('lets in "Paid" (9 deals), "Partner" (4 deals), all marked won, and "Legal" (6 deals, 2 marked won): nobody has said whether those are won, lost or open');
    expect(said(stage("Paid", 9, 9), stage("Partner", 4, 4))).toContain('lets in "Paid" (9 deals), "Partner" (4 deals), all marked won: nobody has said');
    expect(said(stage("Paid", 9, 9))).toContain('lets in "Paid" (9 deals, all marked won): nobody has said whether that is won');
  });
  test("the same exists written twice is one condition, and two others are counted", () => {
    const WON = 'opportunities.exists(stage in ("Closed Won", "Signed"))';
    const suppress = (where: string) => { given(MEANINGS); writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", role: "suppression", query: `count from companies where ${where}` }] })); return shown(); };
    for (const twice of [`${WON} and ${WON}`, `${WON} or ${WON}`, `${WON} and opportunities.exists(stage in ("Signed", "Closed Won"))`]) {
      expect(suppress(twice)).not.toContain("in part");
      expect(suppress(twice)).toContain('keeps out "Closed Won", "Signed" only');
      expect(suppress(twice)).not.toContain("separate conditions");
      expect([suppress(twice).match(/keeps out/gi)!.length, suppress(twice).includes("those above")]).toEqual([1, false]);
    }
    // About another record it is another condition, and so is one that asks for something else.
    expect(suppress(`${WON} and people.exists(title = "CEO")`)).toContain("in part: a condition on its people decides who is left out");
    expect(suppress(`${WON} and people.exists(title = "CEO") and people.exists(title = "CFO")`)).toContain("in part: 2 conditions on its people decide who is left out");
    expect(suppress(`${WON} and opportunities.exists(amount > 9)`)).toContain("in part: a condition on its deals decides who is left out");
    // Among many conditions too.
    expect(suppress(`${WON} and ${WON} and ${Array.from({ length: 14 }, (_, i) => `size_${i} > ${i}`).join(" and ")}`)).toContain("in part: its other conditions decide who");
  });
  test("a condition is quoted as the query has it, with its not", () => {
    const suppress = (where: string) => { given(MEANINGS); writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", role: "suppression", query: `count from companies where opportunities.exists(stage in ("Closed Won", "Signed")) and ${where}` }] })); return shown(); };
    for (const one of ["industry is not null", 'industry != "Software"', 'industry not_in ("Software", "Retail")', "industry is null"]) expect(suppress(one)).toContain(`in part: \`${one}\` decides who is left out`);
    // Written both ways it is still one condition: the list is empty.
    expect(suppress("industry is not null and industry is null")).toContain("keeps nobody out");
  });
  test("a refusal speaks of the client's customers in plain words", () => {
    const [refused] = cut('count from people where account.status = "Customer"');
    expect(refused).toContain('leaves out "VIP", but the client\'s current customers have "Status" = "Customer", "VIP" (`status`)');
  });
  test("fields that are blank on most records are one line for the whole play", () => {
    const blank = { do_not_contact_value: { ...MEANINGS.do_not_contact_value!, blank: 4000 }, customer_value: { ...MEANINGS.customer_value!, blank: 900 } };
    given(blank);
    const accounts = 'count from companies where status not_in ("Customer", "VIP")';
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", query: accounts }, { name: "b", query: people }, { name: "c", query: `${people} and account.status not_in ("Customer", "VIP")` }] }));
    expect(shown().split("\n")).toEqual(['prereqs.json "b" (also prereqs.json "c", prereqs.json "a") leaves values out by "Email Status", blank for 4,000 of 4,030 people, and "Status", blank for 900 of 930 companies: Clay lets the blank ones through on a text field, and gw hasn\'t checked a dropdown one.']);
  });
  test("no line is longer than about 40 words, however many stages there are, and no stage is in it twice", () => {
    const names = Array.from({ length: 190 }, (_, i) => `Stage ${String(i).padStart(3, "0")}`);
    const later = names.map((value, i) => ({ value, count: 400 - i, wonYes: i % 3 ? 0 : 400 - i, wonNo: i % 3 ? 400 - i : 0, won: i % 3 ? "none" as const : "all" as const }));
    const won = flagged(meaning("deals", "stage", "Stage", ["Closed Won", "Signed"], ["Demo"]), (v) => (v === "Demo" ? [0, 10] : [10, 0]));
    const now = again({ ...won, marks: { won: { id: "is_won", name: "Is Won" } } }, ...later);
    const none = (body: string) => `count from companies where not opportunities.exists(${body})`;
    const WON = 'stage in ("Closed Won", "Signed")';
    for (const q of [none(WON), none("is_won = true"), none(`(${WON} or is_won = true) and win_loss = "Win" and probability > 90 and outcome = "Good" and close_date > today()`), deals("stage is not null"), deals(`${WON} or is_won = true`), deals(`${WON} and lower(stage) = "a very long text that goes on and on and says nothing at all to anybody who reads it, ever, anywhere"`)]) {
      given({ closed_won: now }); prereqs(q);
      expect(shown()).not.toBe("");
      for (const one of shown().split("\n")) {
        expect([one, one.split(/\s+/).length <= 44]).toEqual([one, true]);
        const stages = one.match(/"Stage \d+"/g) ?? [];
        expect([one, new Set(stages).size, stages.length <= 5]).toEqual([one, stages.length, true]);
      }
    }
    expect(cut(none(WON), { closed_won: now })).toEqual([]);
// Every stage marked won is named, however small, then the number of deals behind the rest and where they are listed.
    expect(shown()).toContain('lets in 191 stages nobody called won, lost or open. 64 are all marked won: "Stage 000" (400), "Stage 003" (397)');
    for (const v of later.filter((x) => x.won === "all")) expect(shown()).toContain(`"${v.value}" (${v.count})`);
    expect(shown().match(/all marked won/g)).toHaveLength(1);
    expect(shown()).toEndWith(' and 122 more, 36,522 deals: `gw client sheet tmp --all`.');
  });

  test("the rule itself, on random cuts: whoever gets in because of a new value or one more condition, there is a line", () => {
    let seed = 1763;
    const pick = <T>(of: readonly T[]): T => { seed = (seed * 48271) % 2147483647; return of[seed % of.length]!; };
    const WON = ["Closed Won", "Signed"], LOST = ["Closed Lost"], OPEN = ["Demo", "Negotiation"];
    interface Row { stage: string; big: boolean; recent: boolean }
    type Made = { text: string; holds: (r: Row) => boolean };
    const rows = (stages: string[]): Row[] => stages.flatMap((stage) => [true, false].flatMap((big) => [true, false].map((recent) => ({ stage, big, recent }))));
    const more = (): Made => pick([{ text: "amount > 9", holds: (r: Row) => r.big }, { text: "close_date >= today() - interval 45 day", holds: (r: Row) => r.recent }, { text: "not amount > 9", holds: (r: Row) => !r.big }]);
    const both = (kind: "and" | "or", a: Made, b: Made): Made => ({ text: `(${a.text}) ${kind} (${b.text})`, holds: (r) => (kind === "and" ? a.holds(r) && b.holds(r) : a.holds(r) || b.holds(r)) });
    const no = (a: Made): Made => ({ text: `not (${a.text})`, holds: (r) => !a.holds(r) });
    const atom = (): Made => {
      if (pick([0, 0, 0, 1])) return more();
      const values = pick([WON, WON, LOST, OPEN, [...WON, ...LOST]]);
      const not = pick([true, false]);
      return { text: `stage ${not ? "not_in" : "in"} (${values.map((v) => `"${v}"`).join(", ")})`, holds: (r) => values.includes(r.stage) !== not };
    };
    const tree = (deep: number): Made => { const kind = deep ? pick(["and", "or", "not", "atom", "atom"] as const) : "atom"; return kind === "atom" ? atom() : kind === "not" ? no(tree(deep - 1)) : both(kind, tree(deep - 1), tree(deep - 1)); };
    const seen = [...WON, ...LOST, ...OPEN].map((value) => ({ value, count: 10 }));
    const known = Object.fromEntries((["closed_won", "closed_lost", "open_deal"] as const).map((key) => [key, MEANINGS[key]!]));
    const later = Object.fromEntries(Object.entries(known).map(([key, m]) => [key, { ...m, counted: { seen: [...seen, { value: "Partner", count: 9 }], truncated: false, blank: 0, asOf: "2026-12-20" } } as Meaning]));
    const tally = { value: 0, condition: 0, silent: 0 };
    for (let i = 0; i < 1500; i++) {
      const [body, not, suppresses] = [tree(2), pick([true, false]), pick([true, false, false])];
      // A company with the one deal `r`: whether the play reaches it.
      const reaches = (x: Made, r: Row) => (x.holds(r) !== not) !== suppresses;
      const print = (x: Made, meanings: Record<string, Meaning>) => {
        given(meanings);
        writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", role: suppresses ? "suppression" : "source", query: `count from companies where ${not ? "not " : ""}opportunities.exists(${x.text})` }] }));
        return [...checkFieldMeanings(dir), ...meaningLines(dir)].join("\n");
      };
      const approved = rows([...WON, ...LOST, ...OPEN]);
      // A stage nobody gave a meaning gets in where the same deal at an approved one is kept out.
      const slips = rows(["Partner"]).some((r) => reaches(body, r) && approved.some((a) => a.big === r.big && a.recent === r.recent && !reaches(body, a)));
      if (slips) { tally.value++; expect([body.text, not, suppresses, print(body, later)]).toEqual([body.text, not, suppresses, expect.stringMatching(/Partner|any (?:other )?value/)]); }
      // One more condition lets in a deal the cut kept out before.
      const extra = pick([both("and", body, more()), both("or", body, more())]);
      if (approved.some((r) => !reaches(body, r) && reaches(extra, r) && /stage/.test(body.text))) { tally.condition++; expect([extra.text, not, suppresses, print(extra, known)]).toEqual([extra.text, not, suppresses, expect.stringMatching(/ in part|other conditions|any value|nothing by its values|keeps nobody out/)]); }
      if (!slips && print(body, later) === "") tally.silent++;
    }
    for (const n of Object.values(tally)) expect(n).toBeGreaterThan(40);
  });
});

/** The same rules whatever the client's field holds: words, a list to pick from, yes or no, or numbers. */
describe("a customer or do-not-contact field, by what it holds", () => {
  type Kind = { yes: string; both: string; no: string; meanings: Record<string, Meaning>; mapped?: Record<string, Mapped>; name: string };
  const field = (id: string, name: string) => ({ id, name });
  const flagOf = (entityType: Meaning["entityType"], id: string, name: string, means: "true" | "false"): Meaning => ({ ...meaning(entityType, id, name, [means], [means === "true" ? "false" : "true"]), yesNo: true });
  const kinds: Record<string, Kind> = {
    text: { yes: '= "Opted out"', both: 'in ("Opted out")', no: '!= "Opted out"', name: '"Opted out"', meanings: { do_not_contact_value: meaning("people", "opt", "Opt", ["Opted out"], ["OK"]), customer_value: meaning("companies", "cust", "Cust", ["Opted out"], ["OK"]) } },
    select: { yes: '= "Yes"', both: 'in ("Yes")', no: 'not_in ("Yes")', name: '"Yes"', meanings: { do_not_contact_value: meaning("people", "opt", "Opt", ["Yes"], ["No"]), customer_value: meaning("companies", "cust", "Cust", ["Yes"], ["No"]) } },
    "yes/no": { yes: "= true", both: "= true", no: "!= true", name: "do-not-contact people", meanings: { do_not_contact_value: flagOf("people", "opt", "Opt", "true"), customer_value: flagOf("companies", "cust", "Cust", "true") } },
    // "OK to contact", "Active Prospect": no is what a person approved.
    "yes/no, turned round": { yes: "= false", both: "= false", no: "!= false", name: "do-not-contact people", meanings: { do_not_contact_value: flagOf("people", "opt", "OK to contact", "false"), customer_value: flagOf("companies", "cust", "Active Prospect", "false") } },
    number: { yes: "= 1", both: "in (1)", no: "!= 1", name: '"1"', meanings: { do_not_contact_value: meaning("people", "opt", "Opt", ["1"], ["0"]), customer_value: meaning("companies", "cust", "Cust", ["1"], ["0"]) } },
  };
  const say = (k: Kind, query: string, role = "source") => {
    mapped = k.mapped; given(k.meanings);
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", role, query }] }));
    return checkFieldMeanings(dir).length ? "refused" : shown();
  };
  for (const [kind, k] of Object.entries(kinds)) test(kind, () => {
    const people = (body: string) => `count from people where ${body}`;
    const companies = (body: string) => `count from companies where ${body}`;
    // Exact: silent.
    for (const q of [people(`opt ${k.no}`), people(`opt ${k.no} and headcount > 5`), people(`not opt ${k.yes}`), companies(`not people.exists(opt ${k.yes})`), people(`account.cust ${k.no}`), people(`account.cust ${k.yes}`), companies(`cust ${k.both}`), companies(`not cust ${k.both}`)]) expect([q, say(k, q)]).toEqual([q, ""]);
    expect(say(k, people(`opt ${k.yes}`), "suppression")).toBe("");
    // The whole audience is people nobody may contact.
    for (const q of [people(`opt ${k.yes}`), companies(`people.exists(opt ${k.yes})`)]) expect(say(k, q)).toContain("lets in people a person approved as do not contact");
    // One more condition lets some of them in.
    for (const q of [people(`opt ${k.no} or title = "CEO"`), companies(`not people.exists(opt ${k.yes} and title = "CEO")`), people(`not (opt ${k.yes} and title = "CEO")`)]) expect([q, say(k, q)]).toEqual([q, expect.stringContaining(`lets in ${k.name} in part: \`title = "CEO"\` decides who`)]);
    expect(say(k, people(`account.cust ${k.no} or title = "CEO"`))).toContain('in part: `title = "CEO"` decides who');
    for (const more of ["limit 10", 'and region = "EMEA"']) expect(say(k, people(`opt ${k.yes} ${more}`), "suppression")).toContain("everyone else still gets in");
    // Beside the `exists` it decides just the same.
    expect(say(k, companies(`people.exists(opt ${k.yes})`), "suppression")).toBe("");
    for (const q of [companies(`people.exists(opt ${k.yes}) and region = "EMEA"`), companies(`region = "EMEA" and people.exists(opt ${k.yes})`), companies(`not (not people.exists(opt ${k.yes}) or not region = "EMEA")`)]) expect([q, say(k, q, "suppression")]).toEqual([q, expect.stringContaining(`lets in ${k.name} in part: \`region = "EMEA"\` decides who is left out, and everyone else still gets in`)]);
    // The wrong way round, and shapes that say something else.
    expect(say(k, people(`opt ${k.no}`), "suppression")).toContain("lets in people a person approved as do not contact");
    for (const q of [people("opt is null"), people("opt is not null"), people(`opt ${k.yes} or headcount > 5`), people('opt = "Maybe"'), people('opt like "%O%"'), people("lower(opt) = 1"), companies(`people.count(opt ${k.yes}) = 0`), companies(`people.exists(opt ${k.no})`), companies(`people.exists(opt ${k.yes}`)]) expect([q, say(k, q)]).not.toEqual([q, ""]);
  });
  test("500 random cuts have a line, or none, alike whatever the field holds", () => {
    let seed = 2763;
    const pick = <T>(of: readonly T[]): T => { seed = (seed * 48271) % 2147483647; return of[seed % of.length]!; };
    type Made = (k: Kind) => string;
    const atom = (): Made => pick<Made>([(k) => `opt ${k.yes}`, (k) => `opt ${k.no}`, () => "headcount > 5", () => 'title = "CEO"', () => "opt is_null"]);
    const tree = (deep: number): Made => {
      const kind = deep ? pick(["and", "or", "not", "atom"] as const) : "atom";
      if (kind === "atom") return atom();
      const a = tree(deep - 1);
      if (kind === "not") return (k) => `not (${a(k)})`;
      const b = tree(deep - 1);
      return (k) => `(${a(k)}) ${kind} (${b(k)})`;
    };
    const tally: Record<string, number> = { silent: 0, refused: 0, line: 0 };
    for (let i = 0; i < 500; i++) {
      const [body, role, start] = [tree(3), pick(["source", "source", "suppression"]), pick(["count from people where ", "count from companies where people.exists(", "count from companies where not people.exists("])];
      const query: Made = (k) => `${start}${body(k)}${start.endsWith("(") ? ")" : ""}`;
      // Asked of a yes/no field, `is_null` is "not yes": the test below has that.
      const alike = Object.entries(kinds).filter(([, k]) => !(k.meanings.do_not_contact_value!.yesNo && /is_null/.test(body(k))));
      const lines = alike.map(([kind, k]) => [kind, /^(?:refused)?$/.exec(say(k, query(k), role))?.[0] ?? "line"] as const);
      const [[, as]] = lines as [(typeof lines)[number]];
      expect([query(kinds["yes/no"]!), role, Object.fromEntries(lines)]).toEqual([query(kinds["yes/no"]!), role, Object.fromEntries(alike.map(([kind]) => [kind, as]))]);
      if (/opt/.test(body(kinds.text!))) tally[as || "silent"]!++;
    }
    for (const n of Object.values(tally)) expect(n).toBeGreaterThan(10);
  });
  test("yes/no: false and a double negative are read as what they are", () => {
    const k = kinds["yes/no"]!;
    for (const q of ["opt = false", "not opt = true", "NOT opt = TRUE", "account.cust = false", "account.cust = true"]) expect([q, say(k, `count from people where ${q}`)]).toEqual([q, ""]);
    for (const q of ["opt != false", "not opt = false"]) expect([q, say(k, `count from people where ${q}`)]).toEqual([q, expect.stringContaining("lets in people a person approved as do not contact")]);
    const most = (means: "true" | "false"): Kind => ({ ...k, meanings: { do_not_contact_value: { ...flagOf("people", "opt", "Opt", means), blank: 85 } } });
    // Clay counts a blank as no, so nothing is open about one, however many there are.
    for (const q of ["opt = false", "opt != true"]) expect(say(most("true"), `count from people where ${q}`)).toBe("");
    for (const q of ["opt != false", "opt = true"]) expect(say(most("false"), `count from people where ${q}`)).toBe("");
  });
  test("asking whether a yes/no field is filled in is told that Clay can't say, and what it counts instead", () => {
    const k = kinds["yes/no"]!;
    const told = "whether a yes/no field is filled in, which Clay can't tell: is_null counts everybody who is no, or not filled in, and is_not_null only the yes. Only = true is a safe test";
    for (const q of ["opt is_null", "not opt is_not_null and headcount > 5", "account.cust is_not_null", "opt is null"]) expect([q, say(k, `count from people where ${q}`)]).toEqual([q, expect.stringContaining(told)]);
    // `is_not_null` is the yes: the people nobody may contact.
    expect(say(k, "count from people where opt is_not_null")).toContain("lets in people a person approved as do not contact");
    // "Said no" counts nobody in Clay, also where records hold a stored no: the plan is refused, with the reason.
    expect(say(k, "count from people where opt = false and opt is_not_null")).toBe("refused");
    expect(checkFieldMeanings(dir).join("\n")).toMatch(/matches nothing.*asks with `opt is_not_null`.*Only = true is a safe test/);
    // Beside "not yes" it asks for no more than Clay gives, and a text field can be blank.
    for (const q of ["opt is_null or opt = false", "opt != true or opt is_null"]) expect([q, say(k, `count from people where ${q}`)]).toEqual([q, expect.not.stringContaining("filled in, which")]);
    expect(say(kinds.text!, "count from people where opt is_null")).not.toContain("filled in, which");
    expect(cut(deals("is_won is_null"), { closed_won: flagged(MEANINGS.closed_won!, (v) => (["Closed Won", "Signed"].includes(v) ? [10, 0] : [0, 10])) })).toEqual([]);
    expect(shown()).toContain("asks with `is_won is_null`");
  });
  test("a field where no means do not contact is held to that, not to its yes", () => {
    const ok: Kind = { ...kinds["yes/no"]!, meanings: { do_not_contact_value: { ...flagOf("people", "ok_contact", "OK to contact", "false"), seen: [{ value: "true", count: 900 }, { value: "false", count: 20 }] } } };
    expect(say(ok, "count from people where ok_contact = true")).toBe("");
    for (const q of ["ok_contact != true", "ok_contact = false"]) expect(say(ok, `count from people where ${q}`)).toBe(`prereqs.json "a" cuts by "OK to contact": lets in people a person approved as do not contact.${q.includes("!") ? ' Takes people whose "OK to contact" is no, or not filled in.' : ""}`);
    expect(say(ok, "count from people where ok_contact = false", "suppression")).toBe("");
    expect(say(ok, "count from people where ok_contact = true", "suppression")).toContain("lets in people a person approved as do not contact");
  });
  test("until a person has confirmed which way a yes/no field goes, the line says so and claims neither", () => {
    const open: Kind = { ...kinds["yes/no"]!, meanings: {}, mapped: { do_not_contact_value: { entityType: "people", field: field("ok_contact", "OK to contact"), yesNo: true } } };
    for (const q of ["ok_contact = true", "ok_contact != true", "ok_contact = false", 'ok_contact = true and region = "EMEA"', "ok_contact"]) for (const role of ["source", "suppression"]) {
      const line = say(open, `count from people where ${q}`, role);
      expect([q, line.split("\n").length]).toEqual([q, 1]);
      expect(line).toMatch(/^prereqs.json "a" cuts by "OK to contact" \(`.+`\), and nobody has confirmed whether yes or no means "do not contact", so gw can't say who gets in\. Settle it on the client's sheet: `gw client sheet \S+`\.$/);
    }
  });
  test("a yes/no field compared with 1, with text or with nothing is one line that says gw doesn't read it", () => {
    for (const q of ["cust = 1", 'cust = "Yes"', "cust in (1, 2)", "cust", "not cust", "cust != 0"]) {
      const line = say(kinds["yes/no"]!, `count from companies where ${q}`);
      expect([q, line]).toEqual([q, expect.stringMatching(/^prereqs.json "a" compares `cust.*` in a way gw doesn't read, so gw can't tell whether it uses the approved values: see "Cust" in /)]);
      expect(line.split("\n")).toHaveLength(1);
    }
    // A value of a text field that isn't one of its own is said once too.
    for (const q of ['status = "Nope"', 'status in ("Nope", "Never")']) expect(say({ ...kinds.text!, meanings: MEANINGS }, `count from companies where ${q}`).split("\n")).toHaveLength(1);
  });
  test("fields nobody approved values of are one line for the play, with the command that settles them", () => {
    const none: Kind = { ...kinds.number!, meanings: {}, mapped: { do_not_contact_value: { entityType: "people", field: field("opt", "DNC Code"), yesNo: false }, customer_value: { entityType: "companies", field: field("cust", "Is Customer"), yesNo: true } } };
    for (const q of ["opt = 1", "opt not_in (1, 2)", "opt > 0", "opt is null", "lower(opt) = 1", "opt = 1 and opt = 2"]) {
      const lines = say(none, `count from people where ${q}`).split("\n");
      expect([q, lines]).toEqual([q, [expect.stringContaining('cuts by "DNC Code"')]]);
      expect(lines[0]).toContain('nobody has confirmed which of its values mean "do not contact"');
    }
    given({}); mapped = none.mapped; given({});
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", query: "count from people where opt = 1" }, { name: "b", query: "count from people where account.cust = true and opt != 2" }, { name: "c", query: "count from companies where cust = false" }] }));
    expect(shown()).toMatch(/^prereqs.json "a" \(also prereqs.json "b", prereqs.json "c"\) cuts by fields with no confirmed meaning: "DNC Code" \(which of its values mean "do not contact"\) and "Is Customer" \(whether yes or no means "a current customer"\), so gw can't say who gets in\. Settle them on the client's sheet: `gw client sheet \S+`\.$/);
    expect(say(none, "count from people where headcount > 5")).toBe("");
    expect(say({ ...none, meanings: { do_not_contact_value: meaning("people", "opt", "DNC Code", []) } }, "count from people where opt = 1")).toContain("a person said none of its values mean");
  });
  test("a line names the file this play has", () => {
    const at = (name: string) => join(dir, ".greenware", "context", "client", name);
    const line = () => say(kinds.text!, "count from people where lower(opt) = 1");
    expect(line()).toContain("in field-meanings.json");
    writeFileSync(at("fields.yaml"), "fields: {}\n");
    expect(line()).toContain('see "Opt" in field-meanings.json'); // the map says which field, not which values
    writeFileSync(at("client-facts.md"), "# facts\n");
    expect(line()).toContain('see "Opt" in client-facts.md');
  });
  test("a saved audience whose filter compares one is a line", () => {
    given(kinds["yes/no"]!.meanings);
    writeFileSync(join(dir, ".greenware", "context", "client", "workspace.json"), JSON.stringify(wsFacts({ audiences: { companies: [{ id: "audseg_c1", name: "Customers", description: null, filter: { type: "Bool", key: "cust", operator: "is", value: true }, count: 5 }] } })));
    writeFileSync(join(dir, "plan.md"), "## Audiences\n| Role | Audience | Name | Origin | Expected | Justification |\n| --- | --- | --- | --- | --- | --- |\n| source | Customers (audseg_c1) | audience.source.c | existing | ~5 | recipe |\n");
    expect(shown()).toContain('whose filter compares "Cust"');
  });
});

describe("where a cut is written", () => {
  const plan = (body: string) => { given(); writeFileSync(join(dir, "plan.md"), body); };
  const half = 'count from companies where opportunities.exists(stage = "Closed Won")';
  test("a query in a fenced block is held to the meanings", () => {
    plan(`## Audiences\n\n\`\`\`sql\ncount from companies\nwhere opportunities.exists(stage = "Closed Won")\n\`\`\`\n`);
    expect(checkFieldMeanings(dir).join("\n")).toContain('plan.md leaves out "Signed"');
    plan(`## Build steps\n\n1. Count it\n   \`\`\`json\n   ${JSON.stringify({ query: half })}\n   \`\`\`\n`);
    expect(checkFieldMeanings(dir).join("\n")).toContain('plan.md leaves out "Signed"');
    plan(`## Primitives\n1. \`gw clay audiences records search-count --query '${half}'\`\n`);
    expect(checkFieldMeanings(dir).join("\n")).toContain('plan.md leaves out "Signed"');
  });
  test("the same finding in two places is one line that names both", () => {
    const open = deals('stage = "Demo"');
    plan(`## Audiences\n\`${open}\`\n`);
    prereqs(open);
    expect(shown()).toBe('prereqs.json "[GREENWARE] a" (also plan.md) cuts by "Stage": takes "Demo" only.');
    plan(`## Audiences\n\`${half}\`\n`);
    prereqs(half);
    expect(checkFieldMeanings(dir)).toEqual([expect.stringContaining('prereqs.json "[GREENWARE] a" (also plan.md) leaves out "Signed"')]);
  });
  test("one a risk only talks about is a line at Gate A", () => {
    plan(`## Risks\n- We looked at \`${half}\` and dropped it.\n`);
    expect(checkFieldMeanings(dir)).toEqual([]);
    expect(shown()).toContain('leaves out "Signed"');
  });
});

describe("a saved audience a plan reuses", () => {
  const reuse = (filter: unknown) => {
    given();
    const audience = { id: "audseg_won1", name: "Won accounts", description: null, filter, count: 5 };
    writeFileSync(join(dir, ".greenware", "context", "client", "workspace.json"), JSON.stringify(wsFacts({ audiences: { companies: [audience] } })));
    writeFileSync(join(dir, "plan.md"), "## Audiences\n| Role | Audience | Name | Origin | Expected | Justification |\n| --- | --- | --- | --- | --- | --- |\n| source | Won accounts (audseg_won1) | audience.source.won | existing | ~5 | recipe |\n");
  };
  test("whose filter compares a field with a meaning is a line at Gate A, with the filter", () => {
    reuse({ type: "GroupOp", combinationMode: "And", items: [{ type: "Text", key: "stage", operator: "is", value: "Closed Won" }] });
    expect(checkFieldMeanings(dir)).toEqual([]);
    expect(shown()).toContain('plan.md reuses "Won accounts" (audseg_won1)');
    expect(shown()).toContain('"Closed Won"');
    expect(shown()).toContain("can't tell");
  });
  test("whose filter compares any deal field but the plainest is one too", () => {
    const leaf = (key: string) => ({ type: "BinOp", key, dataPath: ["opportunity", "field", key], operator: "Equal", value: "Win" });
    dealFields = [{ id: "stage", name: "Stage" }, { id: "win_loss", name: "Win/Loss" }, { id: "amount", name: "Amount" }];
    reuse({ type: "GroupOp", combinationMode: "And", items: [leaf("win_loss"), leaf("amount")] });
    expect(shown()).toContain('whose filter compares "Win/Loss" in a way gw doesn\'t read');
    reuse(leaf("amount"));
    expect(shown()).toBe("");
  });
  test("whose filter was never read is one too, and one about something else isn't", () => {
    reuse(null);
    expect(shown()).toContain("audseg_won1");
    reuse({ type: "Text", key: "industry", operator: "is", value: "SaaS" });
    expect(shown()).toBe("");
  });
});

describe("a play may mean something else only by saying so, where the person approving reads it", () => {
  const half = deals('stage = "Closed Won"');
  const risks = (line: string) => writeFileSync(join(dir, "plan.md"), `## Risks\n${line}\n\n## Build steps\n1. Go\n`);
  test("naming the meaning in spec.md or in passing turns nothing off", () => {
    given(); prereqs(half);
    writeFileSync(join(dir, "spec.md"), "## Scope\n- Departs from `fields.closed_won`: signed but unpaid deals are left out.\n");
    expect(checkFieldMeanings(dir)).toHaveLength(1);
    risks("- We use `fields.closed_won` as the client approved it, all of it.");
    expect(checkFieldMeanings(dir)).toHaveLength(1);
    risks("- Departs from `fields.closed_won`:");
    expect(checkFieldMeanings(dir)).toHaveLength(1);
    risks("```\n- Departs from `fields.closed_won`: signed but unpaid deals are left out.\n```");
    expect(checkFieldMeanings(dir)).toHaveLength(1);
  });
  test("its own line under Risks does, and Gate A shows it with what it leaves out", () => {
    given(); prereqs(half);
    risks("- Departs from `fields.closed_won`: signed but unpaid deals are left out on purpose.");
    expect(checkFieldMeanings(dir)).toEqual([]);
    expect(shown()).toContain("signed but unpaid deals are left out on purpose");
    expect(shown()).toContain('leaves out "Signed"');
  });
  test("a saved segment, which has no plan, says it in segment.json", () => {
    given();
    const segment = (over: object) => writeFileSync(join(dir, "segment.json"), JSON.stringify({ query: half, ...over }));
    segment({});
    expect(checkFieldMeanings(dir)[0]).toContain("departsFrom");
    segment({ departsFrom: { "fields.closed_won": "signed but unpaid deals are left out on purpose" } });
    expect(checkFieldMeanings(dir)).toEqual([]);
    expect(shown()).toContain("signed but unpaid deals are left out on purpose");
  });
  test("the person sees both among Gate A's own lines", async () => {
    const t = await factoryAtGateA();
    try {
      const play = loadPlay(t.f, { client: "acme", id: "p-01" });
      dir = playDir(t.f, play);
      given();
      const whole = JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8"));
      writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ ...whole, audiences: [{ entityType: "companies", name: "[GREENWARE] a", description: "won", role: "source", query: half, filter: { type: "GroupOp", combinationMode: "And", items: [] } }] }));
      writeFileSync(join(dir, "plan.md"), readFileSync(join(dir, "plan.md"), "utf8").replace("## Risks\n", "## Risks\n- Departs from `fields.closed_won`: signed but unpaid deals are left out on purpose.\n"));
      const lines = gateReviewLines(t.f, play, "A").map((l) => l.text).join("\n");
      expect(lines).toContain("signed but unpaid deals are left out on purpose");
    } finally {
      t.cleanup();
    }
  });
});

test("Clarify may ask how far back to look; only what a meaning is stays settled", () => {
  given();
  const ask = (question: string) => checkSettledQuestions(dir, { round: 1, questions: [{ id: "Q1", question, why: "w", default: "d", source: "human", priority: "P1", status: "open" }] } as QuestionsFile);
  for (const q of ["Which stage counts as closed-won?", "What does closed-won mean here?", "How do you define a closed won deal?", "What values mark do not contact?"]) expect(ask(q)).toHaveLength(1);
  for (const q of ["Which closed-won deals count: the last 45 days, or all time?", "What closed-won window counts, 45 days or a quarter?", "How many closed-won deals should each run take?", "Which closed-won deals count: all of them, or only those over $10k?"]) expect(ask(q)).toEqual([]);
});
