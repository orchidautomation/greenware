import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { actionReach } from "../src/clay/action-reach.ts";
import { clayx } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { ClayTwin, outsideCallsPath, twinCatalog } from "../src/clay/twin.ts";
import { OWNER_ID, RECORDS } from "../src/clay/twin-records.ts";
import { editDoor, nodeFacts, parseGoLive, stepsBefore } from "../src/core/golive.ts";
import { loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, loadPlay, playDir, refString } from "../src/core/play.ts";
import { draftWrites } from "../src/core/draft-reach.ts";
import { ungatedWrites } from "../src/core/made-guard.ts";
import { verifyRunEvidence } from "../src/core/verify-evidence.ts";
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
  const start = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify(settings.members ? { triggerType: "audience_segment" } : { triggerType: "manual", inputSchema: inputs({ domain: { type: "string" }, company: { type: "string" }, new_owner: { type: "string" }, record: { type: "string" }, told: { type: "string" } }) })).workflowNodeId as string;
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
const [ACCOUNTS, LEADS, CONTACTS, EMAIL_LEADS, FIND_REP, ACCOUNT_TASK, LEAD_TASK] = blocks("sql") as [string, string, string, string, string, string, string];
const [SHARED, ...STEPS] = blocks("python") as [string, ...string[]];
const codeOf = (name: string) => `${SHARED}\n${STEPS.find((b) => b.startsWith(`# ${name}\n`))!}\n`;
const LEFT_ID = "005SIM000000002AAA";
const rule = (id: string, ...items: object[]) => ({ id, name: id, condition: { type: "GroupOp", combinationMode: "And", items: items.map((i) => ({ type: "BinOp", ...i })) } });
const is = (field: string, value: string) => ({ dataPath: [field], operator: "Equal", value });
const task = (link: string, id: string) => ({ object_type: lit("Task"), "object_fields|OwnerId": ref("{{owner}}"), [`object_fields|${link}`]: ref(`{{${id}}}`), "object_fields|Subject": ref("Lookalike review: {{domain}}") });

