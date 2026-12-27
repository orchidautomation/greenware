import { afterEach, beforeEach, expect, test } from "bun:test";
import { ClayTwin } from "../src/clay/twin.ts";
import { EXPANSION, NEW_BUSINESS } from "../src/clay/twin-record-types.ts";
import { OWNER_ID } from "../src/clay/twin-records.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** Deals on the twin (ORCHID-737): records linked to companies, and the DSL and saved-filter forms that cut by them. */

let t: TempFactory;
const seeded = process.env.GW_TWIN_WORKSPACE;
beforeEach(() => { t = tempFactory(); });
afterEach(() => {
  t.cleanup();
  if (seeded === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = seeded;
});

function clay(...args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  return { code: r.exitCode, json: r.stdout ? JSON.parse(r.stdout) : undefined, error: r.stderr ? (JSON.parse(r.stderr).error as { code: string; message: string }) : undefined };
}
const byQuery = (where: string) => clay("audiences", "records", "search-ids", "--query", `select from companies where ${where}`);
const byFilter = (filter: object, entity = "companies") => clay("audiences", "records", "search-ids", "--entity-type", entity, "--filter", JSON.stringify(filter));
const all = (combinationMode: "And" | "Or", ...items: object[]) => ({ type: "GroupOp", combinationMode, items });
const deal = (id: string, operator: string, value?: unknown, more: object = {}) => ({ type: "BinOp", key: id, dataPath: ["opportunity", "field", id], operator, ...(value === undefined ? {} : { value }), entityType: "CUSTOM", ...more });
const company = (id: string, operator: string, value?: unknown) => ({ type: "BinOp", key: id, dataPath: ["account_entity_field_values", "field", id], operator, value, entityType: "ACCOUNT" });

test("the closed-won cut of the issue counts, and the same cut as a saved filter returns the same companies", () => {
  const where = `opportunities.exists(stage = "Closed Won" and opportunity_type = "${NEW_BUSINESS}" and close_date >= today() - interval 45 day)`;
  const filter = all("And", deal("stage", "Equal", "Closed Won"), deal("opportunity_type", "Equal", NEW_BUSINESS), deal("close_date", "WithinLast", 45, { timeUnit: "day" }));
  expect(clay("audiences", "records", "search-count", "--query", `count from companies where ${where}`).json.count).toBe(2);
  expect(clay("audiences", "records", "search-count", "--entity-type", "companies", "--filter", JSON.stringify(filter)).json.count).toBe(2);
  expect(byQuery(where).json.data).toEqual([101, 102]);
  const saved = clay("audiences", "create", "--entity-type", "companies", "--name", "Closed won", "--filter", JSON.stringify(filter)).json.id as string;
  expect(clay("audiences", "records", "search-ids", "--entity-type", "companies", "--audience-id", saved).json.data).toEqual([101, 102]);
});

const PAIRS: [name: string, where: string, filter: object, ids: number[]][] = [
  ["won, by the boolean", "opportunities.exists(is_won = true)", all("And", deal("is_won", "True")), [101, 102]],
  ["closed lost, not rejected", 'opportunities.exists(is_closed = true and is_won = false and stage != "Rejected")', all("And", deal("is_closed", "True"), deal("is_won", "False"), deal("stage", "NotEqual", "Rejected")), []],
  ["a stage other than Rejected", 'opportunities.exists(stage != "Rejected")', all("And", deal("stage", "NotEqual", "Rejected")), [101, 102]],
  ["amount at least 20000", "opportunities.exists(amount >= 20000)", all("And", deal("amount", "GreaterThanOrEqual", 20000)), [101]],
  ["amount under 10000", "opportunities.exists(amount < 10000)", all("And", deal("amount", "LessThan", 10000)), [101]],
  ["an owner is set", "opportunities.exists(owner_id is_not_null)", all("And", deal("owner_id", "NotEmpty")), [101, 102]],
  ["no owner", "opportunities.exists(owner_id is_null)", all("And", deal("owner_id", "Empty")), [101]],
  ["a window with no deal in it", "opportunities.exists(is_won = true and close_date >= today() - interval 7 day)", all("And", deal("is_won", "True"), deal("close_date", "WithinLast", 1, { timeUnit: "week" })), []],
  ["with a company condition", 'country = "Canada" and opportunities.exists(is_won = true)', all("And", company("country", "Equal", "Canada"), deal("is_won", "True")), [102]],
  ["either of two deals", "opportunities.exists(amount > 40000) or opportunities.exists(amount < 13000 and is_won = true)", all("Or", deal("amount", "GreaterThan", 40000), all("And", deal("amount", "LessThan", 13000), deal("is_won", "True"))), [101, 102]],
];
for (const [name, where, filter, ids] of PAIRS) {
  test(`query and filter agree: ${name}`, () => {
    expect(byQuery(where).json?.data).toEqual(ids);
    expect(byFilter(filter).json?.data).toEqual(ids);
  });
}

test("the conditions of one exists, and of one And group, hold on the same deal", () => {
  // Northwind has a won deal and an expansion deal, but no won expansion deal.
  expect(byQuery(`opportunities.exists(is_won = true and opportunity_type = "${EXPANSION}")`).json.data).toEqual([]);
  expect(byFilter(all("And", deal("is_won", "True"), deal("opportunity_type", "Equal", EXPANSION))).json.data).toEqual([]);
  // Two exists may be met by two deals; no recording says what two And groups mean, so that filter is refused.
  expect(byQuery(`opportunities.exists(is_won = true) and opportunities.exists(opportunity_type = "${EXPANSION}")`).json.data).toEqual([101]);
  expect(byFilter(all("And", all("And", deal("is_won", "True")), all("And", deal("opportunity_type", "Equal", EXPANSION)))).error).toMatchObject({ code: "twin_unsupported", message: expect.stringContaining("same deal") });
});

test("not exists excludes a company with any such deal and keeps one with no deals", () => {
  expect(byQuery("not opportunities.exists(is_won = true)").json.data).toEqual([103]);
  expect(byQuery('not opportunities.exists(stage = "Rejected")').json.data).toEqual([102, 103]);
  expect(byQuery("not opportunities.exists(is_closed = false)").json.data).toEqual([101, 102, 103]);
});

test("the deals are the ones the field values report, and close inside 45 days whenever the play runs", () => {
  const values = (id: string) => clay("audiences", "fields", "list-values", id, "--entity-type", "deals").json.data;
  expect(values("stage")).toEqual([{ value: "Closed Won", count: 2 }, { value: "Rejected", count: 1 }]);
  expect(values("opportunity_type")).toEqual([{ value: NEW_BUSINESS, count: 2 }, { value: EXPANSION, count: 1 }]);
  expect(values("owner_id")).toEqual([{ value: OWNER_ID, count: 2 }, { value: null, count: 1 }]);
  const dates = values("close_date") as { value: string; count: number }[];
  expect(dates.map((d) => d.count)).toEqual([2, 1]);
  for (const { value } of dates) {
    const days = (Date.now() - Date.parse(value)) / (24 * 3600_000);
    expect(days).toBeGreaterThan(7);
    expect(days).toBeLessThan(30);
  }
  const ids = clay("audiences", "records", "search-ids", "--entity-type", "deals").json.data as number[];
  const records = clay("audiences", "records", "get", "--entity-type", "deals", "--ids", ids.join(",")).json.data as { fields: Record<string, unknown> }[];
  expect(records).toHaveLength(3);
  const listed = clay("audiences", "fields", "list", "--entity-type", "deals").json.data as { id: string }[];
  expect(Object.keys(records[0]!.fields).sort()).toEqual(listed.map((f) => f.id).sort());
  expect(clay("audiences", "records", "search-count", "--query", 'count from opportunities where stage = "Closed Won"').json.count).toBe(2);
});

test("a company read does not claim it has no related records: what Clay names the relationship is not recorded", () => {
  for (const record of clay("audiences", "records", "get", "--entity-type", "companies", "--ids", "101,103").json.data) expect(record).not.toHaveProperty("relatedRecords");
});

test("what Clay is recorded as refusing is refused as Clay's error, naming the problem", () => {
  const invalid = (r: ReturnType<typeof clay>, text: string) => expect(r).toMatchObject({ code: 2, error: { code: "validation_error", message: expect.stringContaining(text) } });
  invalid(byQuery('opportunities.exists(sales_stage = "Closed Won")'), 'unknown field "sales_stage" on opportunities');
  invalid(byFilter(all("And", deal("sales_stage", "Equal", "Closed Won"))), 'unknown field "sales_stage" on opportunities');
  invalid(byFilter(all("And", { type: "ColOp", dataPath: ["opportunity"], operator: "AnyItems", condition: all("And", deal("is_won", "True")) })), "ColOp");
  invalid(byFilter(all("And", deal("is_won", "True")), "deals"), "opportunities root");
  invalid(clay("audiences", "fields", "list-values", "is_won", "--entity-type", "deals"), "is_won");
});

test("what is not recorded stays twin_unsupported", () => {
  const refused: ReturnType<typeof clay>[] = [
    byQuery("opportunities.exists(stage is_not_empty)"),
    byQuery("opportunities.exists()"),
    byQuery("opportunities.count(is_won = true) >= 2"),
    byQuery('opportunities.exists(close_date >= "2026-11-01")'),
    byQuery("opportunities.exists(close_date >= today() - interval 2 month)"),
    byQuery(`opportunities.exists(not owner_id contains "${OWNER_ID}")`),
    byQuery('opportunities.exists(amount > "20000")'),
    clay("audiences", "records", "search-count", "--query", "count from people where opportunities.exists(is_won = true)"),
    clay("audiences", "records", "search-ids", "--query", "select from opportunities where is_won = true order by amount desc"),
    byFilter(all("And", deal("is_won", "True")), "people"),
    byFilter(all("And", deal("close_date", "WithinLast", 2, { timeUnit: "month" }))),
    byFilter(all("And", deal("stage", "WithinLast", 45, { timeUnit: "day" }))),
    byFilter(all("And", deal("owner_id", "NotEqual", OWNER_ID))),
  ];
  expect(refused.map((r) => [r.code, r.error?.code])).toEqual(refused.map(() => [80, "twin_unsupported"]));
});

test("a deal whose text field is blank is one of the others: Clay counts it under != and under not", () => {
  // Northwind's rejected deal has no owner; both won deals have this one.
  for (const inside of [`owner_id != "${OWNER_ID}"`, `not owner_id = "${OWNER_ID}"`, `owner_id not_in ("${OWNER_ID}")`, `not (owner_id in ("${OWNER_ID}"))`]) expect([inside, byQuery(`opportunities.exists(${inside})`).json.data]).toEqual([inside, [101]]);
});

test("a search, filter or saved audience on a field the workspace doesn't have is refused by name, never counted", () => {
  const unknown = (r: ReturnType<typeof clay>, entity: string) => expect(r).toMatchObject({ code: 2, error: { code: "validation_error", message: expect.stringContaining(`unknown field "arr_band" on ${entity}`) } });
  unknown(byQuery("arr_band is_null"), "companies");
  unknown(byFilter(all("And", company("arr_band", "Empty"))), "companies");
  unknown(byFilter(all("Or", company("country", "Equal", "Canada"), all("And", company("arr_band", "NotEqual", "x")))), "companies");
  unknown(byFilter(all("And", { type: "BinOp", key: "arr_band", dataPath: ["contact_entity_field_values", "field", "arr_band"], operator: "NotEmpty", entityType: "CONTACT" }), "people"), "people");
  unknown(clay("audiences", "create", "--entity-type", "companies", "--name", "Bands", "--filter", JSON.stringify(all("And", company("arr_band", "Equal", "x")))), "companies");
  expect(clay("audiences", "list", "--entity-type", "companies").json.data.filter((a: { name: string }) => a.name === "Bands")).toEqual([]);
});

test("a field the workspace defines can be searched before any record holds a value", () => {
  const id = clay("audiences", "fields", "create", "--entity-type", "companies", "--name", "Tier").json.id as string;
  expect(byQuery(`${id} is_null`).json.data).toEqual([101, 102, 103]);
  expect(byFilter(all("And", company(id, "Equal", "A"))).json.data).toEqual([]);
  // Only on its own entity.
  expect(clay("audiences", "records", "search-count", "--query", `count from people where ${id} is_null`).error?.code).toBe("validation_error");
});

test("a filter on what falls outside a window is refused while the field is blank on some records, and answered beside Empty or NotEmpty", () => {
  const id = clay("audiences", "fields", "create", "--entity-type", "companies", "--name", "Last touched", "--data-type", "date").json.id as string;
  const outside = { ...company(id, "NotWithinLast", 30), timeUnit: "day" };
  expect(byFilter(all("And", outside))).toMatchObject({ code: 80, error: { code: "twin_unsupported", message: expect.stringContaining("Empty beside it in an Or group") } });
  expect(byFilter(all("Or", company(id, "Empty"), outside)).json.data).toEqual([101, 102, 103]);
  expect(byFilter(all("And", company(id, "NotEmpty"), outside)).json.data).toEqual([]);
});
