import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { actionReach } from "../src/clay/action-reach.ts";
import { ClayTwin, twinCatalog } from "../src/clay/twin.ts";
import { OWNER_ID } from "../src/clay/twin-records.ts";
import { outsideSteps } from "../src/core/golive.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** Handing work to a rep on simulated Clay, with the actions Clay really has (ORCHID-773). */
setDefaultTimeout(60_000);

let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

type Json = Record<string, any>;
const recording = JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "twin", "recorded-handoff-actions.json"), "utf8")) as { actions: Json[] };
const packageOf = (key: string) => recording.actions.find((a) => a.actionKey === key)!.packageId as string;

function call(...args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  return { code: r.exitCode, json: (r.stdout ? JSON.parse(r.stdout) : undefined) as Json, error: r.stderr ? (JSON.parse(r.stderr).error as { message: string }) : undefined };
}
function clay(...args: string[]): Json {
  const r = call(...args);
  if (r.code !== 0) throw new Error(`clay ${args.join(" ")} → ${r.code}: ${r.error?.message}`);
  return r.json;
}
const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
const inputs = (properties: object) => ({ type: "object", properties });
const tool = (actionKey: string, inputMappingConfig: object) => [{ toolType: "clay_action", actionKey, actionPackageId: packageOf(actionKey), inputMappingConfig }];

function draft(settings: Json = {}) {
  const wf = clay("workflows", "create", "--name", "Handoff").id as string;
  if (settings.onNodeFailure) clay("workflows", "update", wf, "--on-node-failure", settings.onNodeFailure);
  const start = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: inputs({ domain: { type: "string" }, company: { type: "string" } }) })).workflowNodeId as string;
  const node = (spec: object) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify(spec)).nodeId as string;
  return { wf, start, node };
}
/** One action run alone with these inputs, in one draft per test. */
let alone: ReturnType<typeof draft> | undefined;
beforeEach(() => { alone = undefined; });
function one(actionKey: string, values: Json): { status: string; result: any; output: Json; detail: string; error: string } {
  const d = (alone ??= draft());
  const id = d.node({ nodeType: "tool", name: "Step", tools: tool(actionKey, Object.fromEntries(Object.entries(values).map(([k, v]) => [k, lit(v)]))), incomingEdges: [{ sourceNode: d.start }] });
  const run = clay("workflows", "nodes", "test", d.wf, id, "--inputs", "{}").runId as string;
  const s = clay("workflows", "runs", "steps", d.wf, run).data[0] as Json;
  return { status: s.status, result: s.stepOutputs?.result, output: s.stepOutputs, detail: s.statusDetail ?? "", error: s.errors?.[0] ?? "" };
}
const query = (soql: string) => one("salesforce-lookup-via-soql", { soql_query: soql });

test("the catalogue serves every recorded definition exactly as Clay gave it", () => {
  const served = twinCatalog().actions.filter((a) => a.recorded).map((a) => a.actionKey).sort();
  expect(served).toEqual(recording.actions.map((a) => a.actionKey).sort());
  for (const a of recording.actions) {
    const { workspace: _w, inputOptionsIncluded: _o, simulatorAssumption, ...schema } = clay("workflows", "actions", "schema", a.packageId, a.actionKey);
    expect(schema).toEqual(a);
    // An output Clay doesn't declare is never passed off as recorded, and one it declares carries no warning.
    expect([a.actionKey, typeof simulatorAssumption]).toEqual([a.actionKey, a.outputParameters.length ? "undefined" : "string"]);
  }
});

