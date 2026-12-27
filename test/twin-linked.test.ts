/** Fields of the linked company on people and on deals (ORCHID-768): counts, searches and saved audiences, as a query and as a filter. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { previewCuts } from "../src/core/cuts.ts";
import { advance } from "../src/core/engine.ts";
import { decideGate, isGateApproved } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
const workspace = process.env.GW_TWIN_WORKSPACE;
beforeEach(() => {
  process.env.GW_TWIN_WORKSPACE = "seeded"; // the workspace that defines the boolean company field audf_customer
  t = tempFactory();
});
afterEach(() => {
  t.cleanup();
  if (workspace === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = workspace;
});

function clay(...args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  return { code: r.exitCode, json: r.stdout ? JSON.parse(r.stdout) : undefined, error: r.stderr ? (JSON.parse(r.stderr).error as { code: string; message: string }) : undefined };
}
const search = (root: string, where: string) => clay("audiences", "records", "search-ids", "--query", `select from ${root} where ${where}`);
const byFilter = (filter: object, entity = "people") => clay("audiences", "records", "search-ids", "--entity-type", entity, "--filter", JSON.stringify(filter));
const all = (combinationMode: "And" | "Or", ...items: object[]) => ({ type: "GroupOp", combinationMode, items });
const account = (id: string, operator: string, value?: unknown) => ({ type: "BinOp", key: id, dataPath: ["account_entity_field_values", "field", id], operator, ...(value === undefined ? {} : { value }), entityType: "ACCOUNT" });
const contact = (id: string, operator: string, value?: unknown) => ({ type: "BinOp", key: id, dataPath: ["contact_entity_field_values", "field", id], operator, ...(value === undefined ? {} : { value }), entityType: "CONTACT" });

// Ada (101) is at Northwind, 180 people; Ravi (102) at Globex, 420, Canada; Mia (103) at Initech, 65. No company has audf_customer set.
const PEOPLE: [where: string, filter: object, ids: number[]][] = [
  ["account.country is_not_null", all("And", account("country", "NotEmpty")), [101, 102, 103]],
  ["account.country is_null", all("And", account("country", "Empty")), []],
  ["account.audf_customer = true", all("And", account("audf_customer", "True")), []],
  ["account.employees >= 180", all("And", account("employees", "GreaterThanOrEqual", 180)), [101, 102]],
  ['account.industry = "Financial Services" and first_name = "Mia"', all("And", account("industry", "Equal", "Financial Services"), contact("first_name", "Equal", "Mia")), [103]],
  ['account.org_name starts_with "Glo" or email is_null', all("Or", account("org_name", "StartsWith", "Glo"), contact("email", "Empty")), [102, 103]],
  ['not (account.country = "Canada")', all("And", account("country", "NotEqual", "Canada")), [101, 103]],
];
for (const [where, filter, ids] of PEOPLE) {
  test(`people by their company, query and filter agree: ${where}`, () => {
    expect(search("people", where).json?.data).toEqual(ids);
    expect(byFilter(filter).json?.data).toEqual(ids);
    expect(clay("audiences", "records", "search-count", "--query", `count from people where ${where}`).json.count).toBe(ids.length);
  });
}

test("deals by their company: a query over opportunities, and a companies filter that mixes both", () => {
  // Deals 301 (won) and 303 (rejected) are Northwind's, 302 (won) Globex's.
  expect(search("opportunities", "account.employees < 200").json.data).toEqual([301, 303]);
  expect(search("opportunities", 'is_won = true and account.country = "Canada"').json.data).toEqual([302]);
  expect(search("opportunities", "account.audf_customer is_null and amount > 10000").json.data).toEqual([301, 302]);
  const won = { type: "BinOp", key: "is_won", dataPath: ["opportunity", "field", "is_won"], operator: "True", entityType: "CUSTOM" };
  expect(byFilter(all("And", account("employees", "LessThan", 200), won), "companies").json.data).toEqual([101]);
});

test("a company field created in the workspace works at once, and one that doesn't exist is refused by name", () => {
  const tier = clay("audiences", "fields", "create", "--entity-type", "companies", "--name", "Tier").json.id as string;
  expect(search("people", `account.${tier} is_null`).json.data).toEqual([101, 102, 103]);
  expect(search("opportunities", `account.${tier} is_not_null`).json.data).toEqual([]);
  expect(byFilter(all("And", account(tier, "Empty"))).json.data).toEqual([101, 102, 103]);
  for (const r of [search("people", "account.arr_band is_null"), search("opportunities", "account.arr_band is_null"), byFilter(all("And", account("arr_band", "Empty")))]) {
    expect(r).toMatchObject({ code: 2, error: { code: "validation_error", message: expect.stringContaining('unknown field "arr_band" on companies') } });
  }
});

test("other relationship spellings stay not modelled", () => {
  for (const r of [search("people", 'company.country = "Canada"'), search("companies", 'account.country = "Canada"'), search("people", "account.audf_customer.value is_null"), search("companies", 'opportunities.exists(account.country = "Canada")'), search("opportunities", "account.employees > amount")]) {
    expect([r.code, r.error?.code]).toEqual([80, "twin_unsupported"]);
  }
});

test("a filter operator Clay doesn't list for the field's type is refused, and one it lists is not", () => {
  for (const [key, operator, value] of [["audf_customer", "NotEmpty"], ["audf_customer", "Empty"], ["audf_customer", "Contain", "t"], ["audf_customer", "Empty", null], ["employees", "Contain", "1"], ["country", "GreaterThan", "A"]] as const) {
    const refused = byFilter(all("And", account(key, operator, value)));
    expect(refused.json?.data).toBeUndefined();
    expect(refused.error?.message).toContain(`the ${operator} operator on the`);
  }
  for (const [key, operator, value] of [["audf_customer", "True"], ["employees", "NotEmpty"], ["country", "Contain", "an"]] as const) expect(byFilter(all("And", account(key, operator, value))).json?.data).toBeDefined();
});

test("Gate A counts, saves and proves an audience of people cut by their company's fields", async () => {
  const scripted = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "champions who changed jobs", { id: "champions" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  const path = join(playDir(t.f, ref), "prereqs.json");
  const prereqs = JSON.parse(readFileSync(path, "utf8"));
  const cut = (name: string, where: string, filter: object) => ({ entityType: "people", name, description: "Champions to watch", role: "source", expectedCount: "a few", query: `count from people where ${where}`, filter });
  prereqs.audiences.push(
    cut("[GREENWARE] Champions at larger accounts", "account.country is_not_null and account.employees >= 180", all("And", account("country", "NotEmpty"), account("employees", "GreaterThanOrEqual", 180))),
    cut("[GREENWARE] Champions at customers", "account.audf_customer = true", all("And", account("audf_customer", "True"))),
  );
  writeFileSync(path, JSON.stringify(prereqs));

  expect(previewCuts(t.f, ref).filter((c) => c.origin === "new")).toMatchObject([{ dsl: 2, ast: 2 }, { dsl: 0, ast: 0 }]);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data", comment: "[GREENWARE] Champions at customers: no customer is marked, so an empty cut is expected" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  expect(loadSetup(t.f, ref)?.audienceCounts).toMatchObject({ "[GREENWARE] Champions at larger accounts": 2, "[GREENWARE] Champions at customers": 0 });
});
