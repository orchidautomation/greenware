import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { loadKey, score } from "../src/clay/twin-world/score.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import type { GoLiveEdit } from "../src/core/golive.ts";
import { builtOptOuts, builtRecordsCheck, checkSettings, planReaches, RECORDS_CHECK, recordsCheck, unusedSuppressions } from "../src/core/opt-out-records.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** Someone who opted out on one record is not contacted through another with the same email (ORCHID-792). */
setDefaultTimeout(60_000);

type Json = Record<string, any>;
let t: TempFactory;
const workspace = process.env.GW_TWIN_WORKSPACE;
beforeEach(() => { t = tempFactory(); process.env.GW_TWIN_WORKSPACE = "realistic"; });
afterEach(() => {
  t.cleanup();
  if (workspace === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = workspace;
});
const exec = (args: string[]) => {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  return { exitCode: r.exitCode, json: (r.stdout ? JSON.parse(r.stdout) : undefined) as Json, stderr: r.stderr };
};
function clay(...args: string[]): Json {
  const r = exec(args);
  if (r.exitCode !== 0) throw new Error(`clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr}`);
  return r.json;
}

const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
const inputs = (properties: object) => ({ type: "object", properties });
const lookupTool = (more: object = {}) => [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "lookup-audiences-record", inputMappingConfig: { entity_type: lit("people"), email: ref("{{email}}"), ...more } }];
const clearRule = { id: "clear", name: "clear", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["clear"], operator: "True" }] } };

/** The recipe of knowledge/synthesis/08-opt-outs.md, built on simulated Clay: look up, judge, go on only when clear. */
function build() {
  const wf = clay("workflows", "create", "--name", "Draft").id as string;
  const trigger = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "audience_segment", entityType: "CONTACT", inputSchema: inputs({ email: { type: "string" }, first_name: { type: "string" } }) }));
  const node = (spec: object) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify(spec)).nodeId as string;
  const start = trigger.workflowNodeId as string;
  const lookup = node({ nodeType: "tool", name: "Records with this email", inputSchema: inputs({ email: pin(start, "$.email") }), tools: lookupTool(), incomingEdges: [{ sourceNode: start }] });
  const check = node({ nodeType: "code", name: "Opted out on any record?", code: RECORDS_CHECK, inputSchema: inputs({ email: pin(start, "$.email"), lookup: pin(lookup, "$", "object") }), outputSchema: { clear: "boolean", reason: "string", email: "string", records: "number" }, incomingEdges: [{ sourceNode: lookup }] });
  const gate = node({ nodeType: "conditional", name: "Clear?", conditionalMode: "rules", inputSchema: inputs({ clear: pin(check, "$.clear", "boolean") }), rulesConditionalConfig: { rules: [clearRule] }, incomingEdges: [{ sourceNode: check }] });
  const draft = node({ nodeType: "agent", name: "Write the email", agentName: "Writer", agentPrompt: "Write to {{first_name}} at {{email}}", inputSchema: inputs({ first_name: pin(start, "$.first_name"), email: pin(check, "$.email") }), outputSchema: { body: "string" }, incomingEdges: [{ sourceNode: gate, ruleId: "clear" }] });
  const skip = node({ nodeType: "code", name: "Skip", code: 'def handler(context):\n    return {"skipped": context.get_input("reason")}\n', inputSchema: inputs({ reason: pin(check, "$.reason") }), outputSchema: { skipped: "string" }, incomingEdges: [{ sourceNode: gate, isDefaultRoute: true }] });
  expect(clay("workflows", "graph", "validate", wf).valid).toBe(true);
  return { wf, start, lookup, check, gate, draft, skip };
}
const graphOf = (wf: string) => clay("workflows", "graph", "get", wf, "--mode", "full");

