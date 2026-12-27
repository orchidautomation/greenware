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
function stands(files: Record<string, unknown>, { answer = "", rule = RULE, deliverable = "segment" as Deliverable } = {}) {
  const dir = join(root, String(++n));
  for (const [name, x] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof x === "string" ? x : JSON.stringify(x));
  }
  return standingOf(dir, join(dir, "plan.md"), deliverable, answer, rule, IDS);
}
const leaf = (key: string, operator: string, value?: unknown, more: object = {}) => ({ type: "BinOp", key, dataPath: ["account_entity_field_values", "field", key], operator, value, entityType: "ACCOUNT", ...more });
const group = (combinationMode: string, ...items: unknown[]) => ({ type: "GroupOp", combinationMode, items });
const [US, DE, BUILD, SIZE, MOST] = [leaf("audf_b", "Equal", "US"), leaf("audf_b", "Equal", "Germany"), leaf("audf_c", "Equal", "Construction"), leaf("audf_a", "GreaterThanOrEqual", 51), leaf("audf_a", "LessThanOrEqual", 2000)];
const segment = (...items: unknown[]) => stands({ "segment.json": { filter: group("And", ...items) } });
const search = (where: string, from = "companies") => stands({ "search.json": { query: `select from ${from} where ${where}` } });
const INSIDE = { aims: [], says: [], open: [] };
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
  const aims = (...items: unknown[]) => segment(...items).aims;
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
  expect(segment(SIZE, MOST, BUILD, group("Or", DE, leaf("audf_z", "True")))).toEqual({ aims: ["Germany"], says: [], open: ["the segment: no country limit gw can read"] });
});

test("nothing gw can't follow is read as a limit", () => {
  const open = { aims: [], says: [], open: ["the segment: no country limit gw can read"] };
  for (const [what, ...items] of [
    ["no limit"], ["not Germany", leaf("audf_b", "NotEqual", "Germany")], ["not empty", leaf("audf_b", "NotEmpty")], ["an operator gw doesn't know", leaf("audf_b", "Resembles", "US")], ["no value", leaf("audf_b", "Equal", null)],
    ["a negated condition", { ...US, negated: true }], ["a negated group", { ...group("And", US), not: true }], ["another kind of group", group("Nand", US)], ["a group of none", group("Xor", US, US)], ["another node", { type: "ColOp", key: "audf_b", operator: "AnyItems", condition: US }],
    ["a former employer", { ...US, companyRole: "former" }], ["a deal's field", { ...US, entityType: "CUSTOM", dataPath: ["opportunity", "field", "audf_b"] }], ["a path to another field", { ...US, dataPath: ["account_entity_field_values", "field", "audf_q"] }],
    ["where the person lives", leaf("country", "Equal", "US", { entityType: "CONTACT" })], ["a way round it", group("Or", US, leaf("audf_x", "True"))], ["a part match", leaf("audf_b", "Contain", "United States")], ["limits that leave nobody", US, DE],
  ] as Array<[string, ...unknown[]]>) expect([what, segment(SIZE, MOST, BUILD, ...items)]).toEqual([what, open]);
  expect(segment(US, BUILD, leaf("audf_a", "NotEqual", 10)).open).toEqual(["the segment: no size limit gw can read"]);
  expect(segment(US, BUILD, leaf("audf_a", "GreaterThanOrEqual", null)).open).toEqual(["the segment: no size limit gw can read"]);
  // "Deal size" isn't employee count, whether that is a field's id or its name in Clay; and "HQ Country" is a country.
  for (const id of ["deal_size", "size", "team_size", "audf_deal", "parent_company_headcount", "department_headcount"]) expect([id, stands({ [WORKSPACE]: facts(), "segment.json": { filter: group("And", US, BUILD, leaf(id, "GreaterThanOrEqual", 100), leaf(id, "LessThanOrEqual", 200)) } }).open]).toEqual([id, ["the segment: no size limit gw can read"]]);
  for (const id of ["employees", "employee_count", "company_size", "headcount"]) expect([id, segment(US, BUILD, leaf(id, "Between", [100, 200]))]).toEqual([id, INSIDE]);
  expect(stands({ [WORKSPACE]: facts(), "segment.json": { filter: group("And", SIZE, MOST, BUILD, leaf("audf_z", "Equal", "Germany")) } }).aims).toEqual(["Germany"]);
});

