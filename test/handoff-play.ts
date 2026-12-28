/** A whole play that hands its review to the record's rep, for the tests of ORCHID-772. */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { FIND_NODE, WHO_NODE } from "../src/core/reps.ts";

/** The record's owner where only its company says it. */
const COMPANY_OWNER = `const record = node("record", { nodeType: "tool", name: "Company record", tools: tool("lookup-audiences-record", { entity_type: lit("companies"), domain: ref("{{domain}}") }), inputSchema: { type: "object", properties: { domain: pin(trig.workflowNodeId, "$.domain") } }, incomingEdges: [{ sourceNode: ppl }] });
const owner = code("owner", "Account owner", { sfdc_owner_id: pin(record, "$.result.records[0].fields.sfdc_owner_id") }, 'def handler(context):\\n    return {"owner_id": context.get_input("sfdc_owner_id") or ""}\\n', { owner_id: { type: "string", description: "owner id" } }, [{ sourceNode: record }]);`;

/** One more step, right behind the live-run gate: its settings as source text, which may use pin, ref, lit, owner, who and trig. */
export interface Extra { name: string; gets: string; spec: string; type?: string }

/**
 * The sample play with its review handed to the account's rep, in the steps knowledge 07 prints: the scenario's own Plan
 * and Build, with them in. `extra` adds steps behind the live-run gate, `big` a check in front of it that stops every
 * row, `companyOwner` reads the owner from the company's own record, `between` puts
 * something between that gate and the message, or into the gate itself. `slack: false` leaves the two Slack steps out, and `noRep` those and the steps that say who the rep is.
 * `task: false` leaves the sample's own Clay rep task out, `files` are more that a stage writes (`build/build/notes.md`), and `swaps` changes the text of the scenario's files.
 */