test("a search finds the real Salesforce actions and never an action Clay doesn't have", () => {
  const keys = (q: string) => (clay("workflows", "actions", "search", q).data as Json[]).map((a) => a.actionKey);
  expect(keys("salesforce task").slice(0, 6)).toEqual(expect.arrayContaining(["create-object", "upsert-object", "salesforce-lookup-via-soql"]));
  expect(keys("find similar companies lookalikes")[0]).toBe("find-company-lookalikes-v2");
  expect(clay("workflows", "actions", "search", "salesforce", "--limit", "2").data).toHaveLength(2);
  expect(call("workflows", "actions", "search", "salesforce", "--limit", "11").code).toBe(2);
  const listed = clay("workflows", "actions", "list").data as Json[];
  expect(listed.map((a) => a.actionKey)).not.toEqual(expect.arrayContaining(["create-task"]));
  for (const made of ["find-similar-companies", "enrich-company", "find-people"]) {
    expect(listed.map((a) => a.actionKey)).not.toContain(made);
    // Drafts that name one still build, and its schema says what Clay has instead.
    expect(clay("workflows", "actions", "schema", "pkg_clay", made).simulatorAssumption).toContain("does not exist in Clay");
  }
  expect(listed.find((a) => a.actionKey === "create-object")).toMatchObject({ provider: "Salesforce", availableAppAccounts: [{ abilities: { canAccess: true } }] });
});

const LOOKUP = "SELECT Id, Name, Owner.Id, Owner.Name, Owner.Email, Owner.IsActive FROM Account WHERE Website LIKE '%{{domain}}%' LIMIT 2";
const OPEN_TASK = "SELECT Id FROM Task WHERE WhatId = '{{account}}' AND Subject = 'Lookalike review: {{domain}}' AND IsClosed = false LIMIT 1";
const rule = (id: string, ...items: object[]) => ({ id, name: id, condition: { type: "GroupOp", combinationMode: "And", items: items.map((i) => ({ type: "BinOp", ...i })) } });

/** Account and owner → who gets it → open task already? → task for the active owner; a message for one who left; a lead for a new company. */
function routing(settings: Json = {}, soql = LOOKUP) {
  const d = draft(settings);
  const account = d.node({ nodeType: "tool", name: "Find account and owner", tools: tool("salesforce-lookup-via-soql", { soql_query: ref(soql) }), incomingEdges: [{ sourceNode: d.start }] });
  const who = d.node({ nodeType: "conditional", name: "Who gets it?", conditionalMode: "rules", inputSchema: inputs({ account: pin(account, "$.result.records[0].Id"), active: pin(account, "$.result.records[0].Owner.IsActive", "boolean") }),
    rulesConditionalConfig: { rules: [rule("owner", { dataPath: ["active"], operator: "True" }), rule("left", { dataPath: ["account"], operator: "NotEmpty" })] }, incomingEdges: [{ sourceNode: account }] });
  const task = d.node({ nodeType: "tool", name: "Open task already?", inputSchema: inputs({ account: pin(account, "$.result.records[0].Id") }), tools: tool("salesforce-lookup-via-soql", { soql_query: ref(OPEN_TASK) }), incomingEdges: [{ sourceNode: who, ruleId: "owner" }] });
  const fresh = d.node({ nodeType: "conditional", name: "New task?", conditionalMode: "rules", inputSchema: inputs({ open: pin(task, "$.result.records[0].Id") }), rulesConditionalConfig: { rules: [rule("new", { dataPath: ["open"], operator: "Empty" })] }, incomingEdges: [{ sourceNode: task }] });
  d.node({ nodeType: "tool", name: "Create task", inputSchema: inputs({ account: pin(account, "$.result.records[0].Id"), owner: pin(account, "$.result.records[0].Owner.Id") }), tools: tool("create-object", { object_type: lit("Task"), "object_fields|OwnerId": ref("{{owner}}"), "object_fields|WhatId": ref("{{account}}"), "object_fields|Subject": ref("Lookalike review: {{domain}}") }), incomingEdges: [{ sourceNode: fresh, ruleId: "new" }] });
  d.node({ nodeType: "code", name: "Already handed over", code: 'def handler(context):\n    return {"status": "skipped:open_task"}\n', incomingEdges: [{ sourceNode: fresh, isDefaultRoute: true }] });
  d.node({ nodeType: "tool", name: "Tell the team", inputSchema: inputs({ owner: pin(account, "$.result.records[0].Owner.Name") }), tools: tool("send-message-to-channel-botname", { targetSlackChannel: lit("C0ROUTING"), summary: ref("{{domain}} belongs to {{owner}}, who has left") }), incomingEdges: [{ sourceNode: who, ruleId: "left" }] });
  d.node({ nodeType: "tool", name: "Create lead", tools: tool("create-object", { object_type: lit("Lead"), "object_fields|Company": ref("{{company}}"), "object_fields|LastName": lit("Unknown"), "object_fields|OwnerId": lit(OWNER_ID) }), incomingEdges: [{ sourceNode: who, isDefaultRoute: true }] });
  const run = (...domains: string[]) => {
    const rows = (clay("workflows", "test-data", "add", d.wf, "--rows", JSON.stringify(domains.map((domain) => ({ inputs: { domain, company: domain.split(".")[0] } })))).data as Json[]).map((r) => r.id);
    const answer = clay("workflows", "test-data", "run", d.wf, "--rows", rows.join(","));
    const ids = (answer.runs ? answer.runs.map((r: Json) => r.workflowRunId) : answer.data.map((r: Json) => r.run.id)) as string[];
    return ids.map((id) => ({ id, nodes: clay("workflows", "runs", "get", id, "--verbose").nodes as Json[] }));
  };
  return { ...d, run };
}
const ends = ["Create task", "Already handed over", "Tell the team", "Create lead"];
const reached = (nodes: Json[]) => nodes.filter((n) => ends.includes(n.nodeName) && n.status === "completed").map((n) => n.nodeName);