test("a search is read from its query, and only as far as gw can follow it", () => {
  const SIZED = "employee_count >= 51 and employee_count <= 2000 and industry = 'Construction'";
  expect(search(`${SIZED} and country in ("US", "United States") order by domain limit 50`)).toEqual(INSIDE);
  expect(search('headcount > 50 and headcount < 2001 and industry = "Construction" and country = "US" and not (country = "Germany") and country != "France" and founded >= today() - interval 900 day and domain is_not_null')).toEqual(INSIDE);
  expect(search('company.employee_count between 51 and 2000 and company.country = "US" and company.industry = "Construction" and title contains "Germany"', "people")).toEqual(INSIDE);
  expect(search('employee_count between 51 and 5000 and (country = "US" or country = "Germany") and industry in ("Construction")').aims).toEqual(["51–5,000 employees", "Germany"]);
  for (const country of [
    'not (country = "US")', 'not country = "US"', 'country not in ("US")', 'country != "US"', 'people.any(country = "US")', 'parent.country = "US"', '(country = "US" or is_customer = true)', 'country contains "US"',
    'country = "US" xor country = "Germany"', 'country = lower("US")', 'country in ("US", other)', 'country is_not_null',
  ]) expect([country, search(`${SIZED} and ${country}`)]).toEqual([country, { aims: [], says: [], open: ["the search: no country limit gw can read"] }]);
  // Where it loses its way in the query, nothing in it is sure.
  for (const lost of ['|| country = "Germany"', '; drop', ') or (country = "Germany"', "and 'open", 'and "x" = "x"']) expect([lost, search(`${SIZED} and country = "US" ${lost}`).open]).toEqual([lost, ["the search: no size, country or industry limit gw can read"]]);
  // A person's own country isn't their company's.
  expect(search(`company.employee_count between 51 and 2000 and company.industry = "Construction" and country = "US"`, "people").open).toEqual(["the search: no country limit gw can read"]);
});

test("every query a plan quotes counts, however it is quoted, but for one its own files say is no source", () => {
  const German = 'companies where country = "Germany"';
  const quoted = (text: string, more: Record<string, unknown> = {}) => stands({ "segment.json": { filter: group("And", SIZE, MOST, US) }, "plan.md": text, ...more }, { rule: NARROW });
  const inside = 'select from companies where country = "US" and employees >= 51 and employees <= 2000';
  for (const text of [`New: \`select from ${German}\`.`, `\`count from ${German}\``, `\`\`\`sql\nselect from ${German};\n\`\`\``, `\`\`\`\nselect\n  from companies\nwhere\n  country = "Germany"\n\`\`\``, `~~~sql\n${inside}\n\ncount from ${German}\n~~~`, `\`\`\`bash\ngw clay searches preview create --query 'select from ${German}' --limit 5\n\`\`\``, `Run "select from ${German.replaceAll('"', '\\"')}"`, `The search is select from ${German}`])
    expect([text, quoted(text).aims]).toEqual([text, ["Germany"]]);
  for (const text of [`\`${inside}\``, `\`\`\`sql\n${inside}\n\`\`\``, `\`\`\`sql\n${inside};\n${inside}\n\`\`\``, `gw clay searches preview create --query '${inside}'`]) expect([text, quoted(text)]).toEqual([text, INSIDE]);
  // More of it may follow, so it proves nothing.
  for (const text of [inside, `\`\`\`sql\n${inside}\n\nor country = "Germany"\n\`\`\``]) expect([text, quoted(text).open]).toEqual([text, ["a query the plan quotes: no size or country limit gw can read"]]);
  expect(quoted("`count from companies` is 3").open).toEqual(["a query the plan quotes: no size or country limit gw can read"]);
  expect(quoted(`Left out: \`count from ${German}\``, { "prereqs.json": { audiences: [{ role: "suppression", name: "x", query: `count from  ${German}`, filter: DE }] } })).toEqual(INSIDE);
});

