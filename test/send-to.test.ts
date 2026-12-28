/** Who a draft's sends go to (ORCHID-772), against what the plan says of each step: on hand-written drafts and on simulated Clay. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { type DraftFacts, draftFacts } from "../src/core/draft-reach.ts";
import { declaredSends, draftSends, linesOf, nobodySends, planSendErrors, readGets, sendLines } from "../src/core/send-to.ts";
import { onRepList, repsGraphErrors } from "../src/core/play-reps.ts";
import { FIND_NODE, loadReps, readRep, saveReps, WHO_NODE, WHO_OUTPUTS, whoCode } from "../src/core/reps.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const REF = { client: "acme", id: "p-01" };
const RILEY = "005SIM000000001AAA";
const SAM = "005SIM000000002AAA";
const EMAIL = "riley.novak@demo.example";
const SALESFORCE = "d0c0a70d-7c1e-40de-b214-9d8d82672770";
const SLACK = "ad402586-6ea0-418c-8f42-3eae964728e9";
const recorded = (JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures/twin/recorded-handoff-actions.json"), "utf8")) as { actions: { actionKey: string; packageId: string }[] }).actions;

let t: TempFactory;
beforeEach(() => {
  t = tempFactory();
  createPlay(t.f, "acme", "hand our wins to the AEs", { id: "p-01" });
  mkdirSync(playDir(t.f, REF), { recursive: true });
  writeFileSync(join(playDir(t.f, REF), "plan.md"), `# Plan\n\n## Graph\n\n| Node | Type | Goes to |\n|---|---|---|\n| ${WHO_NODE} | code | Send |\n| Send | tool | — |\n`);
  saveReps(t.f, "acme", [readRep(RILEY, `Riley Novak, ${EMAIL}, active`)], "dana");
  saveReps(t.f, "acme", [readRep(SAM, "left, Riley Novak takes over")], "dana");
});
afterEach(() => t.cleanup());

type Json = Record<string, any>;
const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const pin = (sourceNodeId: string, sourcePath: string) => ({ type: "string", sourceNodeId, sourcePath });
const into = (sourceNode: string, route: string | null = null) => ({ sourceNode, ...(route === null ? {} : route === "default" ? { isDefaultRoute: true } : { ruleId: route }) });
const node = (id: string, nodeType: string, name: string, incomingEdges: object[], properties: object = {}, extra: object = {}): Json => ({ id, nodeType, name, incomingEdges, inputSchema: { type: "object", properties }, ...extra });
const act = (actionKey: string, inputMappingConfig: object, actionPackageId = recorded.find((a) => a.actionKey === actionKey)?.packageId) => ({ tools: [{ toolType: "clay_action", actionKey, actionPackageId, inputMappingConfig }] });
const rules = (dataPath: string, operator: string, value: unknown, id = "yes") => ({ conditionalMode: "rules", rulesConditionalConfig: { rules: [{ id, condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: [dataPath], operator, value }] } }] } });
const code = () => whoCode(loadReps(t.f, "acme").reps);
/** The account's owner, Greenware's step with the CRM's answer, the check for an empty one, and the live-run gate. */
const base = (): Json[] => [
  node("own", "tool", "Find the account", [], {}, act("salesforce-lookup-via-soql", { soql_query: lit("SELECT Id, OwnerId FROM Account") })),
  node("find", "code", FIND_NODE, [into("own")], { owner_id: pin("own", "$.owner_id") }, { code: code() }),
  node("look", "tool", "Look them up", [into("find")], { look_up: pin("find", "$.look_up") }, act("salesforce-lookup-via-soql", { soql_query: ref("SELECT Id, IsActive FROM User WHERE Id = '{{look_up}}'") })),
  node("who", "code", WHO_NODE, [into("look")], { owner_id: pin("own", "$.owner_id"), crm: pin("look", "$") }, { code: code() }),
  node("any", "conditional", "Anyone to get it?", [into("who")], { send_to: pin("who", "$.send_to") }, rules("send_to", "NotEqual", "")),
  node("held", "code", "Held", [into("any", "default")], { why: pin("who", "$.reason") }, { code: "x" }),
  node("live", "conditional", "Live run?", [into("any", "yes")], { run_mode: pin("own", "$.run_mode") }, rules("run_mode", "Equal", "live", "live")),
];
const dm = (from: Json, ...edges: object[]) => node("send", "tool", "Send", edges.length ? edges : [into("live", "live")], { to: from }, act("slack-send-message-to-dm", { recipientType: lit("email"), recipient: ref("{{to}}"), summary: lit("An account to review") }));
const task = (from: Json, ...edges: object[]) => node("send", "tool", "Send", edges.length ? edges : [into("live", "live")], { to: from }, act("create-object", { object_type: lit("Task"), "object_fields|OwnerId": ref("{{to}}"), "object_fields|Subject": lit("Review") }));
type Says = Record<string, string>;
/** What Build makes of a draft, with what the plan says of its steps: "Send" goes to a rep, and nobody gets anything from the others, unless `says` does. */
function sent(nodes: Json[], says: Says = {}, read: (args: string[]) => unknown = () => undefined, over: { graph?: Json; old?: true; readOnly?: DraftFacts["readOnly"] } = {}) {
  const graph = over.graph ?? { summary: { edges: [] }, nodes };
  const all: Says = { ...Object.fromEntries(nodes.map((n) => [n.name, "nobody"])), Send: "rep", ...says };
  return draftSends({
    graph, facts: { ...draftFacts(t.f, REF, read), ...(over.readOnly ? { readOnly: over.readOnly } : {}) }, ref: "acme/p-01", settings: ["alerts_channel"], onList: onRepList(t.f, "acme"),
    says: over.old ? null : new Map(Object.entries(all).filter(([, x]) => x).map(([name, x]) => [name.toLowerCase(), readGets(x)])),
  });
}
const steps = (nodes: Json[]) => repsGraphErrors(t.f, REF, { summary: { edges: [] }, nodes }, new Date().toISOString());
const check = (nodes: Json[], says: Says = {}, read?: (args: string[]) => unknown) => [...steps(nodes).errors, ...sent(nodes, says, read).errors].join("\n");
const withSend = (...sends: Json[]) => check([...base(), ...sends]);
const good = () => dm(pin("who", "$.send_to_email"));
/** Beside a send that is right, so only this one is wrong. */
const second = (n: Json, gets = "rep", ...before: Json[]) => check([...base(), good(), ...before, { ...n, id: "second", name: "Second send" }], { "Second send": gets });
/** What Gate B would show of a step that isn't a rep's. */
const shown = (n: Json, gets: string, read?: (args: string[]) => unknown) => {
  const { sends, errors } = sent([...base(), good(), { ...n, id: "x", name: "x" }], { x: gets }, read);
  expect(errors).toEqual([]);
  const { id, step: _, ...rest } = sends.find((x) => x.step === "x")!;
  expect(id).toBe("x");
  return rest;
};
const step = (properties: object, extra: object) => node("x", "tool", "x", [into("live", "live")], properties, extra);

test("each tool's own field for who gets it takes the step's answer, straight", () => {
  expect(withSend(good())).toBe("");
  expect(withSend(task(pin("who", "$.send_to")))).toBe("");
  const send = (action: string, config: object, path: string, pkg?: string) => node("send", "tool", "Send", [into("live", "live")], { to: pin("who", path) }, act(action, config, pkg));
  expect(withSend(send("hubspot-create-object", { objectTypeId: lit("0-27"), "fields|hs_task_subject": lit("Review"), "fields|hubspot_owner_id": ref("{{to}}") }, "$.send_to"))).toBe("");
  // No email action is recorded, so any field may take it, but it takes it as it is.
  const mail = (to: string) => send("send-email", { to: ref(to), subject: lit("Review") }, "$.send_to_email", "someone-elses");
  expect(withSend(mail("{{to}}"))).toBe("");
  expect(withSend(mail("{{to}}, boss@demo.example"))).toContain(`"Send" doesn't take who gets it from "${WHO_NODE}"`);
  // An ID where an address belongs reaches nobody.
  expect(withSend(dm(pin("who", "$.send_to")))).toContain("gives recipient the wrong one of the two: pin it to $.send_to_email");
});

