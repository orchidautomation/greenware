/** Where a play stands to an approved customer profile, by the filters and searches its records come from (ORCHID-745). */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { standingLine, standingOf } from "../src/core/icp-aim.ts";
import { type Rule, ruleCut } from "../src/core/icp-rule.ts";
import type { Deliverable } from "../src/core/schemas.ts";

const root = mkdtempSync(join(tmpdir(), "gw-aim-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const RULE: Rule = { size: { min: 51, max: 2000 }, countries: ["United States"], industries: ["construction"], also: [] };
const NARROW: Rule = { ...RULE, industries: null };
const IDS = { size: "audf_a", countries: "audf_b", industries: "audf_c" };
const WORKSPACE = ".greenware/context/client/workspace.json";
let n = 0;
/** A play folder with these files, compared with the profile. */
function standing(files: Record<string, unknown>, { answer = "", rule = RULE, deliverable = "segment" as Deliverable } = {}) {
  const dir = join(root, String(++n));
  for (const [name, x] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof x === "string" ? x : JSON.stringify(x));
  }
  return standingOf(dir, join(dir, "plan.md"), deliverable, answer, rule, rule.also, IDS);
}
/** The same in short: what points outside, and where a person has to look for what. */
const stands = (...x: Parameters<typeof standing>) => ((s) => ({ departs: s.departs, may: s.may, look: s.open.look.map((l) => l.at || l.file), parts: s.open.parts as string[], why: s.open.why }))(standing(...x));
const line = (...x: Parameters<typeof standing>) => standingLine(standing(...x), "x", "clients/acme/standards.md").text;
const leaf = (key: string, operator: string, value?: unknown, more: object = {}) => ({ type: "BinOp", key, dataPath: ["account_entity_field_values", "field", key], operator, value, entityType: "ACCOUNT", ...more });
const group = (combinationMode: string, ...items: unknown[]) => ({ type: "GroupOp", combinationMode, items });
const [US, DE, BUILD, SIZE, MOST] = [leaf("audf_b", "Equal", "US"), leaf("audf_b", "Equal", "Germany"), leaf("audf_c", "Equal", "Construction"), leaf("audf_a", "GreaterThanOrEqual", 51), leaf("audf_a", "LessThanOrEqual", 2000)];
const segment = (...items: unknown[]) => stands({ "segment.json": { filter: group("And", ...items) } });
const search = (where: string, from = "companies") => stands({ "search.json": { query: `select from ${from} where ${where}` } });
const INSIDE = { departs: [] as string[], may: [] as string[], look: [] as string[], parts: [] as string[], why: [] as string[] };
const open = (look: string, ...parts: string[]) => ({ ...INSIDE, look: [look], parts });
const Q = "the plan quotes a query for ";
const facts = (...audiences: Array<{ id: string; filter?: unknown }>) => ({
  collectedAt: "2026-12-01", workspaceId: null, recordCounts: {}, audiences: { companies: audiences.map((a) => ({ name: a.id, description: null, ...a })) }, audiencesAvailable: true,
  fields: { companies: [{ id: "audf_z", name: "HQ Country", dataType: "text" }, { id: "audf_deal", name: "Deal size", dataType: "number" }] },
});
const table = (...rows: string[]) => `## Audiences\n\n| Role | Audience | Key | Origin | Expected count | Justification |\n|---|---|---|---|---|---|\n${rows.join("\n")}\n`;

test("the profile's own filter, and any cut inside it, is inside, as a filter or as a query", () => {
  for (const size of [{ id: "audf_a", name: "Employees", dataType: "number" }, { id: "audf_a", name: "Employees", dataType: "text", values: ["1-10", "51-200", "201-500 employees", "501-1000", "10,001+"] }]) {
    const cut = ruleCut(RULE, { size, countries: { id: "audf_b", name: "Country", dataType: "text", values: ["USA", "US", "Canada"] }, industries: { id: "audf_c", name: "Industry", dataType: "text", values: ["Construction", "Retail"] } });
    if ("problem" in cut) throw new Error(cut.problem);
    expect(stands({ "segment.json": { filter: cut.filter, query: cut.query } })).toEqual(INSIDE);
    expect(stands({ "search.json": { query: cut.query.replace("count from", "select from") } })).toEqual(INSIDE);
  }
  // Two limits on one part: only what passes both gets through. What else a filter asks narrows it further.
  expect(segment(SIZE, MOST, group("Or", US, DE), US, BUILD, leaf("audf_x", "NotEqual", "x"), { type: "ColOp" })).toEqual(INSIDE);
  // A part the profile doesn't limit is nothing to keep to.
  expect(stands({ "segment.json": { filter: SIZE_ONLY } }, { rule: { ...RULE, countries: null, industries: null } })).toEqual(INSIDE);
});
const SIZE_ONLY = group("And", SIZE, MOST);

test("a size, country or industry outside the profile is named, however the filter is built", () => {
  const rest = [US, BUILD];
  const aims = (...items: unknown[]) => segment(...items).departs.map((x) => x.replace("it aims at ", ""));
  expect(aims(leaf("audf_a", "GreaterThan", 10), MOST, ...rest)).toEqual(["11–2,000 employees"]);
  expect(aims(leaf("audf_a", "GreaterThanOrEqual", 50), MOST, ...rest)).toEqual(["50–2,000 employees"]);
  expect(aims(SIZE, ...rest)).toEqual(["51 or more employees"]);
  expect(aims(leaf("audf_a", "Between", [10, 100]), ...rest)).toEqual(["10–100 employees"]);
  // A second range outside, beside one inside, isn't lost.
  expect(aims(group("Or", SIZE_ONLY, leaf("audf_a", "GreaterThanOrEqual", 5000)), ...rest)).toEqual(["51 or more employees"]);
  expect(aims(group("Or", leaf("audf_a", "Equal", "51-200"), leaf("audf_a", "Equal", "11-50")), ...rest)).toEqual(["11–200 employees"]);
  expect(aims(SIZE, MOST, US, leaf("audf_c", "In", ["Construction", "Retail"]))).toEqual(['"retail"']);
  expect(aims(SIZE, MOST, BUILD, group("Or", US, leaf("audf_b", "Equal", "DE"), leaf("audf_b", "Equal", "France")))).toEqual(["Germany or France"]);
  // Named beside a way round it: still outside, and still not a limit.
  expect(segment(SIZE, MOST, BUILD, group("Or", DE, leaf("audf_z", "True")))).toEqual({ ...open("segment.json", "countries"), departs: ["it aims at Germany"] });
});

test("nothing gw can't follow is read as a limit", () => {
  for (const [what, ...items] of [
    ["no limit"], ["not Germany", leaf("audf_b", "NotEqual", "Germany")], ["not empty", leaf("audf_b", "NotEmpty")], ["an operator gw doesn't know", leaf("audf_b", "Resembles", "US")], ["no value", leaf("audf_b", "Equal", null)],
    ["a negated condition", { ...US, negated: true }], ["a negated group", { ...group("And", US), not: true }], ["another kind of group", group("Nand", US)], ["a group of none", group("Xor", US, US)], ["another node", { type: "ColOp", key: "audf_b", operator: "AnyItems", condition: US }],
    ["a former employer", { ...US, companyRole: "former" }], ["a deal's field", { ...US, entityType: "CUSTOM", dataPath: ["opportunity", "field", "audf_b"] }], ["a path to another field", { ...US, dataPath: ["account_entity_field_values", "field", "audf_q"] }],
    ["where the person lives", leaf("country", "Equal", "US", { entityType: "CONTACT" })], ["a way round it", group("Or", US, leaf("audf_x", "True"))], ["a part match", leaf("audf_b", "Contain", "United States")], ["part of a name", leaf("audf_b", "Contains", "United")], ["how a name starts", leaf("audf_b", "StartsWith", "Ger")], ["limits that leave nobody", US, DE],
  ] as Array<[string, ...unknown[]]>) expect([what, segment(SIZE, MOST, BUILD, ...items)]).toEqual([what, open("segment.json", "countries")]);
  expect(segment(SIZE, MOST, US, leaf("audf_c", "Contains", "Construct"))).toEqual(open("segment.json", "industries"));
  expect(segment(US, BUILD, leaf("audf_a", "NotEqual", 10))).toEqual(open("segment.json", "size"));
  expect(segment(US, BUILD, leaf("audf_a", "GreaterThanOrEqual", null))).toEqual(open("segment.json", "size"));
  // "Deal size" isn't employee count, whether that is a field's id or its name in Clay; and "HQ Country" is a country.
  for (const id of ["deal_size", "size", "team_size", "audf_deal", "parent_company_headcount", "department_headcount"]) expect([id, stands({ [WORKSPACE]: facts(), "segment.json": { filter: group("And", US, BUILD, leaf(id, "GreaterThanOrEqual", 100), leaf(id, "LessThanOrEqual", 200)) } })]).toEqual([id, open("segment.json", "size")]);
  for (const id of ["employees", "employee_count", "company_size", "headcount"]) expect([id, segment(US, BUILD, leaf(id, "Between", [100, 200]))]).toEqual([id, INSIDE]);
  expect(stands({ [WORKSPACE]: facts(), "segment.json": { filter: group("And", SIZE, MOST, BUILD, leaf("audf_z", "Equal", "Germany")) } }).departs).toEqual(["it aims at Germany"]);
  // A CRM's "America" is the United States, however it is written.
  for (const [us, departs] of [["America", []], [" america ", []], ["South America", ["it aims at South America"]]] as Array<[string, string[]]>) expect([us, segment(SIZE, MOST, BUILD, leaf("audf_b", "Equal", us))]).toEqual([us, { ...INSIDE, departs }]);
});

test("a search is read from its query, and only as far as gw can follow it", () => {
  const SIZED = "employee_count >= 51 and employee_count <= 2000 and industry = 'Construction'";
  expect(search(`${SIZED} and country in ("US", "United States") order by domain limit 50`)).toEqual(INSIDE);
  // After its limit a query is over: gw can't follow what else stands there, so nothing about the query is proved.
  for (const end of ["limit 50", "order by domain desc", "order by domain desc limit 50;"]) expect([end, search(`${SIZED} and country = "US" ${end}`)]).toEqual([end, INSIDE]);
  for (const end of ["limit 50 offset 10", "limit 50 or country = 'Germany'", "order by domain limit 50 union select from companies", "limit 50 limit 60", "limit", "limit all"]) {
    expect([end, search(`${SIZED} and country = "US" ${end}`)]).not.toEqual([end, INSIDE]);
  }
  expect(search('headcount > 50 and headcount < 2001 and industry = "Construction" and country = "US" and not (country = "Germany") and country != "France" and founded >= today() - interval 900 day and domain is_not_null')).toEqual(INSIDE);
  expect(search('company.employee_count between 51 and 2000 and company.country = "US" and company.industry = "Construction" and title contains "Germany"', "people")).toEqual(INSIDE);
  expect(search('employee_count between 51 and 5000 and (country = "US" or country = "Germany") and industry in ("Construction")').departs).toEqual(["it aims at 51–5,000 employees, and at Germany"]);
  for (const country of [
    'not (country = "US")', 'not country = "US"', 'country not in ("US")', 'country not_in ("US")', 'country != "US"', 'people.any(country = "US")', 'parent.country = "US"', '(country = "US" or is_customer = true)', 'country contains "US"',
    'country = "US" xor country = "Germany"', 'country = lower("US")', 'country in ("US", other)', 'country is_not_null',
  ]) expect([country, search(`${SIZED} and ${country}`)]).toEqual([country, open("search.json", "countries")]);
  // Where it loses its way in the query, nothing in it is sure.
  for (const lost of ['|| country = "Germany"', '; drop', ') or (country = "Germany"', "and 'open", 'and "x" = "x"']) expect([lost, search(`${SIZED} and country = "US" ${lost}`)]).toEqual([lost, open("search.json", "size", "countries", "industries")]);
  // A person's own country isn't their company's.
  expect(search(`company.employee_count between 51 and 2000 and company.industry = "Construction" and country = "US"`, "people")).toEqual(open("search.json", "countries"));
});

test("a query counts as a source only in a source's own row; anywhere else the plan quotes one, it only may depart", () => {
  const German = 'companies where country = "Germany"';
  const quoted = (text: string, more: Record<string, unknown> = {}) => stands({ "segment.json": { filter: group("And", SIZE, MOST, US) }, "plan.md": text, ...more }, { rule: NARROW });
  const inside = 'select from companies where country = "US" and employees >= 51 and employees <= 2000';
  const may = { ...INSIDE, may: [`${Q}Germany`] };
  for (const text of [`New: \`select from ${German}\`.`, `\`count from ${German}\``, `\`count from ${German}\` returns 0`, `\`\`\`sql\nselect from ${German};\n\`\`\``, `\`\`\`\nselect\n  from companies\nwhere\n  country = "Germany"\n\`\`\``, `~~~sql\n${inside}\n\ncount from ${German}\n~~~`, `\`\`\`bash\ngw clay searches preview create --query 'select from ${German}' --limit 5\n\`\`\``, `Run "select from ${German.replaceAll('"', '\\"')}"`, `The search is select from ${German}`])
    expect([text, quoted(text)]).toEqual([text, may]);
  // One inside, or one with no limit, is no source either: there is nothing to look at.
  for (const text of [`\`${inside}\``, inside, "`count from companies` is 3", `gw clay searches preview create --query '${inside}'`]) expect([text, quoted(text)]).toEqual([text, INSIDE]);
  // Whom a play leaves out is known, by its file or its row.
  expect(quoted(`Left out: \`count from ${German}\``, { "prereqs.json": { audiences: [{ role: "suppression", name: "x", query: `count from  ${German}`, filter: DE }] } })).toEqual(INSIDE);
  expect(quoted(table(`| suppression | Germans \`count from ${German}\` | audience.suppression.g | new | 10 | x |`))).toEqual(INSIDE);
  // What the segment itself takes and the plan quotes again is said once.
  expect(stands({ "segment.json": { filter: group("And", SIZE, MOST, DE) }, "plan.md": `\`count from ${German}\`` }, { rule: NARROW })).toEqual({ ...INSIDE, departs: ["it aims at Germany"] });

  const row = (cell: string, justification = "x") => stands({ "plan.md": table(`| source | New ${cell} | audience.source.n | net-new — why not CRM: x | 10 | ${justification} |`) }, { rule: NARROW, deliverable: "workflow" });
  expect(row(`\`${inside}\``)).toEqual(INSIDE);
  expect(row(`\`select from ${German} and employees between 51 and 90\``)).toEqual({ ...INSIDE, departs: ["it aims at Germany"] });
  // More of it may follow, so it proves nothing.
  expect(row(inside).parts).toEqual(["size", "countries"]);
  // Beside the filter the play's file has for it.
  const both = { "plan.md": table(`| source | New | audience.source.n | new: \`select from ${German}\` | 10 | x |`), "prereqs.json": { audiences: [{ name: "New", role: "source", filter: group("And", SIZE, MOST, US) }] } };
  expect(stands(both, { rule: NARROW, deliverable: "workflow" })).toEqual({ ...open('audience "New"', "size"), departs: ["it aims at Germany"] });
  // There to say that nobody matches it.
  expect(row(`\`${inside}\``, `no saved list fits: \`count from ${German}\` returns 0`)).toEqual(may);
});

test("each row of the plan's Audiences table has to have a filter gw can read", () => {
  const cut = group("And", SIZE, MOST, US);
  const plan = (rows: string[], more: Record<string, unknown> = {}) => stands({ "plan.md": table(...rows), ...more }, { rule: NARROW, deliverable: "workflow" });
  const row = (audience: string, origin = "existing", role = "source") => `| ${role} | ${audience} | audience.${role}.b | ${origin} | 10 | x |`;
  const saved = { [WORKSPACE]: facts({ id: "audseg_in", filter: cut }, { id: "audseg_out", filter: DE }, { id: "audseg_bare" }) };
  expect(plan([row("Builders (audseg_in)")], saved)).toEqual(INSIDE);
  expect(plan([row("Builders (audseg_in)"), row("Old ones (audseg_out)")], saved)).toEqual({ ...open('audience "Old ones"', "size"), departs: ["it aims at Germany"] });
  expect(plan([row("Builders (audseg_in)"), row("Lost (audseg_gone)"), row("Bare (audseg_bare)")], saved)).toEqual({ ...open('audience "Lost"', "size", "countries"), look: ['audience "Lost"', 'audience "Bare"'] });
  // Two lists in one row are one place to look.
  expect(line({ "plan.md": table(row("Lost (audseg_g1, audseg_g2)")) }, { rule: NARROW, deliverable: "workflow" })).toContain("in plan.md yourself. gw can't see which sizes or countries it takes.");
  // A source is found by the name it has in both files, and one that arrives with the run has no filter.
  const made = { "prereqs.json": { audiences: [{ name: "[GREENWARE] p: builders", role: "source", filter: cut }] } };
  expect(plan([row("`[GREENWARE] p: builders`", "new")], made)).toEqual(INSIDE);
  for (const origin of ["csv: weekly", "webhook: site form", "table: t_abc", "net-new — why not CRM: new names"]) expect([origin, plan([row("`[GREENWARE] p: builders`", "new"), row("Others", origin)], made)]).toEqual([origin, open('audience "Others"', "size", "countries")]);
  expect(plan([row(`Others \`select from companies where country = "US" and employees between 51 and 90\``, "net-new — why not CRM: x")])).toEqual(INSIDE);
  // Whom it leaves out is no source. An audience that doesn't say what it is for is one.
  expect(plan([row("`[GREENWARE] p: builders`", "new"), row("Germans (audseg_out)", "existing", "suppression")], { ...made, ...saved })).toEqual(INSIDE);
  expect(plan([row("Builders (audseg_in)")], { ...saved, "prereqs.json": { audiences: [{ name: "x", filter: DE }] } }).departs).toEqual(["it aims at Germany"]);
  // Research's match, a table and a file nobody can read count beside the rest.
  expect(plan([row("Builders (audseg_in)")], { ...saved, "audiences.json": { roles: [{ role: "suppression", target: DE }, { role: "source", target: DE }] } }).departs).toEqual(["it aims at Germany"]);
  expect(plan([row("Builders (audseg_in)")], { ...saved, "audiences.json": { roles: [{ role: "source", notApplicable: "a CSV" }] } })).toEqual(open('audience "Builders"', "size", "countries"));
  expect(plan([row("Builders (audseg_in)")], { ...saved, "prereqs.json": { existingTables: ["source:t_abc", "destination:t_def"] } })).toEqual(open("table t_abc", "size", "countries"));
  for (const file of ["prereqs.json", "audiences.json"]) expect(plan([row("Builders (audseg_in)")], { ...saved, [file]: "{ half" })).toEqual({ ...open(file), why: [`${file} can't be read`] });
  // No source found is no proof.
  expect(plan([], made).why).toEqual(["plan.md names no source in its Audiences table"]);
  expect(stands({})).toEqual({ ...INSIDE, why: ["The play names no source to compare"] });
});

test("the play's words only warn: they are quoted as they stand, and never prove it inside", () => {
  const said = (answer: string, more: Record<string, unknown> = {}) => stands({ "segment.json": { filter: group("And", SIZE, MOST, US, BUILD) }, ...more }, { answer });
  for (const inside of ["Construction, 51-500 employees, US", "over 60 employees and under 500 employees in the United States", "US, but never New Jersey", "51-500 employees in America", "see the plan"]) expect([inside, said(inside)]).toEqual([inside, INSIDE]);
  expect(said("Construction in North America, 10-50 people").may).toEqual(['its answer says "10-50 people" and "North America"']);
  expect(said("Firms with 51-500 people anywhere in EMEA, or Germany").may).toEqual(['its answer says "Germany" and "EMEA"']);
  expect(said("The answer to Q1 (the hard filters)", { "questions.json": { questions: [{ id: "Q1", answer: "Canada" }] } }).may).toEqual(['its answer says "Canada"']);
  expect(stands({}, { answer: "Construction, 51-500 employees, US" })).toEqual({ ...INSIDE, why: ["The play names no source to compare"] });
  // What a filter shows isn't said twice.
  expect(stands({ "segment.json": { filter: group("And", SIZE, MOST, BUILD, DE) } }, { answer: "Germany and France" })).toEqual({ ...INSIDE, departs: ["it aims at Germany"], may: ['its answer says "France"'] });
});

test("a source beside an inside one is never passed over, whichever file it is in", () => {
  const cut = group("And", SIZE, MOST, US);
  const german = { [WORKSPACE]: facts({ id: "audseg_de", filter: group("And", SIZE, MOST, DE) }) };
  const at = (rows: string[], files: Record<string, unknown>) => line({ "plan.md": table(...rows), ...files }, { answer: "100-1,000 employees, US", rule: NARROW, deliverable: "workflow" });
  const made = (filter: unknown) => ({ name: "New", role: "source", filter });
  const [NEW, OLD] = ["| source | New | audience.source.n | new | 10 | x |", "| source | Germans (audseg_de) | audience.source.g | existing | 10 | x |"];
  const [OUT, LOOK] = ["Departs from the approved profile (x): it aims at Germany. Not checked: any companies the workflow finds itself.", (name: string) => `Not fully checked against the approved profile (x): look at audience "${name}" in plan.md yourself. gw can't see which sizes or countries it takes. Not checked: any companies the workflow finds itself.`];
  const READ = " Saved audiences as gw read them on 2026-12-01.";
  expect(at([NEW, OLD], { ...german, "prereqs.json": { audiences: [made(cut)] } })).toBe(OUT + READ);
  expect(at([OLD], { ...german, "audiences.json": { roles: [{ role: "source", target: cut }] } })).toBe(OUT + READ);
  expect(at([NEW], { "prereqs.json": { audiences: [made(cut), { ...made(group("And", leaf("lifecycle_stage", "Equal", "lead"))), name: "Leads" }] } })).toBe(LOOK("Leads").replace("plan.md", "prereqs.json"));
  for (const only of [leaf("revenue", "GreaterThan", 100), leaf("audf_b", "NotEqual", "United States")]) expect(at([NEW], { "prereqs.json": { audiences: [made(group("And", only))] } })).toBe(LOOK("New"));
  // One source in three files is listed once, by the name a person sees.
  const leads = group("And", leaf("lifecycle_stage", "Equal", "lead"));
  const again = { "audiences.json": { roles: [{ role: "source", chosen: "audseg_w", target: leads }] } };
  for (const name of ["Closed-won", "Closed-won (audseg_w)", "`audseg_w` (Closed-won)"]) for (const id of [{ id: "audseg_w" }, {}])
    expect(at([`| source | ${name.includes("audseg") ? name : `${name} (audseg_w)`} | audience.source.w | existing | 10 | x |`], { ...again, [WORKSPACE]: facts({ id: "audseg_w", filter: leads }), "prereqs.json": { audiences: [{ ...made(leads), ...id, name }] } })).toBe(LOOK("Closed-won") + READ);
});

test("a trigger that names an audience the table doesn't is a source nobody described", () => {
  const files = (trigger: string, more: Record<string, unknown> = {}) => ({ "plan.md": `${table("| source | Closed-won (audseg_in) | audience.source.w | existing | 10 | x |", "| held | On hold (audseg_h) | audience.held.h | existing | 10 | x |")}\n## Primitives\n\n1. ${trigger}\n2. Code: score.\n`, [WORKSPACE]: facts({ id: "audseg_in", filter: group("And", SIZE, MOST, US) }), ...more });
  const at = (...x: Parameters<typeof files>) => stands(files(...x), { rule: NARROW, deliverable: "workflow" });
  for (const known of ['Trigger: audience_scheduled, weekly, segment "Closed-won".', "Trigger: audience_scheduled on `audseg_in`.", 'Trigger: audience_segment, segment "On hold".', "Trigger: manual."]) expect([known, at(known)]).toEqual([known, INSIDE]);
  for (const [text, name] of [['Trigger: audience_scheduled, weekly, segment "Old leads".', "Old leads"], ["Trigger (audience_segment): `audseg_other`.", "audseg_other"]] as const) expect([text, at(text)]).toEqual([text, open(`audience "${name}", which only a trigger names,`, "size", "countries")]);
  expect(at("Trigger: manual.", { "prereqs.json": { triggers: [{ name: "audseg_other", type: "audience_segment" }] } }).look).toHaveLength(1);
});

const FOUND = "any companies the workflow finds itself";
const graph = (...steps: Array<[string, string]>) => `\n## Graph\n\n| Node | Type | Goes to |\n|---|---|---|\n${steps.map(([name, kind]) => `| ${name} | ${kind} | — |`).join("\n")}\n`;

/** Steps whose names don't say that they find companies. The first ones do find them. */
const STEP_NAMES: Array<[string, string]> = [["Look up competitors", "tool"], ["Enrich: top 5 competitors", "tool"], ["Expand seeds", "code"], ["Fetch 25 neighbours per seed over HTTP", "code"], ["Find work email", "tool"], ["Enrich company", "tool"], ["Update account", "tool"], ["Check suppression", "tool"], ["Fit?", "conditional"], ["Rep task: AE", "rep task"]];

test("a play that finds companies itself says first that nobody checked those, and one that may says it too", () => {
  const cut = group("And", SIZE, MOST, US);
  const at = (more: string, { origin = "new", deliverable = "workflow" as Deliverable, prereqs = {} } = {}) => line({ "plan.md": table(`| source | New | audience.source.n | ${origin} | 10 | x |`) + more, "prereqs.json": { audiences: [{ name: "New", role: "source", filter: cut }], ...prereqs }, "segment.json": { filter: cut } }, { rule: { ...NARROW, also: ["exclude Retail"] }, deliverable });
  const [YES, MAYBE, NO] = [`Not checked: ${FOUND}. Starts inside the approved limits (x). Also not checked: "exclude Retail".`, `Starts inside the approved limits (x). Not checked: "exclude Retail", and ${FOUND}.`, 'Starts inside the approved limits (x). Not checked: "exclude Retail".'];
  const START: [string, string] = ["audience_scheduled", "trigger"];
  // As the real lookalikes plans have it, in either part of the plan.
  for (const step of ["Find similar companies", "Lookalikes of each seed", "Find buyers by persona (max 3)", "Search for contacts", "Source new accounts"]) expect([step, at(graph(START, [step, "tool"]))]).toEqual([step, YES]);
  expect(at("\n## Primitives\n\n1. Trigger: manual.\n2. Tool (clay_action): find similar companies, cap 25 per seed.\n")).toBe(YES);
  expect(at(graph(["action_source_scheduled", "trigger"], ["Score", "code"]))).toBe(YES);
  expect(at(graph(START, ["Score", "code"]), { origin: "net-new — why not CRM: x" })).toBe(YES);
  // Nothing says so, and nothing rules it out.
  for (const more of ["", graph(START, ["Score", "code"]), graph(["audience_signal", "trigger"], ["Score", "code"]), graph(START, ["Label it", "agent"]), graph(START, ["route", "subworkflow"]), graph(START, ["Ask the catalog", "tool"]), graph(START, ["Find companies by API", "code"])]) expect([more, at(more)]).toEqual([more, MAYBE]);
  expect(at(graph(START, ["Score", "code"]), { prereqs: { triggers: [{ name: "x", type: "audience_signal" }] } })).toBe(MAYBE);
  for (const deliverable of ["function", "routine"] as const) expect([deliverable, at(graph(START, ["Score", "code"]), { deliverable })]).toEqual([deliverable, MAYBE]);
  // No name proves that a step finds nobody: "Look up competitors" gave the top 5 of each seed.
  for (const step of STEP_NAMES) expect([step, at(graph(START, step)), at(`\n## Primitives\n\n1. Trigger: manual.\n2. ${step[1] === "code" ? "Code" : "Tool (clay_action)"}: ${step[0]}.\n`)]).toEqual([step, MAYBE, MAYBE]);
  // Only a segment or a search on its own runs no step at all.
  for (const deliverable of ["segment", "one_off_search"] as const) expect([deliverable, at("", { deliverable })]).toEqual([deliverable, NO]);
});

test("what the profile rules out is named in every line, and a source filter that names it departs", () => {
  const rule = (also: string[], more: Partial<Rule> = {}): Rule => ({ ...RULE, industries: null, also, ...more });
  const wide = (...items: unknown[]) => ({ "segment.json": { filter: group("And", SIZE, MOST, US, ...items) } });
  const START = "Starts inside the approved limits (x).";
  const [GERMAN, BAND] = [group("And", SIZE, MOST, DE), group("And", US, leaf("audf_a", "Between", [51, 200]))];
  for (const [said, limits, filter, taken, answer, spoken] of [
    ["never Retail", {}, wide(leaf("audf_c", "Equal", "Retail"))["segment.json"].filter, '"retail"', "Retail firms", START],
    ["exclude Retail", {}, wide(leaf("audf_c", "In", ["Construction", "Retail"]))["segment.json"].filter, '"retail"', "Retail firms", START],
    ["never Germany", {}, GERMAN, "Germany", "Germany", 'May depart from the approved profile (x): its answer says "Germany".'],
    ["never Germany", { countries: null }, GERMAN, "Germany", "Germany", START],
    ["exclude 51-200 employees", {}, BAND, "51–200 employees", "51-200 employees", START],
  ] as Array<[string, Partial<Rule>, unknown, string, string, string]>) {
    const at = (files: Record<string, unknown>, answer = "") => line(files, { rule: rule([said], limits), answer });
    expect([said, at({ "segment.json": { filter } })]).toEqual([said, `Departs from the approved profile (x): it aims at ${taken}, and the profile says "${said}".`]);
    expect([said, at(wide(), answer)]).toEqual([said, `${spoken} Not checked: "${said}".`]);
    expect([said, at(wide())]).toEqual([said, `${START} Not checked: "${said}".`]);
    // Beside a filter gw can't read, too.
    expect([said, at({ "segment.json": { filter: group("And", leaf("x", "Equal", 1)) } })]).toEqual([said, `Not fully checked against the approved profile (x): look at segment.json yourself. gw can't see which ${"countries" in limits ? "sizes it takes" : "sizes or countries it takes"}. Not checked: "${said}".`]);
  }
  // Only the very words count. Anything cleverer stays with the person.
  for (const [said, value] of [["exclude software", "Computer Software"], ["exclude retailers", "Retail"], ["not retail banking", "Retail"], ["exclude Retail unless they sell online", "Retail"], ["Target: Retail", "Retail"]]) expect([said, line(wide(leaf("audf_c", "Equal", value)), { rule: rule([said!]) })]).toEqual([said, `${START} Not checked: "${said}".`]);
  expect(line(wide(leaf("audf_c", "NotEqual", "Retail")), { rule: rule(["exclude Retail"]) })).toBe(`${START} Not checked: "exclude Retail".`);
  expect(line(wide(leaf("audf_c", "In", ["Software", "Computer Software"])), { rule: rule(["exclude software"]) })).toBe('Departs from the approved profile (x): it aims at "software", and the profile says "exclude software".');
  // A query the plan only quotes may name it, too.
  expect(line({ ...wide(), "plan.md": '`count from companies where industry = "Retail"`' }, { rule: rule(["exclude Retail"]) })).toBe('May depart from the approved profile (x): the plan quotes a query for "retail". Not checked: "exclude Retail".');
  // One of two is taken: the other is still named.
  expect(line(wide(leaf("audf_c", "Equal", "Retail")), { rule: rule(["exclude Retail", "never France"]) })).toBe('Departs from the approved profile (x): it aims at "retail", and the profile says "exclude Retail". Not checked: "never France".');
  // Many, or a long one: the first, how many more, and where they all are.
  expect(line(wide(), { rule: rule(["no a", "no b", "no c", "no d", "no e"]) })).toBe(`${START} Not checked: "no a", "no b", "no c" and 2 more (all of it: clients/acme/standards.md).`);
  expect(line(wide(), { rule: rule([`no ${"x".repeat(200)}`]) })).toBe(`${START} Not checked: "no ${"x".repeat(97)}…" (all of it: clients/acme/standards.md).`);
});

test("one line: it starts inside only when every source does, warns only when something points outside, and always names what wasn't checked", () => {
  const cut = { inside: group("And", SIZE, MOST, US), outside: group("And", SIZE, MOST, DE), unreadable: group("And", leaf("lifecycle_stage", "Equal", "lead")), negated: group("And", SIZE, MOST, leaf("audf_b", "NotEqual", "United States")) };
  const query = { inside: 'country = "US" and employees between 51 and 2000', outside: 'country = "Germany" and employees between 51 and 2000', unreadable: "revenue >= 100", negated: 'not (country = "US") and employees between 51 and 2000' };
  type Kind = keyof typeof cut | "missing";
  const KINDS: Kind[] = ["inside", "outside", "unreadable", "negated", "missing"];
  /** The same source, kept in another file each time. */
  const play = (kinds: Kind[], turn: number) => {
    const rows: string[] = [];
    const audiences: unknown[] = [];
    const saved: Array<{ id: string; filter?: unknown }> = [];
    const files: Record<string, unknown> = {};
    for (const [i, kind] of kinds.entries()) {
      const row = (audience: string, origin: string) => rows.push(`| source | ${audience} | audience.source.s${i} | ${origin} | 10 | x |`);
      const place = (i + turn) % 5;
      if (kind === "missing") row(`List ${i}`, "csv: weekly");
      else if (place === 0) row(`New ${i}`, "new"), audiences.push({ name: `New ${i}`, role: "source", filter: cut[kind], query: `count from companies where ${query[kind]}` });
      else if (place === 1) row(`Saved ${i} (audseg_s${i})`, "existing"), saved.push({ id: `audseg_s${i}`, filter: cut[kind] });
      else if (place === 2) files["audiences.json"] = { roles: [{ role: "source", target: cut[kind] }] };
      else if (place === 3) row(`Found ${i} \`select from companies where ${query[kind]}\``, "net-new — why not CRM: x");
      else files["search.json"] = { query: `select from companies where ${query[kind]}` };
    }
    // The table names one source at least; here it is always one inside.
    if (!rows.length) rows.push("| source | Base (audseg_base) | audience.source.base | existing | 10 | x |"), saved.push({ id: "audseg_base", filter: cut.inside });
    return { ...files, "plan.md": table(...rows) + (turn % 3 === 2 ? graph(START, ["Find similar companies", "tool"]) : turn % 3 ? graph(START, STEP_NAMES[turn % STEP_NAMES.length]!) : ""), "prereqs.json": { audiences }, [WORKSPACE]: facts(...saved) };
  };
  const START: [string, string] = ["audience_scheduled", "trigger"];
  const ALSO = [[], ["exclude Retail"], ["no a", "no b", "no c", "no d"]];
  const mixes = (length: number): Kind[][] => (length ? mixes(length - 1).flatMap((x) => KINDS.map((k) => [...x, k])) : [[]]);
  const tally: Record<string, number> = {};
  const wrong: unknown[] = [];
  for (const [turn, kinds] of [1, 2, 3, 4].flatMap(mixes).entries()) {
    for (const [said, answer] of [["inside", "100-1,000 employees, US"], ["outside", "Germany"], ["silent", "see the plan"]] as const) {
      const also = ALSO[(turn + answer.length) % 3]!;
      const files = play(kinds, turn);
      const { text, warn } = standingLine(standing(files, { answer, rule: { ...NARROW, also }, deliverable: "workflow" }), "x", "s.md");
      const first = text.startsWith(`Not checked: ${FOUND}. `);
      const main = first ? text.slice(FOUND.length + 15) : text;
      const is = /^(?:Starts inside the approved limits|Departs from|May depart from|Not fully checked against)/.exec(main)?.[0] ?? text;
      const checked = kinds.every((k) => k === "inside" || k === "outside");
      const want = kinds.includes("outside") ? "Departs from" : said === "outside" ? "May depart from" : kinds.every((k) => k === "inside") ? "Starts inside the approved limits" : "Not fully checked against";
      const finds = turn % 3 === 2 || files["plan.md"].includes("net-new") ? "yes" : "maybe";
      const named = first === (finds === "yes") && text.includes(FOUND) && also.slice(0, 3).every((x) => text.includes(`"${x}"`)) && text.includes("1 more (all of it: s.md)") === also.length > 3;
      if (is !== want || !named || warn !== (want === "Departs from" || want === "May depart from") || text.toLowerCase().includes("not fully checked") === checked) wrong.push([kinds, said, text]);
      tally[want] = (tally[want] ?? 0) + 1;
    }
  }
  expect(wrong).toEqual([]);
  expect(tally).toEqual({ "Starts inside the approved limits": 8, "Departs from": 1320, "May depart from": 340, "Not fully checked against": 672 });
  // A long list is cut, never the count of it.
  expect(line({ "plan.md": table(...["a", "b", "c", "d", "e"].map((x) => `| source | ${x} | audience.source.${x} | csv: x | 10 | x |`)) }, { rule: NARROW, deliverable: "workflow" })).toBe('Not fully checked against the approved profile (x): look at audience "a", audience "b" and audience "c" in plan.md and 2 more yourself. gw can\'t see which sizes or countries they take. Not checked: any companies the workflow finds itself.');
}, 60_000);
