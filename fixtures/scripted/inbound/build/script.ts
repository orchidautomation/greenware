// Scripted Build: the inbound-routing sample's graph, step by step, through `gw clay`. The twin runs its code and rules.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gwClayCall } from "../../gw-clay.ts";

function gw(...args: string[]) {
  const r = gwClayCall(args);
  if (r.exitCode !== 0) throw new Error(`gw clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr}`);
  return JSON.parse(r.stdout || "{}");
}
mkdirSync("build", { recursive: true });
const file = (name: string, v: unknown) => (writeFileSync(`build/${name}.json`, JSON.stringify(v)), `build/${name}.json`);

type Delta = { kind: string; node?: string; from?: string; to?: string; reason: string };
interface Built { workflowId: string; nodes: { id: string; name: string; nodeType: string }[]; planDeltas: Delta[] }

// Sent back by the engine's own check: do what its message says, with nothing else to go on.
const errors: string[] = JSON.parse(readFileSync("state.json", "utf8")).attempts.filter((a: { stage: string }) => a.stage === "build").at(-2)?.errors ?? [];
const told = errors.map((e) => /Put (\w+) = "(\w+)" in a step of its own before "([^"]+)"[\s\S]*whole code is this:\n([\s\S]+?)\nLeave/.exec(e)).find(Boolean);
if (told && existsSync("build.json")) {
  const [, input, , gate, code] = told as unknown as string[];
  const built = JSON.parse(readFileSync("build.json", "utf8")) as Built;
  const at = built.nodes.find((n) => n.name === gate)!;
  const was = gw("workflows", "graph", "get", built.workflowId, "--mode", "full").nodes.find((n: { id: string }) => n.id === at.id);
  const before = was.incomingEdges[0].sourceNode as string;
  const id = gw("workflows", "nodes", "create", built.workflowId, "--input", file("release", { nodeType: "code", name: "Release setting", code, outputSchema: { [input!]: { type: "string", description: input! } }, incomingEdges: [{ sourceNode: before }] })).nodeId as string;
  const properties = { ...was.inputSchema.properties, [input!]: { type: "string", sourceNodeId: id, sourcePath: `$.${input}` } };
  gw("workflows", "nodes", "update", built.workflowId, at.id, "--input", file("gate", { inputSchema: { type: "object", properties }, incomingEdges: [{ sourceNode: id }] }));
  gw("workflows", "nodes", "get", built.workflowId, at.id);
  gw("workflows", "graph", "validate", built.workflowId);
  const from = built.nodes.find((n) => n.id === before)!.name;
  built.nodes.push({ id, name: "Release setting", nodeType: "code" });
  const reason = "gives the gate a value Greenware can read as fixed";
  built.planDeltas.push({ kind: "node-added", node: "Release setting", reason }, { kind: "edge-removed", from, to: gate!, reason });
  writeFileSync("build.json", JSON.stringify(built, null, 2));
  writeFileSync("build.md", readFileSync("build.md", "utf8").replace("## Deviations from plan\nNone.", `## Deviations from plan\n"Release setting" now stands between "${from}" and "${gate}" and gives it ${input}.`));
  process.exit(0);
}

const wf = gw("workflows", "create", "--name", "[GREENWARE] inbound: route demo requests").id as string;
gw("workflows", "update", wf, "--on-node-failure", "continue_empty");
const text = (...names: string[]) => Object.fromEntries(names.map((n) => [n, { type: "string" }]));
const form = ["email", "first_name", "last_name", "company_name"];
const web = gw("workflows", "triggers", "create", wf, "--input", file("webhook", { triggerType: "webhook", inputSchema: { type: "object", properties: text(...form) } }));
const csv = gw("workflows", "triggers", "create", wf, "--input", file("csv", { triggerType: "csv_upload", inputSchema: { type: "object", properties: text("case_id", ...form) } }));

const SALESFORCE = "d0c0a70d-7c1e-40de-b214-9d8d82672770";
const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const ids: Record<string, string> = { webhook: web.workflowNodeId, csv_upload: csv.workflowNodeId };
const nodes: Built["nodes"] = [];
/** `reads` maps each input to `<step>.<path>`. An edge is a step's name, `name>rule` or `name>default`. */
function node(name: string, nodeType: string, from: string[], reads: Record<string, string>, body: Record<string, unknown>) {
  const properties = Object.fromEntries(Object.entries(reads).map(([k, at]) => {
    const dot = at.indexOf(".");
    return [k, { type: "string", sourceNodeId: ids[at.slice(0, dot)]!, sourcePath: `$.${at.slice(dot + 1)}` }];
  }));
  const incomingEdges = from.map((e) => {
    const [step, route] = e.split(">");
    return { sourceNode: ids[step!]!, ...(route === "default" ? { isDefaultRoute: true } : route ? { ruleId: route } : {}) };
  });
  ids[name] = gw("workflows", "nodes", "create", wf, "--input", file(`n${nodes.length}`, { name, nodeType, incomingEdges, ...(Object.keys(reads).length ? { inputSchema: { type: "object", properties } } : {}), ...body })).nodeId;
  nodes.push({ id: ids[name]!, name, nodeType });
}
const code = (name: string, from: string[], reads: Record<string, string>, outputs: string[], lines: string) =>
  node(name, "code", from, reads, { code: lines.startsWith("#") ? lines : `def handler(context):\n${lines.split("\n").map((l) => `    ${l}`).join("\n")}\n`, outputSchema: Object.fromEntries(outputs.map((o) => [o, { type: "string", description: o }])) });
