/** Who a draft's sends go to (ORCHID-772): only Greenware's own step may say so, on hand-written drafts and on simulated Clay. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { draftFacts } from "../src/core/draft-reach.ts";
import { sendToErrors } from "../src/core/send-to.ts";
import { repsGraphErrors } from "../src/core/play-reps.ts";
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
  writeFileSync(join(playDir(t.f, REF), "plan.md"), `# Plan\n\nLeads with no owner go to the queue 00GSIM000000001AAA.\n\n## Graph\n\n| Node | Type | Goes to |\n|---|---|---|\n| ${WHO_NODE} | code | Send |\n| Send | tool | — |\n`);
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
const check = (nodes: Json[], read: (args: string[]) => unknown = () => undefined) => repsGraphErrors(t.f, REF, { summary: { edges: [] }, nodes }, new Date().toISOString(), read).errors.join("\n");
const withSend = (...sends: Json[]) => check([...base(), ...sends]);
const good = () => dm(pin("who", "$.send_to_email"));
/** Beside a send that is right, so only this one is wrong. */
const second = (n: Json, ...before: Json[]) => withSend(good(), ...before, { ...n, id: "second", name: "Second send" });

test("each tool's own field for who gets it takes the step's answer, straight", () => {
  expect(withSend(good())).toBe("");
  expect(withSend(task(pin("who", "$.send_to")))).toBe("");
  const send = (action: string, config: object, path: string, pkg?: string) => node("send", "tool", "Send", [into("live", "live")], { to: pin("who", path) }, act(action, config, pkg));
  expect(withSend(send("hubspot-create-object", { objectTypeId: lit("0-27"), "fields|hs_task_subject": lit("Review"), "fields|hubspot_owner_id": ref("{{to}}") }, "$.send_to"))).toBe("");
  // No email action is recorded, so every field that isn't the message itself counts.
  const mail = (config: object) => send("send-email", { to: ref("{{to}}"), subject: lit("Review"), body: ref("For {{to}}"), ...config }, "$.send_to_email", "someone-elses");
  expect(withSend(mail({}))).toBe("");
  expect(withSend(mail({ cc: ref("{{owner_email}}") }))).toContain('"Send" takes cc from a value worked out in the step');
  // An ID where an address belongs reaches nobody.
  expect(withSend(dm(pin("who", "$.send_to")))).toContain("gives recipient the wrong one of the two: pin it to $.send_to_email");
});

test("whatever else a person's field holds is refused, wherever the step stands", () => {
  const places = [[into("live", "live")], [into("any", "yes")], [into("any", "default")], [into("held")], [into("own")], [into("find")]];
  for (const edges of places) {
    // The record's owner by any name, the whole record, and what the step says besides send_to.
    for (const [from, path] of [["own", "$.owner_id"], ["own", "$.Owner.Email"], ["own", "$.ae_email"], ["own", "$.account_manager"], ["own", "$"], ["who", "$.took_over_from"], ["who", "$.look_up"], ["who", "$"], ["look", "$.result.records[0].Id"], ["find", "$.look_up"]] as const) {
      expect(second(dm(pin(from, path), ...edges))).toContain(`"Second send" takes recipient from ${path === "$" ? "the whole of" : path}`);
      expect(second(task(pin(from, path), ...edges))).toContain('"Second send" takes object_fields|OwnerId from');
    }
    // A code step that was given the whole record, or even the right value, stands in between.
    for (const given of [pin("own", "$"), pin("who", "$.send_to_email")]) {
      const step = node("msg", "code", "Write the message", edges, { account: given }, { code: 'def handler(context):\n    return {"to": context.get_input("account")["owner_id"]}' });
      for (const out of ["to", "message", "send_to_email"]) expect(second(dm(pin("msg", `$.${out}`), into("msg")), step)).toContain(`"Second send" takes recipient from $.${out} of "Write the message". Pin recipient to $.send_to_email of "${WHO_NODE}", with nothing in between`);
    }
  }
  // Worked out in the field itself.
  expect(second({ ...dm(pin("who", "$.send_to_email")), ...act("slack-send-message-to-dm", { recipientType: lit("email"), recipient: ref("{{to}}, boss@demo.example"), summary: lit("x") }) })).toContain("a value worked out in the step");
  // A person's field the CRM names itself, one bound where Salesforce drops it, and an AI step or a rep task that picks somebody.
  const custom = (key: string) => second(node("x", "tool", "x", [into("live", "live")], { to: pin("own", "$.owner_id") }, act("update-object", { object_type: lit("Account"), recordId: lit("001"), [key]: ref("{{to}}") })));
  for (const key of ["object_fields|Account_Executive__c", "object_fields|Sales_Rep__c", "object_fields|ownerId"]) expect(custom(key)).toContain(`takes ${key} from`);
  expect(second(node("x", "tool", "x", [into("live", "live")], { to: pin("who", "$.send_to") }, act("create-object", { object_type: lit("Task"), OwnerId: ref("{{to}}"), "object_fields|Subject": lit("x") })))).toContain("makes a task with no owner");
  expect(second(node("x", "agent", "x", [into("live", "live")], {}, { agentPrompt: "Tell the owner", ...act("slack-send-message-to-dm", {}) }))).toContain("may send by itself");
  expect(second(node("x", "tool", "x", [into("live", "live")], {}, { repTask: { taskType: "call", assignee: { type: "input" } } }))).toContain("gives its rep task to a value that changes");
  expect(second(node("x", "tool", "x", [into("live", "live")], { o: pin("own", "$.owner_id") }, act("http-api-v2", { method: lit("POST"), url: lit("https://hooks.example"), body: ref("{{o}}") })))).toContain("takes body from $.owner_id");
});