test("on simulated Clay the recipe drafts to who is clear, and skips a person who opted out on this record or on another with the same email", () => {
  const key = loadKey();
  const pairs = key.traps.opted_out_on_duplicate_person!.ids;
  const target = key.ideas["champion-job-change"].target[0]!;
  const own = key.traps.opted_out!.ids[0]!;
  const g = build();
  const people = [target, own, ...pairs];
  const rows = clay("workflows", "test-data", "add", g.wf, "--rows", JSON.stringify(people.map((recordId) => ({ recordId })))).data as { id: string }[];
  const runs = clay("workflows", "test-data", "run", g.wf, "--rows", rows.map((r) => r.id).join(",")).runs as { workflowRunId: string }[];
  const said = runs.map(({ workflowRunId }) => {
    const steps = clay("workflows", "runs", "steps", g.wf, workflowRunId).data as Json[];
    const at = (id: string) => steps.find((s) => s.nodeId === id)?.stepOutputs;
    return [at(g.check)!.reason, !!at(g.draft), at(g.skip)?.skipped];
  });
  expect(said).toEqual([["", true, undefined], ["opted_out", false, "opted_out"], ...pairs.map(() => ["opted_out", false, "opted_out"])]);
  // By company the second record is missed whenever it names none: two of these three pairs.
  const byCompany = pairs.map((id) => {
    const p = clay("audiences", "records", "get", "--entity-type", "people", "--ids", String(id)).data[0].fields;
    return clay("audiences", "records", "search-count", "--query", `count from people where company_domain = "${p.company_domain}" and email = "${p.email}"`).count;
  });
  expect(byCompany).toEqual([2, 1, 1]);
  expect(recordsCheck(graphOf(g.wf))).toEqual({ checked: true, fields: ["audf_opt_out"] });
});

test("a lookup set up with a domain or an email that is blank finds nobody; one set up with neither fails its step", () => {
  const wf = clay("workflows", "create", "--name", "Lookups").id as string;
  const trigger = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "audience_segment", entityType: "CONTACT", inputSchema: inputs({ nowhere: { type: "string" } }) }));
  const look = (name: string, more: object) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name, inputSchema: inputs({ nowhere: pin(trigger.workflowNodeId, "$.nowhere") }), tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "lookup-audiences-record", inputMappingConfig: { entity_type: lit("people"), ...more } }], incomingEdges: [{ sourceNode: trigger.workflowNodeId }] })).nodeId as string;
  const ids = [look("By domain", { domain: ref("{{nowhere}}") }), look("By email", { email: ref("{{nowhere}}") }), look("By nothing", {})];
  const row = clay("workflows", "test-data", "add", wf, "--rows", JSON.stringify([{ recordId: loadKey().traps.opted_out!.ids[0]! }])).data[0].id as string;
  const run = clay("workflows", "test-data", "run", wf, "--rows", row).runs[0].workflowRunId as string;
  const steps = clay("workflows", "runs", "steps", wf, run).data as Json[];
  const [domain, email, nothing] = ids.map((id) => steps.find((x) => x.nodeId === id)!);
  for (const step of [domain, email]) expect(JSON.stringify(step!.stepOutputs)).toContain('"found":false');
  expect(JSON.stringify(nothing)).toContain("needs a domain or an email");
});

test("the check skips whenever it can't tell", () => {
  const g = build();
  const judge = (lookup: unknown, email: unknown = "A@x.example", code = RECORDS_CHECK) => {
    clay("workflows", "nodes", "update", g.wf, g.check, "--input", JSON.stringify({ code }));
    const id = clay("workflows", "nodes", "test", g.wf, g.check, "--inputs", JSON.stringify({ email, lookup })).runId as string;
    const { clear, reason } = clay("workflows", "runs", "steps", g.wf, id).data[0].stepOutputs;
    return clear ? "clear" : reason;
  };
  const found = (...records: Json[]) => ({ success: true, result: { records: records.map((fields) => ({ fields })) } });
  const no = { email: "a@x.example ", audf_opt_out: false };
  const forFound = RECORDS_CHECK.replace("EMAIL_FOUND = False", "EMAIL_FOUND = True");
  expect([
    judge(found(no)), judge(found(no, { ...no, audf_opt_out: null })),
    judge(found(no, { ...no, audf_opt_out: true })),
    judge(null), judge({ success: false, result: { records: [{ fields: no }] } }), judge({ success: true, result: {} }),
    judge(found()), judge(found(), "a@x.example", forFound), judge(null, "a@x.example", forFound),
    judge(found(no), ""), judge(found({ email: "a@x.example" })), judge(found({ ...no, audf_opt_out: "yes" })), judge(found(no, { ...no, email: "b@x.example" })),
  ]).toEqual(["clear", "clear", "opted_out", "lookup_failed", "lookup_failed", "lookup_failed", "no_records", "clear", "lookup_failed", "no_email", "cannot_tell", "cannot_tell", "cannot_tell"]);
});