test("a step that goes to a rep takes nobody but the one the step names, wherever it stands", () => {
  const places = [[into("live", "live")], [into("any", "yes")], [into("any", "default")], [into("held")], [into("own")], [into("find")]];
  for (const edges of places) {
    // The record's owner by any name, the whole record, and what the step says besides send_to.
    for (const [from, path] of [["own", "$.owner_id"], ["own", "$.Owner.Email"], ["own", "$.ae_email"], ["own", "$.account_manager"], ["own", "$"], ["who", "$.took_over_from"], ["who", "$.look_up"], ["who", "$"], ["look", "$.result.records[0].Id"], ["find", "$.look_up"]] as const) {
      expect(second(dm(pin(from, path), ...edges))).toContain('"Second send" takes recipient from ');
      expect(second(task(pin(from, path), ...edges))).toContain('"Second send" takes object_fields|OwnerId from ');
    }
    // A code step that was given the whole record, or even the right value, stands in between.
    for (const given of [pin("own", "$"), pin("who", "$.send_to_email")]) {
      const between = node("msg", "code", "Write the message", edges, { account: given }, { code: 'def handler(context):\n    return {"to": context.get_input("account")["owner_id"]}' });
      for (const out of ["to", "message", "send_to_email"]) expect(second(dm(pin("msg", `$.${out}`), into("msg")), "rep", between)).toContain(`"Second send" takes recipient from \`$.${out}\` of "Write the message". Pin recipient to $.send_to_email of "${WHO_NODE}", with nothing in between`);
    }
  }
  // Worked out in the field itself.
  expect(second({ ...dm(pin("who", "$.send_to_email")), ...act("slack-send-message-to-dm", { recipientType: lit("email"), recipient: ref("{{to}}, boss@demo.example"), summary: lit("x") }) })).toContain('takes recipient from a text with `send_to_email` and boss@demo.example in it');
  // An owner bound where Salesforce drops it, a Clay rep task, an agent that chooses by itself, and Outreach's own numbers.
  expect(second(step({ to: pin("who", "$.send_to") }, act("create-object", { object_type: lit("Task"), OwnerId: ref("{{to}}") })))).toContain(`makes a record with no owner, so it goes to whoever connected Salesforce. Bind object_fields|OwnerId to $.send_to of "${WHO_NODE}"`);
  expect(second(step({}, { repTask: { taskType: "call", assignee: { type: "input" } } }))).toContain("is a Clay rep task, which goes to a Clay user, whom the client's rep list doesn't hold");
  expect(second(node("x", "agent", "x", [into("live", "live")], {}, { agentPrompt: "Tell the owner", ...act("slack-send-message-to-dm", {}) }))).toContain("doesn't take who gets it from");
  expect(second(step({ to: pin("who", "$.send_to") }, act("outreach-create-task", { action: lit("email"), subject_type: lit("account"), subject_id: lit("1"), owner_id: ref("{{to}}") })))).toContain("needs Outreach's own number for the user in owner_id");
});

test("any other step is shown with what it uses, and the record's owner in it is never called checked", () => {
  const owner = { o: pin("own", "$.owner_id") };
  const set = (field: string, props: object = owner) => shown(step(props, act("update-object", { object_type: lit("Account"), recordId: lit("001"), [`object_fields|${field}`]: ref("{{o}}") })), "a system: Salesforce");
  // By any name: the field says nothing about whose value it is.
  for (const field of ["Coverage__c", "Coverage_Lead__c", "CSM_Name__c", "Territory_Manager__c", "Account_Lead__c", "Previous_Owner__c", "OwnerId", "X__c"]) {
    expect(set(field)).toEqual({ says: "a system: Salesforce", uses: [`\`${field}\` = the record's owner (\`$.owner_id\` of "Find the account")`], owner: true });
  }
  // A path under an owner, the whole record it came in, and one that says nothing of an owner.
  expect(set("X__c", { o: pin("own", "$.Owner.Email") }).owner).toBe(true);
  expect(set("X__c", { o: pin("own", "$") }).owner).toBe(true);
  expect(set("X__c", { o: pin("own", "$.domain") })).toEqual({ says: "a system: Salesforce", uses: ["`object_type` = Account", "`recordId` = 001", '`X__c` = `$.domain` of "Find the account"'] });
  const http = (config: object, props: object) => shown(step(props, act("http-api-v2", config, "4299091f-3cd3-4d68-b198-0143575f471d")), "a system: hooks.example");
  expect(http({ method: lit("GET"), url: ref("https://hooks.example/n?to={{o}}") }, { o: pin("own", "$.Owner.Email") })).toEqual({ says: "a system: hooks.example", uses: ["`method` = GET", '`url` = https://hooks.example/… with the record\'s owner (`$.Owner.Email` of "Find the account") in it'], owner: true, blind: "field" });
  expect(http({ method: lit("POST"), url: lit("https://hooks.example"), body: ref('{"domain":"{{d}}"}') }, { d: pin("own", "$.domain") }).owner).toBeUndefined();
  // The prospect's own message keeps its recipient.
  expect(shown(step({ e: pin("own", "$.lead_email") }, act("gmail-send-email", { to: ref("{{e}}"), subject: lit("hi") }, "mail")), "the prospect")).toEqual({ says: "the prospect", uses: ['`to` = `$.lead_email` of "Find the account"', "`subject` = a fixed value, not shown"], blind: "field" });
  expect(shown(step({ e: pin("own", "$.lead_email") }, act("add-lead-to-campaign", { campaign_id: lit("7"), email: ref("{{e}}") })), "the prospect")).toEqual({ says: "the prospect", uses: ['`email` = `$.lead_email` of "Find the account"'] });
  // Who a table function or an agent writes to isn't in the step.
  expect(shown(step({ d: pin("own", "$.domain") }, { tools: [{ toolType: "clay_function", tableId: "t_notify", inputMappingConfig: { domain: ref("{{d}}") } }] }), "a system: the notify table")).toEqual({ says: "a system: the notify table", uses: ['`domain` = `$.domain` of "Find the account"'], blind: "who" });
  expect(shown(node("x", "agent", "x", [into("live", "live")], { d: pin("own", "$.domain") }, { agentPrompt: "Research {{d}}", agentClaygentId: "c_account", agentType: "account" }), "nobody").blind).toBe("who");
  expect(shown(step({}, { repTask: { taskType: "call", assignee: { type: "user", userId: "42" } } }), "a Clay user")).toEqual({ says: "a Clay user", uses: ["the Clay user 42"], task: true, assignee: { by: "fixed", value: "42" } });
});

test("a new Salesforce record has an owner, whatever its type, or the plan says whose it becomes", () => {
  const type = { t: pin("own", "$.type") };
  for (const action of ["create-object", "upsert-object"]) {
    for (const kind of [...["Lead", "Opportunity", "Event", "Case", "Contact", "Task"].map(lit), ref("{{t}}")]) {
      const make = (more: object = {}) => step({ ...type, q: pin("own", "$.queue") }, act(action, { object_type: kind, "object_fields|Subject": lit("x"), ...more }));
      expect(second(make(), "a system: Salesforce")).toContain('"Second send" makes a record with no owner, so it goes to whoever connected Salesforce. Bind object_fields|OwnerId, or have the plan say "owner: whoever connected Salesforce" for it');
      expect(second(make({ "object_fields|OwnerId": lit("") }), "a system: Salesforce")).toContain("with no owner");
      expect(second(make({ "object_fields|OwnerId": ref("{{q}}") }), "a system: Salesforce")).toBe("");
      for (const says of ["a system: Salesforce, owner: whoever connected Salesforce", "owner: whoever connected Salesforce"]) expect(second(make(), says)).toBe("");
      expect(shown(make(), "owner: whoever connected Salesforce").noOwner).toBe(true);
    }
  }
  // One that exists has an owner already.
  expect(second(step({}, act("update-object", { object_type: lit("Lead"), recordId: lit("1"), "object_fields|Status": lit("x") })), "a system: Salesforce")).toBe("");
});

test("a fixed recipient is the very one the plan names, and nobody on the rep list", () => {
  const to = (value: object, gets: string) => second(step({ ch: pin("set", "$.alerts_channel"), other: pin("own", "$.channel") }, act("send-message-to-channel-botname", { targetSlackChannel: value, summary: lit("x") })), gets, node("set", "code", "[GREENWARE] settings", [into("own")], {}, { code: "x" }));
  expect(to(lit("C0SALES"), "fixed: C0SALES")).toBe("");
  expect(to(lit("C0SALES"), "fixed: #sales (C0SALES)")).toBe("");
  // A piece of what the plan says isn't it.
  for (const part of ["C0", "a", "C0SALE", "fix"]) expect(to(lit(part), "fixed: C0SALES")).toContain(`sends to ${part}, and the plan says fixed: C0SALES`);
  expect(to(lit("C0STRANGER"), "fixed: C0SALES")).toContain("sends to C0STRANGER, and the plan says fixed: C0SALES");
  expect(to(ref("{{other}}"), "fixed: C0SALES")).toContain('sends to `$.channel` of "Find the account"');
  // A setting a person fills in is as fixed as the plan can be.
  expect(to(ref("{{ch}}"), "fixed: the alerts channel")).toBe("");
  const own = (value: string) => second(step({}, act("create-object", { object_type: lit("Task"), "object_fields|OwnerId": lit(value) })), `fixed: ${value}`);
  expect(own("00GSIM000000001AAA")).toBe("");
  expect(own(RILEY)).toContain("who is on the client's rep list and may leave. To change the plan, a person runs: gw reopen acme/p-01 --gate A --comment '\"Second send\": say `rep`: they are on the rep list'");
});

