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
  const start = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: inputs({ domain: { type: "string" }, company: { type: "string" }, new_owner: { type: "string" }, record: { type: "string" }, told: { type: "string" } }) })).workflowNodeId as string;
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

/** The graph of docs/cookbook/13-route-to-reps.md, built from the queries and the code printed on that page. */
const page = readFileSync(join(PACKAGE_ROOT, "docs", "cookbook", "13-route-to-reps.md"), "utf8");
const blocks = (lang: string) => [...page.matchAll(new RegExp(`\\n\`\`\`${lang}\\n([\\s\\S]*?)\\n\`\`\``, "g"))].map((m) => m[1]!);
const [ACCOUNTS, LEADS, FIND_REP, ACCOUNT_TASK, LEAD_TASK] = blocks("sql") as [string, string, string, string, string];
const [SHARED, ...STEPS] = blocks("python") as [string, ...string[]];
const codeOf = (name: string) => `${SHARED}\n${STEPS.find((b) => b.startsWith(`# ${name}\n`))!}\n`;
const LEFT_ID = "005SIM000000002AAA";
const rule = (id: string, ...items: object[]) => ({ id, name: id, condition: { type: "GroupOp", combinationMode: "And", items: items.map((i) => ({ type: "BinOp", ...i })) } });
const is = (field: string, value: string) => ({ dataPath: [field], operator: "Equal", value });
const task = (link: string, id: string) => ({ object_type: lit("Task"), "object_fields|OwnerId": ref("{{owner}}"), [`object_fields|${link}`]: ref(`{{${id}}}`), "object_fields|Subject": ref("Lookalike review: {{domain}}") });