export function handoffPlay({ extra = [], big = false, companyOwner = false, noRep = false, slack = !noRep, between, task = true, files = {}, swaps = [] }: { extra?: Extra[]; big?: boolean; companyOwner?: boolean; noRep?: boolean; slack?: boolean; between?: "code" | "check" | "row" | "someone"; task?: boolean; files?: Record<string, string>; swaps?: readonly (readonly [file: string, from: string, to: string])[] } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-reps-"));
  const from = join(PACKAGE_ROOT, "fixtures", "scripted", "lookalikes");
  const edit = (path: string, ...swaps: [string, string][]) => {
    let text = readFileSync(join(dir, path), "utf8").replaceAll('"../../../../src/', `"${PACKAGE_ROOT}/src/`).replaceAll('"../../', `"${PACKAGE_ROOT}/fixtures/scripted/`);
    for (const [a, b] of swaps) {
      if (!text.includes(a)) throw new Error(`${path} has no ${a}`);
      text = text.replace(a, () => b);
    }
    writeFileSync(join(dir, path), text);
  };
  for (const stage of ["plan", "build"]) cpSync(join(from, stage), join(dir, stage), { recursive: true });
  edit("plan/script.ts");
  const after = "Audiences: pending_ae_review";
  const row = (name: string, type: string, to: string, gets = "—") => `| ${name} | ${type} | ${to} | ${gets} |`;
  const step = between === "code" ? "Word it" : between === "check" ? "Fit?" : null;
  const sends = [...(slack ? [step ?? "Handoff", "Tell the team"] : []), ...extra.map((x) => x.name)];
  const also = between === "row" ? 'owner, "$.owner_id"' : between === "someone" ? 'who, "$.send_to"' : null;
  const gate = big ? "Big enough?" : "Live handoff?";
  edit("plan/plan.md", [row("Code: review card", "code", after), [
    row("Code: review card", "code", companyOwner ? "Company record" : "Account owner"),
    ...(companyOwner ? [row("Company record", "tool", "Account owner", "nobody")] : []),
    row("Account owner", "code", noRep ? "Live handoff?" : FIND_NODE),
    ...(noRep ? [] : [
      row(FIND_NODE, "code", "Look them up"), row("Look them up", "tool", WHO_NODE, "nobody"), row(WHO_NODE, "code", "Anyone to get it?"),
      row("Anyone to get it?", "conditional", `${gate}, Held: nobody to get it`), row("Held: nobody to get it", "code", "—"),
    ]),
    ...(slack ? [row("Handoff", "tool", after, "rep"), row("Tell the team", "tool", after, "fixed: C0SALES")] : []),
    ...(step ? [row(step, between === "code" ? "code" : "conditional", between === "code" ? "Handoff" : "Handoff, Doesn't fit")] : []),
    ...(between === "check" ? [row("Doesn't fit", "code", "—")] : []),
    ...(big ? [row("Big enough?", "conditional", "Live handoff?, Too small"), row("Too small", "code", "—")] : []),
    row("Live handoff?", "conditional", [...sends, after].join(", ")),
    ...extra.map((x) => row(x.name, x.type ?? "tool", after, x.gets)),
  ].join("\n")]);
  if (!noRep) edit("plan/prereqs.json", ['"records": [],', `"records": [],\n  "ownerFrom": [{ "on": "${companyOwner ? "companies" : "deals"}", "field": "${companyOwner ? "sfdc_owner_id" : "owner_id"}" }],\n  "repRecords": ["audseg_closedwon45d"],`]);
  const first = `const find = code("find", "${FIND_NODE}", { owner_id: pin(owner, "$.owner_id") }, who_py, outputs, [{ sourceNode: owner }]);
const look = node("look", { nodeType: "tool", name: "Look them up", inputSchema: { type: "object", properties: { look_up: pin(find, "$.look_up") } }, tools: [{ toolType: "clay_action", actionKey: "salesforce-lookup-via-soql", actionPackageId: "d0c0a70d-7c1e-40de-b214-9d8d82672770", inputMappingConfig: { soql_query: ref("SELECT Id, IsActive FROM User WHERE Id = '{{look_up}}'") } }], incomingEdges: [{ sourceNode: find }] });
const who = code("who", "${WHO_NODE}", { owner_id: pin(owner, "$.owner_id"), crm: { type: "object", sourceNodeId: look, sourcePath: "$" } }, who_py, outputs, [{ sourceNode: look }]);
const any = node("any", { nodeType: "conditional", name: "Anyone to get it?", inputSchema: { type: "object", properties: { send_to: pin(who, "$.send_to") } }, conditionalMode: "code", code: 'def handler(context):\\n    if context.get_input("send_to"):\\n        context.transition_to("${gate}", "someone")\\n', incomingEdges: [{ sourceNode: who }] });
const held = code("held", "Held: nobody to get it", { reason: pin(who, "$.reason") }, 'def handler(context):\\n    return {"status": context.get_input("reason")}\\n', { status: { type: "string", description: "status" } }, [{ sourceNode: any, isDefaultRoute: true }]);
`;
  const bigger = `const big = node("big", { nodeType: "conditional", name: "Big enough?", conditionalMode: "rules", inputSchema: { type: "object", properties: { size: pin(owner, "$.owner_id") } }, rulesConditionalConfig: { rules: [{ id: "big", name: "Big", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["size"], operator: "Equal", value: "enterprise" }] } }] }, incomingEdges: [{ sourceNode: any, transitionId: "someone" }] });
const small = code("small", "Too small", {}, 'def handler(context):\\n    return {"status": "too small"}\\n', { status: { type: "string", description: "status" } }, [{ sourceNode: big, isDefaultRoute: true }]);
`;
  const then = `${between === "code" ? `const word = code("word", "Word it", {}, 'def handler(context):\\n    return {"status": "ok"}\\n', { status: { type: "string", description: "status" } }, [{ sourceNode: live, ruleId: "live" }]);\n` : between === "check" ? `const fits = node("fits", { nodeType: "conditional", name: "Fit?", conditionalMode: "rules", inputSchema: { type: "object", properties: { o: pin(owner, "$.owner_id") } }, rulesConditionalConfig: { rules: [{ id: "ok", name: "Ok", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["o"], operator: "NotEqual", value: "" }] } }] }, incomingEdges: [{ sourceNode: live, ruleId: "live" }] });\nconst unfit = code("unfit", "Doesn't fit", {}, 'def handler(context):\\n    return {"status": "no"}\\n', { status: { type: "string", description: "status" } }, [{ sourceNode: fits, isDefaultRoute: true }]);\n` : ""}const handoff = node("handoff", { nodeType: "tool", name: "Handoff", inputSchema: { type: "object", properties: { send_to_email: pin(who, "$.send_to_email"), before: pin(who, "$.took_over_from") } }, tools: [{ toolType: "clay_action", actionKey: "slack-send-message-to-dm", actionPackageId: "ad402586-6ea0-418c-8f42-3eae964728e9", inputMappingConfig: { recipientType: lit("email"), recipient: ref("{{send_to_email}}"), summary: ref("An account to review {{before}}") } }], incomingEdges: [${between === "code" ? "{ sourceNode: word }" : between === "check" ? '{ sourceNode: fits, ruleId: "ok" }' : '{ sourceNode: live, ruleId: "live" }'}] });
const digest = node("digest", { nodeType: "tool", name: "Tell the team", inputSchema: { type: "object", properties: { rep_name: pin(who, "$.rep_name") } }, tools: [{ toolType: "clay_action", actionKey: "send-message-to-channel-botname", actionPackageId: "ad402586-6ea0-418c-8f42-3eae964728e9", inputMappingConfig: { targetSlackChannel: lit("C0SALES"), summary: ref("{{rep_name}} gets an account") } }], incomingEdges: [{ sourceNode: live, ruleId: "live" }] });
`;
  edit("build/script.ts",
    ["const node = (n: string, spec: Record<string, unknown>) => gw(", "const made: { id: string; name: string; nodeType: string }[] = [];\nconst node = (n: string, spec: Record<string, unknown>): string => { const id = make(n, spec); made.push({ id, name: String(spec.name), nodeType: String(spec.nodeType) }); return id; };\nconst make = (n: string, spec: Record<string, unknown>) => gw("],
    ["const terminals:", `const before = new Set(made.map((x) => x.name));
const pin = (node: string, path: string) => ({ type: "string", sourceNodeId: node, sourcePath: path });
const who_py = readFileSync(".greenware/context/client/reps/who.py", "utf8");
const outputs = { send_to: { type: "string", description: "send to" }, send_to_email: { type: "string", description: "send to email" }, rep_name: { type: "string", description: "rep name" }, took_over_from: { type: "string", description: "took over from" }, look_up: { type: "string", description: "look up" }, reason: { type: "string", description: "reason" } };
const code = (key: string, name: string, properties: object, body: string, outputSchema: object, incomingEdges: object[]): string => node(key, { nodeType: "code", name, code: body, inputSchema: { type: "object", properties }, outputSchema, incomingEdges });
${companyOwner ? COMPANY_OWNER : `const owner = code("owner", "Account owner", { domain: pin(trig.workflowNodeId, "$.domain") }, \`def handler(context):\\n    return {"Owner": {"Email": "last.owner@acme.example"}, "owner_id": \${process.env.TEST_OWNERS ?? "{}"}.get(context.get_input("domain"), \${JSON.stringify(process.env.TEST_OWNER ?? "")})}\\n\`, { type: "object", properties: { owner_id: { type: "string" }, Owner: { type: "object" } }, required: ["owner_id", "Owner"] }, [{ sourceNode: ppl }]);`}
${noRep ? "" : first}${big ? bigger : ""}const live = node("live-handoff", { nodeType: "conditional", name: "Live handoff?", conditionalMode: "rules", inputSchema: { type: "object", properties: { run_mode: pin(settings, "$.run_mode")${also ? `, also: pin(${also})` : ""} } }, rulesConditionalConfig: { rules: [{ id: "live", name: "Live run", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" }${also ? ', { type: "BinOp", dataPath: ["also"], operator: "NotEqual", value: "" }' : ""}] } }] }, incomingEdges: [${noRep ? "{ sourceNode: owner }" : big ? '{ sourceNode: big, ruleId: "big" }' : '{ sourceNode: any, transitionId: "someone" }'}] });
${slack ? then : ""}${extra.map((x, i) => `node("extra${i}", { nodeType: "${x.type ?? "tool"}", name: "${x.name}", ${x.spec}, incomingEdges: [{ sourceNode: live, ruleId: "live" }] });`).join("\n")}
const own = new Set(made.map((x) => x.name).filter((x) => !before.has(x)));
const terminals:`],
    ['"held:pending_ae_review", { sourceNode: ppl }]', '"held:pending_ae_review", { sourceNode: live, isDefaultRoute: true }]'],
    ["...terminals,", "...made.filter((x) => own.has(x.name)),\n...terminals,"],
    ["const planDeltas = [", `const planDeltas = [\n{ kind: "edge-added", from: "Find buyers by persona (max 3)", to: "${companyOwner ? "Company record" : "Account owner"}", reason: "the review card is left out, so the buyers go straight to the owner" },`]);
  if (!task) {
    edit("plan/plan.md", [`${row("Rep task: seed AE", "rep task", "—", "a Clay user")}\n`, ""], ["| Rep task: seed AE, Run output", "| Run output"]);
    edit("build/script.ts", ['{ kind: "node-dropped", node: "Rep task: seed AE", reason: "deferred to the approval re-entry workflow (agreed at Gate A)" },', ""]);
  }
  for (const [file, a, b] of swaps) edit(file, [a, b]);
  for (const [path, text] of Object.entries(files)) {
    const stage = path.split("/")[0]!;
    if (!existsSync(join(dir, stage))) cpSync(join(from, stage), join(dir, stage), { recursive: true });
    if (existsSync(join(dir, stage, "script.ts"))) edit(`${stage}/script.ts`);
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