/** `members`: started by the members of an audience, not by hand. `runMode`: the draft Build leaves, with every write behind a rules step that needs run_mode "live", and one merge step that fixes it at this value. */
function routing(settings: { onNodeFailure?: string; accounts?: string; contacts?: string; emailLeads?: string; tell?: object; runMode?: string; members?: boolean } = {}) {
  const d = draft(settings);
  const ids: Record<string, string> = {};
  const toldField = clay("audiences", "fields", "create", "--entity-type", "companies", "--name", `Handoff told ${d.wf}`, "--data-type", "text").id as string;
  const made = (name: string, spec: object) => (ids[name] = d.node({ name, ...spec }));
  const row = (name: string) => pin(d.start, `$.${name}`);
  const from = (sourceNode: string, edge: object = {}) => ({ incomingEdges: [{ sourceNode, ...edge }] });
  const code = (name: string, properties: object, after: object) => made(name, { nodeType: "code", code: codeOf(name), inputSchema: inputs(properties), ...after });
  const choose = (name: string, properties: object, after: object) => made(name, { nodeType: "conditional", conditionalMode: "code", code: mode ? codeOf(name).replace(/transition_to\("(Create [^"]+)"/g, 'transition_to("Live run? $1"') : codeOf(name), inputSchema: inputs(properties), ...after });
  const rules = (name: string, properties: object, list: object[], after: object) => made(name, { nodeType: "conditional", conditionalMode: "rules", inputSchema: inputs(properties), rulesConditionalConfig: { rules: list }, ...after });
  const find = (name: string, soql: string, properties: object, after: object) => made(name, { nodeType: "tool", tools: tool("salesforce-lookup-via-soql", { soql_query: ref(soql) }), inputSchema: inputs(properties), ...after });
  const create = (name: string, values: object, properties: object, after: object) => made(name, { nodeType: "tool", tools: tool("create-object", values), inputSchema: inputs(properties), ...after });
  const whole = (id: string) => pin(id, "$", "object");
  const mode = settings.runMode === undefined ? undefined : made("Set run mode", { nodeType: "merge", inputSchema: inputs({ run_mode: { type: "string" } }), mergeInputMappingConfig: { run_mode: lit(settings.runMode) }, ...from(d.start) });
  const stops: string[] = [];
  /** Where a write is wired in: straight in, or through its own live-run check. */
  const live = (write: string, after: { incomingEdges: object[] }) => {
    if (!mode) return after;
    const check = rules(`Live run? ${write}`, { run_mode: pin(mode, "$.run_mode") }, [rule("live", is("run_mode", "live"))], after);
    stops.push(check);
    return from(check, { ruleId: "live" });
  };

  const clean = code("Clean the domain", { domain: row("domain") }, from(mode ?? d.start));
  const domain = pin(clean, "$.domain");
  const domain_soql = pin(clean, "$.domain_soql");
  const safe = rules("Safe to search?", { ok: pin(clean, "$.ok", "boolean") }, [rule("safe", { dataPath: ["ok"], operator: "True" })], from(clean));
  const accounts = find("Find accounts", settings.accounts ?? ACCOUNTS, { domain_soql }, from(safe, { ruleId: "safe" }));
  const account = code("Pick the account", { found: whole(accounts), domain }, from(accounts));
  const who = rules("Who gets it?", { route: pin(account, "$.route") }, [rule("owner", is("route", "owner")), rule("none", is("route", "none"))], from(account));
  const accountPins = { account: pin(account, "$.account"), owner: pin(account, "$.owner"), domain, domain_soql };
  const open = find("Find open account task", ACCOUNT_TASK, accountPins, from(who, { ruleId: "owner" }));
  const fresh = choose("New account task?", { tasks: whole(open) }, from(open));
  create("Create account task", task("WhatId", "account"), accountPins, live("Create account task", from(fresh, { transitionId: "new" })));
  const leads = find("Find open leads", LEADS, { domain_soql }, from(who, { ruleId: "none" }));
  const lead = code("Pick the lead", { found: whole(leads), domain }, from(leads));
  const known = rules("Lead already?", { route: pin(lead, "$.route") }, [rule("lead", is("route", "lead")), rule("none", is("route", "none"))], from(lead));
  const leadPins = { lead: pin(lead, "$.lead"), owner: pin(lead, "$.owner"), domain, domain_soql };
  const openLead = find("Find open lead task", LEAD_TASK, leadPins, from(known, { ruleId: "lead" }));
  const freshLead = choose("New lead task?", { tasks: whole(openLead) }, from(openLead));
  create("Create lead task", task("WhoId", "lead"), leadPins, live("Create lead task", from(freshLead, { transitionId: "new" })));
  const contacts = find("Find contacts there", settings.contacts ?? CONTACTS, { domain_soql }, from(known, { ruleId: "none" }));
  const emailLeads = find("Find leads by email", settings.emailLeads ?? EMAIL_LEADS, { domain_soql }, from(contacts));
  const people = code("Who is known there", { contacts: whole(contacts), leads: whole(emailLeads), new_owner: row("new_owner") }, from(emailLeads));
  const unknown = rules("New to the CRM?", { route: pin(people, "$.route") }, [rule("new", is("route", "new"))], from(people));
  const rep = find("Find the rep", FIND_REP, { new_owner: row("new_owner") }, from(unknown, { ruleId: "new" }));
  const active = choose("Rep active?", { rep: whole(rep) }, from(rep));
  const newLead = create("Create lead", { object_type: lit("Lead"), "object_fields|Company": ref("{{company}}"), "object_fields|LastName": lit("Unknown"), "object_fields|Website": ref("https://{{domain}}"), "object_fields|OwnerId": ref("{{new_owner}}") }, { company: row("company"), domain, new_owner: row("new_owner") }, live("Create lead", from(active, { transitionId: "active" })));
  const created = code("Lead created?", { made: whole(newLead) }, from(newLead));
  create("Create task for the new lead", task("WhoId", "lead"), { lead: pin(created, "$.lead"), owner: row("new_owner"), domain }, from(created));
  const first = (field: string, steps: string[], last: string) => ({ type: "coalesce", candidates: [...steps.map((n) => ({ type: "reference", expression: `{{${field}}}`, sourceBindings: { [field]: { sourceNodeId: n, sourcePath: `$.${field}` } } })), lit(last)] });
  const held = made("Why it is held", { nodeType: "merge", inputSchema: inputs({ reason: { type: "string" }, check: { type: "string" } }),
    mergeInputMappingConfig: { reason: first("reason", [clean, account, lead, people], "the rep your routing rule gives it is not active"), check: first("check", [account, lead, people], "nothing to open in the CRM") },
    incomingEdges: [safe, who, known, unknown, active].map((sourceNode) => ({ sourceNode, isDefaultRoute: true })) });
  const told = rules("Told already?", { told: row("told") }, [rule("told", { dataPath: ["told"], operator: "NotEmpty" })], from(held));
  made("Already handed over", { nodeType: "code", code: 'def handler(context):\n    return {"status": "skipped"}\n', incomingEdges: [{ sourceNode: fresh, isDefaultRoute: true }, { sourceNode: freshLead, isDefaultRoute: true }, { sourceNode: told, ruleId: "told" }] });
  const tell = made("Tell the team", { nodeType: "tool", inputSchema: inputs({ company: row("company"), domain: row("domain"), reason: pin(held, "$.reason"), check: pin(held, "$.check") }), tools: settings.tell ?? tool("send-message-to-channel-botname", { targetSlackChannel: lit("C0ROUTING"), summary: ref("{{company}} ({{domain}}): {{reason}}. Check: {{check}}") }), ...live("Tell the team", from(told, { isDefaultRoute: true })) });
  const sent = code("Message sent?", { sent: whole(tell) }, from(tell));
  made("Mark as told", { nodeType: "tool", inputSchema: inputs({ record: row("record"), reason: pin(held, "$.reason") }), tools: [{ toolType: "clay_action", actionKey: "upsert-audiences-record", actionPackageId: "pkg_clay", inputMappingConfig: { entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["id"]), "lookupFields|id": ref("{{record}}"), "recordFields|selectedRecordFields": lit([toldField]), [`recordFields|${toldField}`]: ref("{{reason}}") } }], ...from(sent) });
  if (stops.length) made("Test run: nothing written", { nodeType: "code", code: 'def handler(context):\n    return {"status": "test"}\n', incomingEdges: stops.map((sourceNode) => ({ sourceNode, isDefaultRoute: true })) });

  const run = (...given: (string | Json)[]) => {
    const all = given.map((g) => ({ company: "New Company", new_owner: OWNER_ID, record: "101", told: "", ...(typeof g === "string" ? { domain: g } : g) }));
    const rows = (clay("workflows", "test-data", "add", d.wf, "--rows", JSON.stringify(all.map((values) => ({ inputs: values })))).data as Json[]).map((r) => r.id);
    const answer = clay("workflows", "test-data", "run", d.wf, "--rows", rows.join(","));
    const runs = (answer.runs ? answer.runs.map((r: Json) => r.workflowRunId) : answer.data.map((r: Json) => r.run.id)) as string[];
    return runs.map((id) => {
      const got = clay("workflows", "runs", "get", id, "--verbose") as Json;
      const at = (name: string) => got.nodes.find((n: Json) => n.nodeName === name) as Json;
      return { status: got.status ?? got.run?.status, at, done: (got.nodes as Json[]).filter((n) => ENDS.includes(n.nodeName) && n.status === "completed").map((n) => n.nodeName as string) };
    });
  };
  return { ...d, ids, run, toldField };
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

  const unsafe = "the domain is blank, a sub-domain, or not one company's own. Check: nothing to open in the CRM";
  const people = "the CRM knows people there, but no record has this website. Check: ";
  const cases: [Json, string[], string][] = [
    [{ domain: "northwind.example" }, ["Create account task"], "account with an active owner"],
    [{ domain: "https://www.northwind.example/" }, ["Create account task"], "account with an active owner"],
    [{ domain: "larkspur.example" }, ["Already handed over"], "open task on the account"],
    // Redkite is the first row of this search, and its owner has left.
    [{ domain: "kite.example" }, ["Create account task"], "account with an active owner"],
    [{ domain: "bolt.example" }, NEW_LEAD, "nobody there in the CRM"],
    [{ domain: "initech.example" }, NEW_LEAD, "nobody there in the CRM"],
    [{ domain: "fernwood.example" }, ["Create lead task"], "open lead with an active owner"],
    [{ domain: "fern.example" }, NEW_LEAD, "nobody there in the CRM"],
    [{ domain: "tidewater.example" }, ["Already handed over"], "open task on the lead"],
    [{ domain: "globex.example" }, TOLD, "its owner has left. Check: Globex (001SIM000000002AAA), Sam Idris"],
    [{ domain: "harbor.example" }, TOLD, "its record has no owner. Check: Harbor Goods (001SIM000000009AAA)"],
    [{ domain: "pinecrest.example" }, TOLD, "a record's website is close to this domain, but not the same. Check: Pinecrest (001SIM000000007AAA), Pinecrest Europe (001SIM000000008AAA)"],
    [{ domain: "arc.example" }, TOLD, "too many records contain this domain to be sure. Check: Branch 1 (001SIM000000100AAA), Branch 2 (001SIM000000101AAA), Branch 3 (001SIM000000102AAA), Branch 4 (001SIM000000103AAA), Branch 5 (001SIM000000104AAA) and 45 more"],
    [{ domain: "marsh.example" }, TOLD, "more than one record has this website. Check: Marsh (00QSIM000000004AAA), Marsh Group (00QSIM000000005AAA)"],
    [{ domain: "quill.example" }, TOLD, "its owner has left. Check: Quill (00QSIM000000006AAA), Sam Idris"],
    // Nobody has these websites, but the CRM knows people there.
    [{ domain: "cobalt.example" }, TOLD, `${people}account Cobalt (001SIM000000013AAA)`],
    [{ domain: "delta.example" }, TOLD, `${people}account Cobalt (001SIM000000013AAA), account Harbor Goods (001SIM000000009AAA)`],
    [{ domain: "partner.example" }, TOLD, `${people}account Northwind (001SIM000000001AAA)`],
    [{ domain: "solo.example" }, TOLD, `${people}contact noa@solo.example (003SIM000000015AAA), on no account`],
    [{ domain: "slate.example" }, TOLD, `${people}open lead Slate (00QSIM000000007AAA)`],
    // Bakery and Other Association are strangers to these two, and a sub-domain is somebody's to look at.
    [{ domain: "acme.weebly.com" }, TOLD, unsafe], [{ domain: "acme.asso.fr" }, TOLD, unsafe], [{ domain: "shop.northwind.example" }, TOLD, unsafe], [{ domain: "pages.dev" }, TOLD, unsafe],
    [{ domain: "gmail.com" }, TOLD, unsafe], [{ domain: "" }, TOLD, unsafe], [{ domain: "o'brien.example" }, TOLD, unsafe], [{ domain: "northwind example" }, TOLD, unsafe], [{ domain: "northwind.example/pricing" }, TOLD, unsafe],
    [{ domain: "initech.example", new_owner: "" }, TOLD, "it is new, and the routing rule gives it no rep. Check: nothing to open in the CRM"],
    [{ domain: "initech.example", new_owner: LEFT_ID }, TOLD, "the rep your routing rule gives it is not active. Check: nothing to open in the CRM"],
    [{ domain: "globex.example", told: "its owner has left" }, ["Already handed over"], "the team was told"],
  ];
  const runs = d.run(...cases.map(([given]) => given));
  expect(runs.map((r, i) => [cases[i]![0], r.status, r.done])).toEqual(cases.map(([given, ends]) => [given, "completed", ends]));
  for (const [i, [given, ends, why]] of cases.entries()) if (ends === TOLD) expect(runs[i]!.at("Tell the team").inputs.summary).toBe(`New Company (${given.domain}): ${why}`);
  const input = (i: number, name: string) => runs[i]!.at(name).inputs as Json;
  // The task names the account that matched, not the first one found, and a lead's task goes to the lead's owner.
  expect(input(3, "Create account task")).toMatchObject({ "object_fields|WhatId": "001SIM000000006AAA", "object_fields|OwnerId": OWNER_ID });
  expect(input(6, "Create lead task")).toMatchObject({ "object_fields|WhoId": "00QSIM000000001AAA", "object_fields|OwnerId": OWNER_ID });
  expect(input(5, "Create task for the new lead")["object_fields|WhoId"]).toBe(runs[5]!.at("Create lead").outputs.result.id);
  expect(input(9, "Mark as told")[`recordFields|${d.toldField}`]).toBe("its owner has left");

  // The page's results block is this run.
  const shown = [0, 2, 3, 4, 6, 8, 9, 10, 13, 11, 15, 16, 22].map((i) => `${String(cases[i]![0].domain).padEnd(22)} → ${cases[i]![1].filter((e) => e !== "Mark as told").join(", ").padEnd(43)} ${cases[i]![2]}`);
  expect(page).toContain(`\`\`\`text\n${shown.join("\n")}\n\`\`\``);
});