test("a company goes to its active owner, once; to the team when the owner left; and becomes a lead when the CRM has no account", () => {
  const d = routing();
  expect(clay("workflows", "graph", "validate", d.wf)).toMatchObject({ valid: true, errors: [], warnings: [] });
  const runs = d.run("northwind.example", "larkspur.example", "globex.example", "initech.example");
  expect(runs.map((r) => reached(r.nodes))).toEqual([["Create task"], ["Already handed over"], ["Tell the team"], ["Create lead"]]);
  const at = (i: number, name: string) => runs[i]!.nodes.find((n) => n.nodeName === name)!;
  expect(at(0, "Find account and owner").outputs.result.records[0].Owner).toEqual({ Id: OWNER_ID, Name: "Riley Novak", Email: "riley.novak@demo.example", IsActive: true });
  expect(at(0, "Create task").inputs["object_fields|OwnerId"]).toBe(OWNER_ID);
  expect(at(2, "Tell the team").inputs.summary).toBe("globex.example belongs to Sam Idris, who has left");
  // Recorded: a lookup that found nothing answers null, and the step completes.
  expect(at(3, "Find account and owner")).toMatchObject({ status: "completed", outputs: { success: true, result: null } });
  // docs/cookbook/13-route-to-reps.md shows this run: its queries and its results block are the ones here.
  const page = readFileSync(join(PACKAGE_ROOT, "docs", "cookbook", "13-route-to-reps.md"), "utf8");
  const line = (r: (typeof runs)[number], domain: string) => {
    const owner = r.nodes.find((n) => n.nodeName === "Find account and owner")!.outputs.result?.records[0].Owner;
    return `${domain.padEnd(18)} ${(owner ? `${owner.Name}, ${owner.IsActive ? "active" : "has left"}` : "no account").padEnd(22)} → ${reached(r.nodes)[0]}`;
  };
  expect(page).toContain(["northwind.example", "larkspur.example", "globex.example", "initech.example"].map((domain, i) => line(runs[i]!, domain)).join("\n"));
  for (const soql of [LOOKUP, OPEN_TASK]) expect(page).toContain(soql);
  // Nothing was written: the same company still has no open task, so a second run takes the same branch.
  expect(d.run("northwind.example").map((r) => reached(r.nodes))).toEqual([["Create task"]]);
});

test("the not-found branch also runs when the lookup fails and the workflow continues with an empty output", () => {
  // Should a client's Clay fail the step where the simulator answers null, the same rules still lead to the lead.
  const d = routing({ onNodeFailure: "continue_empty" }, LOOKUP.replace("LIKE '%{{domain}}%'", "= {{domain}}"));
  const [run] = d.run("initech.example");
  expect(run!.nodes.find((n) => n.nodeName === "Find account and owner")!.status).toBe("failed");
  expect(reached(run!.nodes)).toEqual(["Create lead"]);
});