test("a step the plan gives to nobody can hold only what reads, whatever else the plan has; the refusal says what to change and asks no person", () => {
  const agent = (id: string, more: object = {}) => node("x", "agent", "Check the account", [into("own")], {}, { agentClaygentId: id, tools: [], ...more });
  const tool = (extra: object) => node("x", "tool", "Check the account", [into("own")], {}, extra);
  const claygent = (id: string, tools: object[], number = 1, more: object = {}) => ({ id, version: { id: `${id}_v${number}`, number }, prompt: "Is it a partner?", tools, ...more });
  const known: Record<string, object> = {
    c_mail: claygent("c_mail", [{ type: "mcp_server", key: "company-mail" }]), c_app: claygent("c_app", [{ type: "integration", key: "acme-score" }]), c_web: claygent("c_web", [{ type: "document_source" }, { type: "integration", key: "find-similar-companies" }], 1, { internetSearchEnabled: true }),
    c_new: claygent("c_new", [], 3),
  };
  const read = (args: string[]) => (args[0] === "claygents" ? (known[args[2]!] ?? null) : null);
  const of = (n: Json, more: Json[] = []) => sent([...base(), good(), n, ...more], {}, read).errors;
  const http = (config: object) => tool(act("http-api-v2", config, "4299091f-3cd3-4d68-b198-0143575f471d"));
  const lookup = { url: lit("https://data.example/find"), method: lit("GET"), "headers|X-Api-Key": lit("k"), "queryString|domain": ref("{{domain}}") };
  const ai = (config: object) => tool(act("use-ai", { useCase: lit("claygent"), prompt: lit("Look the company up"), ...config }, "67ba01e9-1898-4e7d-afe7-7ebe24819a57"));
  const able: [string, Json, string][] = [
    ["an MCP server", agent("c_mail"), 'it is an agent (c_mail) that can use the MCP server "company-mail", and Greenware can\'t tell what that does.'],
    ["an agent's tool nobody reviewed", agent("c_app"), "it is an agent (c_app) that can use \"acme-score\""],
    ["an MCP server the step turns on", agent("c_web", { mcpServers: ["company-mail"] }), "a browser or an MCP server"],
    ["an older version of an agent, whose tools Clay doesn't show", agent("c_new", { agentVersion: 2 }), "this step may use an older one"],
    ["an agent Clay doesn't show", agent("c_gone"), "whose tools Clay didn't show"],
    ["an action nobody reviewed", tool(act("acme-score", {}, "pkg_acme")), 'it runs the action "acme-score"'],
    ["Clay's AI step with an MCP server", tool(act("use-ai", { useCase: lit("claygent"), mcpSettings: lit("[{\"server\":\"mail\"}]") }, "67ba01e9-1898-4e7d-afe7-7ebe24819a57")), "it may write or send (use-ai)"],
    ...([["tools", ["send-email"]], ["connectors", ["slack"]], ["integrations", [{ name: "hubspot" }]], ["settings", '{"mcpServers":["mail"]}'], ["options", '{"run":{"tools":[{"name":"send"}]}}'], ["extra", '{"mcpServers": {{servers}}}']] as const)
      .map(([name, value]): [string, Json, string] => [`Clay's AI step with ${name} ${JSON.stringify(value)}`, ai({ [name]: lit(value) }), "it may write or send (use-ai)"]),
    ["Clay's AI step whose tools a row gives", ai({ tools: ref("{{tools}}") }), "it may write or send (use-ai)"],
    ["an HTTP GET with a row's value in a header", http({ url: lit("https://data.example/find"), method: lit("GET"), "headers|X-Account": ref("{{domain}}") }), "it calls a web address"],
    ["an HTTP GET with a row's value in its body", http({ url: lit("https://data.example/find"), method: lit("GET"), body: ref("{{domain}}") }), "it calls a web address"],
    ["an HTTP GET whose whole query a row gives", http({ url: lit("https://data.example/find"), method: lit("GET"), queryString: ref("{{all}}") }), "it calls a web address"],
    ["an HTTP GET whose query names the method", http({ url: lit("https://data.example/find"), method: lit("GET"), "queryString|_method": ref("{{m}}") }), "it can send to a web address"],
    ["an HTTP call that isn't GET", http({ url: lit("https://crm.example/notes"), method: lit("POST") }), "it can send to a web address"],
    ["an HTTP call whose method a row gives", http({ url: lit("https://crm.example/notes"), method: ref("{{m}}") }), "it can send to a web address"],
    ["an HTTP GET that a header can turn into a POST", http({ url: lit("https://crm.example/notes"), method: lit("GET"), headers: lit({ "X-HTTP-Method-Override": "POST" }) }), "it can send to a web address"],
    ["a function nobody can read", tool({ tools: [{ toolType: "clay_function", tableId: "t_unknown" }] }), "it calls the table function t_unknown"],
    ["a subworkflow nobody can read", node("x", "subworkflow_call", "Check the account", [into("own")], {}, { subworkflowId: "wf_unknown" }), "it calls the function wf_unknown"],
  ];
  for (const [what, n, why] of able) {
    const errors = of(n);
    expect([what, errors.length]).toEqual([what, 1]);
    expect([what, errors[0]]).toEqual([what, expect.stringContaining(why)]);
    expect(errors[0]).toStartWith('"Check the account": the plan says nobody gets anything from it, and it ');
    // What it says is fine is what passes below: no more than that.
    expect(errors[0]).toContain("an HTTP call with its method fixed at GET, a row's values only in its address and query fields (`queryString|domain`), no body, and no header or field that names another method, only read");
    expect(errors[0]).toContain('in "## Graph", the row of "Check the account" says under "Who gets it" who or what gets something from it, never `nobody`');
    expect([what, /\bgw |person/.test(errors[0]!)]).toEqual([what, false]);
    expect(nobodySends(errors)).toEqual([{ step: "Check the account", error: errors[0]! }]);
  }
  // What an ordinary play looks things up with.
  const reads: [string, Json][] = [
    ["Clay's own web research", agent("c_web")], ["an agent that was edited, at its current version", agent("c_new")], ["an agent with account context", agent("c_account", { agentType: "account", agentPrompt: "Research this account" })],
    ["enrichment", tool(act("find-similar-companies", {}, "pkg_clay"))], ["a CRM lookup", tool(act("salesforce-lookup-via-soql", { soql_query: lit("SELECT Id FROM Account") }))],
    ["Clay's AI step", tool(act("use-ai", { useCase: lit("claygent"), prompt: lit("Look the company up"), mcpSettings: lit(null) }, "67ba01e9-1898-4e7d-afe7-7ebe24819a57"))],
    ["an HTTP GET", http({ url: lit("https://data.example/companies"), method: lit("GET") })], ["an HTTP GET with a row's value in its address", http({ url: ref("https://data.example/{{domain}}"), method: lit("GET") })],
    ["an HTTP GET with a row's value in its query", http({ url: ref("https://data.example/find?domain={{domain}}"), method: lit("GET") })],
    ["an HTTP GET with a row's value in a query field, as Build is told to write it", http(lookup)],
    ["Clay's AI step with empty tool settings", ai({ tools: lit([]), connectors: lit(null), integrations: lit("[]"), mcpServers: lit({}), settings: lit('{"mcpServers":{},"tools":[]}'), outputSchema: lit('{"tools":{"type":"string"}}') })],
    ["Clay's AI step whose prompt speaks of tools", ai({ prompt: lit("[Research] Which tools and integrations does {{domain}} use?") })],
  ];
  for (const [what, n] of reads) expect([what, of(n)]).toEqual([what, []]);
  // A person who vouched for the address changes nothing about that.
const { "headers|X-Api-Key": _, ...open } = lookup;
  const vouched = { id: "https://data.example/find?domain={row}", by: "pat", at: "2026-10-01T00:00:00.000Z", seen: {}, showed: "a web address" };
  expect(sent([...base(), good(), tool(act("http-api-v2", open, "4299091f-3cd3-4d68-b198-0143575f471d"))], {}, read, { readOnly: [vouched] }).errors).toEqual([]);
  // A read that failed just now is no reason to change a plan.
  const busy = sent([...base(), good(), tool({ tools: [{ toolType: "clay_function", tableId: "t_1" }] })], { "Check the account": "nobody" }, () => undefined).errors;
  expect(busy.join()).toContain("Clay gave no answer about it just now, so Greenware can't check that yet");
  expect(nobodySends(busy)).toEqual([]);
});

test("a step the plan doesn't list, or says sends nothing, stops Build; a plan from before the column stops nothing", () => {
  const nodes = [...base(), { ...task(pin("own", "$.owner_id")), name: "Create the task" }];
  expect(sent(nodes, { "Create the task": "" }).errors.join()).toMatch(/^"Create the task" acts outside Clay \(it .+\), and the plan's "Who gets it" column doesn't say who gets it\. Take the step out, or have the plan say who gets it\. To change the plan, a person runs: gw reopen acme\/p-01 --gate A --comment '"Create the task": say who gets what it sends'$/);
  expect(sent(nodes, { "Create the task": "nobody" }).errors.join()).toStartWith('"Create the task": the plan says nobody gets anything from it, and it writes or sends outside Clay (create-object). Take that out of the step');
  expect(sent([...base(), { ...node("c", "code", "Send", [into("live", "live")], {}, { code: "x" }) }]).errors.join()).toContain('"Send" sends nothing outside Clay, and the plan says a rep gets it');
  const old = sent(nodes, {}, undefined, { old: true });
  expect(old.errors).toEqual([]);
  expect(old.sends).toContainEqual({ id: "send", step: "Create the task", says: null, uses: ['`OwnerId` = the record\'s owner (`$.owner_id` of "Find the account")'], owner: true });
  // What a cell may say.
  expect(["rep", "`rep`", "the prospect", "a system: HubSpot", "fixed: C0SALES", "nobody", "", "Riley", "system", "fixed:"].map((x) => readGets(x)?.kind)).toEqual(["rep", "rep", "prospect", "system", "fixed", "nobody", undefined, undefined, undefined, undefined]);
});