test("each row of the plan's Audiences table has to have a filter gw can read", () => {
  const cut = group("And", SIZE, MOST, US);
  const plan = (rows: string[], more: Record<string, unknown> = {}) => stands({ "plan.md": table(...rows), ...more }, { rule: NARROW, deliverable: "workflow" });
  const row = (audience: string, origin = "existing", role = "source") => `| ${role} | ${audience} | audience.${role}.b | ${origin} | 10 | x |`;
  const saved = { [WORKSPACE]: facts({ id: "audseg_in", filter: cut }, { id: "audseg_out", filter: DE }, { id: "audseg_bare" }) };
  expect(plan([row("Builders (audseg_in)")], saved)).toEqual(INSIDE);
  expect(plan([row("Builders (audseg_in)"), row("Old ones (audseg_out)")], saved)).toEqual({ aims: ["Germany"], says: [], open: ['audience "Old ones (audseg_out)": no size limit gw can read'] });
  expect(plan([row("Builders (audseg_in)"), row("Lost (audseg_gone)"), row("Bare (audseg_bare)")], saved).open).toEqual(['audience "Lost (audseg_gone)": no filter gw can read', 'audience "Bare (audseg_bare)": no filter gw can read']);
  // A source is found by the name it has in both files, and one that arrives with the run has no filter.
  const made = { "prereqs.json": { audiences: [{ name: "[GREENWARE] p: builders", role: "source", filter: cut }] } };
  expect(plan([row("`[GREENWARE] p: builders`", "new")], made)).toEqual(INSIDE);
  for (const origin of ["csv: weekly", "webhook: site form", "table: t_abc", "net-new — why not CRM: new names"]) expect([origin, plan([row("`[GREENWARE] p: builders`", "new"), row("Others", origin)], made).open]).toEqual([origin, ['audience "Others": no filter gw can read']]);
  expect(plan([row(`Others \`select from companies where country = "US" and employees between 51 and 90\``, "net-new — why not CRM: x")])).toEqual(INSIDE);
  // Whom it leaves out is no source. An audience that doesn't say what it is for is one.
  expect(plan([row("`[GREENWARE] p: builders`", "new"), row("Germans (audseg_out)", "existing", "suppression")], { ...made, ...saved })).toEqual(INSIDE);
  expect(plan([row("Builders (audseg_in)")], { ...saved, "prereqs.json": { audiences: [{ name: "x", filter: DE }] } }).aims).toEqual(["Germany"]);
  // Research's match, a table and a file nobody can read count beside the rest.
  expect(plan([row("Builders (audseg_in)")], { ...saved, "audiences.json": { roles: [{ role: "suppression", target: DE }, { role: "source", target: DE }] } }).aims).toEqual(["Germany"]);
  expect(plan([row("Builders (audseg_in)")], { ...saved, "audiences.json": { roles: [{ role: "source", notApplicable: "a CSV" }] } }).open).toEqual(["the source in audiences.json: no filter gw can read"]);
  expect(plan([row("Builders (audseg_in)")], { ...saved, "prereqs.json": { existingTables: ["source:t_abc", "destination:t_def"] } }).open).toEqual(["table t_abc: no filter gw can read"]);
  for (const file of ["prereqs.json", "audiences.json"]) expect(plan([row("Builders (audseg_in)")], { ...saved, [file]: "{ half" }).open).toEqual([`${file}: can't be read`]);
  // No source found is no proof.
  expect(plan([], made).open).toEqual(["plan.md: no source in its Audiences table"]);
  expect(stands({}).open).toEqual(["no source found to check"]);
});

test("the play's words only warn: they are quoted as they stand, and never prove it inside", () => {
  const said = (answer: string, more: Record<string, unknown> = {}) => stands({ "segment.json": { filter: group("And", SIZE, MOST, US, BUILD) }, ...more }, { answer });
  for (const inside of ["Construction, 51-500 employees, US", "over 60 employees and under 500 employees in the United States", "US, but never New Jersey", "see the plan"]) expect([inside, said(inside)]).toEqual([inside, INSIDE]);
  expect(said("Construction in North America, 10-50 people").says).toEqual(['"10-50 people"', '"North America"']);
  expect(said("Firms with 51-500 people anywhere in EMEA, or Germany").says).toEqual(['"Germany"', '"EMEA"']);
  expect(said("The answer to Q1 (the hard filters)", { "questions.json": { questions: [{ id: "Q1", answer: "Canada" }] } }).says).toEqual(['"Canada"']);
  expect(stands({}, { answer: "Construction, 51-500 employees, US" })).toEqual({ aims: [], says: [], open: ["no source found to check"] });
  // What a filter shows isn't said twice.
  expect(stands({ "segment.json": { filter: group("And", SIZE, MOST, BUILD, DE) } }, { answer: "Germany and France" })).toEqual({ aims: ["Germany"], says: ['"France"'], open: [] });
});