function routing(settings: { onNodeFailure?: string; accounts?: string; tell?: object } = {}) {
  const d = draft(settings);
  const ids: Record<string, string> = {};
  const made = (name: string, spec: object) => (ids[name] = d.node({ name, ...spec }));
  const row = (name: string) => pin(d.start, `$.${name}`);
  const from = (sourceNode: string, edge: object = {}) => ({ incomingEdges: [{ sourceNode, ...edge }] });
  const code = (name: string, properties: object, after: object) => made(name, { nodeType: "code", code: codeOf(name), inputSchema: inputs(properties), ...after });
  const choose = (name: string, properties: object, after: object) => made(name, { nodeType: "conditional", conditionalMode: "code", code: codeOf(name), inputSchema: inputs(properties), ...after });
  const rules = (name: string, properties: object, list: object[], after: object) => made(name, { nodeType: "conditional", conditionalMode: "rules", inputSchema: inputs(properties), rulesConditionalConfig: { rules: list }, ...after });
  const find = (name: string, soql: string, properties: object, after: object) => made(name, { nodeType: "tool", tools: tool("salesforce-lookup-via-soql", { soql_query: ref(soql) }), inputSchema: inputs(properties), ...after });
  const create = (name: string, values: object, properties: object, after: object) => made(name, { nodeType: "tool", tools: tool("create-object", values), inputSchema: inputs(properties), ...after });
  const whole = (id: string) => pin(id, "$", "object");

  const clean = code("Clean the domain", { domain: row("domain") }, from(d.start));
  const domain = pin(clean, "$.domain");
  const safe = rules("Safe to search?", { ok: pin(clean, "$.ok", "boolean") }, [rule("safe", { dataPath: ["ok"], operator: "True" })], from(clean));
  const accounts = find("Find accounts", settings.accounts ?? ACCOUNTS, { domain }, from(safe, { ruleId: "safe" }));
  const account = code("Pick the account", { found: whole(accounts), domain }, from(accounts));
  const who = rules("Who gets it?", { route: pin(account, "$.route") }, [rule("owner", is("route", "owner")), rule("none", is("route", "none"))], from(account));
  const accountPins = { account: pin(account, "$.account"), owner: pin(account, "$.owner"), domain };
  const open = find("Find open account task", ACCOUNT_TASK, accountPins, from(who, { ruleId: "owner" }));
  const fresh = choose("New account task?", { tasks: whole(open) }, from(open));
  create("Create account task", task("WhatId", "account"), accountPins, from(fresh, { transitionId: "new" }));
  const leads = find("Find open leads", LEADS, { domain }, from(who, { ruleId: "none" }));
  const lead = code("Pick the lead", { found: whole(leads), domain, new_owner: row("new_owner") }, from(leads));
  const known = rules("Lead already?", { route: pin(lead, "$.route") }, [rule("lead", is("route", "lead")), rule("none", is("route", "none"))], from(lead));
  const leadPins = { lead: pin(lead, "$.lead"), owner: pin(lead, "$.owner"), domain };
  const openLead = find("Find open lead task", LEAD_TASK, leadPins, from(known, { ruleId: "lead" }));
  const freshLead = choose("New lead task?", { tasks: whole(openLead) }, from(openLead));
  create("Create lead task", task("WhoId", "lead"), leadPins, from(freshLead, { transitionId: "new" }));
  const rep = find("Find the rep", FIND_REP, { new_owner: row("new_owner") }, from(known, { ruleId: "none" }));
  const active = choose("Rep active?", { rep: whole(rep) }, from(rep));
  const newLead = create("Create lead", { object_type: lit("Lead"), "object_fields|Company": ref("{{company}}"), "object_fields|LastName": lit("Unknown"), "object_fields|Website": ref("https://{{domain}}"), "object_fields|OwnerId": ref("{{new_owner}}") }, { company: row("company"), domain, new_owner: row("new_owner") }, from(active, { transitionId: "active" }));
  const created = code("Lead created?", { made: whole(newLead) }, from(newLead));
  create("Create task for the new lead", task("WhoId", "lead"), { lead: pin(created, "$.lead"), owner: row("new_owner"), domain }, from(created));
  const note = (n: string) => ({ type: "reference", expression: "{{note}}", sourceBindings: { note: { sourceNodeId: n, sourcePath: "$.note" } } });
  const held = made("Why it is held", { nodeType: "merge", inputSchema: inputs({ note: { type: "string" } }), mergeInputMappingConfig: { note: { type: "coalesce", candidates: [note(clean), note(account), note(lead), lit("the rep your routing rule gives it is not active")] } },
    incomingEdges: [safe, who, known, active].map((sourceNode) => ({ sourceNode, isDefaultRoute: true })) });
  const told = rules("Told already?", { told: row("told") }, [rule("told", { dataPath: ["told"], operator: "NotEmpty" })], from(held));
  made("Already handed over", { nodeType: "code", code: 'def handler(context):\n    return {"status": "skipped"}\n', incomingEdges: [{ sourceNode: fresh, isDefaultRoute: true }, { sourceNode: freshLead, isDefaultRoute: true }, { sourceNode: told, ruleId: "told" }] });
  const tell = made("Tell the team", { nodeType: "tool", inputSchema: inputs({ domain: row("domain"), note: pin(held, "$.note") }), tools: settings.tell ?? tool("send-message-to-channel-botname", { targetSlackChannel: lit("C0ROUTING"), summary: ref("{{domain}}: {{note}}") }), ...from(told, { isDefaultRoute: true }) });
  const sent = code("Message sent?", { sent: whole(tell) }, from(tell));
  made("Mark as told", { nodeType: "tool", inputSchema: inputs({ record: row("record"), note: pin(held, "$.note") }), tools: [{ toolType: "clay_action", actionKey: "upsert-audiences-record", actionPackageId: "pkg_clay", inputMappingConfig: { entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["id"]), "lookupFields|id": ref("{{record}}"), "recordFields|selectedRecordFields": lit(["handoff_told"]), "recordFields|handoff_told": ref("{{note}}") } }], ...from(sent) });

  const run = (...given: (string | Json)[]) => {
    const all = given.map((g) => ({ company: "New Company", new_owner: OWNER_ID, record: "9001", told: "", ...(typeof g === "string" ? { domain: g } : g) }));
    const rows = (clay("workflows", "test-data", "add", d.wf, "--rows", JSON.stringify(all.map((values) => ({ inputs: values })))).data as Json[]).map((r) => r.id);
    const answer = clay("workflows", "test-data", "run", d.wf, "--rows", rows.join(","));
    const runs = (answer.runs ? answer.runs.map((r: Json) => r.workflowRunId) : answer.data.map((r: Json) => r.run.id)) as string[];
    return runs.map((id) => {
      const got = clay("workflows", "runs", "get", id, "--verbose") as Json;
      const at = (name: string) => got.nodes.find((n: Json) => n.nodeName === name) as Json;
      return { status: got.status ?? got.run?.status, at, done: (got.nodes as Json[]).filter((n) => ENDS.includes(n.nodeName) && n.status === "completed").map((n) => n.nodeName as string) };
    });
  };
  return { ...d, ids, run };
}
/** Every step that ends a row's path or writes something. */
const ENDS = ["Create account task", "Create lead task", "Create lead", "Create task for the new lead", "Already handed over", "Tell the team", "Mark as told"];
const TOLD = ["Tell the team", "Mark as told"];
const NEW_LEAD = ["Create lead", "Create task for the new lead"];

