import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSoql, soqlProblems, soqlRange, SoqlRefused } from "../src/clay/soql.ts";
import { handoffAnswer, simulatedSoqlGaps } from "../src/clay/twin-crm.ts";
import { longId, RECORD_TYPES } from "../src/clay/twin-record-types.ts";
import { deals } from "../src/clay/twin-records.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { planQueryErrors, planQueryNotes } from "../src/core/plan-queries.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { validateStage } from "../src/core/validate.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** A plan's Salesforce query is checked before a person approves the plan (ORCHID-776). */
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

/** What Salesforce would say: "" when it accepts the query, else the code of the first refusal. */
function verdict(query: string): string {
  try {
    return soqlProblems(parseSoql(query)).map((e) => `${e.code} ${e.message} ${e.fix}`)[0] ?? "";
  } catch (e) {
    if (e instanceof SoqlRefused) return `${e.code} ${e.message} ${e.fix}`;
    throw e;
  }
}
const run = (soql_query: string) => handoffAnswer("salesforce-lookup-via-soql", { soql_query })!;
const found = (query: string): Record<string, any>[] => {
  const a = run(query);
  if (a.error) throw new Error(`${query}: ${a.error}`);
  return (a.result as { records: Record<string, any>[] } | null)?.records ?? [];
};

test("a query Salesforce's own pages print as valid is never refused, whether or not simulated Clay answers it", () => {
  for (const query of [
    "SELECT Name FROM Account WHERE CreatedDate > 2011-04-26T10:00:00-08:00", "SELECT Id FROM Account WHERE CreatedDate = LAST_N_DAYS:365", "SELECT Id FROM Opportunity WHERE CloseDate > NEXT_N_MONTHS:2",
    "SELECT Name FROM Account WHERE AnnualRevenue > 0 AND (NOT Type = 'Prospect')", "SELECT Id FROM Contact WHERE LastName = 'Young' or Account.Name = 'Quarry'", "SELECT Id FROM Account WHERE Name LIKE 'Ter\\%%'", "SELECT Id FROM Account WHERE Name = 'Bob\\'s BBQ'",
    "SELECT Name FROM Account WHERE industry = 'media' ORDER BY BillingPostalCode ASC NULLS LAST LIMIT 125", "SELECT Name, Industry FROM Account ORDER BY Industry DESC, Id", "SELECT Name FROM Merchandise__c WHERE Price__c > 5.0 ORDER BY Name LIMIT 100 OFFSET 10",
    "SELECT Contact.FirstName, Contact.Account.Name from Contact", "SELECT count() FROM Contact c, c.Account a WHERE a.name = 'MyriadPubs'", "SELECT Company, toLabel(Status) translatedStatus FROM Lead", "SELECT MIN(CreatedDate), FirstName, LastName FROM Contact GROUP BY FirstName, LastName",
    "SELECT Id, Name FROM Account WHERE Id IN (SELECT AccountId FROM Contact WHERE LastName LIKE 'apple%') AND Id IN (SELECT AccountId FROM Opportunity WHERE isClosed = false)", "SELECT Account.Name, (SELECT Contact.LastName FROM Account.Contacts) FROM Account",
    "SELECT TYPEOF What WHEN Account THEN Phone, NumberOfEmployees ELSE Name, Email END FROM Event", "SELECT Id, MSP1__c FROM CustObj__c WHERE MSP1__c includes ('AAA;BBB','CCC')", "SELECT FIELDS(ALL) FROM Contact WHERE Id IN ('003R000000ATjnCIAT', '003R000000AZFUIIA5')", "SELECT CreatedDate, Amount FROM Opportunity WHERE CALENDAR_YEAR(CreatedDate) = 2009",
    "SELECT Id FROM Event WHERE What.Type IN ('Account', 'Opportunity')", "SELECT Id, Owner.Name FROM Task WHERE Owner.FirstName like 'B%'", "SELECT LeadSource, COUNT(Name) FROM Lead GROUP BY LeadSource HAVING COUNT(Name) > 100",
    // An amount in its own currency, a client's own field and object, and a value nobody can judge from here.
    "SELECT Id FROM Opportunity WHERE Amount > USD5000.50", "SELECT Id FROM Deal__c WHERE Tier__c = 4 AND Owner__r.Name = 'Riley'", "SELECT Id FROM Product2 WHERE ExternalId = 'A-1'",
  ]) expect([query, verdict(query)]).toEqual([query, ""]);
});

