import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AUDIENCE_LOOKUP } from "../src/clay/audience-lookup.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { loadKey } from "../src/clay/twin-world/score.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** Records with the same website are one company: what one of them says counts for all (ORCHID-744). */
setDefaultTimeout(90_000);

type Json = Record<string, any>;
let t: TempFactory;
const workspace = process.env.GW_TWIN_WORKSPACE;
beforeEach(() => { t = tempFactory(); process.env.GW_TWIN_WORKSPACE = "realistic"; });
afterEach(() => {
  t.cleanup();
  if (workspace === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = workspace;
});
function clay(...args: string[]): Json {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  if (r.exitCode !== 0) throw new Error(`clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr}`);
  return JSON.parse(r.stdout) as Json;
}
const read = (...path: string[]) => readFileSync(join(PACKAGE_ROOT, ...path), "utf8");

/** What a stage agent copies: the code and the query in the recipe itself. */
const RECIPE = read("knowledge", "synthesis", "09-same-company.md");
const [RECORDS_CHECK, DEALS_CHECK] = [...RECIPE.matchAll(/```python\n([\s\S]*?)```/g)].map((m) => m[1]!) as [string, string];
const QUERY = /```sql\n\s*([\s\S]*?)\s*```/.exec(RECIPE)![1]!;

const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
const inputs = (properties: object) => ({ type: "object", properties });
const outputs = (...names: string[]) => Object.fromEntries(names.map((n) => [n, { type: n === "clear" ? "boolean" : n === "records" ? "number" : "string", description: n }]));
const clearRule = { id: "clear", name: "clear", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["clear"], operator: "True" }] } };
const salesforce = { toolType: "clay_action", actionPackageId: "d0c0a70d-7c1e-40de-b214-9d8d82672770", actionKey: "salesforce-lookup-via-soql", inputMappingConfig: { soql_query: ref(QUERY) } };

/** The recipe of knowledge/synthesis/09-same-company.md, built on simulated Clay. */
function build() {
  const wf = clay("workflows", "create", "--name", "Draft").id as string;
  const start = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "audience_segment", entityType: "ACCOUNT", inputSchema: inputs({ domain: { type: "string" }, org_name: { type: "string" } }) })).workflowNodeId as string;
  const node = (spec: object) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify(spec)).nodeId as string;
  const lookup = node({ nodeType: "tool", name: "Records with this website", inputSchema: inputs({ domain: pin(start, "$.fields.domain") }), tools: [{ toolType: "clay_action", actionPackageId: AUDIENCE_LOOKUP.packageId, actionKey: AUDIENCE_LOOKUP.key, inputMappingConfig: { entityType: lit("ACCOUNT"), [AUDIENCE_LOOKUP.by]: lit(["domain"]), "fields|domain": ref("{{domain}}"), limit: lit(50) } }], incomingEdges: [{ sourceNode: start }] });
  const records = node({ nodeType: "code", name: "May any record be contacted?", code: RECORDS_CHECK, inputSchema: inputs({ domain: pin(start, "$.fields.domain"), lookup: pin(lookup, "$", "object") }), outputSchema: outputs("clear", "reason", "records", "domain", "domain_soql", "account_ids_soql"), incomingEdges: [{ sourceNode: lookup }] });
  const gate = (from: string) => node({ nodeType: "conditional", name: "Clear?", conditionalMode: "rules", inputSchema: inputs({ clear: pin(from, "$.clear", "boolean") }), rulesConditionalConfig: { rules: [clearRule] }, incomingEdges: [{ sourceNode: from }] });
  const step = (name: string, from: string, edge: object) => node({ nodeType: "code", name, code: 'def handler(context):\n    return {"reason": context.get_input("reason")}\n', inputSchema: inputs({ reason: pin(from, "$.reason") }), outputSchema: outputs("reason"), incomingEdges: [edge] });
  const first = gate(records);
  const left = step("Left out", records, { sourceNode: first, isDefaultRoute: true });
  const query = node({ nodeType: "tool", name: "Open deals", inputSchema: inputs({ domain_soql: pin(records, "$.domain_soql"), account_ids_soql: pin(records, "$.account_ids_soql") }), tools: [salesforce], incomingEdges: [{ sourceNode: first, ruleId: "clear" }] });
  const deals = node({ nodeType: "code", name: "No open deal?", code: DEALS_CHECK, inputSchema: inputs({ domain: pin(records, "$.domain"), account_ids_soql: pin(records, "$.account_ids_soql"), deals: pin(query, "$", "object") }), outputSchema: outputs("clear", "reason"), incomingEdges: [{ sourceNode: query }] });
  const second = gate(deals);
  const handOver = step("Hand over", deals, { sourceNode: second, ruleId: "clear" });
  const open = step("Left out for a deal", deals, { sourceNode: second, isDefaultRoute: true });
  expect(clay("workflows", "graph", "validate", wf)).toMatchObject({ valid: true });
  return { wf, records, deals, handOver, left, open };
}