test("the cookbook graph takes each case where the handoff guide says, and holds what it can't be sure of", () => {
  const d = routing();
  expect(clay("workflows", "graph", "validate", d.wf)).toMatchObject({ valid: true, errors: [], warnings: [] });
  // Every step here is one the page names, and the page names no code this graph leaves out.
  for (const name of Object.keys(d.ids)) expect(page).toContain(name);
  expect(STEPS.map((b) => b.split("\n")[0]!.slice(2)).sort()).toEqual(Object.keys(d.ids).filter((n) => STEPS.some((b) => b.startsWith(`# ${n}\n`))).sort());

  const crowd = "50 or more records contain arc.example, so the right one may be missing";
  const cases: [Json, string[], string][] = [
    [{ domain: "northwind.example" }, ["Create account task"], "account with an active owner"],
    [{ domain: "https://www.shop.northwind.example/" }, ["Create account task"], "account with an active owner"],
    [{ domain: "larkspur.example" }, ["Already handed over"], "open task on the account"],
    // Redkite is the first row of this search, and its owner has left.
    [{ domain: "kite.example" }, ["Create account task"], "account with an active owner"],
    [{ domain: "bolt.example" }, NEW_LEAD, "no account, no lead"],
    [{ domain: "initech.example" }, NEW_LEAD, "no account, no lead"],
    [{ domain: "fernwood.example" }, ["Create lead task"], "open lead with an active owner"],
    [{ domain: "fern.example" }, NEW_LEAD, "no account, no lead"],
    [{ domain: "tidewater.example" }, ["Already handed over"], "open task on the lead"],
    [{ domain: "globex.example" }, TOLD, "Globex belongs to Sam Idris, who has left"],
    [{ domain: "harbor.example" }, TOLD, "Harbor Goods has no owner"],
    [{ domain: "pinecrest.example" }, TOLD, "it could be any of Pinecrest (001SIM000000007AAA), Pinecrest Europe (001SIM000000008AAA)"],
    [{ domain: "arc.example" }, TOLD, crowd],
    [{ domain: "marsh.example" }, TOLD, "it could be any of Marsh (00QSIM000000004AAA), Marsh Group (00QSIM000000005AAA)"],
    [{ domain: "quill.example" }, TOLD, "Quill belongs to Sam Idris, who has left"],
    [{ domain: "gmail.com" }, TOLD, "the domain is blank, or not one company's own"],
    [{ domain: "" }, TOLD, "the domain is blank, or not one company's own"],
    [{ domain: "o'brien.example" }, TOLD, "the domain is blank, or not one company's own"],
    [{ domain: "northwind example" }, TOLD, "the domain is blank, or not one company's own"],
    [{ domain: "northwind.example/pricing" }, TOLD, "the domain is blank, or not one company's own"],
    [{ domain: "initech.example", new_owner: "" }, TOLD, "the CRM doesn't know it, and the routing rule gives it no rep"],
    [{ domain: "initech.example", new_owner: LEFT_ID }, TOLD, "the rep your routing rule gives it is not active"],
    [{ domain: "globex.example", told: "Globex belongs to Sam Idris, who has left" }, ["Already handed over"], "the team was told"],
  ];
  const runs = d.run(...cases.map(([given]) => given));
  expect(runs.map((r, i) => [cases[i]![0], r.status, r.done])).toEqual(cases.map(([given, ends]) => [given, "completed", ends]));
  for (const [i, [given, ends, why]] of cases.entries()) if (ends === TOLD) expect(runs[i]!.at("Tell the team").inputs.summary).toBe(`${given.domain}: ${why}`);
  const input = (i: number, name: string) => runs[i]!.at(name).inputs as Json;
  // The task names the account that matched, not the first one found, and a lead's task goes to the lead's owner.
  expect(input(3, "Create account task")).toMatchObject({ "object_fields|WhatId": "001SIM000000006AAA", "object_fields|OwnerId": OWNER_ID });
  expect(input(6, "Create lead task")).toMatchObject({ "object_fields|WhoId": "00QSIM000000001AAA", "object_fields|OwnerId": OWNER_ID });
  expect(input(5, "Create task for the new lead")["object_fields|WhoId"]).toBe(runs[5]!.at("Create lead").outputs.result.id);
  expect(input(9, "Mark as told")["recordFields|handoff_told"]).toBe("Globex belongs to Sam Idris, who has left");

  // The page's results block is this run.
  const shown = [0, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 15].map((i) => `${String(cases[i]![0].domain).padEnd(18)} → ${cases[i]![1].filter((e) => e !== "Mark as told").join(", ").padEnd(43)} ${cases[i]![2]}`);
  expect(page).toContain(`\`\`\`text\n${shown.join("\n")}\n\`\`\``);
});