/** A play at the end of Verify on the handoff graph: rows of companies the CRM knows, run through `gw clay` as Verify runs them. */
async function verified(pathNode: string) {
  const known = ["kite.example", "thunderbolt.example"].map((domain, i) => ({ id: 201 + i, fields: { ...RECORDS.companies[0]!.fields, org_name: domain, domain } }));
  RECORDS.companies.push(...known);
  try {
    const ref = createPlay(t.f, "acme", "Hand accounts to their reps");
    const d = routing({ runMode: "test", members: true });
    addResource(t.f, loadClient(t.f, "acme"), { kind: "workflow", id: d.wf, name: "Handoff", createdAt: new Date().toISOString(), stage: "build", play: refString(ref), workspaceId: "ws_demo", mode: "twin" });
    const o = { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin" as const, stage: "verify" as const };
    const gw = (...args: string[]): Json => {
      const r = clayx(args, o);
      expect({ args, exit: r.exitCode, error: r.stderr }).toMatchObject({ exit: 0 });
      return r.json as Json;
    };
    const graph = gw("workflows", "graph", "get", d.wf);
    const trigger = graph.summary.triggers.find((x: Json) => x.triggerType === "audience_segment").id as string;
    const snapshotId = gw("workflows", "snapshots", "list", d.wf).data[0].id as string;
    const dir = playDir(t.f, ref);
    const put = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));
    put("snapshot.json", signRecord(t.f.root, { play: refString(ref), workflowId: d.wf, snapshotId, takenAt: new Date().toISOString(), estimatedCredits: null, triggerSettings: { [trigger]: { triggerType: "audience_segment" } }, draftNodes: Object.fromEntries(Object.entries(d.ids).map(([name, id]) => [id, { name, hash: "h" }])) }));
    put("prereqs.json", { triggers: [{ name: "new-members", need: "on-membership", type: "audience_segment", recordOrigin: "record" }], fields: [], audiences: [], records: [], external: [] });
    const rows = (gw("workflows", "test-data", "add", d.wf, "--trigger", trigger, "--rows", JSON.stringify([101, 201, 202].map((recordId) => ({ recordId })))).data as Json[]).map((r) => r.id as string);
    // One row first, then the rest, as Verify is told to.
    const runs = [rows.slice(0, 1), rows.slice(1)].flatMap((some) => {
      const answer = gw("workflows", "test-data", "run", d.wf, "--trigger", trigger, "--rows", some.join(","));
      return (answer.runs ? answer.runs.map((r: Json) => ({ rowId: r.rowId, runId: r.workflowRunId })) : answer.data.map((r: Json) => ({ rowId: r.row.id, runId: r.run.id }))) as { rowId: string; runId: string }[];
    });
    const done = runs.map(({ runId }) => (gw("workflows", "runs", "get", runId, "--nodes").nodes as Json[]).filter((n) => n.status === "completed").map((n) => n.nodeName as string));
    const assertion = { statement: "Accounts known to be in Salesforce get as far as the handoff", kind: "deterministic", evidence: "runs steps", tool: "gw clay workflows test-data run", pathNode };
    put("contract.json", { schema: "greenware.contract/v1", play: refString(ref), assertions: ["A1", "A2", "A3"].map((id) => ({ id, ...assertion })) });
    put("verification.json", { snapshotId, realRecordsTested: 3, runs, verdicts: [
      { id: "A1", status: "passed", nodeId: d.ids[pathNode], rowIds: rows, evidence: "runs steps" }, { id: "A2", status: "unverified", evidence: "x" }, { id: "A3", status: "unverified", evidence: "x" },
    ] });
    return { done, errors: (await verifyRunEvidence(t.f, loadPlay(t.f, ref))).join("\n") };
  } finally {
    RECORDS.companies.splice(-known.length);
  }
}