test("a fixed value counts when the plan names it, and nobody on the rep list is one", () => {
  const to = (value: string) => second(node("x", "tool", "x", [into("live", "live")], {}, act("create-object", { object_type: lit("Task"), "object_fields|OwnerId": lit(value), "object_fields|Subject": lit("x") })));
  expect(to("00GSIM000000001AAA")).toBe("");
  expect(to("00GSIM000000009AAA")).toContain("isn't in the plan");
  writeFileSync(join(playDir(t.f, REF), "plan.md"), `${readFileSync(join(playDir(t.f, REF), "plan.md"), "utf8")}\n${RILEY}\n`);
  expect(to(RILEY)).toContain("which is on the rep list");
});

test("a message may name the rep in its text, a digest goes to its channel, and a record may say who had it before", () => {
  const digest = (channel: object) => node("digest", "tool", "Digest", [into("live", "live")], { rep_name: pin("who", "$.rep_name"), old: pin("own", "$.owner_id"), ch: pin("own", "$.channel") }, act("send-message-to-channel-botname", { targetSlackChannel: channel, summary: ref("{{rep_name}} gets it, {{old}} had it") }));
  expect(withSend(good(), digest(lit("C0SALES")))).toBe("");
  expect(withSend(good(), digest(ref("{{ch}}")))).toContain('"Digest" takes targetSlackChannel from $.channel of "Find the account". Use a fixed channel');
  const said = task(pin("who", "$.send_to"));
  said.inputSchema.properties.old = pin("own", "$.owner_id");
  said.tools[0].inputMappingConfig["object_fields|Description"] = ref("Was {{old}}'s");
  expect(withSend(said)).toBe("");
  // Saving that a row was held, by the record's own ID, and enrolling the lead itself.
  const log = node("log", "tool", "Log", [into("held")], { id: pin("own", "$.Id"), why: pin("who", "$.reason") }, act("update-object", { object_type: lit("Account"), recordId: ref("{{id}}"), "object_fields|Handoff_Status__c": ref("{{why}}") }));
  const enrol = node("enrol", "tool", "Enrol", [into("live", "live")], { email: pin("own", "$.lead_email") }, act("add-lead-to-campaign", { campaign_id: lit("7"), email: ref("{{email}}") }));
  expect(withSend(good(), log, enrol)).toBe("");
});