test("stage agents get the same graph: the page's section is in the knowledge folder, word for word", () => {
  // They can read only the knowledge copied into their play, never the cookbook.
  const section = page.slice(page.indexOf("## The graph\n"), page.indexOf("## What a test run shows\n")).trim();
  expect(readFileSync(join(PACKAGE_ROOT, "knowledge", "synthesis", "07-handoffs-graph.md"), "utf8")).toContain(section);
});

test("a failed lookup stops the run, whatever onNodeFailure says: it never reads as a company the CRM doesn't know", () => {
  // Without its quotes the query is one Salesforce can't read: a step set up wrong, which Clay's help says still fails the run.
  for (const onNodeFailure of [undefined, "continue_empty"]) {
    const [run] = routing({ ...(onNodeFailure ? { onNodeFailure } : {}), accounts: ACCOUNTS.replace("'%{{domain}}%'", "{{domain}}") }).run("northwind.example");
    expect([run!.status, run!.done, run!.at("Find accounts").status, run!.at("Pick the account").status]).toEqual(["failed", [], "failed", "skipped"]);
  }
});

test("the page's code stops on an empty answer or another shape, and says no account only when Clay says nothing was found", () => {
  const d = routing();
  const step = (name: string, given: Json) => {
    const run = clay("workflows", "nodes", "test", d.wf, d.ids[name]!, "--inputs", JSON.stringify(given)).runId as string;
    const s = (clay("workflows", "runs", "steps", d.wf, run).data as Json[]).find((x) => x.nodeName === name || x.name === name) ?? clay("workflows", "runs", "steps", d.wf, run).data[0];
    return { status: s.status as string, output: s.stepOutputs as Json, error: (s.errors?.[0] ?? "") as string };
  };
  const pick = (found: unknown) => step("Pick the account", { found, domain: "acme.com" });
  const one = (Website: unknown, more: Json = {}) => ({ Id: "001000000000001AAA", Name: "Acme", Website, Owner: { Id: OWNER_ID, Name: "Riley Novak", IsActive: true }, ...more });
  const list = (...records: Json[]) => ({ success: true, result: { records } });
  expect(pick({ success: true, result: null }).output).toMatchObject({ route: "none", note: "" });
  expect(pick(list()).output.route).toBe("none");
  for (const [found, why] of [[{}, "gave no answer"], [{ success: false, result: null }, "gave no answer"], [{ success: true, result: { rows: [one("acme.com")] } }, "another shape"], [{ success: true, result: [one("acme.com")] }, "another shape"]] as const) expect([found, pick(found)]).toEqual([found, expect.objectContaining({ status: "failed", error: expect.stringContaining(why) })]);
  // A record without the field the check reads is a wrong query, not a wrong company.
  expect(pick(list({ Id: "001000000000001AAA", Name: "Acme" })).status).toBe("failed");
  // Whole registrable domains (field lesson 13), in whatever form the CRM holds them.
  for (const [website, route] of [["https://www.acme.com/en?x=1", "owner"], ["shop.acme.com", "owner"], ["notacme.com", "none"], ["acme.com.br", "none"], ["https://acme.com.evil.org", "none"], ["Acme (acme.com)", "hold"], ["https://www.facebook.com/acme.com", "hold"]] as const) expect([website, pick(list(one(website))).output.route]).toEqual([website, route]);
  // Two records, one of them unreadable: a person looks.
  expect(pick(list(one("acme.com"), one("see acme.com", { Id: "001000000000002AAA", Name: "Acme Two" }))).output).toMatchObject({ route: "hold", note: expect.stringContaining("Acme Two (001000000000002AAA)") });

  const clean = (domain: string) => step("Clean the domain", { domain }).output.domain;
  expect(["about.gitlab.com", "HTTPS://WWW.Acme.co.uk", "othercompany.co.il", "acme.com.br", "acme.io"].map(clean)).toEqual(["gitlab.com", "acme.co.uk", "othercompany.co.il", "acme.com.br", "acme.io"]);
  expect(["co.uk", "acme", "10.0.0.1", "a@acme.com", "-acme.com", "yahoo.co.uk", "acme.myshopify.com", "acme.k12.tr", "50%.com", "a_c.com"].map(clean)).toEqual(Array(10).fill(""));
  expect(step("Lead created?", { made: { success: true, result: { recordId: "00QSIM000000001AAA" } } })).toMatchObject({ status: "failed", error: expect.stringContaining("no lead Id came back") });
});