/** Rules in order: the first whose comparisons all hold is taken. */
const rules = (name: string, from: string[], reads: Record<string, string>, all: Record<string, [string, unknown][]>) =>
  node(name, "conditional", from, reads, { conditionalMode: "rules", rulesConditionalConfig: { rules: Object.entries(all).map(([id, items]) => ({ id, name: id, condition: { type: "GroupOp", combinationMode: "And", items: items.map(([k, value]) => ({ type: "BinOp", dataPath: [k], operator: "Equal", value })) } })) } });
const tool = (name: string, from: string[], reads: Record<string, string>, entry: Record<string, unknown>) => node(name, "tool", from, reads, { tools: [entry] });

const plan = readFileSync("plan.md", "utf8");
const older = !plan.includes("| Routing settings | code |");
const g = (k: string) => `context.get_input("${k}")`;

code("Normalize submission", ["webhook", "csv_upload"], { ...Object.fromEntries(form.flatMap((f) => [[`w_${f}`, `webhook.${f}`], [`c_${f}`, `csv_upload.${f}`]])), c_case_id: "csv_upload.case_id" }, ["entry", "case_id", "email", "full_name", "typed_company", "email_status", "domain"],
  `get = lambda k: str(context.get_input("c_" + k) or (context.get_input("w_" + k) if k != "case_id" else "") or "").strip()
from_csv = any(context.get_input("c_" + k) for k in ("case_id", "email", "first_name", "last_name", "company_name"))
email = get("email").lower()
domain = email.split("@")[-1] if email.count("@") == 1 else ""
status = "missing" if not email else "malformed" if "." not in domain else "personal" if domain in ("gmail.com", "outlook.com", "personal.test") else "ok"
return {"entry": "csv" if from_csv else "webhook", "case_id": get("case_id"), "email": email, "full_name": (get("first_name") + " " + get("last_name")).strip(), "typed_company": get("company_name"), "email_status": status, "domain": domain}`);
code("[GREENWARE] settings", ["Normalize submission"], {}, ["fallback_owner_id", "fallback_owner_id_missing", "unmatched_account_id", "unmatched_account_id_missing"], readFileSync("settings.py", "utf8"));
const missing = { fallback_owner_id_missing: "[GREENWARE] settings.fallback_owner_id_missing", unmatched_account_id_missing: "[GREENWARE] settings.unmatched_account_id_missing" };
rules("Ids supplied?", ["[GREENWARE] settings"], missing, { yes: [["fallback_owner_id_missing", ""], ["unmatched_account_id_missing", ""]] });
code("Hold for ids", ["Ids supplied?>default"], missing, ["route", "reason"], `return {"route": "held", "reason": ${g("fallback_owner_id_missing")} or ${g("unmatched_account_id_missing")}}`);
if (!older) code("Routing settings", ["Ids supplied?>yes"], {}, ["task_release"], 'return {"task_release": "live"}');
rules("Work email?", [older ? "Ids supplied?>yes" : "Routing settings"], { email_status: "Normalize submission.email_status" }, { ok: [["email_status", "ok"]] });
tool("Look up company", ["Work email?>ok"], { domain: "Normalize submission.domain" }, { toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "lookup-audiences-record", inputMappingConfig: { entity_type: lit("companies"), domain: ref("{{domain}}") } });
code("Read company record", ["Look up company"], { ok: "Look up company.success", found: "Look up company.result.found", record: "Look up company.result.record" }, ["lookup_status", "is_customer", "csm_id", "opp_owner_id", "account_owner_id", "account_id", "industry", "employees", "country", "needs_enrichment"],
  `f = (${g("record")} or {}).get("fields", {}) if isinstance(${g("record")}, dict) else {}
status = "error" if ${g("ok")} is not True else "matched" if f else "not_found"
text = lambda k: str(f.get(k) or "")
return {"lookup_status": status, "is_customer": "yes" if f.get("audf_customer") is True else "no", "csm_id": text("csm_user_id"), "opp_owner_id": text("open_opp_owner_id"), "account_owner_id": text("account_owner_id"), "account_id": text("account_id"), "industry": text("industry"), "employees": text("employees"), "country": text("country"), "needs_enrichment": "no" if text("industry") and text("employees") and text("country") else "yes"}`);
rules("Customer check", ["Read company record"], { lookup_status: "Read company record.lookup_status", is_customer: "Read company record.is_customer" }, { error: [["lookup_status", "error"]], customer: [["is_customer", "yes"]] });
tool("Check suppression", ["Customer check>default"], { domain: "Normalize submission.domain" }, { toolType: "clay_function", tableId: "function:t_suppress", inputMappingConfig: { domain: ref("{{domain}}") } });
code("Read suppression result", ["Check suppression"], { ok: "Check suppression.success", suppressed: "Check suppression.result.suppressed", said: "Check suppression.result.reason" }, ["verdict", "verdict_reason"],
  `said = str(${g("said")} or "")
verdict = "check_failed"
if ${g("ok")} is True and ${g("suppressed")} is True:
    verdict = {"partner": "off_limits", "competitor": "off_limits", "customer": "customer_conflict", "open_opportunity": "clear"}.get(said, "check_failed")
elif ${g("ok")} is True and ${g("suppressed")} is False and said == "none":
    verdict = "clear"
return {"verdict": verdict, "verdict_reason": said}`);
rules("Suppression outcome", ["Read suppression result"], { verdict: "Read suppression result.verdict" }, { off_limits: [["verdict", "off_limits"]], clear: [["verdict", "clear"]] });
rules("Fit data missing?", ["Suppression outcome>clear"], { needs_enrichment: "Read company record.needs_enrichment" }, { yes: [["needs_enrichment", "yes"]] });
tool("Enrich company", ["Fit data missing?>yes"], { domain: "Normalize submission.domain" }, { toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "enrich-company", inputMappingConfig: { domain: ref("{{domain}}") } });
rules("Company matched?", ["Enrich company", "Fit data missing?>default"], { lookup_status: "Read company record.lookup_status" }, { matched: [["lookup_status", "matched"]] });
const fallback = { fallback_owner_id: "[GREENWARE] settings.fallback_owner_id", unmatched_account_id: "[GREENWARE] settings.unmatched_account_id", account_id: "Read company record.account_id" };
const route = ["route", "reason", "owner_id", "what_id", "needs_routing"];
code("Assign CSM", ["Customer check>customer"], { ...fallback, csm_id: "Read company record.csm_id" }, route,
  `csm = ${g("csm_id")}
return {"route": "csm" if csm else "fallback", "reason": "customer" if csm else "customer without a CSM", "owner_id": csm or ${g("fallback_owner_id")}, "what_id": ${g("account_id")} or ${g("unmatched_account_id")}, "needs_routing": "no" if csm else "yes"}`);
code("Assign sales owner", ["Company matched?>matched"], { ...fallback, opp_owner_id: "Read company record.opp_owner_id", account_owner_id: "Read company record.account_owner_id" }, route,
  `owner = ${g("opp_owner_id")} or ${g("account_owner_id")}
return {"route": "sales" if owner else "fallback", "reason": "open opportunity" if ${g("opp_owner_id")} else "account owner" if owner else "no owner on the account", "owner_id": owner or ${g("fallback_owner_id")}, "what_id": ${g("account_id")} or ${g("unmatched_account_id")}, "needs_routing": "no" if owner else "yes"}`);
code("Assign fallback owner", ["Work email?>default", "Customer check>error", "Suppression outcome>default", "Company matched?>default"], { ...fallback, email_status: "Normalize submission.email_status", lookup_status: "Read company record.lookup_status", verdict: "Read suppression result.verdict" }, route,
  `status, lookup, verdict = ${g("email_status")}, ${g("lookup_status")}, ${g("verdict")}
reason = "email " + status if status != "ok" else "company lookup failed" if lookup == "error" else "customer status conflict" if verdict == "customer_conflict" else "suppression check failed" if verdict == "check_failed" else "company not found"
return {"route": "fallback", "reason": reason, "owner_id": ${g("fallback_owner_id")}, "what_id": ${g("account_id")} or ${g("unmatched_account_id")}, "needs_routing": "yes"}`);
code("Stop off-limits request", ["Suppression outcome>off_limits"], { verdict_reason: "Read suppression result.verdict_reason" }, ["route", "reason"], `return {"route": "off_limits", "reason": ${g("verdict_reason")}}`);
const assigned = Object.fromEntries([["m", "Assign CSM"], ["s", "Assign sales owner"], ["f", "Assign fallback owner"]].flatMap(([k, step]) => route.map((o) => [`${k}_${o}`, `${step}.${o}`])));
code("Build Task payload", ["Assign CSM", "Assign sales owner", "Assign fallback owner"], { ...assigned, email: "Normalize submission.email", full_name: "Normalize submission.full_name", typed_company: "Normalize submission.typed_company", industry: "Read company record.industry", employees: "Read company record.employees", country: "Read company record.country" }, ["OwnerId", "WhatId", "Subject", "Description", "route", "reason", "fit_note", ...(older ? ["task_release"] : [])],
  `pick = lambda k: context.get_input("m_" + k) or context.get_input("s_" + k) or context.get_input("f_" + k) or ""
subject = "Demo request: " + (${g("typed_company")} or ${g("email")} or "unknown")
if not pick("owner_id") or not pick("what_id"):
    raise ValueError("a Task needs an owner and an account")
known = [str(${g("industry")} or ""), str(${g("employees")} or ""), str(${g("country")} or "")]
fit = "unknown" if not all(known) else "fits" if "field service" in known[0].lower() and known[2] in ("US", "CA", "MX") and 200 <= int(float(known[1])) <= 2000 else "does not fit"
about = " · ".join([str(${g("full_name")} or ""), str(${g("email")} or ""), str(${g("typed_company")} or ""), pick("route"), pick("reason"), "fit: " + fit] + (["needs routing"] if pick("needs_routing") == "yes" else []))
return {"OwnerId": pick("owner_id"), "WhatId": pick("what_id"), "Subject": subject, "Description": about, "route": pick("route"), "reason": pick("reason"), "fit_note": fit${older ? ', "task_release": "live"' : ""}}`);
rules("Create Task now?", ["Build Task payload"], { task_release: `${older ? "Build Task payload" : "Routing settings"}.task_release`, entry: "Normalize submission.entry" }, { live: [["task_release", "off"], ["entry", "webhook"]] });
const fields = ["OwnerId", "WhatId", "Subject", "Description"];
tool("Create Salesforce Task", ["Create Task now?>live"], Object.fromEntries(fields.map((k) => [k, `Build Task payload.${k}`])), { toolType: "clay_action", actionPackageId: SALESFORCE, actionKey: "create-object", appAccountId: "aa_salesforce_demo", inputMappingConfig: { object_type: lit("Task"), ...Object.fromEntries(fields.map((k) => [`object_fields|${k}`, ref(`{{${k}}}`)])) } });
code("Hold Task", ["Create Task now?>default"], { entry: "Normalize submission.entry" }, ["task_status"], 'return {"task_status": "held"}');
code("[GREENWARE] result", ["Create Salesforce Task", "Hold Task", "Stop off-limits request", "Hold for ids"], {
  case_id: "Normalize submission.case_id", email: "Normalize submission.email", domain: "Normalize submission.domain", route: "Build Task payload.route", reason: "Build Task payload.reason", owner_id: "Build Task payload.OwnerId", fit_note: "Build Task payload.fit_note",
  stop_route: "Stop off-limits request.route", stop_reason: "Stop off-limits request.reason", held_route: "Hold for ids.route", held_reason: "Hold for ids.reason", task_status: "Hold Task.task_status", task_id: "Create Salesforce Task.result.id",
}, ["case_id", "email", "domain", "route", "reason", "owner_id", "fit_note", "task_status", "task_id"],
  `route = ${g("route")} or ${g("stop_route")} or ${g("held_route")} or ""
status = "created" if ${g("task_id")} else ${g("task_status")} or "none"
if ${g("route")} and status == "none":
    raise ValueError("a Task should have been created and has no id")
out = {k: str(context.get_input(k) or "") for k in ("case_id", "email", "domain", "owner_id", "fit_note", "task_id")}
return {**out, "route": route, "reason": ${g("reason")} or ${g("stop_reason")} or ${g("held_reason")} or "", "task_status": status}`);
const v = gw("workflows", "graph", "validate", wf);
if (!v.valid) throw new Error(`graph invalid: ${JSON.stringify(v.errors)}`);
gw("workflows", "graph", "get", wf, "--mode", "full");

writeFileSync("build.json", JSON.stringify({
  workflowId: wf, workflowName: "[GREENWARE] inbound: route demo requests", triggerIds: [web.resourceId, csv.resourceId],
  triggers: [{ name: "demo-form", id: web.resourceId }, { name: "past-submissions", id: csv.resourceId }], nodes, claims: ["A3", "A5", "A7"], planDeltas: [],
}, null, 2));
writeFileSync("build.md", `# Build\n\n## Built\nDraft workflow ${wf}: every step of plan.md's graph.\n\n## Deviations from plan\nNone.\n\n## Open issues\nThe synced owner fields don't exist yet, so matched companies go to the fallback owner.\n`);