test("an empty send_to can't reach a tool that would fall back to somebody", () => {
  const to = pin("who", "$.send_to");
  const refused = 'can run with an empty object_fields|OwnerId, and then the work goes to a default, such as whoever connected the CRM. Let its only way in be a conditional on "[GREENWARE] who gets this" whose rule is: send_to NotEqual ""';
  // Slack stops with no recipient; a CRM gives the record to whoever connected it.
  expect(withSend(dm(pin("who", "$.send_to_email"), into("who")))).toBe("");
  expect(withSend(task(to, into("who")))).toContain(refused);
  expect(withSend(task(to, into("live", "live"), into("own")))).toContain(refused);
  expect(withSend(task(to, into("any", "default")))).toContain(refused);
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
  ] as const) expect(by(gate, edge, props)).toContain("can run with an empty");
});

test("more routes after the check change nothing, whoever adds them, and the held side may tell the team", () => {
  const more = node("which", "conditional", "Which queue?", [into("live", "live")], { size: pin("own", "$.size") }, { conditionalMode: "agentic", prompt: "Pick one" });
  const both = [{ sourceNode: "which", routeId: "small" }, into("which", "default")];
  expect(withSend(more, task(pin("who", "$.send_to"), ...both))).toBe("");
  expect(withSend(more, dm(pin("who", "$.send_to_email"), ...both))).toBe("");
  // A HubSpot task with nobody on it belongs to nobody, and nobody sees it.
  const hubspot = (edge: object) => ({ ...node("send", "tool", "Send", [edge], { to: pin("who", "$.send_to") }, act("hubspot-create-object", { objectTypeId: lit("0-27"), "fields|hs_task_subject": lit("Review"), "fields|hubspot_owner_id": ref("{{to}}") })) });
  expect(withSend(more, hubspot(into("which", "default")))).toBe("");
  expect(withSend(hubspot(into("who")))).toContain("can run with an empty fields|hubspot_owner_id");
  const team = node("team", "tool", "Tell the team", [into("held")], { why: pin("who", "$.reason"), old: pin("own", "$.owner_id") }, act("send-message-to-channel-botname", { targetSlackChannel: lit("C0OPS"), summary: ref("{{why}}: {{old}}") }));
  expect(withSend(good(), team)).toBe("");
});

test("a table function Clay can't show may be asked about the company, and not about the owner", () => {
  const fn = (inputs: object, over: object = {}) => check([...base(), good(), node("fn", "tool", "Score it", [into("own")], inputs, { tools: [{ toolType: "clay_function", tableId: "t_score", ...over }] })], () => null);
  expect(fn({ domain: pin("own", "$.domain") })).toBe("");
  expect(fn({ d: pin("own", "$.domain") }, { inputMappingConfig: { domain: ref("{{d}}") } })).toBe("");
  for (const errors of [fn({ owner_id: pin("own", "$.owner_id") }), fn({ x: pin("own", "$.owner_id") }, { inputMappingConfig: { rep: ref("{{x}}") } }), fn({ row: pin("own", "$") })]) {
    expect(errors).toContain('"Score it" takes ');
    expect(errors).toContain("If it only reads, say so with gw client read-only acme t_score");
  }
});

test("the step holds Greenware's own code, and the CRM's own answer", () => {
  const changed = (id: string, over: (n: Json) => Json) => check([...base().map((n) => (n.id === id ? over(n) : n)), good()]);
  expect(changed("who", (n) => ({ ...n, code: n.code.replace("sends = bool(to) and not reason", "sends = bool(to)") }))).toContain(`"${WHO_NODE}" doesn't hold the code Greenware wrote`);
  expect(changed("find", (n) => ({ ...n, code: whoCode([]) }))).toContain(`"${FIND_NODE}" doesn't hold the code Greenware wrote`);
  // The version that asks no CRM, in a draft that has one.
  expect(changed("who", (n) => ({ ...n, code: whoCode(loadReps(t.f, "acme").reps, false) }))).toContain("doesn't hold the code Greenware wrote");
  for (const crm of [undefined, pin("look", "$.result"), pin("own2", "$")]) expect(changed("who", (n) => ({ ...n, inputSchema: { properties: { ...n.inputSchema.properties, crm } } }))).toContain("doesn't get the CRM's own answer");
  expect(check([...base().filter((n) => n.id !== "look"), node("look", "code", "Look them up", [into("find")], {}, { code: 'return {"Id": "x", "IsActive": True}' }), good()])).toContain("doesn't get the CRM's own answer");
  expect(withSend()).toContain(`no step takes send_to from "${WHO_NODE}"`);
  // No CRM in the draft: the list decides, and Gate B says so.
  const plain = [node("own", "code", "Owner", []), node("who", "code", WHO_NODE, [into("own")], { owner_id: pin("own", "$.owner_id") }, { code: whoCode(loadReps(t.f, "acme").reps, false) }), dm(pin("who", "$.send_to_email"), into("who"))];
  expect(repsGraphErrors(t.f, REF, { nodes: plain }, new Date().toISOString())).toEqual({ errors: [], hash: loadReps(t.f, "acme").versions.at(-1)!.hash, trustsList: true });
});