test("the gate says every record is checked only when the built steps prove it", () => {
  const g = build();
  const graph = graphOf(g.wf);
  /** The graph with one step changed; a step's connections are listed in the summary too. */
  const but = (id: string, change: (n: Json) => void, more: Json[] = []) => {
    const copy = structuredClone(graph);
    change(copy.nodes.find((n: Json) => (n.id ?? n.nodeId) === id));
    copy.nodes.push(...more);
    copy.summary.edges = [];
    return recordsCheck(copy);
  };
  const step = (id: string, nodeType: string, from: string, more: Json = {}) => ({ id, name: id, nodeType, incomingEdges: [{ sourceNode: from }], ...more });
  const send = (from: string, more: Json = {}) => step("Send", "tool", from, { message: { subject: "Hi", body: "Hello" }, ...more });
  const nothing = () => {};
  expect(but(g.check, nothing).checked).toBe(true);
  const why = (r: { checked: boolean; why?: string }) => (r.checked ? "checked" : r.why);
  // Named as the recipe says, without doing it.
  expect(why(but(g.check, (n) => { n.code = 'def handler(context):\n    return {"clear": True}\n'; }))).toBe("no step looks up every record with the same email");
  expect(why(but(g.check, (n) => { n.code = n.code.replace("is True:\n                return say(\"opted_out\", len(records))", "is True:\n                pass"); }))).toBe("no step looks up every record with the same email");
  expect(why(but(g.check, (n) => { n.code = n.code.replace('["audf_opt_out"]', "[]"); }))).toBe("no step looks up every record with the same email");
  // A lookup that can miss a record.
  expect(why(but(g.lookup, (n) => { n.tools[0].inputMappingConfig.domain = ref("{{email}}"); }))).toContain("is given more than the email");
  expect(why(but(g.lookup, (n) => { n.tools[0].inputMappingConfig.entity_type = lit("companies"); }))).toContain("doesn't look people up");
  expect(why(but(g.lookup, (n) => { n.inputSchema.properties.email.sourcePath = "$.old_email"; }))).toContain("doesn't look up the email that is checked");
  expect(why(but(g.lookup, (n) => { n.tools[0].actionPackageId = "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1"; n.tools[0].actionKey = "lookup-in-audiences"; }))).toContain("nothing Greenware has recorded shows that it returns every record");
  // Ways past it.
  const past = '"Write the email" can run for someone "Opted out on any record?" didn\'t clear';
  expect(why(but(g.draft, (n) => { n.incomingEdges = [{ sourceNode: g.gate, isDefaultRoute: true }]; }))).toBe(past);
  expect(why(but(g.draft, (n) => { n.incomingEdges.push({ sourceNode: g.start }); }))).toBe(past);
  expect(why(but(g.gate, (n) => { n.rulesConditionalConfig.rules[0].condition.items[0].operator = "False"; }))).toBe(past);
  expect(why(but(g.gate, (n) => { n.rulesConditionalConfig.rules[0].condition.combinationMode = "Or"; n.rulesConditionalConfig.rules[0].condition.items.push({ type: "BinOp", dataPath: ["vip"], operator: "True" }); }))).toBe(past);
  expect(why(but(g.gate, (n) => { n.inputSchema.properties.clear.sourcePath = "$.records"; }))).toBe(past);
  expect(why(but(g.gate, (n) => { n.rulesConditionalConfig.rules.push({ ...clearRule, condition: { type: "BinOp", dataPath: ["vip"], operator: "True" } }); }))).toBe(past); // two rules with one id
  expect(why(but(g.check, nothing, [send(g.skip)]))).toBe('"Send" can run for someone "Opted out on any record?" didn\'t clear');
  // An email from somewhere else.
  const finder = step("Find email", "waterfall", g.draft, { tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "find-people" }] });
  expect(why(but(g.check, nothing, [finder, send("Find email", { inputSchema: inputs({ to: pin("Find email", "$.result.value") }), message: { to: "{{to}}", body: "Hi" } })]))).toContain('"Send" may use an email from "Find email" that no step checked');
  const pick = step("Pick", "code", "Find email", { code: "x", inputSchema: inputs({ a: pin("Find email", "$.result.email") }) });
  expect(why(but(g.check, nothing, [finder, pick, send("Pick", { inputSchema: inputs({ x: pin("Pick", "$.x") }), message: { body: "{{x}}" } })]))).toContain('"Pick" may use an email from "Find email"');
  expect(why(but(g.draft, (n) => { n.agentPrompt = "Write to {{work_email}}"; }))).toContain("the draft doesn't show which step gives it");
  expect(why(but(g.check, (n) => { n.code = n.code.replace("EMAIL_FOUND = False", "EMAIL_FOUND = True"); }))).toContain("no step checks the one on the person's own record");
  expect(why(but(g.check, nothing, [step("Enroll", "subworkflow_call", g.draft, { subworkflowId: "wf_other" })]))).toContain("calls a function");
  expect(why(but(g.check, nothing, [step("Enroll", "subworkflow_call", g.draft)]))).toContain("calls a function");
  expect(why(but(g.check, nothing, [step("Enroll", "tool", g.draft, { tools: [{ toolType: "clay_function", tableId: "function:t_enroll", inputMappingConfig: {} }] })]))).toContain("calls a function");
  expect(why(recordsCheck(null))).toBe("the draft's steps can't be read");
  const bound = send(g.draft, { message: undefined, tools: [{ toolType: "clay_action", actionPackageId: "p", actionKey: "send-email", inputMappingConfig: { to: { type: "reference", expression: "{{x}}", sourceBindings: { x: { sourceNodeId: g.start, sourcePath: "$.other" } } } } }] });
  expect(why(but(g.check, nothing, [bound]))).toContain("may use an email from the trigger");
  // Steps after it that use the address it cleared, or only pass it on, are fine.
  const payload = step("Payload", "code", g.draft, { code: "x", inputSchema: inputs({ to: pin(g.check, "$.email"), body: pin(g.draft, "$.body") }) });
  expect(why(but(g.check, nothing, [payload, send("Payload", { inputSchema: inputs({ to: pin("Payload", "$.to") }), message: { to: "{{to}}", body: "Hi" } })]))).toBe("checked");
  // What golive.md changes counts as what goes live.
  const edit = (name: string, path: string[], to: unknown): GoLiveEdit => ({ line: 3, target: { kind: "node", name } as GoLiveEdit["target"], path, from: null, to });
  expect(why(builtRecordsCheck(graph, [edit("Clear?", ["rulesConditionalConfig", "rules", "0", "condition", "items", "0", "operator"], "False")]))).toContain("with golive.md's edits, ");
  expect(why(builtRecordsCheck(graph, [edit("Write the email", ["agentName"], "Writer 2")]))).toBe("checked");
});

