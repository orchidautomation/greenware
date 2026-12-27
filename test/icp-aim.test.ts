/** What a play's own filters and searches reach, compared with an approved customer profile (ORCHID-745). */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { departureOf } from "../src/core/icp-aim.ts";
import { type Rule, ruleCut } from "../src/core/icp-rule.ts";

const root = mkdtempSync(join(tmpdir(), "gw-aim-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const RULE: Rule = { size: { min: 51, max: 2000 }, countries: ["United States"], industries: ["construction"], also: [] };
const IDS = { size: "audf_a", countries: "audf_b", industries: "audf_c" };
let n = 0;
/** A play folder with these files, compared with the profile. */
const departs = (files: Record<string, unknown>, answer = "", rule = RULE) => {
  const dir = join(root, String(++n));
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  for (const [name, x] of Object.entries(files)) writeFileSync(join(dir, name), typeof x === "string" ? x : JSON.stringify(x));
  return departureOf(dir, join(dir, "plan.md"), answer, rule, IDS);
};
const leaf = (key: string, operator: string, value?: unknown, entityType = "ACCOUNT") => ({ type: "BinOp", key, dataPath: ["x", "field", key], operator, value, entityType });
const group = (combinationMode: "And" | "Or", ...items: unknown[]) => ({ type: "GroupOp", combinationMode, items });
const source = (filter: unknown) => ({ "prereqs.json": { audiences: [{ role: "source", filter }] } });
const INSIDE = { aims: [], may: [], unread: [] };
const [US, BUILD, SIZE] = [leaf("audf_b", "Equal", "US"), leaf("audf_c", "Equal", "Construction"), leaf("audf_a", "GreaterThanOrEqual", 51)];
const MOST = leaf("audf_a", "LessThanOrEqual", 2000);

test("the profile's own filter, and any cut inside it, is no departure, as a filter or as a query", () => {
  for (const size of [{ id: "audf_a", name: "Employees", dataType: "number" }, { id: "audf_a", name: "Employees", dataType: "text", values: ["1-10", "51-200", "201-500 employees", "501-1000", "10,001+"] }]) {
    const cut = ruleCut(RULE, { size, countries: { id: "audf_b", name: "Country", dataType: "text", values: ["USA", "US", "Canada"] }, industries: { id: "audf_c", name: "Industry", dataType: "text", values: ["Construction", "Retail"] } });
    if ("problem" in cut) throw new Error(cut.problem);
    expect(departs(source(cut.filter))).toEqual(INSIDE);
    expect(departs({ "segment.json": { filter: cut.filter, query: cut.query } })).toEqual(INSIDE);
    expect(departs({ "search.json": { query: cut.query.replace("count from", "select from") } })).toEqual(INSIDE);
  }
  // Two limits on one part: only what passes both gets through.
  expect(departs(source(group("And", SIZE, MOST, group("Or", US, leaf("audf_b", "Equal", "Germany")), US, BUILD)))).toEqual(INSIDE);
});

test("a size, country or industry outside the profile is named, however the filter is built", () => {
  const rest = [US, BUILD];
  const aims = (...items: unknown[]) => departs(source(group("And", ...items))).aims;
  expect(aims(leaf("audf_a", "GreaterThan", 10), MOST, ...rest)).toEqual(["11–2,000 employees"]);
  expect(aims(SIZE, ...rest)).toEqual(["51 or more employees"]);
  expect(aims(leaf("audf_a", "Between", [10, 100]), ...rest)).toEqual(["10–100 employees"]);
  // A second range outside, beside one inside, isn't lost.
  expect(aims(group("Or", group("And", SIZE, MOST), leaf("audf_a", "GreaterThanOrEqual", 5000)), ...rest)).toEqual(["51 or more employees"]);
  expect(aims(group("Or", leaf("audf_a", "Equal", "51-200"), leaf("audf_a", "Equal", "11-50")), ...rest)).toEqual(["11–200 employees"]);
  expect(aims(SIZE, MOST, US, leaf("audf_c", "In", ["Construction", "Retail"]))).toEqual(['"retail"']);
  expect(aims(SIZE, MOST, BUILD, group("Or", US, leaf("audf_b", "Equal", "DE"), leaf("audf_b", "Equal", "France")))).toEqual(["Germany or France"]);
  // Named beside a way round it: still outside.
  expect(aims(SIZE, MOST, BUILD, group("Or", leaf("audf_b", "Equal", "Germany"), leaf("audf_z", "True")))).toEqual(["Germany"]);
  expect(aims(group("Or", leaf("audf_b", "Equal", "Germany"), leaf("audf_z", "True")))).toEqual(["Germany"]);
  // Whom it leaves out is no aim.
  const suppressed = { role: "suppression", filter: leaf("audf_b", "Equal", "France") };
  expect(departs({ "prereqs.json": { audiences: [suppressed, { role: "source", filter: group("And", SIZE, MOST, US, BUILD) }] } })).toEqual(INSIDE);
});

test("a filter that leaves a part open says so, and what it rules out is no aim", () => {
  const may = (...items: unknown[]) => departs(source(group("And", SIZE, MOST, BUILD, ...items)));
  const open = { aims: [], may: ["its source filter sets no country limit that gw can read"], unread: [] };
  expect(may()).toEqual(open);
  expect(may(leaf("audf_b", "NotEqual", "Germany"))).toEqual(open);
  expect(may(leaf("audf_b", "NotEmpty"))).toEqual(open);
  expect(departs(source(group("And", US, BUILD, leaf("audf_a", "NotEqual", 10))))).toEqual({ aims: [], may: ["its source filter sets no size limit that gw can read"], unread: [] });
  // Where a person lives isn't where the company is.
  expect(may(leaf("country", "Equal", "US", "CONTACT"))).toEqual(open);
  expect(may(US)).toEqual(INSIDE);
});

test("a search is read from its query, with the names Clay gives its fields", () => {
  const search = (where: string, from = "companies") => departs({ "search.json": { query: `select from ${from} where ${where}` } });
  expect(search('employee_count >= 51 and employee_count <= 2000 and country in ("US", "United States") and industry = "Construction" limit 50')).toEqual(INSIDE);
  expect(search('employee_count between 51 and 5000 and (country = "US" or country = "Germany") and industry contains any ("Construction")').aims).toEqual(["51–5,000 employees", "Germany"]);
  expect(search('headcount > 50 and headcount < 2001 and industry = "Construction" and country = "US" and not (country = "Germany") and country != "France"')).toEqual(INSIDE);
  expect(search('company.employee_count >= 51 and company.employee_count <= 2000 and company.country = "US" and company.industry = "Construction" and title contains "Germany"', "people")).toEqual(INSIDE);
  expect(search('employee_count >= 51 and employee_count <= 2000 and industry = "Construction" and not (country = "Germany")')).toEqual({ aims: [], may: ["its source filter sets no country limit that gw can read"], unread: [] });
  // What stands in "exists" is about another record, and an "or" lets everything else through.
  expect(search('employee_count <= 2000 and employee_count >= 51 and industry = "Construction" and people.any(country = "US")').may).toEqual(["its source filter sets no country limit that gw can read"]);
  expect(search('(country = "US" or is_customer = true) and employee_count >= 51 and employee_count <= 2000 and industry = "Construction"').may).toEqual(["its source filter sets no country limit that gw can read"]);
  // One the plan quotes counts as well, and one that is cut short is read as far as it goes.
  expect(departs({ "plan.md": 'New ones: `select from companies where country = "Germany" and (`' }).aims).toEqual(["Germany"]);
});

test("a source that is already there is compared by the cut Research matched, or its saved filter", () => {
  const target = group("And", SIZE, MOST, BUILD, leaf("audf_b", "Equal", "Germany"));
  expect(departs({ "audiences.json": { roles: [{ role: "suppression", target: US }, { role: "source", target }] } }).aims).toEqual(["Germany"]);
  const plan = "## Audiences\n\n| Role | Audience | Key | Origin | Expected count | Justification |\n|---|---|---|---|---|---|\n| source | Builders (audseg_one1) | audience.source.b | existing | 10 | x |\n";
  const facts = { collectedAt: "2026-12-01", workspaceId: null, recordCounts: {}, audiences: { companies: [{ id: "audseg_one1", name: "Builders", description: null, filter: target }, { id: "audseg_two2", name: "Other", description: null, filter: leaf("audf_b", "Equal", "France") }] }, fields: { companies: [{ id: "audf_z", name: "HQ Country", dataType: "text" }] }, audiencesAvailable: true };
  expect(departs({ "plan.md": plan, ".greenware/context/client/workspace.json": facts }).aims).toEqual(["Germany"]);
  // Another field that holds a country, by its name in Clay.
  expect(departs({ ...source(leaf("audf_z", "Equal", "Germany")), ".greenware/context/client/workspace.json": facts }).aims).toEqual(["Germany"]);
});

test("the play's words add what they name, follow the question they point to, and say when they tell nothing", () => {
  const q1 = (answer: string) => departs({ "questions.json": { questions: [{ id: "Q1", answer }] } }, "The answer to Q1 (the hard filters)");
  expect(q1("Construction, 51-500 employees, US")).toEqual(INSIDE);
  expect(q1("Construction firms with 51-500 people anywhere in EMEA").may).toEqual(["its answer names EMEA"]);
  expect(q1("Construction, US, but never New Jersey")).toEqual({ aims: [], may: [], unread: ["size"] });
  expect(departs({}, "see the plan")).toEqual({ aims: [], may: [], unread: ["size", "country", "industry"] });
  // A part the profile doesn't limit is nothing to leave.
  expect(departs({}, "51-500 employees", { ...RULE, countries: null, industries: null })).toEqual(INSIDE);
  // Named once, though filter and words both hold it.
  expect(departs(source(group("And", SIZE, MOST, BUILD, leaf("audf_b", "Equal", "Germany"))), "Germany and France")).toEqual({ aims: ["Germany"], may: ["its answer names France"], unread: [] });
});
