import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSoql, soqlProblems, soqlRange } from "../src/clay/soql.ts";
import { handoffAnswer, simulatedSoqlGaps } from "../src/clay/twin-crm.ts";
import { longId, RECORD_TYPES } from "../src/clay/twin-record-types.ts";
import { deals } from "../src/clay/twin-records.ts";
import { sameId } from "../src/clay/twin-soql.ts";
import { clientDir, PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay, playDir, refString } from "../src/core/play.ts";
import { planQueryErrors, planQueryNotes, salesforceReads } from "../src/core/plan-queries.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { validateStage } from "../src/core/validate.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** A plan's Salesforce query is checked before a person approves the plan (ORCHID-776). */
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

/** Everything Salesforce would say, one line each: "" when it accepts the query. */
const verdict = (query: string): string => soqlProblems(parseSoql(query)).map((e) => `${e.code} ${e.message} ${e.fix}`).join("\n");
const run = (soql_query: string) => handoffAnswer("salesforce-lookup-via-soql", { soql_query })!;
const found = (query: string): Record<string, any>[] => {
  const a = run(query);
  if (a.error) throw new Error(`${query}: ${a.error}`);
  return (a.result as { records: Record<string, any>[] } | null)?.records ?? [];
};

test("what Salesforce refuses is refused by its kind of error, with a form that works", () => {
  for (const [query, code, says] of [
    // The stopped play's own mistake, and the same on other ID fields.
    ["SELECT Id FROM Opportunity WHERE RecordTypeId = 'rt_new_business'", "INVALID_QUERY_FILTER_OPERATOR", "RecordType.DeveloperName = "], ["SELECT Id FROM Account WHERE Owner.Id IN ('riley@demo.example')", "INVALID_QUERY_FILTER_OPERATOR", "Owner.Name = "], ["SELECT Id FROM Account WHERE Id LIKE '001%'", "INVALID_QUERY_FILTER_OPERATOR", "only on text"], ["SELECT Id, (SELECT Id FROM Opportunities WHERE RecordTypeId = 'rt_new_business') FROM Account", "INVALID_QUERY_FILTER_OPERATOR", "RecordType.DeveloperName = "],
    // Brackets, operators and clauses.
    ["SELECT Id FROM Account WHERE Name = 'a' AND Name = 'b' OR Name = 'c'", "MALFORMED_QUERY", "without brackets"], ["SELECT Id FROM Account WHERE Name = 'a' AND NOT Name = 'b'", "MALFORMED_QUERY", "(NOT B = 2)"], ["SELECT Id FROM Account WHERE NOT Name = 'a' AND Name = 'b'", "MALFORMED_QUERY", "without brackets"], ["SELECT Id FROM Account WHERE (Name = 'a' OR Name = 'b' AND Name = 'c')", "MALFORMED_QUERY", "without brackets"], ["SELECT Id FROM Contact WHERE Email IS NULL", "MALFORMED_QUERY", "Email = null"], ["SELECT Id FROM Opportunity WHERE CloseDate BETWEEN 2026-01-01 AND 2026-02-01", "MALFORMED_QUERY", "no BETWEEN"],
    ["SELECT Id FROM Account LIMIT 5 ORDER BY Name", "MALFORMED_QUERY", "the order is SELECT, FROM, WHERE"], ["SELECT * FROM Account", "MALFORMED_QUERY", "no SELECT *"], ["SELECT DISTINCT Name FROM Account", "MALFORMED_QUERY", "no DISTINCT"], ["SELECT Id Name FROM Account", "MALFORMED_QUERY", "comma"], ["SELECT Id FROM Account a JOIN Contact c ON a.Id = c.AccountId", "MALFORMED_QUERY", "no JOIN"], ["SELECT COUNT(*) FROM Account", "MALFORMED_QUERY", "COUNT()"], ["SELECT Id FROM Account WHERE Name NOT LIKE 'a%'", "MALFORMED_QUERY", "(NOT Name LIKE"], ["SELECT Id FROM Account WHERE Name = 'a')", "MALFORMED_QUERY", "no opening one"], ["SELECT Id FROM Account WHERE LOWER(Name) = 'a'", "MALFORMED_QUERY", "no function LOWER()"], ["SELECT Id, Id FROM Account", "INVALID_FIELD", "twice"], ["SELECT Id FROM Opportunities", "INVALID_TYPE", "FROM Opportunity"],
    ["SELECT Id FROM Account WHERE Name IN ()", "MALFORMED_QUERY", "holds no values"], ["SELECT Id FROM Account WHERE (Name = 'a'", "MALFORMED_QUERY", "not closed"], ["SELECT MAX(CreatedDate) FROM Account LIMIT 1", "MALFORMED_QUERY", "without GROUP BY"], ["SELECT Id FROM Account ORDER BY Name OFFSET 2001", "NUMBER_OUTSIDE_VALID_RANGE", "2,000"],
    ["SELECT Id FROM Account WHERE Id IN (SELECT ParentId FROM Account WHERE Name = 'myaccount')", "MALFORMED_QUERY", "Parent.Name"], ["SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact LIMIT 5)", "MALFORMED_QUERY", "takes no ORDER BY"],
    // The reference's rules for a subquery in WHERE: how many, where, on which fields, and of which objects.
    [`SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact) AND Id NOT IN (SELECT AccountId FROM Opportunity) AND Id NOT IN (SELECT AccountId FROM Case)`, "MALFORMED_QUERY", "at most two"], ["SELECT Id FROM Account WHERE Name = 'a' OR Id IN (SELECT AccountId FROM Contact)", "MALFORMED_QUERY", "can't be used with OR"],
    ["SELECT Id FROM Account WHERE (Name LIKE 'a%' AND (Id IN (SELECT AccountId FROM Contact))) OR Name = 'b'", "MALFORMED_QUERY", "can't be used with OR"], ["SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact WHERE Id NOT IN (SELECT ContactId FROM Case))", "MALFORMED_QUERY", "can't hold another one"],
    ["SELECT Id FROM Contact WHERE Email IN (SELECT Email FROM Lead)", "MALFORMED_QUERY", "Email IN (SELECT …) compares a field that holds no ID"], ["SELECT Id FROM Account WHERE Id IN (SELECT Name FROM Opportunity)", "MALFORMED_QUERY", "Name on Opportunity holds none"], ["SELECT Id FROM Contact WHERE Account.Id IN (SELECT AccountId FROM Case)", "MALFORMED_QUERY", "AccountId IN (SELECT …)"], ["SELECT Id FROM Line__c WHERE Account__r.Id IN (SELECT AccountId FROM Case)", "MALFORMED_QUERY", "Account__c IN (SELECT …)"],
    ["SELECT Id FROM Account WHERE Id NOT IN (SELECT Id FROM Opportunity)", "MALFORMED_QUERY", "Id holds the ID of one Account, and the subquery's Id the ID of one Opportunity"], ["SELECT Id FROM Account WHERE Id IN (SELECT OwnerId FROM Opportunity)", "MALFORMED_QUERY", "the ID of one User"],
    ["SELECT Id FROM Lead WHERE Id NOT IN (SELECT WhoId FROM Task)", "MALFORMED_QUERY", "can't read Task"], ["SELECT Id FROM Account WHERE Id IN (SELECT ItemId FROM AccountTag)", "MALFORMED_QUERY", "can't read AccountTag"], ["SELECT Id FROM Account WHERE Id IN (SELECT COUNT() FROM Contact)", "MALFORMED_QUERY", "COUNT()"], ["SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact FOR UPDATE)", "MALFORMED_QUERY", "FOR UPDATE"],
    // Values: quotes, escapes, and what each field holds.
    ["SELECT Id FROM Account WHERE Name = Acme", "MALFORMED_QUERY", "not in quotes"], ['SELECT Id FROM Account WHERE Name = "Acme"', "MALFORMED_QUERY", "single quotes"], ["SELECT Id FROM Account WHERE Name = 'O'Brien'", "MALFORMED_QUERY", "O\\'Brien"], ["SELECT Id FROM Account WHERE Name = 'a\\d'", "MALFORMED_QUERY", "not an escape"], ["SELECT Id FROM Account WHERE Name = '50\\%'", "MALFORMED_QUERY", "only in a LIKE"], ["SELECT Id FROM Account WHERE Name = 5", "INVALID_FIELD", "not in quotes"],
    ["SELECT Id FROM Opportunity WHERE IsWon = 'true'", "INVALID_FIELD", "IsWon = true"], ["SELECT Id FROM Opportunity WHERE Amount > '500'", "INVALID_FIELD", "holds a number"], ["SELECT Id FROM Opportunity WHERE Description LIKE '%x%'", "INVALID_FIELD", "can't filter by Description"],
    // Dates.
    ["SELECT Id FROM Opportunity WHERE CloseDate >= '2026-01-01'", "INVALID_FIELD", "with no quotes"], ["SELECT Id FROM Opportunity WHERE CloseDate = 'LAST_N_DAYS:30'", "INVALID_FIELD", "with no quotes"], ["SELECT Id FROM Opportunity WHERE CloseDate = 2026-02-30", "MALFORMED_QUERY", "not a real date"], ["SELECT Id FROM Opportunity WHERE CloseDate = LAST_N_DAYS", "MALFORMED_QUERY", "LAST_N_DAYS:30"], ["SELECT Id FROM Opportunity WHERE CloseDate = LAST_N_DAYS(30)", "MALFORMED_QUERY", "LAST_N_DAYS"], ["SELECT Id FROM Opportunity WHERE CloseDate = LAST_30_DAYS", "MALFORMED_QUERY", "LAST_N_DAYS:30"], ["SELECT Id FROM Opportunity WHERE CloseDate > TODAY - 45", "MALFORMED_QUERY", "can't be a calculation"], ["SELECT Id FROM Opportunity WHERE CloseDate = TODAY()", "MALFORMED_QUERY", "TODAY, with no brackets"], ["SELECT Id FROM Opportunity WHERE CloseDate = THIS_QUARTER:2", "MALFORMED_QUERY", "takes no number"],
    ["SELECT Id FROM Opportunity WHERE CreatedDate > 2026-01-01", "INVALID_FIELD", "a date alone"], ["SELECT Id FROM Opportunity WHERE CloseDate > 2026-01-01T00:00:00Z", "INVALID_FIELD", "a date and time"], ["SELECT Id FROM Opportunity WHERE CALENDAR_YEAR(CloseDate) = THIS_YEAR", "MALFORMED_QUERY", "CloseDate = THIS_YEAR"],
    // Related records go by the relationship's name.
    ["SELECT Id, OwnerId.Name FROM Account", "INVALID_FIELD", "Owner.Name"], ["SELECT Id FROM Account WHERE Owner = '005000000000001AAA'", "INVALID_FIELD", "a related record"], ["SELECT Id, Partner__c.Name FROM Account", "INVALID_FIELD", "Partner__r.Name"],
    // No record type can be called this, so it would quietly find nothing.
    ["SELECT Id FROM Opportunity WHERE RecordType.DeveloperName = 'New Business'", "INVALID_FIELD", "never matches RecordType.Name = 'New Business'"],
  ] as const) {
    expect([query, verdict(query)]).toEqual([query, expect.stringMatching(new RegExp(`^${code} .*${says.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))]);
    // Simulated Salesforce refuses the same queries, in the same words.
    expect([query, run(query).error]).toEqual([query, expect.stringContaining(`${code}: `)]);
  }
});

test("every mistake is said at once, because a planner gets one retry", () => {
  const query = "SELECT * FROM Account WHERE Name = \"Acme\" AND CreatedDate BETWEEN 2026-01-01 AND 2026-02-01 AND Phone IS NOT NULL AND OwnerId = 'riley@demo.example' OR IsDeleted = 'no' LIMIT 5 ORDER BY Description";
  const said = planQueryErrors(plan([lookup(query), "Tool (clay_action): Create task, `create-object`; inputs: `object_fields|OwnerId: riley@demo.example`", lookup("SELECT Id FROM Opportunities", "", "Find deals")]).dir);
  const wanted = ["no SELECT *", "straight single quotes", "no BETWEEN", "CreatedDate holds a date and time", "Phone != null", "OwnerId holds a Salesforce ID", "without brackets", "IsDeleted holds true or false", "ORDER BY is in the wrong place", "can't sort by Description", "sets object_fields|OwnerId", "no object Opportunities"];
  for (const part of wanted) expect([part, said.filter((e) => e.includes(part)).length]).toEqual([part, 1]);
  expect(said).toHaveLength(wanted.length);
  // One that can't be read further goes on at the next clause.
  const broken = verdict("SELECT Id Name FROM Account WHERE Phone = 'a' 'b' ORDER BY Name LIMIT 1.5");
  for (const part of ["put a comma between", "nothing more can follow", "LIMIT needs a whole number"]) expect(broken).toContain(part);
  // Simulated Salesforce says them all as well.
  for (const part of wanted.slice(0, 10)) expect(run(query).error).toContain(part);
});

test("a form Salesforce's pages don't settle is a line at Gate A, and simulated Clay stops on it without calling it wrong", () => {
  const deep = (n: number) => `SELECT Id FROM Account WHERE ${"(".repeat(n)}Name = 'a'${")".repeat(n)}`;
  for (const [query, what] of [["SELECT Id FROM Account;", "a closing semicolon"], ["SELECT Id FROM Account WHERE CreatedDate > 2026-01-31T09:00Z", "the date 2026-01-31T09:00Z"], ["SELECT Id FROM Account WHERE OwnerId = ''", "OwnerId = '', an ID that is empty"], ["SELECT NEWFN(Name) FROM Account", "NEWFN()"], ["SELECT Id FROM Account ALL ROWS", "ALL ROWS"], ["SELECT Id FROM Account WHERE DAY_ONLY(CreatedDate) = TODAY", "DAY_ONLY() with TODAY"], ["SELECT Id FROM Opportunity WHERE IsWon = 1", "IsWon = 1, a number for true or false"], ["SELECT Id, (SELECT Line__c.Name FROM Lines__r WHERE Line__c.Qty__c > 1 ORDER BY Line__c.Name) FROM Order_Form__c", "whether Line__c is the object Lines__r reads"], ["SELECT Id FROM Account OFFSET 5 LIMIT 5", "LIMIT after OFFSET"], [deep(20_000), "brackets nested more than 100 deep"]] as const) {
    const { dir } = plan([lookup(query)]);
    expect([what, planQueryErrors(dir)]).toEqual([what, []]);
    expect(planQueryNotes(dir, "live").unchecked).toContain(what);
    expect(run(query).error).toContain("Simulated Clay does not model");
    expect(run(query).error).toContain(what);
  }
  expect(found(deep(100))).toEqual([]);
  // What is settled has no line: an offset with no colon, and < or > right before a value, which is no <placeholder>.
  for (const where of ["CreatedDate > 2026-01-31T09:00:00+0000", "CreatedDate <TODAY AND CreatedDate >LAST_MONTH"]) expect([where, planQueryNotes(plan([lookup(`SELECT Id FROM Account WHERE ${where}`)]).dir, "live").unchecked]).toEqual([where, undefined]);
  // Text with its quotes forgotten looks like a planner's short form of a value: a line in the plan, an error when it is sent.
  const bare = plan([lookup("SELECT Id FROM Opportunity WHERE StageName = Prospecting LIMIT N")]).dir;
  expect(planQueryErrors(bare)).toEqual([]);
  for (const part of ["Prospecting, which has no quotes: text fails without them", "LIMIT N"]) expect(planQueryNotes(bare, "live").unchecked).toContain(part);
  // A part these rules pass over is named too.
  const parts = planQueryNotes(plan([lookup("SELECT OwnerId, COUNT(Id) FROM Opportunity WHERE DAY_ONLY(CreatedDate) = 2026-01-01 AND {{more}} GROUP BY OwnerId HAVING COUNT(Id) > 1")]).dir, "live").unchecked;
  expect(planQueryNotes(plan([lookup("SELECT Id FROM Lead WHERE DAY_ONLY(convertTimezone(CreatedDate)) = 2026-01-01")]).dir, "live").guesses).toBeUndefined();
  for (const part of ["DAY_ONLY() in WHERE", "a condition that a step fills in", "HAVING"]) expect(parts).toContain(`${part}, in Find won deals`);
});

test("a related record that doesn't exist reads as Salesforce reads it", () => {
  // Harbor Goods has no owner; Globex, Redkite and Pinecrest Europe have one who left.
  const names = (where: string) => found(`SELECT Name FROM Account WHERE ${where} AND Name IN ('Harbor Goods', 'Globex', 'Northwind') ORDER BY Name`).map((r) => r.Name);
  for (const [where, want] of [
    ["Owner.IsActive = false", ["Globex", "Harbor Goods"]], ["Owner.IsActive != true", ["Globex", "Harbor Goods"]], ["Owner.IsActive = null", ["Globex", "Harbor Goods"]], ["Owner.IsActive != null", ["Northwind"]], ["Owner.IsActive = true", ["Northwind"]], ["Owner.IsActive IN (false)", ["Globex", "Harbor Goods"]], ["Owner.IsActive NOT IN (true)", ["Globex", "Harbor Goods"]], ["(NOT Owner.IsActive = true)", ["Globex", "Harbor Goods"]],
    ["Owner.Name = null", ["Harbor Goods"]], ["Owner.Name != null", ["Globex", "Northwind"]], ["Owner.Name != 'Sam Idris'", ["Harbor Goods", "Northwind"]], ["Owner.Name NOT IN ('Sam Idris')", ["Harbor Goods", "Northwind"]], ["(NOT Owner.Name LIKE 'Sam%')", ["Harbor Goods", "Northwind"]], ["Owner.Name LIKE '%a%'", ["Globex", "Northwind"]], ["Owner.Name < 'z'", ["Globex", "Northwind"]],
  ] as const) expect([where, names(where)]).toEqual([where, [...want]]);
});

test("an 18-character ID in another letter case is the same record, and a 15-character one isn't", () => {
  const [type] = RECORD_TYPES;
  const count = (id: string) => found(`SELECT Id FROM Opportunity WHERE RecordTypeId = '${id}'`).length;
  expect([type!.Id, type!.Id.toLowerCase(), type!.Id.toUpperCase(), type!.Id.slice(0, 15)].map(count)).toEqual([2, 2, 2, 2]);
  expect([type!.Id.slice(0, 15).toLowerCase(), `${type!.Id.slice(0, 15)}AAA`].map(count)).toEqual([0, 0]);
  expect(sameId(type!.Id.slice(0, 15), type!.Id.toLowerCase())).toBe(true);
});

test("an answer that rests on a date literal says so in the step's result", () => {
  const assumed = (where: string) => run(`SELECT Id FROM Opportunity WHERE ${where}`).assumed ?? "";
  expect(assumed("CloseDate = THIS_WEEK")).toContain("ASSUMED: THIS_WEEK is worked out in UTC, with weeks that start on Sunday");
  expect(assumed("CloseDate = LAST_N_DAYS:30")).toContain("ASSUMED: LAST_N_DAYS is worked out in UTC. Salesforce uses the time zone");
  expect(assumed("CloseDate > 2026-01-01")).not.toContain("UTC");
});

test("simulated Salesforce answers dates, sorting, brackets and related fields", () => {
  const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const ids = (where: string) => found(`SELECT Id FROM Opportunity WHERE ${where} ORDER BY Id`).map((r) => Number(r.Id.slice(6, 15)));
  // Won 26 days ago: 301 and 302. An expansion lost 25 days ago, with no owner: 303.
  expect(deals().map((d) => d.fields.close_date)).toEqual([ago(26), ago(26), ago(25)]);
  for (const [where, want] of [
    ["CloseDate = LAST_N_DAYS:26", [301, 302, 303]], ["CloseDate = LAST_N_DAYS:25", [303]], ["CloseDate < LAST_N_DAYS:25", [301, 302]], ["CloseDate > LAST_N_DAYS:30", []], ["CloseDate = N_DAYS_AGO:25", [303]], ["CloseDate >= N_DAYS_AGO:25", [303]], ["CloseDate <= N_DAYS_AGO:26", [301, 302]], ["CloseDate != N_DAYS_AGO:25", [301, 302]], ["CloseDate = TODAY", []],
    [`CloseDate = ${ago(26)}`, [301, 302]], [`CloseDate > ${ago(26)}`, [303]], [`CloseDate >= ${ago(26)}`, [301, 302, 303]], [`CloseDate IN (${ago(25)}, ${ago(1)})`, [303]], [`CreatedDate < ${ago(85)}T00:00:00Z`, [301, 302]], [`CreatedDate > ${ago(86)}T16:00:00+01:00`, [303]], ["CreatedDate = LAST_N_DAYS:85", [303]],
    ["IsWon = false OR Amount > 40000", [301, 303]], ["NOT IsWon = true", [303]], ["IsClosed = true AND (Amount = 9000 OR Account.Name = 'globex')", [302, 303]], ["(NOT (Amount = 9000 OR Amount = 12000))", [301]], ["Amount NOT IN (9000, 12000)", [301]], ["IsWon != null", [301, 302]], ["OwnerId = null", [303]], ["OwnerId != '005SIM000000001'", [303]],
    ["RecordType.DeveloperName = 'New_Business'", [301, 302]], [`RecordTypeId = '${RECORD_TYPES[1]!.Id}'`, [303]], [`RecordTypeId = '${RECORD_TYPES[0]!.Id.slice(0, 15)}'`, [301, 302]], ["RecordType.DeveloperName = 'rt_new_business'", []], ["Owner.IsActive = true", [301, 302]], ["Account.Owner.Name = 'Sam Idris'", [302]],
  ] as const) expect([where, ids(where)]).toEqual([where, [...want]]);

  const order = (by: string) => found(`SELECT Name, Owner.Name FROM Opportunity ORDER BY ${by}`).map((r) => r.Name);
  expect(order("Amount")).toEqual(["Northwind 303", "Globex 302", "Northwind 301"]);
  expect(order("CloseDate DESC, Amount DESC")).toEqual(["Northwind 303", "Northwind 301", "Globex 302"]);
  // Empty values come first unless the query says otherwise, and a relationship field ignores what it says.
  const sites = (by: string) => found(`SELECT Website FROM Account WHERE Name IN ('Cobalt', 'Redkite', 'Globex') ORDER BY ${by}`).map((r) => r.Website?.slice(12, 15) ?? null);
  expect([sites("Website"), sites("Website DESC"), sites("Website ASC NULLS LAST"), sites("Website DESC NULLS LAST")]).toEqual([[null, "glo", "red"], [null, "red", "glo"], ["glo", "red", null], ["red", "glo", null]]);
  expect(order("OwnerId NULLS LAST, Amount")[0]).toBe("Northwind 303");
  expect(found("SELECT Name FROM Opportunity ORDER BY Amount DESC LIMIT 1 OFFSET 1")).toEqual([{ Name: "Globex 302" }]);
  // Nested as Salesforce nests them, and a record with no owner has no Owner.
  expect(found("SELECT o.Name, o.RecordType.Name, Account.Owner.IsActive, Owner.Name FROM Opportunity o WHERE Amount = 9000")).toEqual([{ Name: "Northwind 303", RecordType: { Name: "Expansion" }, Account: { Owner: { IsActive: true } }, Owner: null }]);
  // A lead's owner is a user or a queue: Salesforce answers from its Name object, which has IsActive.
  expect(found("SELECT Id, Owner.IsActive FROM Lead WHERE Company = 'Quill'")).toEqual([{ Id: "00QSIM000000006AAA", Owner: { IsActive: false } }]);
  expect(["Nort_wind", "Nort\\_wind", "Nort%wind", "Nort\\%wind"].map((x) => found(`SELECT Id FROM Account WHERE Name LIKE '${x}'`).length)).toEqual([1, 0, 1, 0]);
  expect(found("SELECT DeveloperName FROM RecordType WHERE SobjectType = 'Opportunity' AND IsActive = true ORDER BY DeveloperName")).toEqual([{ DeveloperName: "Expansion" }, { DeveloperName: "New_Business" }]);
});

test("a date literal covers the days Salesforce's page gives it", () => {
  const now = Date.parse("2026-05-13T18:30:00Z"); // a Wednesday
  const days = (name: string, n?: number) => {
    const r = soqlRange(name, n, now);
    return r && [r.from, r.to].map((d) => new Date(d * 86_400_000).toISOString().slice(0, 10)).join(" ");
  };
  expect(Object.fromEntries(["YESTERDAY", "TODAY", "TOMORROW", "LAST_WEEK", "THIS_WEEK", "NEXT_WEEK", "LAST_MONTH", "THIS_MONTH", "NEXT_MONTH", "LAST_90_DAYS", "NEXT_90_DAYS", "LAST_QUARTER", "THIS_QUARTER", "NEXT_QUARTER", "LAST_YEAR", "THIS_YEAR", "NEXT_YEAR"].map((x) => [x, days(x)]))).toEqual({
    YESTERDAY: "2026-05-12 2026-05-12", TODAY: "2026-05-13 2026-05-13", TOMORROW: "2026-05-14 2026-05-14", LAST_WEEK: "2026-05-03 2026-05-09", THIS_WEEK: "2026-05-10 2026-05-16", NEXT_WEEK: "2026-05-17 2026-05-23",
    LAST_MONTH: "2026-04-01 2026-04-30", THIS_MONTH: "2026-05-01 2026-05-31", NEXT_MONTH: "2026-06-01 2026-06-30", LAST_90_DAYS: "2026-02-12 2026-05-13", NEXT_90_DAYS: "2026-05-14 2026-08-11",
    LAST_QUARTER: "2026-01-01 2026-03-31", THIS_QUARTER: "2026-04-01 2026-06-30", NEXT_QUARTER: "2026-07-01 2026-09-30", LAST_YEAR: "2025-01-01 2025-12-31", THIS_YEAR: "2026-01-01 2026-12-31", NEXT_YEAR: "2027-01-01 2027-12-31",
  });
  // Days include today. Every other unit stops at the end of the one before this.
  expect(Object.fromEntries((["LAST_N_DAYS", "NEXT_N_DAYS", "N_DAYS_AGO", "LAST_N_WEEKS", "NEXT_N_WEEKS", "N_WEEKS_AGO", "LAST_N_MONTHS", "NEXT_N_MONTHS", "N_MONTHS_AGO", "LAST_N_QUARTERS", "NEXT_N_QUARTERS", "N_QUARTERS_AGO", "NEXT_N_YEARS", "N_YEARS_AGO"] as const).map((x) => [x, days(x, 2)]))).toEqual({
    LAST_N_DAYS: "2026-05-11 2026-05-13", NEXT_N_DAYS: "2026-05-14 2026-05-15", N_DAYS_AGO: "2026-05-11 2026-05-11", LAST_N_WEEKS: "2026-04-26 2026-05-09", NEXT_N_WEEKS: "2026-05-17 2026-05-30", N_WEEKS_AGO: "2026-04-26 2026-05-02",
    LAST_N_MONTHS: "2026-03-01 2026-04-30", NEXT_N_MONTHS: "2026-06-01 2026-07-31", N_MONTHS_AGO: "2026-03-01 2026-03-31", LAST_N_QUARTERS: "2025-10-01 2026-03-31", NEXT_N_QUARTERS: "2026-07-01 2026-12-31", N_QUARTERS_AGO: "2025-10-01 2025-12-31", NEXT_N_YEARS: "2027-01-01 2028-12-31", N_YEARS_AGO: "2024-01-01 2024-12-31",
  });
  // The fiscal year is the client's, and Salesforce's page starts LAST_N_YEARS a year earlier than every other unit.
  expect([days("THIS_FISCAL_QUARTER"), days("LAST_N_FISCAL_YEARS", 2), days("LAST_N_YEARS", 2)]).toEqual([null, null, null]);
});

test("record types have real 18-character IDs, and every deal of the simulated client has one", () => {
  // Salesforce's own example IDs (the SOQL reference's FIELDS() page), from their first 15 characters.
  for (const id of ["003R000000ATjnCIAT", "003R000000AZFUIIA5", "003R000000DkYoFIAV"]) expect(longId(id.slice(0, 15))).toBe(id);
  for (const r of RECORD_TYPES) expect(r.Id).toMatch(/^012[A-Za-z0-9]{12}[A-Z0-5]{3}$/);
  expect(found("SELECT RecordType.DeveloperName FROM Opportunity ORDER BY Id").map((r) => r.RecordType.DeveloperName)).toEqual(["New_Business", "New_Business", "Expansion"]);
});

const NEEDS = { decisions: [{ id: "D1", title: "Which deals are seeds" }], requirements: [{ key: "seeds.closed_won", decisions: ["D1"], need: "Which deals count", status: "guess", answer: "rt_new_business", source: "none", evidence: "list-values opportunity_type", recommendation: "New business only", questions: [], conflict: "" }] };
/** A play whose plan has these nodes under ## Primitives. */
function plan(nodes: string[], over: { requirement?: object; research?: string } = {}) {
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const dir = playDir(t.f, ref);
  writeFileSync(join(dir, "plan.md"), `## Primitives\n${nodes.map((n, i) => `${i + 1}. ${n}`).join("\n")}\n\n## Graph\n`);
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({ ...NEEDS, requirements: [{ ...NEEDS.requirements[0], ...over.requirement }] }));
  writeFileSync(join(dir, "research.md"), over.research ?? "`opportunity_type`: `rt_new_business` 2, `rt_expansion` 1\n");
  return { ref, dir };
}
const lookup = (query: string, more = "", name = "Find won deals") => `Tool (clay_action): ${name}, \`salesforce-lookup-via-soql\`; one query; outputs: \`$\`\n   - \`${query}\`${more ? `\n   - ${more}` : ""}`;
const STOPPED = "SELECT Id, AccountId, Account.Name, Account.Website, CloseDate, OwnerId, Owner.Name, Owner.Email, Owner.IsActive FROM Opportunity WHERE IsWon = true AND RecordTypeId = 'rt_new_business' AND CloseDate = LAST_N_DAYS:135 ORDER BY CloseDate DESC LIMIT 500";
const FIXED = STOPPED.replace("RecordTypeId = 'rt_new_business'", "RecordType.DeveloperName = 'New_Business'");

test("the plan that stopped in Build is a plan error now, and its corrected form passes and is answered", () => {
  const stopped = plan([lookup(STOPPED)]);
  const errors = planQueryErrors(stopped.dir);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain('node 1 (Find won deals) under "## Primitives": RecordTypeId holds a Salesforce ID');
  expect(errors[0]).toContain('Research names "rt_new_business", but a value read from Clay\'s own data is no proof of what Salesforce stores');
  expect(errors[0]).toContain("RecordType.DeveloperName = 'New_Business'");
  // The planner gets it with its other errors, on live Clay as on simulated Clay.
  for (const clay of ["twin", "live"] as const) expect(validateStage("plan", stopped.dir, { ...t.f.config, clay }, "acme/x")).toContain(errors[0]!);
  for (const query of [`soql_query: ${STOPPED}`, `soql_query = "${STOPPED}"`]) expect(planQueryErrors(plan([lookup(query)]).dir)).toEqual(errors);
  expect(planQueryErrors(plan([lookup(FIXED)]).dir)).toEqual([]);
  expect(found(FIXED).map((r) => [r.Account.Name, r.Owner])).toEqual(["Northwind", "Globex"].map((name) => [name, { Name: "Riley Novak", Email: "riley.novak@demo.example", IsActive: true }]));
});

test("a text value put into a query is said at Gate A until a code step escapes it, whatever it is called", () => {
  const values = (query: string, more = "", ...others: string[]) => {
    const { dir } = plan([lookup(query, more, "Find accounts"), ...others]);
    expect(planQueryErrors(dir)).toEqual([]);
    return planQueryNotes(dir, "live").values ?? "";
  };
  const by = (name: string) => `SELECT Id FROM Account WHERE Website LIKE '%{{${name}}}%' LIMIT 50`;
  const escapes = (name: string) => `Code: Escape for the query; inputs: \`$.x\`; escapes a backslash and an apostrophe; outputs: \`$.${name}\``;
  for (const name of ["company", "domain", "x", "customer_id"]) expect(values(by(name), "skipped when empty")).toContain(`the steps under "## Primitives" in plan.md, the only place Greenware looks, don't say in words it recognises that {{${name}}} (Find accounts) is escaped`);
  for (const placeholder of ["${x}", "{x}", "<x>", "$.fields.x", "%(x)s"]) expect([placeholder, values(by("x").replace("{{x}}", placeholder))]).toEqual([placeholder, expect.stringContaining("don't say in words it recognises that {{x}} (Find accounts) is escaped")]);
  expect(values(by("company_soql"), "skipped when empty", escapes("company_soql"))).toBe("");
  // A name proves nothing alone, nor does a step that escapes another value or says it doesn't.
  for (const other of ["Code: Rank; outputs: `$.y`", escapes("site_soql"), escapes("company_soql").replace("escapes", "does not escape")]) expect(values(by("company_soql"), "skipped when empty", other)).toContain("{{company_soql}}");
  // One value used by two steps is named once, with both.
  const twice = values(by("company"), "", lookup(by("company"), "", "Find leads"));
  expect(twice).toContain("don't say in words it recognises that {{company}} (Find accounts, Find leads) is escaped");
  expect(twice).toContain("what happens when {{company}} (Find accounts, Find leads) is empty");
  // An ID is no text, and a value inside a subquery is one too.
  expect(values("SELECT Id FROM Task WHERE WhatId = '{{account}}'", "skipped when empty")).toBe("");
  expect(values("SELECT Id, (SELECT Id FROM Contacts WHERE LastName = '{{who}}') FROM Account WHERE Id IN (SELECT AccountId FROM Contact WHERE Email = '{{mail}}')", "skipped when empty")).toMatch(/\{\{who\}\}.*\{\{mail\}\}/);
  // What an empty value does is a line as well, never an error.
  const blank = (more: string, ...others: string[]) => values(by("domain_soql"), more, escapes("domain_soql"), ...others);
  expect(blank("")).toContain('the steps under "## Primitives" in plan.md, the only place Greenware looks, don\'t say in words it recognises what happens when {{domain_soql}} (Find accounts) is empty. The plan may say it elsewhere or in other words');
  for (const more of ["runs only when it has a value", "runs only after Pick the account finds exactly one", "skipped if there is none"]) expect([more, blank(more)]).toEqual([more, ""]);
  expect(blank("", "Code: Clean the domain; outputs: `$.domain`; a blank domain is held; its `$.domain_soql` goes on")).toBe("");
  expect(blank("", "Code: Read `$.domain_soql`; the score starts as null")).toContain("is empty");
});

test("a query Salesforce takes and simulated Clay can't answer is said, never an error, and only on simulated Clay", () => {
  const counts = "SELECT OwnerId, COUNT(Id) FROM Opportunity WHERE CloseDate = THIS_FISCAL_YEAR AND Region__c = 'EMEA' GROUP BY OwnerId";
  const { ref, dir } = plan([lookup(counts), "Tool (clay_action): Find deals, `hubspot-lookup-object`; inputs: `objectTypeId: 0-3`"]);
  expect(planQueryErrors(dir)).toEqual([]);
  expect(simulatedSoqlGaps(parseSoql(counts))).toEqual(["COUNT() in a SOQL query", "GROUP BY in a SOQL query", expect.stringContaining("the field Region__c on Opportunity"), expect.stringContaining("THIS_FISCAL_YEAR (it depends on the client's fiscal year)")]);
  const said = planQueryNotes(dir, "twin").notSimulated!;
  for (const part of ["GROUP BY in a SOQL query, in Find won deals", "the HubSpot object type 0-3, in Find deals", "Real Clay can, but Build here will stop on it"]) expect(said).toContain(part);
  expect(planQueryNotes(dir, "live").notSimulated).toBeUndefined();
  const gate = gateReviewLines(t.f, ref, "A").map((l) => l.text.trim());
  expect(gate.filter((x) => x.startsWith("Simulated Clay can't answer"))).toHaveLength(1);
  // The planner hears it before it writes the query, and on live Clay hears nothing about it.
  expect(renderStagePrompt(t.f, ref, "plan", [])).toContain("## Queries simulated Clay can answer");
  expect(renderStagePrompt(t.f, ref, "build", [])).not.toContain("## Queries simulated Clay can answer");
  expect(renderStagePrompt({ ...t.f, config: { ...t.f.config, clay: "live" } }, ref, "plan", [])).not.toContain("## Queries simulated Clay can answer");
});

test("what Research didn't confirm for this client's Salesforce is one line at Gate A", () => {
  const guesses = (query: string, over = {}) => planQueryNotes(plan([lookup(query)], over).dir, "live").guesses;
  const { ref } = plan([lookup(FIXED.replace("IsWon = true", "StageName = 'Closed Won' AND Segment__c = 'Mid'"))]);
  const lines = gateReviewLines(t.f, ref, "A").map((l) => l.text.trim()).filter((x) => x.startsWith("Guess:"));
  expect(lines).toHaveLength(1);
  for (const part of ["RecordType.DeveloperName 'New_Business' (Find won deals)", "StageName 'Closed Won'", "the field Segment__c", "Segment__c 'Mid'"]) expect(lines[0]).toContain(part);
  // A verified requirement counts when its answer gives the value, its evidence is a lookup that brought it back, and the ledger shows that lookup.
  const READ = "salesforce-lookup-via-soql: SELECT DeveloperName FROM RecordType WHERE SobjectType = 'Opportunity' returned New_Business";
  const call = (args: string[], over = {}) => ({ ts: "2026-12-25T00:00:00Z", play: "acme/x", stage: "build", mode: "live", args: ["workflows", ...args], class: "spend", exitCode: 0, ...over });
  const asked = (soql_query: string, over = {}) => call(["actions", "test", "pkg", "salesforce-lookup-via-soql", "--inputs", JSON.stringify({ soql_query })], over);
  const types = asked("SELECT DeveloperName FROM RecordType WHERE SobjectType = 'Opportunity'");
  const made = [types, asked("SELECT Id, StageName, Segment__c FROM Opportunity")];
  const verified = (evidence: string, answer: string, { query = FIXED, over = {}, calls = made }: { query?: string; over?: object; calls?: readonly ReturnType<typeof call>[] } = {}) =>
    planQueryNotes(plan([lookup(query)], { requirement: { status: "verified", source: "workspace", answer, evidence, ...over } }).dir, "live", salesforceReads([...calls], "acme/x", "live")).guesses;
  const NAME = "Opportunity record type New_Business";
  const WON = "SELECT Id FROM Opportunity WHERE StageName = 'Closed Won'";
  for (const [evidence, answer, more] of [
    [READ, NAME, {}], ["SELECT Id FROM Opportunity WHERE RecordType.DeveloperName = 'New_Business' -> 41 deals", NAME, {}], ["salesforce-lookup-via-soql SELECT Id, StageName FROM Opportunity LIMIT 5 → Closed Won, Prospecting", "Closed Won, not Prospecting", { query: WON }],
    ["gw clay workflows runs steps wf_abc123 run_def456 returned StageName Closed Won", "Closed Won", { query: WON, calls: [call(["runs", "steps", "wf_abc123", "run_def456"])] }],
  ] as const) expect([evidence, verified(evidence, answer, more)]).toEqual([evidence, undefined]);
  for (const [evidence, answer, more] of [
    // Its evidence names a query, or Salesforce, but nothing came back from there.
    ["gw clay audiences fields list-values stage (Closed Won 41). No SOQL read of Salesforce was run", "Closed Won", { query: WON }], ["Clay list-values: rt_new_business 38. SOQL on RecordType needs an operator; name New_Business is inferred", "New_Business", {}],
    ["SELECT Id FROM Opportunity WHERE RecordType.DeveloperName = 'New_Business' -> 0 rows", "0 won deals came back", {}], ["SELECT Id FROM Opportunity WHERE RecordType.DeveloperName = 'New_Business' -> 0 rows", NAME, {}], ["salesforce-lookup-via-soql StageName = 'Closed Won' failed: INVALID_FIELD", "The query returned an error", { query: WON }], ["SELECT Id FROM Opportunity WHERE StageName = 'Closed Won' returned an error", "Closed Won", { query: WON }],
    ["audiences fields list-values opportunity_type", NAME, {}], ["Salesforce's Opportunity record type (RecordType.DeveloperName)", NAME, {}], ["SELECT DeveloperName FROM RecordType", NAME, {}], ["salesforce-lookup-via-soql: 120 deals", "opportunity_type is New_Business", {}], ["Clay's synced RecordType list: select New_Business from it, returned New_Business", NAME, {}], ["SELECT Id FROM Opportunity WHERE RecordType.DeveloperName != 'New_Business' -> 41 deals", NAME, {}],
    ["SELECT Id FROM Opportunity WHERE RecordType.DeveloperName = 'New_Business' OR IsWon = true -> 41 deals", NAME, {}], ["SELECT LeadSource FROM Opportunity returned Closed Won", "Closed Won", { query: WON }],
    ["SELECT Id FROM Opportunity WHERE RecordType.DeveloperName = 'New_Business' returned deals", NAME, {}], ["salesforce-lookup-via-soql: SELECT StageName FROM Opportunity returned Closed Won Partner", "Closed Won", { query: WON }],
    // The words are right, and the rest isn't.
    [`${READ}. The second page failed`, NAME, {}], [`${READ}; may be another org`, NAME, {}],
    [READ, "The record types were read", {}], [READ, "RecordType is not New_Business", {}], [READ, NAME, { over: { status: "inferred" } }], [READ, NAME, { over: { source: "precedent" } }], [`${READ} (simulated Clay)`, NAME, {}],
    // The ledger has no such lookup: none, a failed or denied one, another play's, one on simulated Clay, or one of another field.
    [READ, NAME, { calls: [] }], ...[{ exitCode: 1 }, { denied: "class" }, { play: "acme/other" }].map((x) => [READ, NAME, { calls: [asked("SELECT DeveloperName FROM RecordType", x)] }] as const), [READ, NAME, { calls: [types, call(["get"], { mode: "twin" })] }], [READ, NAME, { calls: [asked("SELECT Name FROM Account")] }], [READ, NAME, { calls: [call(["runs", "steps", "wf_abc123", "run_def456"])] }],
  ] as const) expect([evidence, answer, more, verified(evidence, answer, more)]).toEqual([evidence, answer, more, expect.stringMatching(/New_Business|Closed Won/)]);
  // A field of the client's own needs such a lookup, or a listing of Salesforce's fields; Clay's own copy of the data has other names.
  const lists = call(["actions", "dynamic-fields", "pkg", "create-object", "object_fields", "--inputs", '{"object_type":"Opportunity"}']);
  const field = (evidence: string, calls = made) => verified(evidence, "Segment__c on Opportunity", { query: "SELECT Id, Segment__c FROM Opportunity", calls });
  for (const evidence of ["audiences fields list has Segment__c", "actions dynamic-fields for Salesforce create-object lists object_fields|Segment__c"]) expect([evidence, field(evidence)]).toEqual([evidence, expect.stringContaining("the field Segment__c")]);
  expect(field("salesforce-lookup-via-soql: SELECT Segment__c FROM Opportunity LIMIT 1 returned Segment__c Mid")).toBeUndefined();
  expect(field("actions dynamic-fields for Salesforce create-object lists object_fields|Segment__c", [lists])).toBeUndefined();
  // Gate A reads the ledger itself. Read on simulated Clay, it says nothing about the client's Salesforce, even once the factory is live.
  const read = plan([lookup(FIXED)], { requirement: { status: "verified", source: "workspace", answer: NAME, evidence: READ } });
  const atGate = (clay: "live" | "twin") => gateReviewLines({ ...t.f, config: { ...t.f.config, clay } }, read.ref, "A").filter((l) => l.text.trim().startsWith("Guess:")).length;
  const log = (entry: object) => appendFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), `${JSON.stringify({ ...entry, play: refString(read.ref) })}\n`);
  expect(atGate("live")).toBe(1);
  log(types);
  expect([atGate("live"), atGate("twin")]).toEqual([0, 1]);
  log(call(["actions", "test"], { mode: "twin" }));
  expect(atGate("live")).toBe(1);
  // What every Salesforce has is no guess, and a name it doesn't publish is.
  expect(guesses("SELECT Id, Owner.Email FROM Opportunity WHERE IsWon = true AND CloseDate = LAST_N_DAYS:45")).toBeUndefined();
  expect(guesses("SELECT Id, StageNme FROM Opportunity")).toContain("the field StageNme, which Salesforce's own list of Opportunity fields doesn't have");
  expect(guesses("SELECT Id FROM Account WHERE OwnerId = '005000000000001AAA'")).toContain("OwnerId '005000000000001AAA'");
  // Inside a subquery too, in SELECT and in WHERE.
  expect(guesses("SELECT Id, (SELECT Id FROM Opportunities WHERE StageName = 'Won' AND Tier__c = 'A') FROM Account")).toMatch(/Tier__c.*StageName 'Won'/);
  expect(guesses("SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Opportunity WHERE RecordType.DeveloperName = 'New_Business')")).toContain("New_Business");
  // A known relationship is followed from any object, and an object with no list here is named.
  const notes = (query: string) => planQueryNotes(plan([lookup(query)]).dir, "live");
  for (const object of ["OpportunityContactRole", "OpportunityLineItem"]) {
    expect(guesses(`SELECT Id FROM ${object} WHERE Opportunity.StageName = 'Closed Wonn'`)).toContain("Opportunity.StageName 'Closed Wonn'");
    expect(guesses(`SELECT Opportunity.StageNme FROM ${object}`)).toContain("the field Opportunity.StageNme");
  }
  expect(planQueryErrors(plan([lookup("SELECT Id FROM OpportunityLineItem WHERE Opportunity.IsWon = 'yes'")]).dir)).toEqual([expect.stringContaining("Opportunity.IsWon holds true or false")]);
  for (const [object, where] of [["CampaignMember", "Status = 'Respondedd'"], ["Contract", "Status = 'Activatd'"], ["Order", "Status = 'Draftt'"], ["Quote", "Status = 'Aproved'"], ["AccountTeamMember", "TeamMemberRole = 'CSMM'"], ["Acount", "Acount.Name = 'Acme'"]]) expect([object, notes(`SELECT Id FROM ${object} WHERE ${where}`).unchecked]).toEqual([object, expect.stringContaining(`the fields and values of ${object}, an object Greenware has no list for, in Find won deals`)]);
  expect(notes("SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contract WHERE Status = 'Activatd')").unchecked).toContain("the fields and values of Contract");
  expect(notes("SELECT Id FROM Opportunity WHERE IsWon = true").unchecked).toBeUndefined();
  // So is fixed text in a field of a related object with no list here.
  for (const [object, where] of [["Account", "Owner.UserRole.Name = 'Acount Exec'"], ["Account", "Owner.Profile.Name = 'Sales'"], ["Lead", "Owner.Department = 'Sales'"], ["Opportunity", "Campaign.Type = 'Webiner'"], ["CampaignMember", "Campaign.Status = 'Activ'"], ["Opportunity", "Contract.Status = 'Activatd'"], ["Contact", "Acount.Name = 'Acme'"], ["Opportunity", "Partner__r.Name = 'Acme'"]]) expect([where, notes(`SELECT Id FROM ${object} WHERE ${where}`).unchecked]).toEqual([where, expect.stringContaining(`${where}, a field Greenware has no list for, in Find won deals`)]);
  for (const where of ["Owner.Name = 'Riley Novak'", "Account.Industry = 'Energy'", "Owner.UserRole.Name = '{{role}}'"]) expect([where, notes(`SELECT Id FROM Opportunity WHERE ${where}`).unchecked]).toEqual([where, undefined]);
  // A query left out of the plan is named: nothing could check it.
  const open = plan([lookup(FIXED), "Tool (clay_action): Find accounts, `salesforce-lookup-via-soql`; the account query in `07-handoffs-graph.md`", lookup("SELECT … FROM Lead", "", "Find leads")]);
  expect(planQueryErrors(open.dir)).toEqual([]);
  expect(planQueryNotes(open.dir, "live").unchecked).toContain("the queries of Find accounts, Find leads, which the plan doesn't write out");
});

/** Gate A's notes on a play with this query, once a person answered this question. */
function answered(question: string, answer: string, query: string, by = "human") {
  const { ref, dir } = plan([lookup(query)]);
  writeFileSync(join(dir, "questions.json"), JSON.stringify({ round: 1, questions: [{ id: "Q1", question, why: "x", default: "x", source: "human", priority: "P0", status: "answered", answer, answeredBy: by }] }));
  return { ref, ...planQueryNotes(dir, "live") };
}
const won = (value = "Closed Won") => `SELECT Id FROM Opportunity WHERE StageName = '${value}'`;
const STAGE = "Which Salesforce stage means won?";
/** Our own lookalikes play asks it this way. */
const MARKS = "What marks an opportunity as closed-won?";
const TYPE = "Is RecordType.DeveloperName New_Business the record type of new deals?";
const TYPES = "Which Salesforce record type do new deals have?";

test("a person's answer settles a value only when nothing but plain words is left around it", () => {
  const settled: [string, string, string][] = [
    ...["Closed Won", "closed won", "Closed Won.", "\"Closed Won\"", "'Closed Won'", "Yes, Closed Won", "Use Closed Won", "It's Closed Won", "It’s only Closed Won", "Just Closed Won, please", "We use Closed Won", "Our stage is Closed Won", "StageName = 'Closed Won'", "Opportunity.StageName is Closed Won", "In Salesforce it's Closed Won", "Closed Won, no others", "Closed Won, nothing else", "Closed Won, not Closed Lost", "Closed Won (not Prospecting)", "Only Closed Won counts", "Closed Won (100% probability)"].flatMap((a): [string, string, string][] => [[STAGE, a, won()], [MARKS, a, won()]]),
    ...["New_Business", "Yes, New_Business", "New_Business, not Renewal", "New_Business, not renewals", "New_Business, not renewals or upsells", "New_Business, and not Net New", "The record type is New_Business", "New_Business, not Old_Business"].map((a): [string, string, string] => [TYPES, a, FIXED]),
    // "Yes" settles only the value a question offers.
    ...["Yes", "yes.", "Correct", "Yep, that's it", "Yes, not renewals"].map((a): [string, string, string] => [TYPE, a, FIXED]), ["Is Closed Won the Salesforce stage for won deals?", "Yes", won()],
    ["Which Salesforce stages count?", "Closed Won and Signed", "SELECT Id FROM Opportunity WHERE StageName IN ('Closed Won', 'Signed')"], ["Which Salesforce stage means won?", "Won", won("Won")], ...["Which stage means won?", "Which deal stage means won?", "What stage counts as closed-won?", "Which Salesforce stage is used to mean won?"].map((q): [string, string, string] => [q, "Closed Won", won()]), ["Which Salesforce owner gets these?", "005000000000001AAA", "SELECT Id FROM Account WHERE OwnerId = '005000000000001AAA'"],
  ];
  const open: [string, string, string][] = [
    ...["Signed rather than Closed Won", "Anything but Closed Won", "Closed Won is what Clay shows, we use Signed", "Signed. Closed Won is retired", "Signed", "Not Closed Won", "Closed Won until May, then Signed", "Closed Won Partner", "Closed Won Direct, not Won", "Closed Won or Signed", "Closed Won / Signed", "Closed Won?", "Is it Closed Won", "Closed Won, not sure", "Closed Won, not anymore", "Closed Won was the old one", "StageName != Closed Won", "~~Closed Won~~ Signed", "Closed Won ❌", "Closed Won for EMEA", "Closed Won 2024", "Closed Won (50% probability)", `Closed Won${", please".repeat(100)}`, "Ask Sam, Closed Won maybe", "Yes", "I don't know"].flatMap((a): [string, string, string][] => [[STAGE, a, won()], [MARKS, a, won()]]),
    ...["No, it isn't", "I don't know", "Not New_Business, we use Net_New", "It isn’t New_Business", "New_Business I think", "New_Business if they have it", "Net_New", "Net_New, not New_Business", "Yes?", "Yes, but Net_New too"].map((a): [string, string, string] => [TYPE, a, FIXED]),
    // A "Yes" to a question that offers two values, turns one down, or offers none.
    ...["Is it New_Business or Net_New, the record type of new deals?", "Should we skip the record type New_Business for new deals?", "Isn't New_Business the wrong record type for new deals?", TYPES].map((q): [string, string, string] => [q, "Yes", FIXED]),
    // What to leave out is no value to look for.
    ...["Which Salesforce stage should we leave out?", "Which Salesforce stages should the play exclude?", "Which Salesforce stage do we ignore?", "Which Salesforce stage should we skip?", "Which Salesforce stage should we avoid?", "Which Salesforce stage is not a win?", "Which Salesforce stage isn’t a win?", "Any Salesforce stage except these?", "Which Salesforce stage should we filter out?", "Which Salesforce stage should we leave, for every account our partners brought us this year, out?", "Which Salesforce stage did you retire?", "Which opportunity stage counts as won, and which should we drop?"].map((q): [string, string, string] => [q, "Closed Won", won()]),
    // Another place, or another time: a question that names no Salesforce settles only in plain words.
    ...["Which Clay stage means won?", "Which Clay deal stage means won?", "Which Clay opportunity stage means won?", "Which Salesforce stage should Clay read as won?", "Which stage in Close means won?", "Which deal stage in Close means won?", "Which stage used to mean won?", "Which Salesforce stage used to mean won?", "Which stage means won in Copper?", "Which stage might mean won?", "Which stage means won for EMEA?"].map((q): [string, string, string] => [q, "Closed Won", won()]),
    // The stage of lost deals may be the one the play is not about.
    ...["Which Salesforce stage means lost?", "Which Salesforce stage do we use when we lose a deal?"].map((q): [string, string, string] => [q, "Dead", won("Dead")]),
    ["Which Salesforce owner should we skip?", "005000000000001AAA", "SELECT Id FROM Account WHERE OwnerId = '005000000000001AAA'"],
    // Part of a longer name, and a question about nothing in Salesforce or something else in it.
    [STAGE, "Closed Won", won("Won")], [STAGE, "Closed Won, not Won", won("Won")], [STAGE, "Closed Won", "SELECT Id FROM Opportunity WHERE StageName IN ('Closed Won', 'Won')"], ["Which Salesforce type is it?", "New Opportunity", "SELECT Id FROM Opportunity WHERE Type = 'New'"],
    ...["Which Clay field has the Salesforce stage?", "Which Salesforce lead source is best?", "Which AE owns the won deal?"].map((q): [string, string, string] => [q, "Closed Won", won()]),
  ];
  expect([settled.length >= 20, open.length >= 20]).toEqual([true, true]);
  for (const [question, answer, query] of settled) expect([question, answer, answered(question, answer, query).guesses]).toEqual([question, answer, undefined]);
  for (const [question, answer, query] of open) expect([question, answer, answered(question, answer, query).guesses]).toEqual([question, answer, expect.stringContaining("Guess:")]);
  // With another CRM in the plan, a question that names neither may be about that one.
  const both = plan([lookup(won()), "Tool (clay_action): Find deals, `hubspot-lookup-object`; inputs: `objectTypeId: 0-3`"]).dir;
  writeFileSync(join(both, "questions.json"), JSON.stringify({ round: 1, questions: [{ id: "Q1", question: "Which stage means won?", why: "x", default: "x", source: "human", priority: "P0", status: "answered", answer: "Closed Won", answeredBy: "human" }] }));
  expect(planQueryNotes(both, "live").guesses).toContain("Closed Won");
  // A field's name, too: Clay's own fields may be called the same.
  const tier = "SELECT Id, Tier__c FROM Account";
  expect(["Which Salesforce field holds the tier?", "Which Clay field holds the tier?"].map((q) => answered(q, "Tier__c", tier).guesses)).toEqual([undefined, expect.stringContaining("the field Tier__c")]);
  // An answer the agent filled in is no person's.
  expect(answered(STAGE, "Closed Won", won(), "default").guesses).toContain("Closed Won");
});

const STAYS = "nothing is left out, so records meant to be excluded, such as customers, stay on the list";
const notesOn = (...queries: string[]) => planQueryNotes(plan(queries.map((q) => lookup(q))).dir, "live");
const customers = (where: string) => `SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Opportunity WHERE AccountId != null AND ${where})`;

test("a guess inside NOT IN (SELECT …) says nothing is left out if it is wrong", () => {
  const { guesses } = notesOn(customers("StageName = 'Won'"));
  expect(guesses).toBe(`Guess: nothing confirms for this client's Salesforce StageName 'Won' (Find won deals). If it differs, ${STAYS}: check it with whoever runs their Salesforce`);
  // A field that isn't there fails the lookup instead.
  expect(notesOn(customers("Live__c = true")).guesses).toContain(`the field Live__c (Find won deals). If it differs, ${STAYS}, or the lookup fails`);
  // A NOT before the brackets does the same, and two of them look for the records again.
  expect(notesOn("SELECT Id FROM Account WHERE NOT Id IN (SELECT AccountId FROM Opportunity WHERE StageName = 'Won')").guesses).toContain(STAYS);
  expect(notesOn("SELECT Id FROM Account WHERE NOT Id NOT IN (SELECT AccountId FROM Opportunity WHERE StageName = 'Won')").guesses).toContain("the lookup finds nothing or fails");
  // One turned down inside the brackets leaves out more instead.
  expect(notesOn(customers("StageName != 'Lost'")).guesses).toContain("StageName 'Lost' (Find won deals). If it differs, more is left out than meant");
});

test("a guess after != or NOT says nothing is left out if it is wrong, and one looked for keeps its own words", () => {
  for (const where of ["StageName != 'Won'", "StageName NOT IN ('Won')", "(NOT StageName = 'Won')"]) expect([where, notesOn(`SELECT Id FROM Opportunity WHERE ${where}`).guesses]).toEqual([where, expect.stringContaining(`StageName 'Won' (Find won deals). If it differs, ${STAYS}: check`)]);
  // The same value looked for and left out is said both ways, the one that keeps customers first.
  expect(notesOn("SELECT Id FROM Opportunity WHERE StageName = 'Won'", customers("StageName = 'Won'")).guesses).toBe(`Guess: nothing confirms for this client's Salesforce StageName 'Won' (Find won deals). If it differs, ${STAYS}. Nor does anything confirm StageName 'Won' (Find won deals). If it differs, the lookup finds nothing or fails, and if a later step leaves out what it finds, nothing is left out: check it with whoever runs their Salesforce`);
});

test("limits that can't both be true inside NOT IN (SELECT …) say nothing is left out", () => {
  const never = "CloseDate > 2026-06-01 AND CloseDate < 2026-01-01";
  expect(notesOn(customers(never)).suspects).toBe(`May not work: ${never.replace("AND", "and")} can't be true together: ${STAYS}, in Find won deals`);
  expect(notesOn(customers("CloseDate > LAST_N_DAYS:30 AND CloseDate <= TODAY")).suspects).toContain(`may find nothing; use CloseDate = LAST_N_DAYS:30. If so, ${STAYS}`);
  expect(notesOn(`SELECT Id FROM Opportunity WHERE ${never}`).suspects).toBe(`May not work, and Build will show it: ${never.replace("AND", "and")} can't be true together, so the query finds nothing, in Find won deals`);
});

test("IDs that can never match, and a subquery the reference may rule out, are lines and no errors", () => {
  for (const [query, says] of [
    ["SELECT Id FROM Lead WHERE OwnerId NOT IN (SELECT Id FROM Contact)", `OwnerId on Lead never holds the ID of one Contact: ${STAYS}`], ["SELECT Id FROM Task WHERE WhoId IN (SELECT Id FROM Account)", "WhoId on Task never holds the ID of one Account: the query finds nothing"],
    ["SELECT Id FROM Task WHERE WhatId NOT IN (SELECT Id FROM Lead)", "WhatId on Task never holds the ID of one Lead"], ["SELECT Id FROM Contact WHERE Id NOT IN (SELECT OwnerId FROM Lead)", "OwnerId on Lead never holds the ID of one Contact"],
    ["SELECT Id, (SELECT Id FROM Contacts WHERE Id IN (SELECT ContactId FROM Case)) FROM Account", "in the WHERE of a subquery in SELECT"],
  ] as const) {
    const { dir } = plan([lookup(query)]);
    expect([query, planQueryErrors(dir), planQueryNotes(dir, "live").unchecked]).toEqual([query, [], expect.stringContaining(says)]);
  }
  for (const query of ["SELECT Id FROM Lead WHERE OwnerId NOT IN (SELECT Id FROM User WHERE IsActive = false)", "SELECT Id FROM Task WHERE WhoId IN (SELECT Id FROM Lead)", "SELECT Id FROM Task WHERE WhatId IN (SELECT Id FROM Opportunity)"]) expect([query, notesOn(query).unchecked]).toEqual([query, undefined]);
});

test("the form a refused subquery is told to use is one that passes", () => {
  const says = (query: string) => planQueryErrors(plan([lookup(query)]).dir).join("\n");
  for (const [query, instead] of [
    ["SELECT Id FROM Account WHERE Id IN (SELECT Name FROM Opportunity)", "SELECT AccountId FROM Opportunity"], ["SELECT Id FROM Account WHERE Id NOT IN (SELECT Id FROM Contact)", "SELECT AccountId FROM Contact"], ["SELECT Id FROM Contact WHERE AccountId IN (SELECT Name FROM Account)", "SELECT Id FROM Account"], ["SELECT Id FROM Account WHERE Id IN (SELECT Id, AccountId FROM Contact)", "SELECT AccountId FROM Contact"],
  ] as const) {
    expect([query, says(query)]).toEqual([query, expect.stringContaining(`Instead: ${instead}`)]);
    expect(says(query.replace(/SELECT (?:Name|Id|Id, AccountId) FROM \w+\)/, `${instead})`))).toBe("");
  }
  // No form of these is sure to pass, so none is given.
  expect(says("SELECT Id FROM Lead WHERE Email IN (SELECT Email FROM Contact)")).not.toMatch(/Instead: [^\n]*SELECT/);
  expect(says("SELECT Id FROM Lead WHERE Id IN (SELECT Name FROM Opportunity)")).not.toContain("Instead:");
  expect(says("SELECT Id FROM Contact WHERE Account.Owner.Id IN (SELECT Id FROM User)")).not.toContain("Instead:");
  // LIMIT and ORDER BY are refused in one whatever a step fills in.
  for (const tail of ["LIMIT 5", "LIMIT {{n}}", "ORDER BY {{field}}", "OFFSET {{n}}"]) expect([tail, says(`SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact ${tail})`)]).toEqual([tail, expect.stringContaining("takes no ORDER BY, LIMIT")]);
});

test("a value confirmed on one object is a guess on another", () => {
  const on = { Case: "SELECT Id FROM Case WHERE Status = 'Working'", Lead: "SELECT Id FROM Lead WHERE Status = 'Working'", Account: "SELECT Id FROM Account WHERE Type = 'Partner'", Opportunity: "SELECT Id FROM Opportunity WHERE Type = 'Partner'" };
  const types = "SELECT Id FROM Case WHERE RecordType.DeveloperName = 'New_Business'";
  for (const [question, answer, query, sure] of [
    ["Which Salesforce case status counts?", "Working", on.Case, true], ["Which Salesforce case status counts?", "Working", on.Lead, false], ["Which Salesforce account type is it?", "Partner", on.Account, true], ["Which Salesforce account type is it?", "Partner", on.Opportunity, false], ["Which Case.Status counts?", "Working", on.Lead, false],
    ["Which record type do cases have in Salesforce?", "New_Business", types, true], ["Which record type do cases have in Salesforce?", "New_Business", FIXED, false], [TYPES, "New_Business", types, false],
    ["Which record type do cases have in Salesforce?", "New_Business", "SELECT Id FROM RecordType WHERE SobjectType = 'Case' AND DeveloperName = 'New_Business'", true], [TYPES, "New_Business", "SELECT Id FROM RecordType WHERE SobjectType = 'Case' AND DeveloperName = 'New_Business'", false],
    // A question that names no object is about the only one the plan compares the field on.
    ["Which Salesforce status counts?", "Working", on.Lead, true], ["Which Salesforce status counts?", "Working", "SELECT Id FROM Case WHERE Status = 'Working' AND Contact.Id IN (SELECT ConvertedContactId FROM Lead WHERE Status = 'Working')", false],
  ] as const) expect([question, query, answered(question, answer, query).guesses === undefined]).toEqual([question, query, sure]);
  // An answer may name the object itself.
  const which = "Which record type does Salesforce use?";
  expect([types, FIXED].map((query) => answered(which, "New_Business for deals", query).guesses === undefined)).toEqual([false, true]);
  // The same goes for a lookup Research cites.
  const cited = (query: string, evidence: string, asked: string) => planQueryNotes(plan([lookup(query)], { requirement: { status: "verified", source: "workspace", answer: "Working", evidence } }).dir, "live", salesforceReads([{ ts: "2026-12-25T00:00:00Z", play: "acme/x", stage: "build", mode: "live", class: "spend", exitCode: 0, args: ["workflows", "actions", "test", "pkg", "salesforce-lookup-via-soql", "--inputs", asked] }], "acme/x", "live")).guesses;
  const CASES = "salesforce-lookup-via-soql: SELECT Status FROM Case returned Working";
  expect(cited(on.Case, CASES, "SELECT Status FROM Case")).toBeUndefined();
  expect(cited(on.Lead, CASES, "SELECT Status FROM Case")).toContain("Status 'Working'");
  expect(cited(on.Lead, CASES, "SELECT Status FROM Lead")).toContain("Status 'Working'");
  expect(cited(on.Lead, CASES.replace("Case", "Lead"), "SELECT Status FROM Case")).toContain("Status 'Working'");
});

test("an answer that names another value than the query looks for is a line near the top of Gate A", () => {
  const { ref, answered: line } = answered(MARKS, "Signed rather than Closed Won", won());
  expect(line).toBe("You answered \"Signed rather than Closed Won\"; the query of Find won deals looks for StageName 'Closed Won'.");
  const gate = gateReviewLines(t.f, ref, "A").map((l) => l.text.trim());
  const at = (start: string) => gate.findIndex((x) => x.startsWith(start));
  expect(at("You answered")).toBeGreaterThan(-1);
  expect(at("You answered")).toBeLessThan(at("YOUR ANSWER"));
  expect(at("You answered")).toBeLessThan(at("Guess:"));
  for (const answer of ["Signed", "Closed Won is what Clay shows, we use Signed", "Net_Won"]) expect([answer, answered(STAGE, answer, won()).answered]).toEqual([answer, expect.stringContaining(JSON.stringify(answer))]);
  // The same when the query looks for what the person asked to leave out.
  const OUT = "Which Salesforce stage should we leave out?";
  expect(answered(OUT, "Closed Won", won()).answered).toBe(`You answered "Closed Won" to "${OUT}"; the query of Find won deals looks for StageName 'Closed Won'.`);
  expect(answered("Should we skip the Salesforce stage Closed Won?", "Yes", won()).answered).toContain('You answered "Yes" to "Should we skip');
  for (const [answer, query] of [["Signed", won()], ["Closed Won", "SELECT Id FROM Opportunity WHERE StageName != 'Closed Won'"], ["Closed Won", "SELECT Id FROM Opportunity WHERE StageName NOT IN ('Closed Won')"]] as const) expect([answer, query, answered(OUT, answer, query).answered]).toEqual([answer, query, undefined]);
  // Salesforce's page rules out a NOT before a subquery, and says what it does: a line, not an error.
  const under = answered(OUT, "Closed Won", "SELECT Id FROM Account WHERE NOT Id IN (SELECT AccountId FROM Opportunity WHERE IsWon = true)");
  expect([planQueryErrors(playDir(t.f, under.ref)), under.unchecked]).toEqual([[], expect.stringContaining("to write as NOT IN (SELECT …)")]);
  // Nor when the records of a query inside it are the ones left out, which is how customers are.
  const inside = "(SELECT AccountId FROM Opportunity WHERE StageName = 'Closed Won')";
  const customers = (where: string) => `SELECT Id FROM Account WHERE ${where}`;
  for (const [where, says] of [[`Id NOT IN ${inside}`, false], [`NOT Id IN ${inside}`, false], [`(NOT (Id IN ${inside}))`, false], [`Name = 'Acme' AND Id NOT IN ${inside}`, false], [`Id NOT IN (SELECT AccountId FROM Contact WHERE AccountId IN ${inside})`, false], [`Id IN ${inside}`, true]] as const) {
    const notes = answered(OUT, "Closed Won", customers(where));
    expect([where, notes.answered !== undefined, notes.guesses?.includes("Closed Won")]).toEqual([where, says, true]);
  }
  expect(answered("Which Salesforce stage means lost?", "Dead", won()).answered).toBeUndefined();
  // Nothing for an answer that agrees, names no value, is about something else, or gives the value a query leaves out.
  for (const [question, answer, query] of [[STAGE, "Closed Won", won()], [STAGE, "I don't know", won()], [STAGE, "No", won()], ["Which AE owns the won deal it resembles?", "Riley Novak", won()], [STAGE, "Closed Won", "SELECT Id FROM Opportunity WHERE StageName != 'Closed Lost'"], [STAGE, "Closed Won", "SELECT Id FROM Opportunity WHERE (NOT StageName = 'Closed Lost')"]] as const) expect([answer, query, answered(question, answer, query).answered]).toEqual([answer, query, undefined]);
});

test("the other lookups and writes: only a value written out that the tool can never take is a plan error", () => {
  const step = (action: string, inputs: string) => `Tool (clay_action): Do it, \`${action}\`; inputs: ${inputs}`;
  for (const [node, says] of [
    [step("create-object", "`object_fields|OwnerId: riley@demo.example`"), "15 or 18 letters and digits"], [step("update-object", "`recordId: 4211`"), "15 or 18 letters and digits"], [step("salesforce-lookup-record-v2", "`dynamicFields|AccountId = riley@demo.example`"), "15 or 18 letters and digits"],
    [step("hubspot-create-object", "`fields|hubspot_owner_id: riley@demo.example`"), "hubspot-find-owner"], [step("hubspot-update-object", "`fields|hubspot_owner_id: 005000000000001AAA`"), "hubspot-find-owner"], [step("outreach-create-task", "`owner_id: riley@demo.example`"), "Lookup Mailbox"],
    [step("slack-send-message-to-dm", "`recipientType: id`, `recipient: riley@demo.example`"), "Make the two match"], [step("slack-send-message-to-dm", "`recipientType: email`, `recipient: U0123ABCDE`"), "Make the two match"],
  ] as const) expect([node, planQueryErrors(plan([node]).dir)]).toEqual([node, [expect.stringContaining(says)]]);
  // The action a step runs is the first it names, not one its result goes to.
  expect(planQueryErrors(plan([`${lookup("SELECT * FROM Account")}; its Id goes to \`create-object\``]).dir)).toEqual([expect.stringContaining("no SELECT *")]);
  // What only sounds wrong passes, and is said at Gate A.
  for (const [node, says] of [
    [step("create-object", "`object_fields|OwnerId: {{owner_email}}`"), "sets object_fields|OwnerId to {{owner_email}}"], [step("create-object", "`object_fields|RecordTypeId = rt_new_business`"), "by DeveloperName and SobjectType"], [step("create-object", "`object_fields|Owner: {{owner}}`"), "object_fields|OwnerId takes its ID"], [step("hubspot-create-object", "`fields|hubspot_owner_id: $.owner_email`"), "hubspot-find-owner"],
    [step("slack-send-message-to-dm", "recipient, `summary`"), "Clay needs one"], [step("slack-send-message-to-dm", "`recipientType: id`, `recipient: $.owner_email`"), "sounds like an email address"], ["Code: Build the SOQL; `SELECT Id FROM Account WHERE OwnerId = 'riley@demo.example'`", "OwnerId holds a Salesforce ID"],
  ] as const) {
    const { dir } = plan([node]);
    expect([node, planQueryErrors(dir)]).toEqual([node, []]);
    expect([node, planQueryNotes(dir, "live").suspects]).toEqual([node, expect.stringContaining(says)]);
  }
  // A valid query that can find nothing is a line too.
  const never = (rest: string) => { const { dir } = plan([lookup(`SELECT Id FROM Opportunity ${rest}`)]); expect(planQueryErrors(dir)).toEqual([]); return planQueryNotes(dir, "live").suspects; };
  for (const [rest, says] of [["WHERE CloseDate > TODAY AND CloseDate < TODAY", "CloseDate > TODAY and CloseDate < TODAY can't be true together"], ["WHERE IsWon = true AND (Amount > 5 AND Amount <= 5)", "Amount > 5 and Amount <= 5"], ["WHERE CloseDate >= 2026-02-01 AND CloseDate <= 2026-01-01", "can't be true together"], ["LIMIT 0", "LIMIT 0 reads no record"], ["WHERE CloseDate > LAST_N_DAYS:45 AND CloseDate <= TODAY", "may find nothing; use CloseDate = LAST_N_DAYS:45"]] as const) expect([rest, never(rest)]).toEqual([rest, expect.stringContaining(says)]);
  for (const rest of ["WHERE CloseDate >= TODAY AND CloseDate <= TODAY", "WHERE CloseDate > TODAY OR CloseDate < TODAY", "WHERE Amount >= 5 AND Amount <= 5", "WHERE Amount > 5 AND Amount >= 5 AND Amount < 6", "WHERE CloseDate > LAST_N_DAYS:30 AND CloseDate < NEXT_N_DAYS:30", "WHERE CloseDate = THIS_YEAR AND CloseDate <= TODAY", "WHERE CloseDate = THIS_MONTH AND CloseDate >= 2027-01-01", "WHERE CloseDate < 2020-01-01 AND CloseDate > TODAY", "LIMIT 1"]) expect([rest, never(rest)]).toEqual([rest, undefined]);
  // Only the last days up to today have another form that surely means the same. Any other gets no advice: `=` could find the very deals it leaves out.
  for (const [a, b, use] of [["> LAST_N_DAYS:45", "<= TODAY", "LAST_N_DAYS:45"], ["> LAST_90_DAYS", "<= TODAY", "LAST_90_DAYS"], ["> LAST_N_DAYS:60", "< LAST_N_DAYS:30"], ["> LAST_N_MONTHS:6", "< LAST_N_MONTHS:3"], ["> LAST_N_WEEKS:8", "< LAST_N_WEEKS:4"], ["> LAST_N_DAYS:60", "<= YESTERDAY"], ["> LAST_N_DAYS:60", "< TODAY"], ["> LAST_N_DAYS:60", "<= N_DAYS_AGO:30"], ["> LAST_N_DAYS:60", "= TODAY"], ["> THIS_MONTH", "<= TODAY"], ["> THIS_YEAR", "< THIS_MONTH"], ["> NEXT_N_DAYS:30", "< NEXT_N_DAYS:60"], ["> NEXT_N_DAYS:30", "<= TODAY"], [">= LAST_N_DAYS:30", "< LAST_N_DAYS:60"]] as const) for (const [x, y] of [[a, b], [b, a]]) expect([x, y, never(`WHERE CloseDate ${x} AND CloseDate ${y}`)]).toEqual([x, y, expect.stringMatching(new RegExp(`CloseDate ${x} and CloseDate ${y} may find nothing${use ? `; use CloseDate = ${use}` : ""}, in Find won deals`))]);
  expect(never("WHERE CloseDate > LAST_N_DAYS:60 AND CloseDate <= TODAY AND CloseDate < LAST_N_DAYS:30")).not.toContain("use CloseDate");
  // A step that is right has no line at all.
  for (const node of [step("create-object", "`object_fields|OwnerId: owner.Id`, `object_fields|WhatId: account Id from node 4`"), step("slack-send-message-to-dm", "`recipientType: email`, `recipient: $.owner_email`"), "Code: Read `$.result.wasSent` of `slack-send-message-to-dm`", "Code: Read the warehouse with `SELECT * FROM crm.accounts` for Salesforce"]) expect([node, planQueryNotes(plan([node]).dir, "live")]).toEqual([node, {}]);
});

test("the handoffs reference's latest-win query and code pick each account's newest deal, and hold what a person must look at", () => {
  const guide = readFileSync(join(PACKAGE_ROOT, "knowledge", "synthesis", "07-handoffs-graph.md"), "utf8");
  const query = /```sql\n(SELECT Id, Name, AccountId[^\n]+)\n```/.exec(guide)![1]!;
  expect(planQueryErrors(plan([lookup(query)]).dir)).toEqual([]);
  const answer = { success: true, result: run(query).result };
  const code = [/```python\n(# Shared[\s\S]*?)\n```/, /```python\n(# Latest win per account[\s\S]*?)\n```/].map((re) => re.exec(guide)![1]!).join("\n");
  const pick = (deals: unknown) => {
    const main = `import json, sys\n${code}\nclass C:\n    def get_input(self, name): return json.loads(sys.argv[1])\nprint(json.dumps(handler(C())))`;
    const p = Bun.spawnSync(["python3", "-I", "-c", main, JSON.stringify(deals)]);
    return p.exitCode === 0 ? JSON.parse(p.stdout.toString()) : p.stderr.toString();
  };
  const picked = pick(answer);
  expect(picked.held).toEqual([]);
  expect(picked.picked.map((x: { account: string; email: string }) => [x.account, x.email])).toEqual(["001SIM000000001AAA", "001SIM000000002AAA"].map((a) => [a, "riley.novak@demo.example"]));
  const deal = (n: number, account: string | null, CloseDate: string, owner: string | null, IsActive = true) => ({ Id: `006${n}`, Name: `Deal ${n}`, AccountId: account, Account: account && { Name: account, Website: "x.example" }, CloseDate, Owner: owner && { Id: owner, Name: owner, Email: `${owner}@demo.example`, IsActive } });
  const mixed = pick({ success: true, result: { records: [deal(1, "A", "2026-05-02", "riley"), deal(2, "A", "2026-05-01", "sam"), deal(3, "B", "2026-05-01", "riley"), deal(4, "B", "2026-05-01", "sam"), deal(5, "C", "2026-05-01", null), deal(6, "D", "2026-05-01", "sam", false), deal(7, null, "2026-05-01", "riley")] } });
  expect(mixed.picked).toEqual([{ account: "A", website: "x.example", closed: "2026-05-02", owner: "riley", email: "riley@demo.example" }]);
  expect(mixed.held.map((h: { account: string; reason: string }) => `${h.account}: ${h.reason.split(":")[0]}`)).toEqual(["B: two owners won a deal there on the same day", "C: its record has no owner", "D: its owner has left", ": the deal Deal 7 (0067) has no account"]);
  expect(pick({ success: true, result: { records: Array.from({ length: 500 }, (_, i) => deal(i, `A${i}`, "2026-05-01", "riley")) } })).toContain("shorten the window");
  expect(pick({ success: false })).toContain("gave no answer");
});