test("a test run is told which of these steps reach outside Clay: every write, no lookup", () => {
  const d = routing();
  const graph = clay("workflows", "graph", "get", d.wf, "--mode", "full");
  expect(outsideSteps(graph.nodes, graph.edges ?? []).map((s) => s.name).sort()).toEqual(["Create lead", "Create task", "Tell the team"]);
  const WRITES = ["add-lead-to-campaign", "create-object", "google-sheets-add-row-v2", "hubspot-create-association", "hubspot-create-object", "outreach-create-task", "send-message-to-channel-botname", "slack-send-message-to-dm", "update-object", "upsert-object"];
  expect(recording.actions.filter((a) => actionReach(a.packageId, a.actionKey).reach === "outside").map((a) => a.actionKey).sort()).toEqual(WRITES);
});

test("each lookup answers from the simulated records, and null when nothing matches", () => {
  const user = { Id: OWNER_ID, Email: "riley.novak@demo.example", IsActive: true };
  const cases: [string, Json, Json, unknown][] = [
    // Lookup, what finds something, what it finds, what finds nothing.
    ["salesforce-lookup-record-v2", { object_type: "User", "dynamicFields|Email": "riley.novak@demo.example" }, { records: [user], totalSize: 1 }, { "dynamicFields|Email": "nobody@demo.example" }],
    ["salesforce-lookup-by-id", { object_type: "User", "dynamicFields|recordId": OWNER_ID }, user, { "dynamicFields|recordId": "005SIM000000009AAA" }],
    ["salesforce-lookup-via-soql", { soql_query: `SELECT Id, Email, IsActive FROM User WHERE Id = '${OWNER_ID}'` }, { records: [user] }, { soql_query: "SELECT Id FROM Account WHERE Website LIKE '%initech.example%'" }],
    ["hubspot-lookup-object", { objectTypeId: "0-2", "fields|domain": "shop.northwind.example" }, { results: [{ properties: { hubspot_owner_id: "9001" } }] }, { includeSubdomains: true }],
    ["hubspot-find-owner", { ownerId: "9002" }, { email: "sam.idris@demo.example", archived: true }, { email: "riley.novak@demo.example" }],
    ["slack-lookup-user-by-email", { email: "sam.idris@demo.example" }, { deleted: true, profile: { email: "sam.idris@demo.example" } }, { email: "nobody@demo.example" }],
  ];
  for (const [key, hit, expected, miss] of cases) {
    const good = one(key, hit);
    expect([key, good.status, good.error]).toEqual([key, "completed", ""]);
    expect(good.result).toMatchObject(expected);
    expect(one(key, { ...hit, ...(miss as Json) })).toMatchObject({ status: "completed", result: null, detail: expect.stringContaining("nothing found") });
  }
  // The recorded descriptions: a contains search unless exact_match, and blank values left out of a HubSpot answer.
  const site = (exact: boolean) => one("salesforce-lookup-record-v2", { object_type: "Account", "dynamicFields|Website": "northwind.example", exact_match: exact }).result;
  expect([site(false).totalSize, site(true)]).toEqual([1, null]);
  const larkspur = (extra: Json) => one("hubspot-lookup-object", { objectTypeId: "0-2", "fields|domain": "larkspur.example", ...extra }).result.results[0].properties;
  expect([Object.hasOwn(larkspur({}), "hubspot_owner_id"), larkspur({ removeBlankValues: false }).hubspot_owner_id]).toEqual([false, null]);
});