test("on simulated Clay the recipe hands over who is clear, and leaves out a company whose other record is a customer or has an open deal", () => {
  const { traps, ideas } = loadKey();
  const g = build();
  const customers = traps.customer_on_duplicate!.ids, open = traps.open_deal_on_duplicate!.ids;
  const companies = [ideas.lookalikes.target[0]!, traps.duplicate_domain!.ids[0]!, ...customers, ...open];
  const rows = clay("workflows", "test-data", "add", g.wf, "--rows", JSON.stringify(companies.map((recordId) => ({ recordId })))).data as { id: string }[];
  const runs = clay("workflows", "test-data", "run", g.wf, "--rows", rows.map((r) => r.id).join(",")).runs as { workflowRunId: string }[];
  const said = runs.map(({ workflowRunId }) => {
    const steps = clay("workflows", "runs", "steps", g.wf, workflowRunId).data as Json[];
    const at = (id: string) => steps.find((s) => s.nodeId === id)?.stepOutputs;
    return at(g.handOver) ? "handed over" : at(g.left)?.reason ?? at(g.open)?.reason;
  });
  expect(said).toEqual(["handed over", "handed over", ...customers.map(() => "customer"), ...open.map(() => "open_deal")]);
  // None of these says so on its own record: read alone, each looks like a prospect.
  for (const id of [...customers, ...open]) expect(clay("audiences", "records", "get", "--entity-type", "companies", "--ids", String(id)).data[0].fields.audf_lifecycle).not.toBe("Customer");
});