test("Verify can pass the known-accounts assertion at the live-run check, and never at the write behind it", async () => {
  const atCheck = await verified("Live run? Create account task");
  expect(atCheck.errors).toBe("");
  // Every row got as far as the check, and none reached the write.
  for (const names of atCheck.done) expect(names.filter((n) => n.startsWith("Live run?") || n.startsWith("Test run:") || ENDS.includes(n)).sort()).toEqual(["Live run? Create account task", "Test run: nothing written"]);
  // What Spec used to ask for: the same runs can't prove the handoff step itself.
  t.cleanup(); t = tempFactory();
  expect((await verified("Create account task")).errors).toContain("A1 cites 0 distinct verified real rows");
  // The check is real: with the constant flipped, the same rows do reach the write.
  t.cleanup(); t = tempFactory();
  const live = routing({ runMode: "live" });
  expect(live.run("kite.example")[0]!.done).toEqual(["Create account task"]);
});

test("stage agents get the same graph: the page's section is in the knowledge folder, word for word", () => {
  // They can read only the knowledge copied into their play, never the cookbook.
  const section = page.slice(page.indexOf("## The graph\n"), page.indexOf("## What a test run shows\n")).trim();
  expect(readFileSync(join(PACKAGE_ROOT, "knowledge", "synthesis", "07-handoffs-graph.md"), "utf8")).toContain(section);
});