test("a function is handed send_to, never the record, and sends to that alone", () => {
  const inner = (path: string): Json[] => [node("in", "trigger", "Input", []), { ...dm(pin("in", path), into("in")), name: "Notify" }];
  const reads = (nodes: Json[]) => (args: string[]) => {
    if (args[1] === "get") return { id: "wf_notify", publishedSnapshotId: "s1" };
    if (args[1] === "snapshots") return { data: [{ id: "s1" }] };
    return args[1] === "graph" ? { summary: { workflowId: "wf_notify", edges: [], triggers: [{ id: "in" }] }, nodes } : undefined;
  };
  const call = (properties: object, nodes: Json[]) => check([...base(), good(), node("fn", "subworkflow", "Notify", [into("live", "live")], properties, { subworkflowId: "wf_notify" })], reads(nodes));
  expect(call({ send_to_email: pin("who", "$.send_to_email") }, inner("$.send_to_email"))).toBe("");
  expect(call({ send_to_email: pin("who", "$.send_to_email") }, inner("$.owner_email"))).toContain("which gets this wrong: \"Notify\" takes recipient from $.owner_email");
  expect(call({ owner_id: pin("own", "$.owner_id") }, inner("$.owner_id"))).toContain('"Notify" takes owner_id from $.owner_id of "Find the account"');
  expect(call({ record: pin("own", "$") }, inner("$.send_to_email"))).toContain('takes record from the whole of "Find the account"');
  // Told only which account it is about, it would look the owner up itself.
  expect(call({ account_id: pin("own", "$.Id") }, inner("$.send_to_email"))).toContain("which gets this wrong");

  // The same for a play that is a function, whose inputs may come from a step that only tests it.
  const play = (nodes: Json[], body?: string[]) => sendToErrors({ graph: { summary: { edges: [] }, nodes }, facts: draftFacts(t.f, REF, () => undefined), who: new Set(), isFunction: "play", ...(body ? { body: new Set(body) } : {}) }).join();
  expect(play(inner("$.send_to_email"))).toBe("");
  expect(play(inner("$.owner_email"))).toContain("takes recipient from $.owner_email of \"Input\". Pin recipient to $.send_to_email of the function's own inputs");
  const harness = [node("in", "code", "Test row", []), inner("$.send_to_email")[1]!];
  expect(play(harness, ["send"])).toBe("");
  expect(play(harness, ["in", "send"])).toContain("takes recipient from $.send_to_email");
  const made = { ...task(pin("in", "$.send_to"), into("in")), name: "Make it" };
  expect(play([inner("")[0]!, made])).toContain('conditional on "Input" whose rule is: send_to NotEqual ""');
  expect(play([inner("")[0]!, node("any", "conditional", "Anyone?", [into("in")], { send_to: pin("in", "$.send_to") }, rules("send_to", "NotEqual", "")), task(pin("in", "$.send_to"), into("any", "yes"))])).toBe("");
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
  expect(repsGraphErrors(t.f, REF, clay("workflows", "graph", "get", wf, "--mode", "full"), new Date().toISOString()).errors).toEqual([]);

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