test("both judging steps leave a company out whenever they can't tell", () => {
  const g = build();
  const judge = (id: string, code: string, given: Json) => {
    clay("workflows", "nodes", "update", g.wf, id, "--input", JSON.stringify({ code }));
    const run = clay("workflows", "nodes", "test", g.wf, id, "--inputs", JSON.stringify(given)).runId as string;
    return clay("workflows", "runs", "steps", g.wf, run).data[0].stepOutputs as Json;
  };
  const RULES = RECORDS_CHECK.replace('"Open Opportunity"]]]', '"Open Opportunity"]], ["do_not_contact", ["audf_dnc", "Do Not Contact"], [True], []], ["open_deal", ["audf_open", "Open Deals"], ABOVE_0, []]]');
  expect(RULES).not.toBe(RECORDS_CHECK);
  const no = { Domain: "acme.example ", "CRM Account ID": null, "Lifecycle Stage": "Prospect", "Do Not Contact": null, "Open Deals": 0 };
  const lookup = (...records: Json[]) => ({ success: true, result: { records: records.map((fields) => ({ fields })) } });
  const say = (answer: unknown, domain: unknown = "Acme.example", code = RULES) => { const { clear, reason } = judge(g.records, code, { domain, lookup: answer }); return clear ? "clear" : reason; };
  const found = RULES.replace("COMPANY_FOUND = False", "COMPANY_FOUND = True");
  expect([
    say(lookup(no)), say(lookup(no, { domain: "acme.example", audf_crm_id: "", audf_lifecycle: null, audf_dnc: false, audf_open: "0" })),
    say(lookup(no, { ...no, "Lifecycle Stage": " customer" })), say(lookup(no, { ...no, "Do Not Contact": true })), say(lookup(no, { ...no, "Open Deals": "2" })),
    say(null), say({ success: false, result: { records: [{ fields: no }] } }), say({ success: true, result: {} }),
    say(lookup()), say(lookup(), "acme.example", found), say(null, "acme.example", found), say(lookup(no), ""), say(lookup(no), "Acme Inc"),
    say(lookup(no, { ...no, "Open Deals": null })), say(lookup(no, { ...no, Domain: "other.example" })), say(lookup({ ...no, "CRM Account ID": "0015" })),
    say(lookup(no, { Domain: "acme.example", "CRM Account ID": null, "Lifecycle Stage": null })), say(lookup(no), "acme.example", RECORDS_CHECK.replace(/^LEAVE_OUT = .*$/m, "LEAVE_OUT = []")),
  ]).toEqual(["clear", "clear", "customer", "do_not_contact", "open_deal", "lookup_failed", "lookup_failed", "lookup_failed", "no_records", "clear", "lookup_failed", "no_website", "no_website", "cannot_tell", "cannot_tell", "cannot_tell", "field_not_shown", "cannot_tell"]);
  // A value nobody gave a meaning is "can't tell", whatever its kind; a blank and a plain no are fine.
  const dnc = (value: unknown) => say(lookup(no, { ...no, "Do Not Contact": value })), status = (value: unknown) => say(lookup(no, { ...no, "Lifecycle Stage": value }));
  expect([dnc("Yes"), dnc(1), dnc("1"), dnc(["Yes"]), dnc({}), dnc("no"), dnc(false), dnc(""), dnc(null)]).toEqual([...Array(6).fill("cannot_tell"), "clear", "clear", "clear"]);
  expect([status(["Customer"]), status("Customer (paying)"), status(1), status(true), status([]), status("prospect"), status("Open Opportunity "), status("")]).toEqual([...Array(5).fill("cannot_tell"), "clear", "clear", "clear"]);
  // One that is known to be off-limits wins over one that can't be told.
  expect(say(lookup({ ...no, "Do Not Contact": "Yes" }, { ...no, "Lifecycle Stage": "Customer" }))).toBe("customer");
  // Strangers share these: a customer among them says nothing of this company, and neither does an empty answer.
  const customer = (Domain: string) => lookup({ ...no, Domain, "Lifecycle Stage": "Customer" });
  for (const domain of ["gmail.com", "https://www.gmail.com/", "yahoo.co.uk", "hotmail.fr", "facebook.com/acme", "weebly.com"]) expect([domain, say(customer(domain), domain), say(lookup(), domain, found)]).toEqual([domain, "shared_website", "shared_website"]);
  for (const domain of ["live.acme.example", "gmail-tools.example", "acme.co.uk", "x.example"]) expect([domain, say(customer(domain), domain)]).toEqual([domain, "customer"]);
  // A form or a visit: no record is a new company, and a lookup that failed is not "no record".
  const { clear, records } = judge(g.records, found, { domain: "new.example", lookup: lookup() });
  expect([clear, records, say({ success: false, result: { records: [] } }, "new.example", found), say({ success: true, result: null }, "new.example", found)]).toEqual([true, 0, "lookup_failed", "lookup_failed"]);
  const many = (n: number, last: Json = no) => say(lookup(...Array.from({ length: n - 1 }, () => no), last));
  expect([many(49), many(50), many(50, { ...no, "Lifecycle Stage": "Customer" })]).toEqual(["clear", "cannot_tell", "customer"]);

  // What the query is given: every account once, and an ID no account has when there is none.
  const [a, b] = ["001SIM000001111AAA", "001SIM000002222AAA"];
  const given = (domain: string, ...ids: (string | null)[]) => { const o = judge(g.records, RULES, { domain, lookup: lookup(...ids.map((id) => ({ ...no, Domain: domain, "CRM Account ID": id }))) }); return [o.reason, o.domain_soql, o.account_ids_soql]; };
  expect(given("acme.example", a, null, b, a)).toEqual(["", "acme.example", `${a}','${b}`]);
  expect(given("https://www.acme.example/en", null)).toEqual(["", "acme.example", "000000000000000AAA"]);

  const deals = (answer: unknown) => { const { clear, reason } = judge(g.deals, DEALS_CHECK, { domain: "www.acme.example", account_ids_soql: `${a}','${b}`, deals: answer }); return clear ? "clear" : reason; };
  const answered = (...rows: [string, string | null][]) => deals({ success: true, result: { records: rows.map(([AccountId, Website]) => ({ Id: "006", AccountId, Account: Website === null ? null : { Website } })) } });
  const other = "001SIM000009999AAA";
  expect([
    deals({ success: true, result: null }), answered(), answered([other, "https://notacme.example"]), answered([b, null]), answered([b.slice(0, 15), null]), answered([other, "https://www.acme.example/en"]), answered([other, "eu.acme.example"]),
    deals(null), deals({ success: false, result: { records: [] } }), deals({ success: true }), deals({ success: true, result: { records: [{ Id: "006" }] } }), answered(...Array.from({ length: 50 }, () => [other, "notacme.example"] as [string, string])),
  ]).toEqual(["clear", "clear", "clear", "open_deal", "open_deal", "open_deal", "cannot_tell", "lookup_failed", "lookup_failed", "lookup_failed", "lookup_failed", "cannot_tell"]);
});