test("a failed lookup stops the run, whatever onNodeFailure says: it never reads as a company the CRM doesn't know", () => {
  // Without its quotes the query is one Salesforce can't read: a step set up wrong, which Clay's help says still fails the run.
  const broken = (soql: string) => soql.replace(/'(%@?\{\{domain_soql\}\}%?)'/, "{{domain_soql}}");
  for (const onNodeFailure of [undefined, "continue_empty"]) for (const [setting, soql, name, next] of [["accounts", ACCOUNTS, "Find accounts", "Pick the account"], ["contacts", CONTACTS, "Find contacts there", "Find leads by email"], ["emailLeads", EMAIL_LEADS, "Find leads by email", "Who is known there"]] as const) {
    const [run] = routing({ ...(onNodeFailure ? { onNodeFailure } : {}), [setting]: broken(soql) }).run("initech.example");
    expect([name, run!.status, run!.done, run!.at(name).status, run!.at(next).status]).toEqual([name, "failed", [], "failed", "skipped"]);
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
  expect(pick({ success: true, result: null }).output).toMatchObject({ route: "none", reason: "" });
  expect(pick(list()).output.route).toBe("none");
  for (const [found, why] of [[{}, "gave no answer"], [{ success: false, result: null }, "gave no answer"], [{ success: true, result: { rows: [one("acme.com")] } }, "another shape"], [{ success: true, result: [one("acme.com")] }, "another shape"]] as const) expect([found, pick(found)]).toEqual([found, expect.objectContaining({ status: "failed", error: expect.stringContaining(why) })]);
  // A record without the field the check reads is a wrong query, not a wrong company.
  expect(pick(list({ Id: "001000000000001AAA", Name: "Acme" })).status).toBe("failed");
  // Whole hosts (field lesson 13), in whatever form the CRM holds them.
  for (const [website, route] of [["https://www.acme.com/en?x=1", "owner"], ["ACME.com:443", "owner"], ["shop.acme.com", "hold"], ["Acme (acme.com)", "hold"], ["notacme.com", "none"], ["acme.com.br", "none"], ["https://acme.com.evil.org", "none"], ["https://www.facebook.com/acme.com", "none"],
    // A front page is the company. Any other page may be someone else's, as etsy.com/shop/tinycandles is not Etsy.
    ["https://acme.com/", "owner"], ["acme.com/en-us/", "owner"], ["acme.com/index.html#top", "owner"], ["https://www.acme.com/shop/tinycandles", "hold"], ["acme.com/search?q=tiny", "hold"], ["acme.com/@tiny", "hold"], ["acme.com//shop", "hold"]] as const) expect([website, pick(list(one(website))).output.route]).toEqual([website, route]);
  // Two records, one of them unreadable: a person looks.
  expect(pick(list(one("acme.com"), one("see acme.com", { Id: "001000000000002AAA", Name: "Acme Two" }))).output).toMatchObject({ route: "hold", check: "Acme (001000000000001AAA), Acme Two (001000000000002AAA)" });
  expect(pick(list(...Array.from({ length: 7 }, (_, i) => one("acme.com", { Id: `00100000000000${i}AAA` })))).output.check).toMatch(/004AAA\) and 2 more$/);
  // firm.in is an ending many Indian companies share, and no list here says so: their records are held, never merged.
  expect(step("Pick the account", { found: list(one("https://www.patel.firm.in")), domain: "firm.in" }).output).toMatchObject({ route: "hold", reason: expect.stringContaining("close to this domain") });
  const known = (contacts: unknown, leads: unknown) => step("Who is known there", { contacts, leads, new_owner: OWNER_ID });
  expect(known({}, list()).error).toContain("gave no answer");
  expect(known(list(), {}).error).toContain("gave no answer");
  // A contact is held even when Clay leaves its blank fields out.
  expect(known(list({ Id: "003000000000001AAA", Email: "a@acme.com" }), list()).output).toMatchObject({ route: "hold", check: "contact a@acme.com (003000000000001AAA), on no account" });

  const clean = (domain: string) => step("Clean the domain", { domain }).output.domain;
  // What a query gets is escaped, by the one function every text value goes through.
  const escaped = Bun.spawnSync(["python3", "-I", "-c", `${SHARED}\nimport sys\nprint(soql(sys.argv[1]))`, "O'Neil \\ Sons"]).stdout.toString().trim();
  expect(escaped).toBe("O\\'Neil \\\\ Sons");
  expect(["HTTPS://WWW.Acme.co.uk", "othercompany.co.il", "acme.com.br", "acme.io", "firm.in"].map(clean)).toEqual(["acme.co.uk", "othercompany.co.il", "acme.com.br", "acme.io", "firm.in"]);
  const held = ["about.gitlab.com", "co.uk", "acme", "10.0.0.1", "a@acme.com", "-acme.com", "yahoo.co.uk", "acme.myshopify.com", "acme.asso.fr", "acme.firm.in", "acme.pages.dev", "web.app", "squarespace.com", "netlify.app", "uk.com", "acme.com?x=1", "50%.com", "a_c.com"];
  expect(held.map((domain) => [domain, clean(domain)])).toEqual(held.map((domain) => [domain, ""]));
  expect(step("Lead created?", { made: { success: true, result: { recordId: "00QSIM000000001AAA" } } })).toMatchObject({ status: "failed", error: expect.stringContaining("no lead Id came back") });
});