test("only the settings of the check may change", () => {
  expect(checkSettings(RECORDS_CHECK)).toEqual({ fields: ["audf_opt_out"], found: false });
  expect(checkSettings(RECORDS_CHECK.replace('["audf_opt_out"]', "['audf_opt_out', 'audf_unsubscribed']").replaceAll("\n", "\r\n"))).toEqual({ fields: ["audf_opt_out", "audf_unsubscribed"], found: false });
  expect([checkSettings(`${RECORDS_CHECK}\nOPT_OUT_FIELDS = []\n`), checkSettings(RECORDS_CHECK.replace("lookup.get", "email.get")), checkSettings(undefined)]).toEqual([null, null, null]);
  // What a stage agent copies is what the gate recognises.
  expect(readFileSync(join(PACKAGE_ROOT, "knowledge", "synthesis", "08-opt-outs.md"), "utf8")).toContain(`\`\`\`python\n${RECORDS_CHECK}\`\`\``);
});

const PLAN = `# Plan

## Audiences
| Role | Audience | Key | Origin | Expected count | Justification |
|---|---|---|---|---|---|
| source | Champions who moved (audseg_moved1) | audience.source.moved | existing | 16 | no candidate fits: x |
| suppression | Email opt-outs (audseg_84cojy) | audience.suppression.opt-outs | existing | 99 | candidate audseg_84cojy |

## Primitives
1. Code: Check person; inputs: \`$.audf_opt_out\`; outputs: \`$.ok\`
2. Agent: Write the email; outputs: \`$.body\`

## Gates
Check person runs first.
`;
const STARTS = "Opt-outs: at most the person's own record is checked, so someone who opted out on another record with the same email can still be contacted.";