test("what Salesforce refuses is refused by its kind of error, with a form that works", () => {
  for (const [query, code, says] of [
    // The stopped play's own mistake, and the same on other ID fields.
    ["SELECT Id FROM Opportunity WHERE RecordTypeId = 'rt_new_business'", "INVALID_QUERY_FILTER_OPERATOR", "RecordType.DeveloperName = "], ["SELECT Id FROM Account WHERE Owner.Id IN ('riley@demo.example')", "INVALID_QUERY_FILTER_OPERATOR", "Owner.Name = "], ["SELECT Id FROM Account WHERE Id LIKE '001%'", "INVALID_QUERY_FILTER_OPERATOR", "only on text"], ["SELECT Id FROM Account WHERE OwnerId = ''", "INVALID_QUERY_FILTER_OPERATOR", "check for the value"],
    // Brackets, operators and clauses.
    ["SELECT Id FROM Account WHERE Name = 'a' AND Name = 'b' OR Name = 'c'", "MALFORMED_QUERY", "without brackets"], ["SELECT Id FROM Account WHERE Name = 'a' AND NOT Name = 'b'", "MALFORMED_QUERY", "(NOT B = 2)"], ["SELECT Id FROM Account WHERE NOT Name = 'a' AND Name = 'b'", "MALFORMED_QUERY", "without brackets"], ["SELECT Id FROM Account WHERE (Name = 'a' OR Name = 'b' AND Name = 'c')", "MALFORMED_QUERY", "without brackets"], ["SELECT Id FROM Contact WHERE Email IS NULL", "MALFORMED_QUERY", "Email = null"], ["SELECT Id FROM Opportunity WHERE CloseDate BETWEEN 2026-01-01 AND 2026-02-01", "MALFORMED_QUERY", "no BETWEEN"],
    ["SELECT Id FROM Account LIMIT 5 ORDER BY Name", "MALFORMED_QUERY", "the order is SELECT, FROM, WHERE"], ["SELECT * FROM Account", "MALFORMED_QUERY", "no SELECT *"], ["SELECT DISTINCT Name FROM Account", "MALFORMED_QUERY", "no DISTINCT"], ["SELECT Id Name FROM Account", "MALFORMED_QUERY", "comma"], ["SELECT Id FROM Account;", "MALFORMED_QUERY", "semicolon"], ["SELECT Id, Id FROM Account", "INVALID_FIELD", "twice"], ["SELECT Id FROM Opportunities", "INVALID_TYPE", "FROM Opportunity"],
    ["SELECT Id FROM Account WHERE Name IN ()", "MALFORMED_QUERY", "holds no values"], ["SELECT Id FROM Account WHERE (Name = 'a'", "MALFORMED_QUERY", "not closed"], ["SELECT MAX(CreatedDate) FROM Account LIMIT 1", "MALFORMED_QUERY", "without GROUP BY"], ["SELECT Id FROM Account ORDER BY Name OFFSET 2001", "NUMBER_OUTSIDE_VALID_RANGE", "2,000"],
    ["SELECT Id FROM Account WHERE Id IN (SELECT ParentId FROM Account WHERE Name = 'myaccount')", "MALFORMED_QUERY", "Parent.Name"], ["SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact LIMIT 5)", "MALFORMED_QUERY", "takes no ORDER BY"],
    // Values: quotes, escapes, and what each field holds.
    ["SELECT Id FROM Account WHERE Name = Acme", "MALFORMED_QUERY", "not in quotes"], ['SELECT Id FROM Account WHERE Name = "Acme"', "MALFORMED_QUERY", "single quotes"], ["SELECT Id FROM Account WHERE Name = 'O'Brien'", "MALFORMED_QUERY", "O\\'Brien"], ["SELECT Id FROM Account WHERE Name = 'a\\d'", "MALFORMED_QUERY", "not an escape"], ["SELECT Id FROM Account WHERE Name = '50\\%'", "MALFORMED_QUERY", "only in a LIKE"], ["SELECT Id FROM Account WHERE Name = 5", "INVALID_FIELD", "not in quotes"],
    ["SELECT Id FROM Opportunity WHERE IsWon = 'true'", "INVALID_FIELD", "IsWon = true"], ["SELECT Id FROM Opportunity WHERE Amount > '500'", "INVALID_FIELD", "holds a number"], ["SELECT Id FROM Opportunity WHERE Description LIKE '%x%'", "INVALID_FIELD", "can't filter by Description"],
    // Dates.
    ["SELECT Id FROM Opportunity WHERE CloseDate >= '2026-01-01'", "INVALID_FIELD", "with no quotes"], ["SELECT Id FROM Opportunity WHERE CloseDate = 'LAST_N_DAYS:30'", "INVALID_FIELD", "with no quotes"], ["SELECT Id FROM Opportunity WHERE CloseDate = 2026-02-30", "MALFORMED_QUERY", "not a date"], ["SELECT Id FROM Opportunity WHERE CloseDate = LAST_N_DAYS", "MALFORMED_QUERY", "LAST_N_DAYS:30"], ["SELECT Id FROM Opportunity WHERE CloseDate = LAST_N_DAYS(30)", "MALFORMED_QUERY", "LAST_N_DAYS"], ["SELECT Id FROM Opportunity WHERE CloseDate = THIS_QUARTER:2", "MALFORMED_QUERY", "takes no number"],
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

test("a value a step fills in needs its quotes, a plan for when it is empty, and an escape when it is a name", () => {
  const errors = (query: string, more = "", ...others: string[]) => planQueryErrors(plan([lookup(query, more, "Find accounts"), ...others]).dir);
  const ask = "SELECT Id FROM Account WHERE Website LIKE '%{{domain}}%' LIMIT 50";
  expect(errors(ask)).toEqual([expect.stringContaining("fills {{domain}} into its query, and no step says what happens when it is empty")]);
  // Said in the node, or in another one that names the value.
  expect(errors(ask, "runs only when {{domain}} has a value")).toEqual([]);
  expect(errors(ask, "", "Code: Clean the domain; outputs: `$.domain`; a blank or unsafe one is held")).toEqual([]);
  expect(errors(ask, "", "Code: Rank; a blank row is dropped")).toHaveLength(1);
  // The query's own words are no answer.
  expect(errors("SELECT Id FROM Account WHERE Website LIKE '%{{domain}}%' AND Name != 'empty'")).toHaveLength(1);
  for (const placeholder of ["${domain}", "{domain}", "<domain>", "$.fields.domain"]) expect([placeholder, errors(ask.replace("{{domain}}", placeholder))]).toEqual([placeholder, [expect.stringContaining("{{domain}}")]]);
  expect(errors("SELECT Id FROM Account WHERE Id = {{account_id}}", "never empty: checked before")).toEqual([expect.stringContaining("put it in single quotes: Id = '…'")]);
  for (const list of ["{{account_ids}}", "({{account_ids}})"]) expect([list, errors(`SELECT Id FROM Account WHERE Id IN ${list}`, "skipped when empty")]).toEqual([list, []]);
  expect(errors("SELECT Id FROM Account WHERE Name = '{{company}}'", "skipped when empty")).toEqual([expect.stringContaining("each ' as \\'")]);
  expect(errors("SELECT Id FROM Account WHERE Name = '{{company}}'", "skipped when empty; node 2 escapes it")).toEqual([]);
});

test("a query Salesforce takes and simulated Clay can't answer is said, never an error, and only on simulated Clay", () => {
  const counts = "SELECT OwnerId, COUNT(Id) FROM Opportunity WHERE CloseDate = THIS_FISCAL_YEAR AND Region__c = 'EMEA' GROUP BY OwnerId";
  const { ref, dir } = plan([lookup(counts), "Tool (clay_action): Find deals, `hubspot-lookup-object`; inputs: `objectTypeId: 0-3`"]);
  expect(planQueryErrors(dir)).toEqual([]);
  expect(simulatedSoqlGaps(parseSoql(counts))).toEqual(["COUNT() in a SOQL query", "GROUP BY in a SOQL query", expect.stringContaining("the field Region__c on Opportunity"), expect.stringContaining("THIS_FISCAL_YEAR (it depends on the client's fiscal year)")]);
  const said = planQueryNotes(dir, "twin").notSimulated!;
  for (const part of ["GROUP BY in a SOQL query, in Find won deals", "the HubSpot object type 0-3, in Find deals", "Real Clay can, but Build here will stop on it"]) expect(said).toContain(part);
  expect(planQueryNotes(dir, "live").notSimulated).toBeUndefined();
  const gate = gateReviewLines(t.f, ref, "A").map((l) => l.text);
  expect(gate.filter((x) => x.startsWith("Simulated Clay can't answer"))).toHaveLength(1);
  // The planner hears it before it writes the query, and on live Clay hears nothing about it.
  expect(renderStagePrompt(t.f, ref, "plan", [])).toContain("## Queries simulated Clay can answer");
  expect(renderStagePrompt(t.f, ref, "build", [])).not.toContain("## Queries simulated Clay can answer");
  expect(renderStagePrompt({ ...t.f, config: { ...t.f.config, clay: "live" } }, ref, "plan", [])).not.toContain("## Queries simulated Clay can answer");
});

test("what Research didn't confirm for this client's Salesforce is one line at Gate A", () => {
  const guesses = (query: string, over = {}) => planQueryNotes(plan([lookup(query)], over).dir, "live").guesses;
  const { ref } = plan([lookup(FIXED.replace("IsWon = true", "StageName = 'Closed Won' AND Segment__c = 'Mid'"))]);
  const lines = gateReviewLines(t.f, ref, "A").map((l) => l.text).filter((x) => x.startsWith("Guess:"));
  expect(lines).toHaveLength(1);
  for (const part of ["RecordType.DeveloperName 'New_Business' (Find won deals)", "StageName 'Closed Won'", "the field Segment__c", "Segment__c 'Mid'"]) expect(lines[0]).toContain(part);
  // A verified requirement confirms a value only for the Salesforce field it names: Clay's own copy is another field.
  const verified = (answer: string) => guesses(FIXED, { requirement: { status: "verified", answer } });
  expect(verified("Salesforce's Opportunity record type New_Business (RecordType.DeveloperName)")).toBeUndefined();
  expect(verified("opportunity_type is New_Business")).toContain("New_Business");
  expect(guesses(FIXED, { requirement: { status: "inferred", answer: "RecordType New_Business" } })).toContain("New_Business");
  // What every Salesforce has is no guess, and a name it doesn't publish is.
  expect(guesses("SELECT Id, Owner.Email FROM Opportunity WHERE IsWon = true AND CloseDate = LAST_N_DAYS:45")).toBeUndefined();
  expect(guesses("SELECT Id, StageNme FROM Opportunity")).toContain("the field StageNme, which Salesforce's own list of Opportunity fields doesn't have");
  expect(guesses("SELECT Id FROM Account WHERE OwnerId = '005000000000001AAA'")).toContain("OwnerId '005000000000001AAA'");
  // A query left out of the plan is named: nothing could check it.
  const open = plan([lookup(FIXED), "Tool (clay_action): Find accounts, `salesforce-lookup-via-soql`; the account query in `07-handoffs-graph.md`", lookup("SELECT … FROM Lead", "", "Find leads")]);
  expect(planQueryErrors(open.dir)).toEqual([]);
  expect(planQueryNotes(open.dir, "live").unwritten).toContain("Find accounts, Find leads");
});

test("the other lookups and writes: a value the tool can never take is a plan error too", () => {
  const errors = (node: string) => planQueryErrors(plan([node]).dir);
  for (const [node, says] of [
    ["Tool (clay_action): Create task, `create-object`; inputs: `object_fields|OwnerId: riley@demo.example`", "15 or 18 letters and digits"], ["Tool (clay_action): Create task, `create-object`; inputs: `object_fields\\|RecordTypeId = rt_new_business`", "by DeveloperName and SobjectType"], ["Tool (clay_action): Create task, `create-object`; inputs: `object_fields|Owner: {{owner}}`", "Set object_fields|OwnerId"],
    ["Tool (clay_action): Create task, `hubspot-create-object`; inputs: `fields|hubspot_owner_id: {{owner_email}}`", "hubspot-find-owner"], ["Tool (clay_action): Create task, `outreach-create-task`; inputs: `owner_id: $.result.email`", "Lookup Mailbox"],
    ["Tool (clay_action): Send DM, `slack-send-message-to-dm`; inputs: recipient, `summary`", "no recipientType"], ["Tool (clay_action): Send DM, `slack-send-message-to-dm`; inputs: `recipientType: id`, `recipient: $.owner_email`", "Make the two match"],
  ] as const) expect([node, errors(node)]).toEqual([node, [expect.stringContaining(says)]]);
  for (const node of [
    "Tool (clay_action): Create task, `create-object`; inputs: `object_type: Task`, `object_fields|OwnerId: {{owner}}`, `object_fields|WhatId: 001000000000001AAA`", "Tool (clay_action): Create task, `hubspot-create-object`; inputs: `fields|hubspot_owner_id: 9001`",
    "Tool (clay_action): Send DM, `slack-send-message-to-dm`; inputs: `recipientType: email`, `recipient: $.owner_email`", "Tool (clay_action): Send DM, `slack-send-message-to-dm`; inputs: `recipientType` id, recipient", "Tool (clay_action): Create task, `outreach-create-task`; inputs: `owner_id: $.result.userId`, `subject_id: 4`",
  ]) expect([node, errors(node)]).toEqual([node, []]);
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