test("a message that was not sent leaves no marker, even in a workflow that continues past a failed step", () => {
  // Sam's Slack account is deactivated: Slack turns this one message down.
  const tell = tool("slack-send-message-to-dm", { recipientType: lit("email"), recipient: lit("sam.idris@demo.example"), summary: ref("{{note}}") });
  const [stopped] = routing({ tell }).run("globex.example");
  expect([stopped!.status, stopped!.done, stopped!.at("Message sent?").status]).toEqual(["failed", [], "skipped"]);
  const [went] = routing({ tell, onNodeFailure: "continue_empty" }).run("globex.example");
  expect([went!.status, went!.done, went!.at("Tell the team").status, went!.at("Message sent?").status]).toEqual(["failed", [], "failed", "failed"]);
});

test("continue_empty goes past only a record the other tool turns down, and says what is assumed", () => {
  const kinds: [string, Json, boolean][] = [
    // Turned down by the other tool: the run goes on.
    ["slack-send-message-to-dm", { recipientType: "email", recipient: "sam.idris@demo.example", summary: "hi" }, true],
    ["create-object", { object_type: "Task", "object_fields|OwnerId": LEFT_ID }, true],
    ["hubspot-create-object", { objectTypeId: "0-27", "fields|hs_task_subject": "Call", "fields|hubspot_owner_id": "9002" }, true],
    // A missing input, a step set up wrong, and something the simulator can't answer: Clay's help says these fail the run.
    ["slack-lookup-user-by-email", { email: "" }, false], ["salesforce-lookup-record-v2", { object_type: "User", "dynamicFields|Email": "" }, false],
    ["create-object", { object_type: "Lead", "object_fields|Company": "Initech" }, false], ["salesforce-lookup-via-soql", { soql_query: "SELECT Id FROM Case" }, false],
    ["outreach-create-task", { action: "call", subject_type: "prospect", subject_id: 4, owner_id: "riley" }, false],
  ];
  for (const [key, values, goes] of kinds) {
    const d = draft({ onNodeFailure: "continue_empty" });
    const step = d.node({ nodeType: "tool", name: "Step", tools: tool(key, Object.fromEntries(Object.entries(values).map(([k, v]) => [k, lit(v)]))), incomingEdges: [{ sourceNode: d.start }] });
    d.node({ nodeType: "code", name: "After", code: 'def handler(context):\n    return {"ran": True}\n', incomingEdges: [{ sourceNode: step }] });
    const row = clay("workflows", "test-data", "add", d.wf, "--rows", JSON.stringify([{ inputs: { domain: "x.example" } }])).data[0].id as string;
    const answer = clay("workflows", "test-data", "run", d.wf, "--rows", row);
    const run = (answer.runs?.[0].workflowRunId ?? answer.data[0].run.id) as string;
    const got = clay("workflows", "runs", "get", run, "--verbose") as Json;
    const at = (name: string) => got.nodes.find((n: Json) => n.nodeName === name) as Json;
    expect([key, got.status ?? got.run?.status, at("Step").status, at("After").status]).toEqual([key, goes ? "completed" : "failed", "failed", goes ? "completed" : "skipped"]);
    const detail = clay("workflows", "runs", "steps", d.wf, run, "--node-id", step).data[0].statusDetail as string;
    expect([key, detail]).toEqual([key, expect.stringContaining(goes ? "ASSUMED for a record the other tool refuses" : "misconfigured steps and Clay errors still fail the run")]);
  }
});