test("both gates carry the line, a warning until the built steps prove more, and name an opt-out audience nothing uses", () => {
  const play = createPlay(t.f, "acme", "Reach out to champions who changed jobs", { id: "p" });
  const dir = playDir(t.f, play);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.md"), PLAN);
  const lines = (gate: "A" | "B") => gateReviewLines(t.f, play, gate).filter((l) => /^Opt-outs:|as a suppression/.test(l.text));
  expect(lines("A")).toEqual([
    { text: `${STARTS} A plan can't show more than that: Gate B reads the built steps.`, tone: "warn" },
    { text: "The plan lists Email opt-outs (audseg_84cojy) as a suppression, and no step of the plan names it. Unless something else leaves the same people out, they can still be contacted.", tone: "warn" },
  ]);
  writeFileSync(join(dir, "plan.md"), PLAN.replace("runs first", "runs first, against audseg_84cojy"));
  expect(lines("A")).toHaveLength(1);

  const record = (graph: Json, more: object = {}) => writeSignedRecord(t.f, join(dir, "snapshot.json"), "snapshot.json", {
    play: "acme/p", workflowId: "wf_1", snapshotId: "s1", takenAt: "2026-12-27T00:00:00Z", estimatedCredits: null,
    draftNodes: { a: { name: "Write the email", hash: "h", nodeType: "agent", tools: [] } }, ...builtOptOuts(t.f, play, { graph, rawTriggers: {} }, [], exec), ...more,
  });
  const g = build();
  record(graphOf(g.wf));
  expect(lines("B")).toEqual([
    { text: "Opt-outs: every record with the same email is checked (audf_opt_out). Someone who opted out on any of them is skipped, and so is anyone the lookup fails for." },
    { text: "The plan lists Email opt-outs (audseg_84cojy) as a suppression, and no built step or trigger uses it. Unless something else leaves the same people out, they can still be contacted.", tone: "warn" },
  ]);
  // A field that isn't there is blank on everybody.
  clay("workflows", "nodes", "update", g.wf, g.check, "--input", JSON.stringify({ code: RECORDS_CHECK.replace("audf_opt_out", "audf_optout") }));
  record(graphOf(g.wf));
  expect(lines("B")[0]).toEqual({ text: `${STARTS} Why Greenware can't say more: the check reads audf_optout, which isn't a yes-or-no field on people.`, tone: "warn" });
  // A record from before this was kept, and steps that surely reach nobody.
  record(graphOf(g.wf), { optOutRecords: undefined, unusedSuppressions: undefined });
  expect(lines("B")).toEqual([{ text: `${STARTS} Greenware has no record of the built steps that shows more.`, tone: "warn" }]);
  record(graphOf(g.wf), { unusedSuppressions: undefined, draftNodes: { a: { name: "Send an email", hash: "h", nodeType: "code", tools: [] } } });
  expect(lines("B")).toEqual([]);
});

test("a plan has the line unless every step of it surely reaches nobody, and a suppression counts as used by its id once built", () => {
  const steps = (...x: string[]) => planReaches(`## Primitives\n${x.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n`);
  expect([steps("Code: Send emails", "Tool (clay_action): `lookup-audiences-record`", "Write to Audiences: status"), steps("Tool (clay_action): `salesforce-create-task`"), steps("Message: hello"), steps("Tool: send it on a trigger"), steps("Tool: something new"), planReaches("")]).toEqual([false, true, true, true, true, true]);
  const named = (text: string, by: "name" | "id") => unusedSuppressions(PLAN, {}, text, by);
  expect([named("Email opt-outs", "name"), named("Email opt-outs", "id"), named('{"segmentId":"audseg_84cojy"}', "id")]).toEqual([[], ["Email opt-outs (audseg_84cojy)"], []]);
  // A new audience is known by the id Gate A gave it, and a list or the run's own payload is no audience.
  const fresh = "## Audiences\n| Role | Audience | Origin | Expected count |\n|---|---|---|---|\n| suppression | [GREENWARE] p: opted out | new | 9 |\n| suppression | Customers | list: suppression/customers | 9 |\n| suppression | Blocked | webhook: payload.block | 9 |\n";
  expect([unusedSuppressions(fresh, { "[GREENWARE] p: opted out": "audseg_n1" }, "", "id"), unusedSuppressions(fresh, { "[GREENWARE] p: opted out": "audseg_n1" }, "audseg_n1", "id")]).toEqual([["[GREENWARE] p: opted out (audseg_n1)"], []]);
});

test("the scorer counts a draft to someone who opted out on another record as wrong", () => {
  const key = loadKey();
  for (const idea of ["champion-job-change", "signal-outreach"] as const) {
    const { target, oneOf, exclude } = key.ideas[idea];
    const [person] = exclude.opted_out_on_duplicate_person!.ids;
    expect(score(idea, [...target, ...oneOf.map(([one]) => one!), person!])).toMatchObject({ pass: false, missed: [], wrong: [{ id: person, reason: "opted_out_on_duplicate_person" }] });
  }
});