test("an answer in a shape Clay doesn't declare says so in the step's output; a declared one holds only declared fields", () => {
  const cases: [string, Json][] = [
    ["salesforce-lookup-via-soql", { soql_query: "SELECT Id FROM Account LIMIT 1" }], ["create-object", { object_type: "Lead", "object_fields|Company": "Initech" }], ["google-sheets-add-row-v2", { id: "https://docs.google.com/spreadsheets/d/x/", "columnMapping|Domain": "x.example" }],
    ["hubspot-find-owner", { ownerId: "9001" }], ["find-company-lookalikes-v2", { company_identifier: "northwind.example", limit: 2 }],
    ["slack-lookup-user-by-email", { email: "riley.novak@demo.example" }], ["slack-send-message-to-dm", { recipientType: "email", recipient: "riley.novak@demo.example", summary: "hi" }], ["send-message-to-channel-botname", { targetSlackChannel: "C1", summary: "hi" }],
    ["cpj-enrich-company-v2", { company_identifier: "northwind.example" }], ["cpj-find-lists-of-people-v2", { company_identifier: "northwind.example", limit: 2 }], ["outreach-create-task", { action: "call", subject_type: "prospect", subject_id: 4, owner_id: 7 }],
  ];
  for (const [key, values] of cases) {
    const got = one(key, values);
    expect([key, got.status, got.error]).toEqual([key, "completed", ""]);
    const declared = recording.actions.find((a) => a.actionKey === key)!.outputParameters.map((o: Json) => o.outputPath.replace(/\[\d*\]/g, "")) as string[];
    expect([key, typeof got.output.simulatorAssumption]).toEqual([key, declared.length ? "undefined" : "string"]);
    const paths = (v: unknown, at: string): string[] => (Array.isArray(v) ? v.flatMap((x) => paths(x, at)) : typeof v === "object" && v !== null ? Object.entries(v).flatMap(([k, x]) => [at ? `${at}.${k}` : k, ...paths(x, at ? `${at}.${k}` : k)]) : []);
    if (declared.length) expect(paths(got.result, "").filter((p) => !declared.some((d) => d === p || d.startsWith(`${p}.`)))).toEqual([]);
  }
  expect(one("cpj-find-lists-of-people-v2", { company_identifier: "northwind.example", limit: 2 }).result).toMatchObject({ people: { length: 2 }, peopleCount: 2 });
  expect(one("cpj-enrich-company-v2", { company_identifier: "northwind.example" }).result.domain).toBe("northwind.example");
});

test("SOQL answers the subset a routing play needs, reads names in any case, and refuses the rest", () => {
  const good: [string, number][] = [
    ["select id, name from account where website like '%NORTHWIND.example' limit 1", 1],
    ["SELECT Id FROM Account WHERE OwnerId IN ('005SIM000000001', '005SIM000000002AAA')", 3],
    ["SELECT Id FROM Contact WHERE Email = 'ada@northwind.example' AND Account.Name != 'Globex'", 1],
    [`SELECT Id, Owner.Name FROM Opportunity WHERE IsWon = true AND Amount = 48000`, 1],
    ["SELECT Id FROM Lead WHERE Company LIKE 'Fernwood%' AND IsConverted = false AND Email = null", 1],
  ];
  for (const [soql, count] of good) {
    const got = query(soql);
    expect([soql, got.error, got.result?.totalSize]).toEqual([soql, "", count]);
  }
  for (const [soql, why] of [
    ["SELECT Id FROM Account WHERE Name = 'a' OR Name = 'b'", "does not model \"OR\""], ["SELECT Id FROM Account ORDER BY Name", "does not model \"ORDER\""], ["SELECT COUNT() FROM Account", "does not model COUNT"],
    ["SELECT Id FROM Case", "does not model the Salesforce object"], ["SELECT Id, Tier__c FROM Account", "does not model the field Tier__c"], ["SELECT Id FROM Task WHERE Status = TODAY", "does not model the value"],
    ["SELECT Id FROM Account WHERE Name = 'O'Brien'", "can't be read"], ["SELECT Id FROM Account WHERE OwnerId = ''", "not a Salesforce record Id"], ["SELECT Id FROM Account WHERE Website LIKE '%%'", "matches every record"],
    ["SELECT Id FROM User WHERE IsActive = 'true'", "holds a boolean"],
  ] as const) expect([soql, query(soql)]).toEqual([soql, expect.objectContaining({ status: "failed", error: expect.stringContaining(why) })]);
});

