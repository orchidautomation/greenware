/** The test rows Greenware writes for a play (ORCHID-739). */
import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { casesCoverSignal, generatedRows, guardPersonRows, isReservedHost, personRowFiles, realAddress, testCaseErrors, writeTestRows, writtenByGreenware } from "../src/core/test-rows.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = () => (dirs.push(mkdtempSync(join(tmpdir(), "gw-rows-"))), dirs.at(-1)!);
const FIXTURES = join(import.meta.dir, "../fixtures/plays");

const assertion = (id: string, statement: string, kind = "deterministic") => ({ id, statement, kind, evidence: "run", tool: "gw clay workflows test-data run", status: "pending" });
function play(prereqs: object, assertions = [assertion("A1", "Customers go to their CSM"), assertion("A2", "New leads go to the queue")]): string {
  const dir = temp();
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ triggers: [{ name: "form", type: "webhook" }], ...prereqs }));
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ schema: "greenware.contract/v1", play: "acme/x", assertions }));
  return dir;
}
const lead = { id: "customer", asserts: ["A1"], inputs: { email: "dana@customer.example" }, expect: "goes to the CSM" };
const owed = { external: [{ key: "o", what: "Owner", neededBy: "launch", setting: { name: "owner_id", where: "CRM", kind: "id" } }] };

test("every listed case and every assertion no case covers gets a row, all on reserved domains", () => {
  const dir = play({ testCases: [lead] });
  expect(writeTestRows(dir)).toEqual([{ trigger: "form", file: "test-rows/form.json", from: "greenware", rows: 2 }]);
  const rows = JSON.parse(readFileSync(join(dir, "test-rows/form.json"), "utf8"));
  expect(rows[0]).toEqual({ label: "customer · expect: goes to the CSM", origin: "ai", inputs: lead.inputs });
  expect(rows[1].label).toBe("a2 · expect: New leads go to the queue");
  for (const r of rows) expect(realAddress(r.inputs)).toBeNull();
});

test("the real inbound-routing plan gets a row for each of its row-tested assertions", () => {
  const dir = temp();
  cpSync(join(FIXTURES, "inbound-routing"), dir, { recursive: true });
  const rows = [...generatedRows(dir).values()].flat();
  const contract = JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")).assertions as { id: string; kind: string }[];
  expect(rows.length).toBe(contract.filter((a) => a.kind !== "holdout").length);
  expect(Object.keys(rows[0]!.inputs).length).toBeGreaterThan(1);
  for (const r of rows) expect(realAddress(r.inputs)).toBeNull();
});

test("a case on a real address, an unknown assertion or trigger, or an unreached setting is refused", () => {
  const errors = (x: object) => testCaseErrors(play(x)).join("\n");
  expect(errors({ testCases: [{ ...lead, inputs: { email: "jane@stripe.com" } }] })).toContain("stripe.com, a real address");
  expect(errors({ testCases: [{ ...lead, inputs: { website: "https://acme.io/x" } }] })).toContain("acme.io");
  expect(errors({ testCases: [{ ...lead, inputs: { a: { domain: "acme.dev" } } }] })).toContain("acme.dev");
  expect(errors({ testCases: [{ ...lead, inputs: { email: "sam@gmail.com" } }] })).toContain("someone@personal.test");
  expect(errors({ testCases: [{ ...lead, asserts: ["A9"] }] })).toContain("A9, which contract.json doesn't have");
  expect(errors({ testCases: [{ ...lead, trigger: "nope" }] })).toContain('trigger "nope"');
  expect(errors(owed)).toContain("no test case reaches the empty setting owner_id");
  expect(errors({ ...owed, testCases: [{ id: "none", holds: "owner_id", inputs: { email: "a@b.test" } }] })).toBe("");
  expect(errors({ testCases: [lead] })).toBe("");
});

test("a case that runs into an empty setting expects a hold, and stops expecting it once the value is supplied", () => {
  const dir = play({ ...owed, testCases: [{ id: "no-owner", holds: "owner_id", asserts: ["A1", "A2"], inputs: { email: "a@b.test" }, expect: "goes to the owner" }] });
  const label = (supplied?: Set<string>) => generatedRows(dir, supplied).get("form")![0]!.label;
  expect(label()).toBe("no-owner · expect: held, because setting owner_id is empty (its owner_id_missing text is the reason)");
  expect(label(new Set(["owner_id"]))).toBe("no-owner · expect: goes to the owner");
});

test("a person's CSV wins over Greenware's rows", () => {
  const dir = play({ testCases: [lead] });
  mkdirSync(join(dir, "test-rows"));
  writeFileSync(join(dir, "test-rows/form.csv"), "\uFEFFemail,company\r\nreal@acme.com,\"Acme, Inc\"\r\n");
  expect(writeTestRows(dir)).toEqual([{ trigger: "form", file: "test-rows/form.json", from: "person", csv: "test-rows/form.csv", rows: 1 }]);
  expect(JSON.parse(readFileSync(join(dir, "test-rows/form.json"), "utf8"))).toEqual([{ label: "your row 1", inputs: { email: "real@acme.com", company: "Acme, Inc" } }]);
});

test("a stage can't write or change a person's CSV: one is set aside, the other put back", () => {
  const dir = play({});
  mkdirSync(join(dir, "test-rows"));
  writeFileSync(join(dir, "test-rows/form.csv"), "email\na@acme.com\n");
  const before = personRowFiles(dir);
  expect(guardPersonRows(dir, before)).toEqual([]);
  writeFileSync(join(dir, "test-rows/form.csv"), "email\nfake@acme.com\n");
  writeFileSync(join(dir, "test-rows/new.csv"), "email\nx@acme.com\n");
  expect(guardPersonRows(dir, before).join("\n")).toMatch(/form\.csv was changed by this stage and has been put back[\s\S]*new\.csv appeared while this stage ran and is set aside as new\.csv\.set-aside/);
  expect(personRowFiles(dir)).toEqual(before);
  expect(existsSync(join(dir, "test-rows/new.csv.set-aside"))).toBe(true);
});

test("Greenware's rows are recognised in a dataset whatever origin Clay shows; a real row isn't", () => {
  const dir = play({ testCases: [{ ...lead, inputs: { email: "dana@customer.example", employees: 50 } }] });
  expect([...writtenByGreenware(dir, [
    { id: "r1", inputs: { email: "dana@customer.example", employees: "50", extra: null } },
    { id: "r2", inputs: { email: "dana@acme.com", employees: 50 } },
    { id: "r3" },
  ])]).toEqual(["r1"]);
});

test("cases on a signal trigger give Verify its events; an old plan without cases doesn't", () => {
  const triggers = [{ name: "moves", type: "audience_signal" }];
  expect(casesCoverSignal(play({ triggers, testCases: [lead] }))).toBe(true);
  expect(casesCoverSignal(play({ triggers }))).toBe(false);
  expect(casesCoverSignal(play({ testCases: [lead] }))).toBe(false);
});

test("reserved names only", () => {
  for (const h of ["example.com", "mail.example.org", "a.example", "x.test"]) expect(isReservedHost(h)).toBe(true);
  for (const h of ["example.co", "notexample.com", "test.com", "example.com.evil.io"]) expect(isReservedHost(h)).toBe(false);
});