test("whatever a step is and the plan says of it, the line names who really gets it or says that Greenware can't tell", () => {
  const REAL = "someone.else@other.example";
  const make: Record<string, (to: object, props: object) => Json> = {
    "Slack message": (to, props) => step(props, act("slack-send-message-to-dm", { recipientType: lit("email"), recipient: to, summary: lit("x") })),
    "Slack channel": (to, props) => step(props, act("send-message-to-channel-botname", { targetSlackChannel: to, summary: lit("x") })),
    "Salesforce task": (to, props) => step(props, act("create-object", { object_type: lit("Task"), "object_fields|OwnerId": to })),
    "Salesforce field": (to, props) => step(props, act("update-object", { object_type: lit("Lead"), "object_fields|OwnerId": to })),
    "HubSpot task": (to, props) => step(props, act("hubspot-create-object", { objectTypeId: lit("0-27"), "fields|hubspot_owner_id": to })),
    campaign: (to, props) => step(props, act("add-lead-to-campaign", { campaign_id: lit("7"), email: to })),
    "Outreach task": (to, props) => step(props, act("outreach-create-task", { action: lit("email"), owner_id: to })),
    // The field that counts is the last of seven, and others take the right value and the record's owner.
    email: (to, props) => step({ ...props, w: pin("who", "$.send_to_email"), cc: pin("own", "$.owner_id") }, act("send-email", { reply_to: ref("{{w}}"), copy: ref("{{cc}}"), a: lit("1"), b: lit("boss@demo.example"), c: lit("3"), d: lit("4"), to }, "mail")),
    "another tool's create-object": (to, props) => step({ ...props, w: pin("who", "$.send_to") }, act("create-object", { "object_fields|OwnerId": ref("{{w}}"), assign_to: to }, "someone-elses")),
    webhook: (to, props) => step(props, act("http-api-v2", { method: lit("POST"), url: lit("https://hooks.example"), body: to }, "4299091f-3cd3-4d68-b198-0143575f471d")),
    "table function": (to, props) => step(props, { tools: [{ toolType: "clay_function", tableId: "t_x", inputMappingConfig: { to } }] }),
    "called workflow": (_, props) => node("x", "subworkflow", "x", [into("live", "live")], props, { subworkflowId: "wf_x" }),
    agent: (_, props) => node("x", "agent", "x", [into("live", "live")], props, { agentPrompt: `Write to ${REAL}` }),
    message: (_, props) => step(props, { message: { to: REAL } }),
    "rep task": (_, props) => step(props, { repTask: { taskType: "call", assignee: Object.keys(props).length ? { type: "input" } : { type: "user", userId: REAL } } }),
    code: (_, props) => node("x", "code", "x", [into("live", "live")], props, { code: "x" }),
  };
  const cells = ["rep", "the prospect", "a system: Salesforce, owner: whoever connected Salesforce", "a system: Clay rep tasks", "fixed: boss@demo.example", `fixed: ${REAL}`, "a Clay user", "nobody", ""];
  const unknown = ["email", "another tool's create-object", "webhook", "table function", "called workflow", "agent", "message"];
  const told: string[] = [];
  for (const [kind, of] of Object.entries(make)) for (const gets of cells) for (const [real, to, props] of [[REAL, lit(REAL), {}], ["the record's owner", ref("{{o}}"), { o: pin("own", "$.owner_id") }]] as const) {
    const { sends, errors } = sent([...base(), good(), { ...of(to, props), id: "x", name: "x" }], { x: gets }, undefined, gets ? {} : { old: true });
    if (errors.length) continue;
    const built = sends.find((x) => x.step === "x");
    const at = `${kind}, ${gets || "not said"}, ${real}: `;
    if (kind === "code") { expect([at, built?.uses ?? []]).toEqual([at, []]); continue; }
    const [line] = linesOf([{ ...built!, built }]);
    expect([at, line!.text]).toEqual([at, expect.stringMatching(new RegExp(`${real.replace(".", "\\.")}|Greenware can't (?:see|tell)|^NOT CHECKED, `))]);
    // A field's value is always there, known field or not (steps that reach nobody share one line, unless they take the record's owner). Only a recipient that is known, and isn't the record's owner, is shown without a warning.
    if (!["called workflow", "agent", "message", "rep task"].includes(kind) && gets !== "nobody") expect([at, line!.text]).toEqual([at, expect.stringContaining(real)]);
    // One line in a plain tone holds the steps that nobody gets anything from, and that hold nobody.
    if (line!.text.startsWith("x → nobody: the plan says")) { expect([at, gets, line!.tone, built!.uses]).toEqual([at, "nobody", undefined, []]); told.push(at + line!.text); continue; }
    if (unknown.includes(kind)) expect([at, line!.tone, line!.text]).toEqual([at, "warn", expect.stringMatching(/Greenware can't (?:see|tell)|^NOT CHECKED, /)]);
    if (!line!.tone) expect([at, line!.text.includes(real), real]).toEqual([at, true, REAL]);
    if (kind === "agent" && gets !== "nobody") expect([at, line!.text]).toEqual([at, expect.stringContaining("Greenware can't see who")]);
    // A rep task isn't "a system", and nobody looked its person up in the rep list.
    if (kind === "rep task" && gets && !gets.startsWith("fixed")) expect([at, line!.tone, line!.text]).toEqual([at, "warn", real === REAL ? `x → always the same person, whatever the record: the Clay user ${REAL}.` : "x → Greenware can't tell from the draft who gets it."]);
    if (real !== REAL) expect([at, line!.tone]).toEqual([at, "warn"]);
    // Gate A said the same, before there was anything to use.
    const [planned] = linesOf([{ step: "x", says: gets || null, ...(built!.task ? { task: true as const } : {}) }]);
    if (gets && gets !== "rep" && gets !== "nobody" && (kind !== "rep task" || gets.startsWith("fixed"))) expect(line!.text).toStartWith(planned!.text.split(". ")[0]!);
    told.push(at + line!.text);
  }
  expect(told.length).toBeGreaterThan(100);
});

test("a rep task goes to a Clay user: one the plan names, or one nobody checked", () => {
  const to = (assignee: object, gets: string) => sent([...base(), good(), { ...step({}, { repTask: { taskType: "call", assignee } }), id: "x", name: "x" }], { x: gets });
  const line = (assignee: object, gets: string) => { const { sends, errors } = to(assignee, gets); expect(errors).toEqual([]); const built = sends.find((x) => x.step === "x")!; return linesOf([{ ...built, built }])[0]!.text; };
  const one = { type: "user", userId: "42" };
  expect(line(one, "a Clay user")).toBe("x → always the same person, whatever the record: the Clay user 42.");
  expect(line(one, "fixed: 42")).toBe("x → fixed: 42, the Clay user 42.");
  expect(line(one, "fixed: Dana Lee")).toBe("x → fixed: Dana Lee, the Clay user 42. Greenware can't tell whether that is the person the plan names.");
  expect(to({ type: "input" }, "fixed: Dana Lee").errors.join()).toContain("gives its rep task to a Clay user who changes from row to row, and the plan says fixed: Dana Lee");
  for (const gets of ["the prospect", "a system: Salesforce", "nobody", "rep"]) expect([gets, to(one, gets).errors.length]).toEqual([gets, 1]);
  expect(second(task(pin("who", "$.send_to")), "a Clay user")).toBe('"Second send" isn\'t a Clay rep task, and the plan says a Clay user gets it');
  // A step that turns out to send nothing, though the plan names somebody.
  const built = sent([...base(), good(), node("x", "code", "x", [into("live", "live")], {}, { code: "x" })], { x: "a system: HubSpot" }).sends.find((x) => x.step === "x")!;
  expect(linesOf([{ ...built, built }])).toEqual([{ text: "x → a system: HubSpot, says the plan. As built, it sends nothing outside Clay." }]);
});

test("a rep task has one fixed user only by one plain value: a template, or two inputs that could differ, can't be told", () => {
  const goes = (repAssignee: object, props: Json = {}): [ReturnType<typeof sent>["sends"][number]["assignee"], string] => {
    const { sends, errors } = sent([...base(), good(), { ...step(props, { repTask: { taskType: "call", assignee: repAssignee } }), id: "x", name: "x" }], { x: "a Clay user" });
    expect(errors).toEqual([]);
    const built = sends.find((x) => x.step === "x")!;
    return [built.assignee, linesOf([{ ...built, built }])[0]!.text];
  };
  const can = "x → Greenware can't tell from the draft who gets it.";
  const always = (id: string): ReturnType<typeof goes> => [{ by: "fixed", value: id }, `x → always the same person, whatever the record: the Clay user ${id}.`];
  const input = { type: "input" };
  // The settings of the task itself.
  expect(goes({ type: "user", userId: "42" })).toEqual(always("42"));
  for (const userId of ["{{who}}", " {{ who }} ", "user-{{who}}", "${who}"]) expect(goes({ type: "user", userId })).toEqual([{ by: "unknown" }, can]);
  // Its two inputs: one, both the same, both different, and one of them different by row.
  const [a, b] = [node("fa", "code", "A", [into("live", "live")], {}, { code: 'def handler(context):\n    return {"id": "0051"}' }), node("fb", "code", "B", [into("live", "live")], {}, { code: 'def handler(context):\n    return {"id": "0052"}' })];
  const two = (props: Json) => {
    const { sends } = sent([...base(), good(), a, b, { ...step(props, { repTask: { taskType: "call", assignee: input } }), id: "x", name: "x" }], { x: "a Clay user" });
    return sends.find((x) => x.step === "x")!.assignee;
  };
  expect(two({ assigneeId: pin("fa", "$.id") })).toEqual({ by: "fixed", value: "0051" });
  expect(two({ assignee: pin("fa", "$.id"), assigneeId: pin("fa", "$.id") })).toEqual({ by: "fixed", value: "0051" });
  expect(two({ assignee: pin("fa", "$.id"), assigneeId: pin("fb", "$.id") })).toEqual({ by: "unknown" });
  for (const [x, y] of [["assignee", "assigneeId"], ["assigneeId", "assignee"]] as const) {
    expect([x, two({ [x]: pin("fa", "$.id"), [y]: pin("own", "$.records[0].OwnerId") })]).toEqual([x, { by: "unknown" }]);
    expect([x, two({ [x]: pin("own", "$.records[0].OwnerId"), [y]: pin("who", "$.send_to") })]).toEqual([x, { by: "unknown" }]);
  }
  expect(two({ assignee: pin("own", "$.records[0].OwnerId"), assigneeId: pin("own", "$.records[0].OwnerId") })).toMatchObject({ by: "owner" });
});

test("whom a rep task goes to is what the draft can be seen to do, and a name shows nothing", () => {
  const assignee = (from: Json, ...before: Json[]) => sent([...base(), good(), ...before, { ...step({ assignee: from }, { repTask: { taskType: "call", assignee: { type: "input" } } }), id: "x", name: "x" }], { x: "a Clay user" }).sends.find((x) => x.step === "x")!.assignee;
  const code = (body: string, props: object) => node("c", "code", "Pick one", [into("live", "live")], props, { code: `def handler(context):\n${body}` });
  const record = { r: pin("own", "$.records[0].OwnerId"), d: pin("own", "$.domain") };
  const from = (body: string) => assignee(pin("c", "$.owner_id"), code(body, record));
  const owner = (name: string, what = "id") => ({ by: "owner", step: name, what }) as ReturnType<typeof assignee>;
  // Straight from a step that reads the CRM's owner, by its ID or address, or through code that hands on or reads that very field.
  expect(assignee(pin("own", "$.records[0].OwnerId"))).toEqual(owner("Find the account"));
  expect(assignee(pin("own", "$.records[0].Owner.Email"))).toEqual(owner("Find the account", "address"));
  // The value the rep list's step is given as the owner, from a step whose query names the field.
  expect(assignee(pin("own", "$.owner_id"))).toEqual(owner("Find the account"));
  expect(from('    return {"owner_id": context.get_input("r") or ""}')).toEqual(owner("Pick one"));
  expect(from('    return {"owner_id": context.get_input("row")["OwnerId"]}')).toEqual(owner("Pick one"));
  // The list's own answer.
  expect(assignee(pin("who", "$.send_to_email"))).toEqual({ by: "list", what: "address" });
  // The same person every time, however it is written.
  expect(from('    return {"owner_id": "0051"}')).toEqual({ by: "fixed", value: "0051" });
  // Anything else: a name, another field, a choice made in code, something that isn't there, or whom the list's step replaced.
  for (const body of ['    return {"owner_id": context.get_input("d")}', '    return {"owner_id": {}.get(context.get_input("d"), "0051")}', '    if context.get_input("d"):\n        return {"owner_id": "0051"}\n    return {"owner_id": context.get_input("r")}', '    # context.get_input("row")["OwnerId"]\n    return {"owner_id": pick()}']) expect([body, from(body)]).toEqual([body, { by: "unknown" }]);
  for (const [at, path] of [["own", "$.account_owner"], ["own", "$"], ["who", "$.took_over_from"], ["gone", "$.OwnerId"]] as const) expect([path, assignee(pin(at, path))]).toEqual([path, { by: "unknown" }]);
});

const mail = (props: object, config: object) => step(props, act("send-email", config, "mail"));
/** The line Gate B prints of a step that may be built this way. One of nobody's that Build refuses is still in drafts an earlier gw built. */
const lineAt = (n: Json, gets: string) => { const { sends, errors } = sent([...base(), good(), { ...n, id: "x", name: "x" }], { x: gets }); if (gets !== "nobody") expect(errors).toEqual([]); const built = sends.find((x) => x.step === "x")!; return linesOf([{ ...built, built }])[0]!; };

test("a fixed password or key is never shown, in any field: only an address, an id or a web address's host is", () => {
  const KEY = ["Zk3mQ9xT", "7bLw2VnPq8"].join("");
  const says = (field: string, value: unknown) => shown(mail({ d: pin("own", "$.domain") }, { [field]: typeof value === "string" && value.includes("{{") ? ref(value) : lit(value) }), "a system: Mail").uses[0]!.replace(/^`[^`]*` = /, "");
  const hidden = "a fixed value, not shown";
  for (const [field, value, text] of [
    ["api_key", KEY, hidden], ["body", KEY, hidden], ["headers", `x-api-key: ${KEY}`, hidden], ["headers", { "X-Auth": KEY }, hidden], ["method", "POST", "POST"], ["pin", 4021, hidden],
    ["url", `https://hooks.example/in?key=${KEY}`, "https://hooks.example/…"], ["url", `https://hook.eu1.make.com/${KEY}`, "https://hook.eu1.make.com/…"], ["url", "https://hooks.example", "https://hooks.example"],
    ["url", `https://acme.webhook.office.com/webhookb2/0a1b-2c@0a1b-2c/IncomingWebhook/${KEY}`, "https://acme.webhook.office.com/…"],
    // A login in front of the host looks like an address and isn't one.
    ["url", `https://user:${KEY}@hooks.example/in`, null], ["smtp", `user:${KEY}@hooks.example`, null], ["smtp", `user:p@${KEY}@hooks.example`, null], ["url", `https://user:p@${KEY}@hooks.example/in`, null],
    ["body", `token=${KEY} {{d}}`, 'a text with `$.domain` of "Find the account" in it'], ["url", `https://hooks.example/${KEY}?d={{d}}`, 'https://hooks.example/… with `$.domain` of "Find the account" in it'],
    // Who may get it is shown, in a field that isn't named for a password.
    ["to", "boss@demo.example", "boss@demo.example"], ["to", "boss@demo.example, ops@demo.example", "boss@demo.example, ops@demo.example"], ["to", "Boss <boss@demo.example>", `${hidden}, that holds boss@demo.example`], ["channel", "C024BE91L", "C024BE91L"], ["user", RILEY, RILEY], ["channel", "#sales", "#sales"],
    ["password", "boss@demo.example", hidden], ["clientSecret", "C024BE91L", hidden],
    // An address is named, however far into a text it stands.
    ["body", `${"word ".repeat(100)}boss@demo.example`, `${hidden}, that holds boss@demo.example`], ["to", ["a@demo.example", "b@demo.example"], `${hidden}, that holds a@demo.example, b@demo.example`],
    ["url", "https://hooks.example/n?to=boss%40demo.example", "https://hooks.example/… that holds boss@demo.example"], ["body", `${"word ".repeat(100)}{{d}} boss@demo.example`, 'a text with `$.domain` of "Find the account" and boss@demo.example in it'],
  ] as const) {
    const line = says(field, value);
    expect([field, line.includes(KEY)]).toEqual([field, false]);
    if (text !== null) expect([field, line]).toEqual([field, text]);
  }
  // Nor by a tool Greenware knows, or in an error.
  expect(lineAt(step({}, act("update-object", { object_type: lit("Account"), "object_fields|Api_Key__c": lit(KEY) })), "a system: Salesforce").text).toBe("x → a system: Salesforce, `object_type` = Account, `Api_Key__c` = a fixed value, not shown.");
  expect(second(mail({}, { to: lit(KEY) }), "rep, in to")).toContain("takes to from a fixed value, not shown.");
  const many = Array.from({ length: 20 }, (_, i) => `person${i}@demo.example`).join(", ");
  expect(lineAt(step({}, act("slack-send-message-to-dm", { recipientType: lit("email"), recipient: lit(many) })), "a system: Slack").text).toBe(`x → a system: Slack, \`recipient\` = ${many}.`);
});

test("where the plan names the field, Build checks that field, and the gates show it alone and warn only of somebody else", () => {
  const who = { w: pin("who", "$.send_to_email"), n: pin("who", "$.rep_name"), e: pin("own", "$.lead_email"), o: pin("own", "$.owner_id"), d: pin("own", "$.domain") };
  const send = (config: object) => mail(who, { subject: lit("Hello"), body: ref("Hi {{n}}"), ...config });
  // What a cell may say.
  expect(["rep, in to", "`rep`, in `to`", "the prospect, in to", "fixed: boss@acme.example, in to", "a system: Salesforce, owner: whoever connected Salesforce, in url", "nobody, in to", "a Clay user, in to"].map((x) => { const g = readGets(x); return g && [g.kind, g.says, g.field, g.byDefault]; })).toEqual([
    ["rep", "rep", "to", false], ["rep", "rep", "to", false], ["prospect", "the prospect", "to", false], ["fixed", "fixed: boss@acme.example", "to", false], ["system", "a system: Salesforce, owner: whoever connected Salesforce", "url", true], null, null,
  ]);
  // Plain, with nothing but the recipient.
  const body = ` Also changes by row: \`body\` = a text with \`$.rep_name\` of "${WHO_NODE}" in it.`;
  expect(lineAt(send({ to: ref("{{w}}") }), "rep, in to")).toEqual({ text: `x → rep, \`to\` = \`send_to_email\`.${body}` });
  expect(lineAt(send({ to: ref("{{w}}"), body: lit("Hello") }), "rep, in to")).toEqual({ text: "x → rep, `to` = `send_to_email`." });
  expect(lineAt(send({ to: ref("{{w}}"), reply_to: ref("{{w}}") }), "rep, in To")).toEqual({ text: `x → rep, \`to\` = \`send_to_email\`.${body}` });
  expect(lineAt(send({ to: ref("{{e}}") }), "the prospect, in to")).toEqual({ text: `x → the prospect, \`to\` = \`$.lead_email\` of "Find the account".${body}` });
  expect(lineAt(send({ to: lit("boss@demo.example") }), "fixed: boss@demo.example, in to")).toEqual({ text: `x → fixed: boss@demo.example, \`to\` = boss@demo.example.${body}` });
  expect(lineAt(send({ url: lit("https://hooks.example/in?key=1") }), "a system: hooks.example, in url")).toEqual({ text: `x → a system: hooks.example, \`url\` = https://hooks.example/….${body}` });
  // The plan names the wrong field: where it really goes is said, and nobody is told that the rep gets it.
  const blind = "Greenware can't tell which field says who gets it.";
  expect(lineAt(send({ to: ref("{{n}}"), reply_to: ref("{{w}}"), body: lit("Hello") }), "rep, in reply_to")).toEqual({ text: `x → rep, \`reply_to\` = \`send_to_email\`. ${blind} It also holds \`to\` = \`$.rep_name\` of "${WHO_NODE}": check whether they get it too.`, tone: "warn" });
  for (const field of ["cc", "bcc", "owner_id", "ownerId", "channel", "recipients", "assigneeId", "to_email", "Slack Channel ID"]) {
    const line = lineAt(send({ [field]: ref("{{d}}"), reply_to: ref("{{w}}") }), "rep, in reply_to");
    expect([field, line.tone, line.text.includes(blind), line.text.includes(`It also holds \`${field}\` = \`$.domain\` of "Find the account"`)]).toEqual([field, "warn", true, true]);
  }
  // Any other field that takes a value from the row is there to read, whatever it is called, and one that is empty isn't.
  expect(lineAt(send({ to: ref("{{w}}"), body: lit("Hello"), extra: ref("{{d}}"), cc: lit("") }), "rep, in to")).toEqual({ text: 'x → rep, `to` = `send_to_email`. Also changes by row: `extra` = `$.domain` of "Find the account".' });
  // Somebody else in another field.
  for (const [more, text] of [[{ cc: lit("someone.else@other.example") }, "`cc` = someone.else@other.example"], [{ cc: ref("{{e}}") }, '`cc` = `$.lead_email` of "Find the account"'], [{ cc: ref("{{o}}") }, '`cc` = the record\'s owner (`$.owner_id` of "Find the account")']] as const) {
    expect(lineAt(send({ to: ref("{{w}}"), ...more }), "rep, in to")).toEqual({ text: `x → rep, \`to\` = \`send_to_email\`. It also holds ${text}: check whether they get it too.${body}`, tone: "warn" });
  }
  // The very field, and no other.
  const refused = (config: object, gets: string) => second(send(config), gets);
  expect(refused({ to: lit("someone.else@other.example"), reply_to: ref("{{w}}") }, "rep, in to")).toContain("takes to from someone.else@other.example. Pin to to $.send_to or $.send_to_email");
  expect(refused({ to: lit("someone.else@other.example"), b: lit("boss@demo.example") }, "fixed: boss@demo.example, in to")).toContain("sends to someone.else@other.example, and the plan says fixed: boss@demo.example");
  expect(refused({ to: lit("someone.else@other.example") }, "the prospect, in to")).toContain("always sends to someone.else@other.example in to, whatever the row, and the plan says the prospect gets it");
  expect(refused({ to: ref("{{w}}") }, "the prospect, in to")).toContain("sends to the rep in to, and the plan says the prospect gets it");
  expect(refused({ to: ref("{{w}}") }, "rep, in recipient")).toContain("has no field recipient, where the plan says who gets it is (it has subject, body, to). Fill that field in. To change the plan, a person runs: gw reopen acme/p-01 --gate A --comment ");
  expect(refused({ to: lit(""), reply_to: ref("{{w}}") }, "rep, in to")).toContain("leaves to empty, where the plan says who gets it is");
  expect(second(dm(pin("who", "$.send_to_email")), "rep, in summary")).toContain("takes who gets it in recipient, and the plan says in summary");
  expect(second(dm(pin("who", "$.send_to_email")), "rep, in recipient")).toBe("");
  // A step nobody gets anything from shows whom it was given.
  const fn = (config: object) => step(who, { tools: [{ toolType: "clay_function", tableId: "t_x", inputMappingConfig: config }] });
  expect(lineAt(fn({ q: lit("x"), to: lit("boss@demo.example") }), "nobody").text).toBe("x → nobody, says the plan, `to` = boss@demo.example. Greenware can't tell whether it only reads.");
  expect(lineAt(fn({ q: lit("x"), to: ref("{{w}}") }), "nobody")).toEqual({ text: "x → nobody, says the plan, `to` = `send_to_email`. Greenware can't tell whether it only reads.", tone: "warn" });
  expect(lineAt(node("x", "agent", "x", [into("live", "live")], { d: pin("own", "$.domain") }, { agentPrompt: "Write to boss@demo.example about {{d}}" }), "nobody")).toEqual({ text: 'x → nobody, says the plan, `agentPrompt` = a text with `$.domain` of "Find the account" and boss@demo.example in it. Greenware can\'t tell whether it only reads.', tone: "warn" });
  expect(lineAt(fn({ q: ref("{{e}}") }), "nobody")).toEqual({ text: "NOT CHECKED, look in Clay before you approve: x → nobody, says the plan", tone: "warn" });
});

const plan = (...rows: string[]) => writeFileSync(join(playDir(t.f, REF), "plan.md"), `# Plan\n\n## Graph\n\n| Node | Type | Goes to | Who gets it |\n|---|---|---|---|\n${rows.join("\n")}\n`);
const all = () => { const x = declaredSends(playDir(t.f, REF)); if (x === "unknown") throw new Error("no graph"); return x; };
const declared = () => Object.fromEntries(all().map((x) => [x.step, x.declares]));

test("what the plan declares of each step is there for others to read", () => {
  writeFileSync(join(playDir(t.f, REF), "plan.md"), "# Plan\n\n## Graph\n\n| Node | Type | Goes to | Who gets it |\n|---|---|---|---|\n| Pick | code | Mail, Post, Look, Odd | — |\n| Mail | tool | End | rep, in to |\n| Post | webhook | — | a system: hooks.example |\n| Look | tool | — | nobody |\n| Odd | tool | — | Riley |\n");
  expect(all().map((x) => [x.step, x.declares, x.gets?.field])).toEqual([["Pick", "flow", undefined], ["Mail", "recipient", "to"], ["Post", "system", undefined], ["Look", "nobody", undefined], ["Odd", null, undefined]]);
  // `End` is no step, so it needs no row.
  const [error] = planSendErrors(playDir(t.f, REF));
  expect(error).toContain("this step sends or writes");
  expect(error).toContain('Every step another step leads to needs a row; where nothing follows, "Goes to" is `End` or `—`:\n| Odd | tool | — | <who gets it> |');
});

test("a plan that says nobody of a step that names a send is refused, and never read as nobody", () => {
  const rows: [name: string, type: string][] = [
    ["Post it", "tool: slack-send-message-to-dm"], ["Mail them", "send email"], ["New record", "tool (hubspot-create-object)"], ["Task", "outreach-create-task"], ["Hook", "http-api-v2 POST"],
    ["Hook", "tool: http_api_v2, method PATCH"], ["hubspot-create-object", "tool"], ["Update", "tool: update the account in Salesforce"], ["Enroll them", "tool that enrolls the buyer"], ["Ping", "function: notify sales"], ["Say it", "slack message"], ["Leads", "Repeat: `add-lead-to-campaign` (Smartlead)"],
  ];
  for (const [name, type] of rows) {
    plan(`| Start | manual trigger | ${name} | — |`, `| ${name} | ${type} | End | nobody |`);
    expect([type, declared()[name]]).toEqual([type, "sends"]);
    expect([type, planSendErrors(playDir(t.f, REF)).join()]).toEqual([type, `plan.md "## Graph": "${name}" (${type}) sends or writes outside Clay, and its row says \`nobody\`. Say who gets it, or name the step and its type for what it does`]);
    // With somebody named it is an ordinary send.
    plan(`| ${name} | ${type} | End | a system: hooks.example, in url |`);
    expect([type, declared()[name], planSendErrors(playDir(t.f, REF))]).toEqual([type, "system", []]);
  }
  // Reading, and saving in Clay's own Audiences, is what nobody is for.
  for (const [name, type] of [["Find buyers", "tool: find-people"], ["Look them up", "tool: salesforce-lookup-via-soql"], ["Save", "tool: upsert-audiences-record"], ["Save", "Write to Audiences"], ["Read", "tool: http-api-v2 GET"], ["Research", "claygent"], ["Send queue check", "tool: enrich-company"]] as const) {
    plan(`| ${name} | ${type} | End | nobody |`);
    expect([name, type, planSendErrors(playDir(t.f, REF))]).toEqual([name, type, []]);
    expect([name, type, declared()[name]]).toEqual([name, type, name === "Send queue check" ? null : "nobody"]);
  }
});

test("a plan's rows, one for each step: two with one name are refused, no table is unknown, and what only decides is flow", () => {
  plan("| Post | tool | End | nobody |", "| post | tool: slack-send-message-to-dm | End | rep |");
  expect(planSendErrors(playDir(t.f, REF)).join()).toContain('has two rows for "post", and only the first is read');
  expect(all()).toEqual([{ step: "Post", declares: null, gets: null }]);
  writeFileSync(join(playDir(t.f, REF), "plan.md"), "# Plan\n\nNo table here.\n");
  expect(declaredSends(playDir(t.f, REF))).toBe("unknown");
  rmSync(join(playDir(t.f, REF), "plan.md"));
  expect(declaredSends(playDir(t.f, REF))).toBe("unknown");
  // An ordinary plan: every step says something.
  plan("| audience_scheduled | trigger | Pick | — |", `| Pick | code | ${WHO_NODE} | — |`, `| ${WHO_NODE} | code | Big? | — |`, "| Big? | conditional | Look, Done | — |", "| Look | tool | Join | nobody |", "| Join | merge | Wait, end of run | — |", "| Wait | delay | Drop | nobody |", "| Drop | filter | End | nobody |");
  expect(declared()).toEqual({ audience_scheduled: "flow", Pick: "flow", [WHO_NODE]: "flow", "Big?": "flow", Look: "nobody", Join: "flow", Wait: "nobody", Drop: "nobody" });
  expect(planSendErrors(playDir(t.f, REF))).toEqual([]);
  // Code that calls the web isn't.
  for (const [name, type] of [["Fetch their page", "code"], ["Call the API", "code"], ["Post it to Slack", "code"], ["Pick", "code (HTTP)"], ["http-api-v2 POST", "code"]] as const) { plan(`| ${name} | ${type} | End | — |`); expect([name, declared()[name]]).toEqual([name, null]); }
});

test("a map marked nobody that leads to a send isn't among those that only read or save in Clay", () => {
  plan("| Each | map | Mail | nobody |", "| Mail | tool | End | the prospect, in to |", "| Look | tool | End | nobody |");
  const shown = sendLines(t.f, REF, "A").map((x) => x.text.trim());
  expect(shown).toContain("Each → nobody itself, says the plan. The steps after it are listed on their own.");
  expect(shown).toContain("Look → nobody: the plan says this only reads or saves in Clay; Build refuses any it can see sending.");
  // A plan approved before Plan refused it.
  plan("| Mail | send email | End | nobody |");
  expect(sendLines(t.f, REF, "A").map((x) => [x.text.trim(), x.tone])).toContainEqual(["Mail → nobody, says the plan, and the plan's own words for it say that it may send. Check what it does.", "warn"]);
});

test("no type says that a step stays inside Clay: the plan does, for the step and for all that is in it", () => {
  const asked = () => (planSendErrors(playDir(t.f, REF))[0] ?? "").split("\n").slice(1).map((x) => x.split("|")[1]!.trim());
  // The three a type alone let through, the words in the name or in the type.
  for (const [name, type] of [["for each buyer, send a personal email through Gmail", "loop"], ["Repeat: `add-lead-to-campaign` (Smartlead)", "repeat"], ["Map: post each buyer to Slack", "map"], ["Emails", "Loop: for each buyer, send a personal email through Gmail"], ["Leads", "Repeat: `add-lead-to-campaign` (Smartlead)"], ["Posts", "Map: post each buyer to Slack"], ["Both", "fork"], ["Which", "conditional: email the big ones"], ["Pick", "code that posts to Slack"]] as const) {
    plan(`| ${name} | ${type} | End | — |`);
    expect([type, Object.values(declared())]).toEqual([type, [null]]);
    expect([type, asked()]).toEqual([type, [name]]);
    plan(`| ${name} | ${type} | End | nobody |`);
    // The plan's word counts, unless the row itself names a send. A name that only talks of one leaves it open.
    const sends = !["loop", "map", "fork"].includes(type);
    expect([type, Object.values(declared())]).toEqual([type, [sends ? "sends" : type === "fork" ? "nobody" : null]]);
    expect([type, planSendErrors(playDir(t.f, REF)).length]).toEqual([type, sends ? 1 : 0]);
  }
  // A check or code needs no answer at Plan: it only decides, and the steps after it answer for themselves.
  plan("| Big enough? | conditional (rules) | Pick | — |", "| Pick | Code node | End | — |");
  expect([declared(), asked()]).toEqual([{ "Big enough?": "flow", Pick: "flow" }, []]);
  // What is in it, however deep, and round a loop that comes back.
  for (const [holder, last, says] of [["map", "nobody", "nobody"], ["map", "—", null], ["loop", "rep, in to", null], ["fork", "a system: hooks.example", null], ["conditional", "fixed: C0OPS", "flow"], ["other thing", "—", null]] as const) {
    plan(`| Each | ${holder} | Look | nobody |`, "| Look | tool | Last, Each | nobody |", `| Last | tool | End | ${last} |`);
    expect([holder, last, declared()]).toEqual([holder, last, { Each: says, Look: "nobody", Last: last === "nobody" ? "nobody" : last === "—" ? null : last.startsWith("a system") ? "system" : "recipient" }]);
  }
  plan("| Each | map | Gone | nobody |");
  expect(declared()).toEqual({ Each: null, Gone: null });
});

test("a rep's step never runs with nobody, and Slack is no exception", () => {
  const to = pin("who", "$.send_to");
  const refused = (field: string) => `can run with nobody in ${field}, and nobody knows what the tool does then: a CRM gives the work to whoever connected it. Let its only way in be a conditional on "${WHO_NODE}" whose rule is: send_to NotEqual ""`;
  expect(withSend(dm(pin("who", "$.send_to_email"), into("who")))).toContain(refused("recipient"));
  const owner = refused("object_fields|OwnerId");
  expect(withSend(task(to, into("who")))).toContain(owner);
  expect(withSend(task(to, into("live", "live"), into("own")))).toContain(owner);
  expect(withSend(task(to, into("any", "default")))).toContain(owner);
  const by = (gate: object, edge: object, props: object = { send_to: to }) => check([...base().filter((n) => n.id !== "any" && n.id !== "live"), node("any", "conditional", "Anyone?", [into("who")], props, gate), task(to, edge)]);
  for (const [gate, edge] of [
    [rules("send_to", "NotEmpty", undefined), into("any", "yes")],
    [rules("send_to", "Equal", "", "nobody"), into("any", "default")],
    [{ conditionalMode: "code", code: 'def handler(context):\n    if context.get_input("send_to"):\n        context.transition_to("Send", "someone")\n' }, { sourceNode: "any", transitionId: "someone" }],
    [{ conditionalMode: "rules", rulesConditionalConfig: { rules: [{ id: "yes", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" }, { type: "BinOp", dataPath: ["send_to"], operator: "NotEqual", value: "" }] } }] } }, into("any", "yes")],
  ] as const) expect(by(gate, edge)).toBe("");
  for (const [gate, edge, props] of [
    [rules("send_to", "Equal", ""), into("any", "yes")],
    [rules("send_to", "NotEqual", ""), into("any")],
    [rules("send_to", "NotEqual", ""), into("any", "yes"), { send_to: pin("own", "$.owner_id") }],
    [{ conditionalMode: "code", code: 'def handler(context):\n    if True or context.get_input("send_to"):\n        context.transition_to("Send", "someone")\n' }, { sourceNode: "any", transitionId: "someone" }],
    [{ conditionalMode: "rules", rulesConditionalConfig: { rules: [{ id: "yes", condition: { type: "GroupOp", combinationMode: "Or", items: [{ type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" }, { type: "BinOp", dataPath: ["send_to"], operator: "NotEqual", value: "" }] } }] } }, into("any", "yes")],
  ] as const) expect(by(gate, edge, props)).toContain("can run with nobody in");
});

test("more routes after the check change nothing, whoever adds them, and the held side may tell the team", () => {
  const more = node("which", "conditional", "Which queue?", [into("live", "live")], { size: pin("own", "$.size") }, { conditionalMode: "agentic", prompt: "Pick one" });
  const both = [{ sourceNode: "which", routeId: "small" }, into("which", "default")];
  expect(withSend(more, task(pin("who", "$.send_to"), ...both))).toBe("");
  expect(withSend(more, dm(pin("who", "$.send_to_email"), ...both))).toBe("");
  // A HubSpot task with nobody on it belongs to nobody, and nobody sees it.
  const hubspot = (edge: object) => ({ ...node("send", "tool", "Send", [edge], { to: pin("who", "$.send_to") }, act("hubspot-create-object", { objectTypeId: lit("0-27"), "fields|hs_task_subject": lit("Review"), "fields|hubspot_owner_id": ref("{{to}}") })) });
  expect(withSend(more, hubspot(into("which", "default")))).toBe("");
  expect(withSend(hubspot(into("who")))).toContain("can run with nobody in fields|hubspot_owner_id");
  const team = node("team", "tool", "Tell the team", [into("held")], { why: pin("who", "$.reason"), old: pin("own", "$.owner_id") }, act("send-message-to-channel-botname", { targetSlackChannel: lit("C0OPS"), summary: ref("{{why}}: {{old}}") }));
  expect(check([...base(), good(), team], { "Tell the team": "fixed: C0OPS" })).toBe("");
});

test("the step holds Greenware's own code, and the CRM's own answer", () => {
  const changed = (id: string, over: (n: Json) => Json) => check([...base().map((n) => (n.id === id ? over(n) : n)), good()]);
  expect(changed("who", (n) => ({ ...n, code: n.code.replace("sends = bool(to) and not reason", "sends = bool(to)") }))).toContain(`"${WHO_NODE}" doesn't hold the code Greenware wrote`);
  expect(changed("find", (n) => ({ ...n, code: whoCode([]) }))).toContain(`"${FIND_NODE}" doesn't hold the code Greenware wrote`);
  // The version that asks no CRM, in a draft that has one.
  expect(changed("who", (n) => ({ ...n, code: whoCode(loadReps(t.f, "acme").reps, false) }))).toContain("doesn't hold the code Greenware wrote");
  for (const crm of [undefined, pin("look", "$.result"), pin("own2", "$")]) expect(changed("who", (n) => ({ ...n, inputSchema: { properties: { ...n.inputSchema.properties, crm } } }))).toContain("doesn't get the CRM's own answer");
  expect(check([...base().filter((n) => n.id !== "look"), node("look", "code", "Look them up", [into("find")], {}, { code: 'return {"Id": "x", "IsActive": True}' }), good()])).toContain("doesn't get the CRM's own answer");
  // No CRM in the draft: the list decides, and Gate B says so.
  const plain = [node("own", "code", "Owner", []), node("who", "code", WHO_NODE, [into("own")], { owner_id: pin("own", "$.owner_id") }, { code: whoCode(loadReps(t.f, "acme").reps, false) }), dm(pin("who", "$.send_to_email"), into("who"))];
  expect(steps(plain)).toEqual({ errors: [], hash: loadReps(t.f, "acme").versions.at(-1)!.hash, trustsList: true });
});

test("a function is handed send_to, never the record, and sends to that alone", () => {
  const inner = (path: string): Json[] => [node("in", "trigger", "Input", []), { ...dm(pin("in", path), into("in")), name: "Notify" }];
  const reads = (nodes: Json[]) => (args: string[]) => {
    if (args[1] === "get") return { id: "wf_notify", publishedSnapshotId: "s1" };
    if (args[1] === "snapshots") return { data: [{ id: "s1" }] };
    return args[1] === "graph" ? { summary: { workflowId: "wf_notify", edges: [], triggers: [{ id: "in" }] }, nodes } : undefined;
  };
  const call = (properties: object, nodes: Json[]) => check([...base(), good(), node("fn", "subworkflow", "Notify", [into("live", "live")], properties, { subworkflowId: "wf_notify" })], { Notify: "rep" }, reads(nodes));
  expect(call({ send_to_email: pin("who", "$.send_to_email") }, inner("$.send_to_email"))).toBe("");
  expect(call({ send_to_email: pin("who", "$.send_to_email") }, inner("$.owner_email"))).toContain("which gets this wrong: \"Notify\" takes recipient from ");
  // Told only which account it is about, it would look the owner up itself.
  expect(call({ send_to_email: pin("who", "$.send_to_email") }, [inner("")[0]!, { ...task(lit("x")), name: "Make it", inputSchema: {}, ...act("create-object", { object_type: lit("Task") }) }])).toContain("no step in it takes the function's input send_to");
  for (const given of [{ owner_id: pin("own", "$.owner_id") }, { record: pin("own", "$") }, { account_id: pin("own", "$.Id") }]) expect(call(given, inner("$.send_to_email"))).toContain('"Notify" doesn\'t take who gets it from');
});

test("who gets it is read the same from flat inputs as from JSON Schema", () => {
  const flat = (nodes: Json[]) => nodes.map((n) => ({ ...n, inputSchema: Object.fromEntries(Object.entries(n.inputSchema.properties as Json).map(([k, v]) => [k, { description: k, ...v }])) }));
  const right = [...base(), good()];
  expect([check(right), check(flat(right))]).toEqual(["", ""]);
  const owner = [...base(), dm(pin("own", "$.owner_email"))];
  expect(check(owner)).toContain("takes recipient from the record's owner");
  expect(check(flat(owner))).toBe(check(owner));
  // One address for every row, from a step that fixes it.
  const boss = node("set", "code", "Settings", [into("own")], {}, { code: 'def handler(context):\n    return {"to": "boss@demo.example"}' });
  const all = [...right, boss, { ...mail({ t: pin("set", "$.to") }, { to: ref("{{t}}"), subject: lit("Hello") }), id: "second", name: "Second send" }];
  const says = { "Second send": "the prospect, in to" };
  expect(check(all, says)).toContain("always sends to `$.to` of \"Settings\" in to, whatever the row, and the plan says the prospect gets it");
  expect(check(flat(all), says)).toBe(check(all, says));
});

test("the steps printed in the knowledge file pass Build as they stand, and only an active rep comes out of them", () => {
  const page = readFileSync(join(PACKAGE_ROOT, "knowledge/synthesis/07-handoffs-graph.md"), "utf8");
  const printed = JSON.parse(/```json\n(\[\n  \{ "name"[\s\S]*?\n\])\n```/.exec(page)![1]!) as Json[];
  expect(printed[0]!.outputSchema).toEqual(WHO_OUTPUTS);
  const clay = (...args: string[]): Json => {
    const r = new ClayTwin(t.f.root).exec(args, t.f.root);
    if (!r) throw new Error(`the simulated Clay has no answer to clay ${args.join(" ")}`);
    if (r.exitCode !== 0) throw new Error(`clay ${args.join(" ").slice(0, 200)}: ${r.stderr}`);
    return JSON.parse(r.stdout) as Json;
  };
  const wf = clay("workflows", "create", "--name", "Handoff").id as string;
  const fields = { type: "object", properties: Object.fromEntries(["owner_id", "account", "domain", "run_mode"].map((x) => [x, { type: "string" }])) };
  const start = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: fields }));
  const ids: Record<string, string> = {};
  const make = (spec: Json) => { ids[spec.name] = clay("workflows", "nodes", "create", wf, "--input", JSON.stringify(spec)).nodeId as string; };
  const trigger = (start.workflowNodeId ?? start.nodeId ?? start.id) as string;
  make({ name: "Owner", nodeType: "code", code: "def handler(context):\n    return {k: context.get_input(k) for k in ('owner_id', 'account', 'domain')}\n", inputSchema: { type: "object", properties: Object.fromEntries(["owner_id", "account", "domain"].map((x) => [x, pin(trigger, `$.${x}`)])) }, incomingEdges: [{ sourceNode: trigger }] });
  ids["Run mode"] = trigger;
  for (const spec of printed) make(JSON.parse(JSON.stringify(spec).replace(/"<([^"]+)>"/g, (_, name: string) => JSON.stringify(name === "who.py" ? code() : ids[name] ?? `no step ${name}`))) as Json);
  const graph = clay("workflows", "graph", "get", wf, "--mode", "full");
  expect(repsGraphErrors(t.f, REF, graph, new Date().toISOString()).errors).toEqual([]);
  expect(sent(printed, { "Create the task": "rep" }, undefined, { graph }).errors).toEqual([]);

  const run = (owner_id: string, run_mode: string) => {
    const row = clay("workflows", "test-data", "add", wf, "--rows", JSON.stringify([{ inputs: { owner_id, account: "001SIM000000001AAA", domain: "northwind.example", run_mode } }])).data[0].id as string;
    const answer = clay("workflows", "test-data", "run", wf, "--rows", row);
    const id = (answer.runs?.[0].workflowRunId ?? answer.data[0].run.id) as string;
    return Object.fromEntries((clay("workflows", "runs", "steps", wf, id).data as Json[]).map((s) => [Object.keys(ids).find((k) => ids[k] === (s.nodeId ?? s.workflowNodeId)) ?? s.name, s]));
  };
  for (const owner of [RILEY, SAM]) expect(run(owner, "live")["Create the task"]).toMatchObject({ status: "completed" });
  for (const owner of ["", "005SIM000000009AAA"]) {
    const steps = run(owner, "live");
    expect(steps["Held: nobody to get it"]).toMatchObject({ status: "completed", stepOutputs: { status: expect.stringContaining("held: ") } });
    expect(steps["Create the task"]?.status).not.toBe("completed");
  }
});