test("a test run is told which of these steps reach outside Clay: every write, no lookup", () => {
  const d = routing();
  const graph = clay("workflows", "graph", "get", d.wf, "--mode", "full");
  expect(outsideSteps(graph.nodes, graph.edges ?? []).map((s) => s.name).sort()).toEqual(["Create account task", "Create lead", "Create lead task", "Create task for the new lead", "Tell the team"]);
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
    ["hubspot-lookup-object", { objectTypeId: "0-27", "fields|hs_task_subject": "Lookalike review: larkspur.example" }, { results: [{ id: "8101", properties: { hubspot_owner_id: "9001" } }] }, { "fields|hs_task_subject": "Lookalike review: northwind.example" }],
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
    ["salesforce-lookup-via-soql", { soql_query: "SELECT Id FROM Account LIMIT 1" }], ["create-object", { object_type: "Lead", "object_fields|Company": "Initech", "object_fields|LastName": "Unknown" }], ["google-sheets-add-row-v2", { id: "https://docs.google.com/spreadsheets/d/x/", "columnMapping|Domain": "x.example" }],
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
    ["SELECT Id FROM Account WHERE OwnerId IN ('005SIM000000001', '005SIM000000002AAA') AND Name IN ('Northwind', 'Globex', 'Harbor Goods')", 2],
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
    // Names every JavaScript object has are no Salesforce name.
    ["SELECT constructor.name FROM Account", "does not model constructor.name"], ["SELECT __proto__.Id FROM Account", "does not model __proto__.Id"], ["SELECT Id, __proto__ FROM Account", "does not model the field __proto__"],
    ["SELECT Id FROM constructor", "does not model the Salesforce object"], ["SELECT Id FROM Account WHERE Name = constructor", "does not model the value"],
  ] as const) expect([soql, query(soql)]).toEqual([soql, expect.objectContaining({ status: "failed", error: expect.stringContaining(why) })]);
});