test("a source beside an inside one is never passed over, whichever file it is in", () => {
  const cut = group("And", SIZE, MOST, US);
  const german = { [WORKSPACE]: facts({ id: "audseg_de", filter: group("And", SIZE, MOST, DE) }) };
  const at = (rows: string[], files: Record<string, unknown>) => standingLine(stands({ "plan.md": table(...rows), ...files }, { answer: "100-1,000 employees, US", rule: NARROW, deliverable: "workflow" }), "x").text;
  const made = (filter: unknown) => ({ name: "New", role: "source", filter });
  const [NEW, OLD] = ["| source | New | audience.source.n | new | 10 | x |", "| source | Germans (audseg_de) | audience.source.g | existing | 10 | x |"];
  expect(at([NEW, OLD], { ...german, "prereqs.json": { audiences: [made(cut)] } })).toBe("Departs from the approved profile (x): it aims at Germany");
  expect(at([OLD], { ...german, "audiences.json": { roles: [{ role: "source", target: cut }] } })).toBe("Departs from the approved profile (x): it aims at Germany");
  expect(at([NEW], { "prereqs.json": { audiences: [made(cut), { ...made(group("And", leaf("lifecycle_stage", "Equal", "lead"))), name: "Leads" }] } })).toBe('Not fully checked against the approved profile (x): audience "Leads": no size or country limit gw can read');
  for (const only of [leaf("revenue", "GreaterThan", 100), leaf("audf_b", "NotEqual", "United States")]) expect(at([NEW], { "prereqs.json": { audiences: [made(group("And", only))] } })).toBe('Not fully checked against the approved profile (x): audience "New": no size or country limit gw can read');
  expect(at([`${NEW}\n\n\`\`\`sql\nselect from companies where country = "Germany"\n\`\`\``], { "prereqs.json": { audiences: [made(cut)] } })).toStartWith("Departs from the approved profile (x): it aims at Germany. Not fully checked: a query the plan quotes: no size limit gw can read");
});

test("one line: inside only when every source is, a warning only when something points outside, else what wasn't checked", () => {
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
    let quotes = "";
    for (const [i, kind] of kinds.entries()) {
      const row = (audience: string, origin: string) => rows.push(`| source | ${audience} | audience.source.s${i} | ${origin} | 10 | x |`);
      const place = (i + turn) % 5;
      if (kind === "missing") row(`List ${i}`, "csv: weekly");
      else if (place === 0) row(`New ${i}`, "new"), audiences.push({ name: `New ${i}`, role: "source", filter: cut[kind], query: `count from companies where ${query[kind]}` });
      else if (place === 1) row(`Saved ${i} (audseg_s${i})`, "existing"), saved.push({ id: `audseg_s${i}`, filter: cut[kind] });
      else if (place === 2) files["audiences.json"] = { roles: [{ role: "source", target: cut[kind] }] };
      else if (place === 3) quotes += `\n\`\`\`sql\nselect from companies\nwhere ${query[kind]}\n\`\`\`\n`;
      else files["search.json"] = { query: `select from companies where ${query[kind]}` };
    }
    // The table names one source at least; here it is always one inside.
    if (!rows.length) rows.push("| source | Base (audseg_base) | audience.source.base | existing | 10 | x |"), saved.push({ id: "audseg_base", filter: cut.inside });
    return { ...files, "plan.md": table(...rows) + quotes, "prereqs.json": { audiences }, [WORKSPACE]: facts(...saved) };
  };
  const mixes = (length: number): Kind[][] => (length ? mixes(length - 1).flatMap((x) => KINDS.map((k) => [...x, k])) : [[]]);
  const tally: Record<string, number> = {};
  const wrong: unknown[] = [];
  for (const [turn, kinds] of [1, 2, 3, 4].flatMap(mixes).entries()) {
    for (const [said, answer] of [["inside", "100-1,000 employees, US"], ["outside", "Germany"], ["silent", "see the plan"]] as const) {
      const { text, warn } = standingLine(stands(play(kinds, turn), { answer, rule: NARROW, deliverable: "workflow" }), "x");
      const is = /^(?:Inside|Departs from|May depart from|Not fully checked against)/.exec(text)?.[0] ?? text;
      const all = kinds.every((k) => k === "inside");
      const checked = kinds.every((k) => k === "inside" || k === "outside");
      const want = kinds.includes("outside") ? "Departs from" : said === "outside" ? "May depart from" : all ? "Inside" : "Not fully checked against";
      if (is !== want || warn !== (want === "Departs from" || want === "May depart from") || text.toLowerCase().includes("not fully checked") === checked) wrong.push([kinds, said, text]);
      tally[want] = (tally[want] ?? 0) + 1;
    }
  }
  expect(wrong).toEqual([]);
  expect(tally).toEqual({ Inside: 8, "Departs from": 1320, "May depart from": 340, "Not fully checked against": 672 });
  // A long list is cut, never the count of it.
  expect(standingLine({ aims: [], says: [], open: ["a", "b", "c", "d", "e"] }, "x").text).toBe("Not fully checked against the approved profile (x): a; b; c; and 2 more");
}, 60_000);