test("a message that was not sent leaves no marker, even in a workflow that continues past a failed step", () => {
  // Sam's Slack account is deactivated: Slack turns this one message down.
  const tell = tool("slack-send-message-to-dm", { recipientType: lit("email"), recipient: lit("sam.idris@demo.example"), summary: ref("{{reason}}") });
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

test("every write of the recording reaches outside Clay, and no lookup does", () => {
  const WRITES = ["add-lead-to-campaign", "create-object", "google-sheets-add-row-v2", "hubspot-create-association", "hubspot-create-object", "outreach-create-task", "send-message-to-channel-botname", "slack-send-message-to-dm", "update-object", "upsert-object"];
  expect(recording.actions.filter((a) => actionReach(a.packageId, a.actionKey).reach === "outside").map((a) => a.actionKey).sort()).toEqual(WRITES);
});

test("the graph tests end to end up to its live-run checks: no stop, every branch decided, and nothing leaves Clay (ORCHID-752)", () => {
  const play = createPlay(t.f, "acme", "Route to reps");
  const client = loadClient(t.f, "acme");
  const o = { factory: t.f, client, play, stage: "verify" as const, mode: "twin" as const };
  const verify = (...args: string[]) => {
    const r = clayx(args, o);
    return { code: r.exitCode, json: r.json as Json, error: r.exitCode ? (JSON.parse(r.stderr).error as Json) : undefined };
  };
  const owned = (runMode?: string) => {
    const d = routing(runMode === undefined ? {} : { runMode });
    addResource(t.f, client, { kind: "workflow", id: d.wf, name: "Handoff", createdAt: "x", stage: "build", play: refString(play), workspaceId: client.clayWorkspaceId!, mode: "twin" });
    const rows = (...domains: string[]) => (verify("workflows", "test-data", "add", d.wf, "--rows", JSON.stringify(domains.map((domain) => ({ inputs: { domain, company: "New Company", new_owner: OWNER_ID, record: "101", told: "" } })))).json.data as Json[]).map((r) => r.id as string);
    return { ...d, rows };
  };
  const calls = () => (existsSync(outsideCallsPath(t.f.root)) ? readFileSync(outsideCallsPath(t.f.root), "utf8").trim().split("\n") : []);
  const writes = ["Create account task", "Create lead task", "Create lead", "Tell the team"];

  const d = owned("test");
  // One domain for each way a row can end: an account, an open lead, a stranger, one to hold, one already handled.
  const cases: [string, string][] = [["northwind.example", "Create account task"], ["fernwood.example", "Create lead task"], ["bolt.example", "Create lead"], ["globex.example", "Tell the team"], ["larkspur.example", "Already handed over"]];
  const rows = d.rows(...cases.map(([domain]) => domain));
  // One row at a time, as a new draft whose cost isn't known yet is tested.
  const runs = rows.map((row) => {
    const started = verify("workflows", "test-data", "run", d.wf, "--rows", row);
    expect(started.error).toBeUndefined();
    const id = started.json.data[0].run.id as string;
    for (let i = 0; i < 10 && verify("workflows", "runs", "get", id).json.status === "running"; i++);
    return verify("workflows", "runs", "get", id, "--verbose").json;
  });
  for (const [i, [domain, end]] of cases.entries()) {
    const status = (name: string) => (runs[i]!.nodes as Json[]).find((n) => n.nodeName === name)?.status;
    // The step before the write decided it would run, and the check stopped it there.
    const reached = writes.includes(end) ? `Live run? ${end}` : end;
    expect([domain, runs[i]!.status, status(reached), status("Test run: nothing written")]).toEqual([domain, "completed", "completed", writes.includes(end) ? "completed" : "skipped"]);
    for (const write of [...writes, "Create task for the new lead", "Mark as told"]) expect([domain, write, status(write)]).toEqual([domain, write, "skipped"]);
  }
  expect(calls()).toEqual([]);

  // As printed, with no check, the same call is refused and names all five writes.
  const bare = owned();
  const refused = verify("workflows", "test-data", "run", bare.wf, "--rows", bare.rows("northwind.example")[0]!);
  expect(refused.error!.code).toBe("test_writes_outside");
  expect(refused.error!.details.outsideSteps.map((s: Json) => s.name).sort()).toEqual([...writes, "Create task for the new lead"].sort());
  expect(calls()).toEqual([]);
});

test("the edit that opens the graph's live-run checks is one-way: everything it lets through can't be taken back (ORCHID-752)", () => {
  const d = routing({ runMode: "test" });
  const graph = clay("workflows", "graph", "get", d.wf, "--mode", "full");
  const before = stepsBefore(graph.nodes, graph.summary.edges)!;
  const nodes = Object.fromEntries((graph.nodes as Json[]).map((n) => [n.id, { name: n.name, ...nodeFacts(n), from: before.get(n.id) ?? [] }]));
  const [edit] = parseGoLive('- node "Set run mode" mergeInputMappingConfig.run_mode.value: "test" → "live"').edits;
  expect(editDoor(edit!, nodes).door).toBe("one-way");
  // Every other edit that feeds a write is too, such as the pin of the domain it searches for.
  const [query] = parseGoLive('- node "Find accounts" tools.0.inputMappingConfig.soql_query.expression: "a" → "b"').edits;
  expect(editDoor(query!, nodes).door).toBe("one-way");
});

/** The five steps the page says a plan keeps behind its live-run check. */
const OUTSIDE = ["Create account task", "Create lead task", "Create lead", "Create task for the new lead", "Tell the team"];
/** The draft Build would leave: each step outside Clay behind a rules route on `run_mode` = live, which a merge fixes at `mode`. */
function behindLiveCheck(graph: Json, start: string, mode: string): Json {
  const nodes = (graph.nodes as Json[]).flatMap((n) => {
    if (!OUTSIDE.includes(n.name)) return [n];
    const gate = `gate-${n.id}`;
    return [
      { id: gate, name: `Live run? ${n.name}`, nodeType: "conditional", conditionalMode: "rules", incomingEdges: n.incomingEdges, inputSchema: inputs({ run_mode: pin("mode", "$.run_mode") }), rulesConditionalConfig: { rules: [{ id: "live", name: "live", condition: { type: "BinOp", ...is("run_mode", "live") } }] } },
      { ...n, incomingEdges: [{ sourceNodeId: gate, ruleId: "live" }] },
    ];
  });
  nodes.push({ id: "mode", name: "Set run mode", nodeType: "merge", incomingEdges: [{ sourceNodeId: start }], mergeInputMappingConfig: { run_mode: lit(mode) } });
  // Only the connections each step lists itself: the graph's other lists still hold the ones from before.
  return { ...graph, edges: [], nodes: nodes.map(({ outgoingEdges, ...n }) => n), summary: { ...graph.summary, edges: [] } };
}

test("a test of the graph may not run its five writes unless a live-run check holds them; its lookups never count as writes (ORCHID-739)", () => {
  const d = routing();
  const graph = clay("workflows", "graph", "get", d.wf, "--mode", "full");
  const facts = { switches: [], readOnly: [], client: "acme", play: "p", read: () => undefined };
  const names = (g: Json) => draftWrites(g, null, facts).map((w) => [w.name, w.kind]).sort();
  const outside = OUTSIDE.map((n) => [n, "sends"]);
  expect(names(graph)).toEqual([...outside, ["Mark as told", "saves"]].sort());
  const refused = ungatedWrites(graph, facts, false);
  expect(refused).toHaveLength(5);
  for (const n of OUTSIDE) expect(refused.filter((x) => x.startsWith(`The draft's step "${n}" writes or sends outside Clay (`))).toHaveLength(1);
  // On a signal the events are invented, so the Audiences mark counts too.
  expect(ungatedWrites(graph, facts, true)).toHaveLength(6);

  const held = behindLiveCheck(graph, d.start, "test");
  expect(names(held)).toEqual([]);
  expect([ungatedWrites(held, facts, false), ungatedWrites(held, facts, true)]).toEqual([[], []]);
  // Every real action of the recording, alone in a draft: one that writes is known to, and a lookup never counts.
  for (const a of recording.actions) {
    const alone = { summary: { workflowId: "wf_1", triggers: [{ id: "tr" }], edges: [] }, nodes: [{ id: "n", name: "Step", nodeType: "tool", tools: tool(a.actionKey, {}), incomingEdges: [{ sourceNodeId: "tr" }] }] };
    expect([a.actionKey, names(alone)]).toEqual([a.actionKey, actionReach(a.packageId, a.actionKey).reach === "outside" ? [["Step", "sends"]] : []]);
  }
  // The same draft with the check fixed at live is what golive.md leaves behind: a test of it would write.
  expect(ungatedWrites(behindLiveCheck(graph, d.start, "live"), facts, false)).toHaveLength(5);
});

test("each lookup answers from the simulated records, and null when nothing matches", () => {
  const user = { Id: OWNER_ID, Email: "riley.novak@demo.example", IsActive: true };
  const cases: [string, Json, Json, unknown][] = [
    // Lookup, what finds something, what it finds, what finds nothing.
    ["salesforce-lookup-record-v2", { object_type: "User", "dynamicFields|Email": "riley.novak@demo.example" }, { records: [user], totalSize: 1 }, { "dynamicFields|Email": "nobody@demo.example" }],
    ["salesforce-lookup-by-id", { object_type: "User", "dynamicFields|recordId": OWNER_ID }, user, { "dynamicFields|recordId": "005SIM000000009AAA" }],
    ["salesforce-lookup-via-soql", { soql_query: `SELECT Id, Email, IsActive FROM User WHERE Id = '${OWNER_ID}'` }, { records: [user] }, { soql_query: "SELECT Id FROM Account WHERE Website LIKE '%initech.example%'" }],
    ["hubspot-lookup-object", { objectTypeId: "0-2", "fields|domain": "shop.northwind.example" }, { results: [{ properties: { hubspot_owner_id: "9001" } }] }, { includeSubdomains: true }],
    ["hubspot-lookup-object", { objectTypeId: "0-1", "fields|hs_email_domain": "cobalt.example" }, { results: [{ id: "8201", properties: { email: "jo@cobalt.example" } }] }, { "fields|hs_email_domain": "initech.example" }],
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
    // A search or enrichment says it is simulated either way; only a shape Clay doesn't declare is called the simulator's own.
    const assumption = got.output.simulatorAssumption as string | undefined;
    expect([key, assumption?.startsWith("Simulated: ") ?? false]).toEqual([key, /^(?:cpj-|find-company)/.test(key)]);
    expect([key, assumption?.includes("Clay declares no output") ?? false]).toEqual([key, !declared.length]);
    const paths = (v: unknown, at: string): string[] => (Array.isArray(v) ? v.flatMap((x) => paths(x, at)) : typeof v === "object" && v !== null ? Object.entries(v).flatMap(([k, x]) => [at ? `${at}.${k}` : k, ...paths(x, at ? `${at}.${k}` : k)]) : []);
    if (declared.length) expect(paths(got.result, "").filter((p) => !declared.some((d) => d === p || d.startsWith(`${p}.`)))).toEqual([]);
  }
  expect(one("cpj-find-lists-of-people-v2", { company_identifier: "northwind.example", limit: 2 }).result).toMatchObject({ people: [{ name: "Ada Park" }], peopleCount: 1 });
  expect(one("cpj-enrich-company-v2", { company_identifier: "northwind.example" }).result).toMatchObject({ name: "Northwind", domain: "northwind.example", employee_count: 180 });
});

test("SOQL answers what a routing play needs, reads names in any case, and refuses the rest", () => {
  const good: [string, number][] = [
    ["select id, name from account where website like '%NORTHWIND.example' limit 1", 1],
    ["SELECT Id FROM Account WHERE OwnerId IN ('005SIM000000001', '005SIM000000002AAA') AND Name IN ('Northwind', 'Globex', 'Harbor Goods')", 2],
    ["SELECT Id FROM Contact WHERE Email = 'ada@northwind.example' AND Account.Name != 'Globex'", 1],
    // `_` is one character, and repeated `%` are one: this pattern once took 19 seconds.
    ["SELECT Id FROM Account WHERE Name LIKE 'N_rthw_nd'", 1], ["SELECT Id FROM Account WHERE Name LIKE 'Gl%ob%x'", 1],
    [`SELECT Id, Owner.Name FROM Opportunity WHERE IsWon = true AND Amount = 48000`, 1],
    ["SELECT Id FROM Lead WHERE Company LIKE 'Fernwood%' AND IsConverted = false AND Email = null", 1],
  ];
  // One level of IN (SELECT …), by the reference's own rules: every won deal here is on Northwind or Globex.
  const won = "(SELECT AccountId FROM Opportunity WHERE IsWon = true)";
  const held = (where: string) => query(`SELECT Id, Name FROM Account WHERE Name IN ('Northwind', 'Globex', 'Harbor Goods') AND ${where}`).result?.records.map((r: Json) => r.Name) ?? [];
  const customers = query("SELECT Account.Name FROM Opportunity WHERE IsWon = true").result.records.map((r: Json) => r.Account.Name) as string[];
  const three = ["Northwind", "Globex", "Harbor Goods"];
  expect([held(`Id IN ${won}`), held(`Id NOT IN ${won}`)]).toEqual([three.filter((x) => customers.includes(x)), three.filter((x) => !customers.includes(x))]);
  expect(held(`Id NOT IN ${won}`)).toContain("Harbor Goods");
  expect([held(`Id IN (SELECT AccountId FROM Opportunity WHERE Amount < 0)`), held(`Id NOT IN (SELECT AccountId FROM Opportunity WHERE Amount < 0)`)]).toEqual([[], three]);
  expect(query("SELECT Id FROM Task WHERE WhoId IN (SELECT Id FROM Lead WHERE Company = 'Tidewater')").result.totalSize).toBe(1);
  // A blank on either side: what the reference doesn't settle is said, and only where a record turns on it.
  const noa = "SELECT Id FROM Contact WHERE Email = 'noa@solo.example' AND AccountId";
  expect(query(`${noa} IN ${won}`)).toMatchObject({ status: "completed", result: null });
  const kept = query(`${noa} NOT IN ${won}`);
  expect([kept.result.totalSize, kept.output.simulatorAssumption]).toEqual([1, expect.stringContaining("ASSUMED: AccountId NOT IN (SELECT …) keeps a record with no AccountId")]);
  expect(query(`SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Contact)`).output.simulatorAssumption).toContain("ASSUMED: a blank AccountId on Contact leaves nothing out of Id NOT IN (SELECT …)");
  expect(query(`SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Contact WHERE AccountId != null)`).output.simulatorAssumption).not.toContain("ASSUMED: ");
  // A date literal inside says what it assumed too.
  expect(query("SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Opportunity WHERE CloseDate = LAST_N_DAYS:3)").output.simulatorAssumption).toContain("LAST_N_DAYS is worked out in UTC");
  for (const [soql, count] of good) {
    const got = query(soql);
    expect([soql, got.error, got.result?.totalSize]).toEqual([soql, "", count]);
  }
  const began = performance.now();
  for (const slow of [`${"%".repeat(40)}!`, `${"%a".repeat(40)}!`, `${"%_".repeat(40)}!`]) expect(query(`SELECT Id FROM Account WHERE Website LIKE '${slow}'`)).toMatchObject({ status: "completed", result: null });
  expect(performance.now() - began).toBeLessThan(10_000);
  for (const [soql, why] of [
    ["SELECT COUNT() FROM Account", "does not model COUNT()"], ["SELECT Id FROM Opportunity ORDER BY StageName", "does not model the order of StageName"], ["SELECT Id FROM Opportunity WHERE CloseDate = THIS_FISCAL_QUARTER", "does not model THIS_FISCAL_QUARTER"],
    ["SELECT Id FROM Case", "does not model the Salesforce object"], ["SELECT Id, Tier__c FROM Account", "does not model the field Tier__c"], ["SELECT Id FROM Task WHERE Status = TODAY", "INVALID_FIELD: Status holds text"],
    ["SELECT Id FROM Account WHERE Name = 'O'Brien'", "MALFORMED_QUERY: a quoted value is not closed"], ["SELECT Id FROM Account WHERE OwnerId = ''", "does not model OwnerId = '', an ID that is empty"], ["SELECT Id FROM Account WHERE Website LIKE '%%'", "matches every record"],
    ["SELECT Id FROM User WHERE IsActive = 'true'", "IsActive holds true or false, and the query compares it with the text 'true'"],
    // What a subquery asks for that isn't held here is named, and what Salesforce refuses in one is refused.
    ["SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Case)", 'does not model the Salesforce object "Case"'], ["SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Opportunity WHERE Tier__c = 'A')", "does not model the field Tier__c on Opportunity"],
    ["SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Opportunity GROUP BY AccountId)", "does not model GROUP BY"], ["SELECT Id, (SELECT Id FROM Contacts) FROM Account", "does not model a subquery in SELECT"], ["SELECT Id FROM Account WHERE NOT Id IN (SELECT AccountId FROM Contact)", "to write as NOT IN (SELECT …)"],
    ["SELECT Id FROM Lead WHERE Id NOT IN (SELECT WhoId FROM Task)", "MALFORMED_QUERY: a subquery in WHERE can't read Task"], ["SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact WHERE Email LIKE '%%')", "matches every record"],
    // A query that isn't one, or has something around it.
    [" ", "MALFORMED_QUERY: the query is empty"], ['"SELECT Id FROM Account"', 'MALFORMED_QUERY: the query starts with "\\"SELECT Id FROM Account\\"", where SELECT belongs'], ["FIND {Acme} IN ALL FIELDS RETURNING Account(Id)", 'MALFORMED_QUERY: the query starts with "FIND {Acme}'],
    ...["'SELECT Id FROM Account'", "```sql\nSELECT Id FROM Account\n```", "(SELECT Id FROM Account)", "-- all\nSELECT Id FROM Account", "FROM Account", ";", "UPDATE Account SET Name = 'x'"].map((q) => [q, "where SELECT belongs"] as const),
    // Names every JavaScript object has are no Salesforce name.
    ["SELECT constructor.name FROM Account", "does not model constructor.name"], ["SELECT __proto__.Id FROM Account", "does not model __proto__.Id"], ["SELECT Id, __proto__ FROM Account", "does not model the field __proto__"],
    ["SELECT Id FROM constructor", "does not model the Salesforce object"], ["SELECT Id FROM Account WHERE Name = constructor", "\"constructor\" is not in quotes"],
  ] as const) expect([soql, query(soql)]).toEqual([soql, expect.objectContaining({ status: "failed", error: expect.stringContaining(why) })]);
});

test("an object bound where an action takes one value fails the step, and says which input", () => {
  const record = { Email: "ada@northwind.example" };
  const odd = { toString: 1 };
  for (const [key, values, input] of [
    ["salesforce-lookup-via-soql", { soql_query: record }, "soql_query"], ["salesforce-lookup-via-soql", { soql_query: odd }, "soql_query"], ["salesforce-lookup-record-v2", { object_type: "Contact", "dynamicFields|Email": odd }, "dynamicFields|Email"], ["salesforce-lookup-record-v2", { object_type: "Contact", "dynamicFields|Email": [record] }, "dynamicFields|Email"],
    ["create-object", { object_type: "Task", "object_fields|Subject": "Call", "object_fields|OwnerId": odd }, "object_fields|OwnerId"], ["update-object", { object_type: "Task", recordId: odd, "object_fields|Subject": "Call" }, "recordId"],
    ["hubspot-find-owner", { email: odd }, "email"], ["hubspot-lookup-object", { objectTypeId: "0-2", "fields|domain": odd }, "fields|domain"], ["hubspot-create-object", { objectTypeId: "0-27", "fields|hs_task_subject": "Call", "fields|hubspot_owner_id": odd }, "fields|hubspot_owner_id"],
    ["slack-lookup-user-by-email", { email: odd }, "email"], ["slack-send-message-to-dm", { recipientType: "email", recipient: odd, summary: "hi" }, "recipient"], ["slack-send-message-to-dm", { recipientType: "email", recipient: "riley.novak@demo.example", summary: odd }, "summary"],
  ] as const) expect([key, input, one(key, values)]).toEqual([key, input, expect.objectContaining({ status: "failed", error: expect.stringContaining(`${input} is given `) })]);
  // A written field that isn't an ID may hold anything.
  expect(one("create-object", { object_type: "Task", "object_fields|Subject": "Call", "object_fields|OwnerId": OWNER_ID, "object_fields|Description": record }).status).toBe("completed");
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
    ["create-object", { ...unowned, "object_fields|Owner": OWNER_ID }, "Bind the Id as object_fields|OwnerId"], ["create-object", { ...task, "object_fields|who.Id": "00QSIM000000001AAA" }, "Bind the Id as object_fields|WhoId"],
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