test("a write that would go wrong in the real tool fails here, by name", () => {
  const task = { object_type: "Task", "object_fields|Subject": "Call", "object_fields|OwnerId": OWNER_ID };
  expect(one("create-object", task)).toMatchObject({ status: "completed", result: { success: true, id: expect.stringMatching(/^00TNEW[0-9a-f]{9}AAA$/) }, detail: expect.stringContaining("nothing was sent or changed") });
  expect(one("create-object", { ...task, "object_fields|OwnerId": "" }).detail).toContain("whoever connected it to Clay");
  expect(one("create-object", { object_type: "constructor", "object_fields|Name": "x" }).result.id).toMatch(/^a00NEW/);
  const { "object_fields|OwnerId": _owner, ...unowned } = task;
  const hubspot = { objectTypeId: "0-27", "fields|hs_task_subject": "Call", "fields|hubspot_owner_id": "9001" };
  expect(one("hubspot-create-object", hubspot)).toMatchObject({ status: "completed", detail: expect.stringContaining("no hs_timestamp") });
  expect(one("slack-send-message-to-dm", { recipientType: "userId", recipient: "U0SIMRILEY", summary: "hi" })).toMatchObject({ status: "completed", result: { wasSent: true } });
  for (const [key, values, why] of [
    ["create-object", { ...task, "object_fields|OwnerId": "005SIM000000002AAA" }, "Sam Idris, who is not active"], ["create-object", { ...task, "object_fields|OwnerId": "riley.novak@demo.example" }, "not a Salesforce record Id"],
    ["create-object", { ...task, "object_fields|WhoId": "00QSIM000000001AAA", "object_fields|WhatId": "001SIM000000001AAA" }, "no WhatId on a lead's task"], ["update-object", { ...task, recordId: "" }, 'required input "recordId"'],
    ["slack-send-message-to-dm", { recipientType: "email", recipient: "sam.idris@demo.example", summary: "hi" }, "deactivated"], ["slack-send-message-to-dm", { recipientType: "email", recipient: "riley.novak@demo.example" }, "nothing to send"],
    ["create-object", { ...task, "object_fields|OwnerId": "001SIM000000001AAA" }, "is not a user"], ["create-object", { ...task, "object_fields|OwnerId": "005SIM000000009AAA" }, "no user in simulated Salesforce"],
    ["create-object", { ...unowned, "object_fields|ownerId": LEFT_ID }, "Sam Idris, who is not active"], ["create-object", { ...unowned, "object_fields|OWNERID": LEFT_ID }, "Sam Idris, who is not active"], ["update-object", { ...unowned, recordId: "00TSIM000000001AAA", "object_fields|ownerid": LEFT_ID }, "Sam Idris, who is not active"],
    ["create-object", { ...task, "object_fields|ownerid": LEFT_ID }, "OwnerId is bound twice"],
    ["create-object", { ...task, "object_fields|WhatId": "00QSIM000000001AAA" }, "Bind a lead or a contact as WhoId"], ["create-object", { ...task, "object_fields|WhoId": "001SIM000000001AAA" }, "Bind an account or an opportunity as WhatId"],
    ["create-object", { object_type: "Lead", "object_fields|Company": "Initech" }, "no Lead without LastName. Bind object_fields|LastName"], ["upsert-object", { object_type: "lead", "object_fields|lastname": "Unknown" }, "without Company"], ["update-object", { object_type: "Lead", recordId: "00QSIM000000001AAA", "object_fields|LastName": "", "object_fields|Company": "x" }, "without LastName"],
    ["hubspot-create-object", { ...hubspot, "fields|hubspot_owner_id": "9002" }, "Sam Idris, who is archived"], ["hubspot-create-object", { ...hubspot, "fields|hubspot_owner_id": "riley.novak@demo.example" }, "is not an owner id"], ["hubspot-create-object", { ...hubspot, "fields|hubspot_owner_id": "9009" }, "no owner in simulated HubSpot"],
    ["hubspot-create-object", { objectTypeId: "0-27" }, "empty record"], ["hubspot-create-object", { objectTypeId: "0-27", "fields|hubspot_owner_id": "9001" }, "no subject"],
    ["slack-send-message-to-dm", { recipientType: "email", recipient: "nobody@demo.example", summary: "hi" }, "nobody in simulated Slack"], ["slack-send-message-to-dm", { recipientType: "email", recipient: "U0SIMRILEY", summary: "hi" }, "not an email address"],
    ["slack-send-message-to-dm", { recipientType: "userId", recipient: "riley.novak@demo.example", summary: "hi" }, "is an email address"], ["slack-send-message-to-dm", { recipientType: "channel", recipient: "C0ROUTING", summary: "hi" }, "neither an email nor a Slack user ID"], ["slack-send-message-to-dm", { recipient: "riley.novak@demo.example", summary: "hi" }, 'required input "recipientType"'],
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