test("a write that would go wrong in the real tool fails here, by name", () => {
  const task = { object_type: "Task", "object_fields|Subject": "Call", "object_fields|OwnerId": OWNER_ID };
  expect(one("create-object", task)).toMatchObject({ status: "completed", result: { success: true, id: expect.stringMatching(/^00TNEW[0-9a-f]{9}AAA$/) }, detail: expect.stringContaining("nothing was sent or changed") });
  expect(one("create-object", { ...task, "object_fields|OwnerId": "" }).detail).toContain("whoever connected it to Clay");
  for (const [key, values, why] of [
    ["create-object", { ...task, "object_fields|OwnerId": "005SIM000000002AAA" }, "Sam Idris, who is not active"], ["create-object", { ...task, "object_fields|OwnerId": "riley.novak@demo.example" }, "not a Salesforce record Id"],
    ["create-object", { ...task, "object_fields|WhoId": "00QSIM000000001AAA", "object_fields|WhatId": "001SIM000000001AAA" }, "no WhatId on a lead's task"], ["update-object", { ...task, recordId: "" }, 'required input "recordId"'],
    ["slack-send-message-to-dm", { recipientType: "email", recipient: "sam.idris@demo.example", summary: "hi" }, "deactivated"], ["slack-send-message-to-dm", { recipientType: "email", recipient: "riley.novak@demo.example" }, "nothing to send"],
    ["outreach-create-task", { action: "call", subject_type: "prospect", subject_id: 4, owner_id: "riley.novak@demo.example" }, "must be a number"],
    ["salesforce-lookup-record-v2", { object_type: "User", "dynamicFields|Email": "" }, "dynamicFields|Email is empty"], ["slack-lookup-user-by-email", { email: "" }, 'required input "email"'], ["hubspot-find-owner", {}, "neither an ownerId nor an email"],
  ] as [string, Json, string][]) expect([key, one(key, values)]).toEqual([key, expect.objectContaining({ status: "failed", error: expect.stringContaining(why) })]);
});

test("a bare field name is dropped, as Clay's help says, and both the check and the run name it", () => {
  // What a plan written for the old made-up create-task would send.
  const old = { object_type: "Task", OwnerId: OWNER_ID, Subject: "Call" };
  expect(one("create-object", old)).toMatchObject({ status: "failed", error: expect.stringContaining("empty record"), detail: expect.stringContaining('"OwnerId", "Subject" are not an input of create-object') });
  const d = draft();
  d.node({ nodeType: "tool", name: "Task", tools: tool("create-object", { object_type: lit("Task"), OwnerId: lit(OWNER_ID), "object_fields|Subject": lit("Call") }), incomingEdges: [{ sourceNode: d.start }] });
  d.node({ nodeType: "tool", name: "Find", tools: tool("salesforce-lookup-record-v2", { object_type: ref("{{domain}}"), "dynamicFields|Name": ref("{{company}}") }), incomingEdges: [{ sourceNode: d.start }] });
  const checked = clay("workflows", "graph", "validate", d.wf);
  expect(checked.valid).toBe(true);
  expect(checked.warnings.map((w: Json) => [w.code, w.message])).toEqual([
    ["input_dropped", expect.stringContaining('maps "OwnerId", which is not an input of create-object: Clay drops it when the step runs. Bind a field as object_fields|<field>')],
    ["input_not_literal", expect.stringContaining('maps "object_type" from another step')],
  ]);
});

test("--resolve-dynamic says the fields can't be read here, and invents none", () => {
  const schema = clay("workflows", "actions", "schema", packageOf("create-object"), "create-object", "--resolve-dynamic", "--inputs", '{"object_type":"Task"}');
  expect(schema.resolvedDynamicParameters.map((p: Json) => [p.parameterPath, p.dynamicData, p.errors[0].errorStatus])).toEqual([["object_type", [], "NOT_SIMULATED"], ["object_fields", [], "NOT_SIMULATED"]]);
});