test("the recipe holds the same shared sites as the hand-off steps, and every route of a company that comes in", () => {
  const lists = (text: string) => ["MAIL", "SITES"].map((name) => [...new RegExp(`^${name} = \\{([\\s\\S]*?)\\}`, "m").exec(text)![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  expect(lists(RECORDS_CHECK)).toEqual(lists(read("knowledge", "synthesis", "07-handoffs-graph.md")));
  const incoming = RECIPE.split("## Where the company comes to you")[1]!.split("\n## ")[0]!;
  const reasons = [...RECORDS_CHECK.matchAll(/say\("(\w+)"/g), ...RECORDS_CHECK.matchAll(/"(field_not_shown|cannot_tell)"/g)].map((m) => m[1]!).filter((x) => x !== "no_records");
  expect(reasons.filter((x) => !incoming.includes(`\`${x}\``))).toEqual([]);
  for (const id of ["inbound-routing", "web-intent"]) expect(read("blueprints", id, "blueprint.md")).toMatch(/No record means an? \w+ company, which goes on .*A personal email domain or a shared site never decides an owner\. If a lookup fails or can't tell/);
});

test("each stage that plans, builds or checks the rule is told of it, and each blueprint that contacts people tests a second record", () => {
  const without = (said: string, stages: string[]) => stages.filter((stage) => !read("prompts", "stages", `${stage}.md`).includes(said));
  expect(without("same website", ["_common", "spec", "plan", "build", "verify", "audit"])).toEqual([]);
  expect(without("09-same-company.md", ["_common", "spec", "plan", "build", "audit"])).toEqual([]);
  const contacting = readdirSync(join(PACKAGE_ROOT, "blueprints")).filter((id) => read("blueprints", id, "blueprint.md").includes("same email address"));
  expect(contacting).toHaveLength(11);
  expect(contacting.filter((id) => {
    const text = read("blueprints", id, "blueprint.md");
    return !text.includes("09-same-company.md") || !/\(deterministic\):\*\* a company whose own record is clear, .*same website/.test(text.split("## Contract")[1]!.split("\n## ")[0]!);
  })).toEqual([]);
});
