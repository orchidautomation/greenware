import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUDIENCE_LOOKUP } from "../src/clay/audience-lookup.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { loadKey, score } from "../src/clay/twin-world/score.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { clientDir, PACKAGE_ROOT } from "../src/core/factory.ts";
import type { GoLiveEdit } from "../src/core/golive.ts";
import { builtOptOuts, planReaches, unusedSuppressions } from "../src/core/opt-out-records.ts";
import { gateBlock } from "../src/core/gate-block.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { suppressionCode } from "../src/core/suppression.ts";
import { detailLines } from "../src/tui/model.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { editTwin } from "./twin-post-publish.ts";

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

/** What a stage agent copies: the code in the recipe itself. */
const RECORDS_CHECK = /```python\n([\s\S]*?)```/.exec(readFileSync(join(PACKAGE_ROOT, "knowledge", "synthesis", "08-opt-outs.md"), "utf8"))![1]!;
const BY = AUDIENCE_LOOKUP.by;

const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
const inputs = (properties: object) => ({ type: "object", properties });
const lookupTool = (more: object = {}) => [{ toolType: "clay_action", actionPackageId: AUDIENCE_LOOKUP.packageId, actionKey: AUDIENCE_LOOKUP.key, inputMappingConfig: { entityType: lit("CONTACT"), [BY]: lit(["email"]), "fields|email": ref("{{email}}"), limit: lit(50), ...more } }];
const clearRule = { id: "clear", name: "clear", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["clear"], operator: "True" }] } };

/** The recipe of knowledge/synthesis/08-opt-outs.md, built on simulated Clay: look up, judge, go on only when clear. */
function build() {
  const wf = clay("workflows", "create", "--name", "Draft").id as string;
  const trigger = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "audience_segment", entityType: "CONTACT", inputSchema: inputs({ email: { type: "string" }, first_name: { type: "string" } }) }));
  const node = (spec: object) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify(spec)).nodeId as string;
  const start = trigger.workflowNodeId as string;
  const lookup = node({ nodeType: "tool", name: "Records with this email", inputSchema: inputs({ email: pin(start, "$.fields.email") }), tools: lookupTool(), incomingEdges: [{ sourceNode: start }] });
  const check = node({ nodeType: "code", name: "Opted out on any record?", code: RECORDS_CHECK, inputSchema: inputs({ email: pin(start, "$.fields.email"), lookup: pin(lookup, "$", "object") }), outputSchema: { clear: { type: "boolean", description: "clear" }, reason: { type: "string", description: "reason" }, email: { type: "string", description: "email" }, records: { type: "number", description: "records" } }, incomingEdges: [{ sourceNode: lookup }] });
  const gate = node({ nodeType: "conditional", name: "Clear?", conditionalMode: "rules", inputSchema: inputs({ clear: pin(check, "$.clear", "boolean") }), rulesConditionalConfig: { rules: [clearRule] }, incomingEdges: [{ sourceNode: check }] });
  const draft = node({ nodeType: "agent", name: "Write the email", agentName: "Writer", agentPrompt: "Write to {{first_name}} at {{email}}", inputSchema: inputs({ first_name: pin(start, "$.fields.first_name"), email: pin(check, "$.email") }), outputSchema: { body: { type: "string", description: "body" } }, incomingEdges: [{ sourceNode: gate, ruleId: "clear" }] });
  const skip = node({ nodeType: "code", name: "Skip", code: 'def handler(context):\n    return {"skipped": context.get_input("reason")}\n', inputSchema: inputs({ reason: pin(check, "$.reason") }), outputSchema: { skipped: { type: "string", description: "skipped" } }, incomingEdges: [{ sourceNode: gate, isDefaultRoute: true }] });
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
});

test("simulated Clay's lookup takes the inputs Clay's schema has: 5 records without a limit, 50 at most, and a fixed number only", () => {
  const schema = clay("workflows", "actions", "schema", AUDIENCE_LOOKUP.packageId, AUDIENCE_LOOKUP.key);
  expect(schema.inputParameters.map((p: Json) => [p.name, p.type, p.required === true])).toEqual([["entityType", "select", true], ["fields", "dynamic-fields", false], ["segmentFilters", "dynamic-fields", false], ["signalDaysLookback", "number", false], ["dataToInclude", "select", false], ["limit", "number", false]]);
  expect([schema.inputParameters.at(-1).typeSettings, schema.outputParameters]).toEqual([{ type: "number", constant: true, min: 1, max: 50, defaultValue: 5 }, []]);

  // gw writes these out: a copy of its source alone, as install.test.ts packs, has no fixtures to import.
  const recorded = JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "twin", "recorded-handoff-actions.json"), "utf8")).actions as Json[];
  expect(recorded.filter((a) => a.actionKey === AUDIENCE_LOOKUP.key).map((a) => a.packageId)).toEqual([AUDIENCE_LOOKUP.packageId]);
  expect([...new Bun.Glob("**/*.{ts,tsx}").scanSync(join(PACKAGE_ROOT, "src"))].filter((x) => /(?:from|import)\s*\(?\s*["'][^"']*fixtures\//.test(readFileSync(join(PACKAGE_ROOT, "src", x), "utf8")))).toEqual([]);

  const wf = clay("workflows", "create", "--name", "Lookups").id as string;
  const trigger = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: inputs({ country: { type: "string" }, nowhere: { type: "string" }, many: { type: "number" } }) }));
  const from = trigger.workflowNodeId as string;
  const base = { entityType: lit("CONTACT"), [BY]: lit(["country"]), "fields|country": ref("{{country}}") };
  const look = (mapping: object) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Look", inputSchema: inputs({ country: pin(from, "$.country"), nowhere: pin(from, "$.nowhere"), many: pin(from, "$.many", "number") }), tools: [{ ...lookupTool()[0], inputMappingConfig: mapping }], incomingEdges: [{ sourceNode: from }] })).nodeId as string;
  const problem = (mapping: object) => { const id = look(mapping); const said = clay("workflows", "graph", "validate", wf).errors.filter((e: Json) => e.nodeId === id).map((e: Json) => e.message); clay("workflows", "nodes", "delete", wf, id); return said.join(); };
  expect([problem(base), problem({ ...base, limit: lit(1) }), problem({ ...base, limit: lit(50) })]).toEqual(["", "", ""]);
  for (const bad of [0, 51, 2.5, "50", null]) expect(problem({ ...base, limit: lit(bad) })).toContain("takes a whole number from 1 to 50");
  expect(problem({ ...base, limit: ref("{{many}}") })).toContain("takes only a fixed number there");

  const ask = (mapping: object) => {
    const id = look(mapping);
    const run = clay("workflows", "nodes", "test", wf, id, "--inputs", JSON.stringify({ country: "Germany", nowhere: null, many: 50 })).runId as string;
    const step = clay("workflows", "runs", "steps", wf, run).data[0] as Json;
    return { records: step.stepOutputs?.result?.records as Json[] | undefined, says: step.stepOutputs?.simulatorAssumption as string | undefined, error: step.errors?.[0] as string | undefined };
  };
  expect([ask(base), ask({ ...base, limit: lit(50) })].map((x) => x.records!.length)).toEqual([5, 50]);
  expect(ask(base).records![0]!.fields).toMatchObject({ id: expect.any(Number), Country: "Germany", "Email Opt-Out": null });
  expect(ask(base).says).toContain("no real run of it is recorded");
  expect(ask({ ...base, "fields|country": ref("{{nowhere}}") }).records).toEqual([]);
  expect(ask({ ...base, limit: lit(51) }).error).toContain("must be a whole number from 1 to 50");
  // The fields to look up by are named first, and each named one has its value. The live form showed the inputs; the refusal is assumed.
  const { [BY]: _, ...unnamed } = base;
  for (const [mapping, why] of [
    [unnamed, `needs ${BY}`], [{ ...base, [BY]: lit([]) }, `needs ${BY}`], [{ ...base, [BY]: lit("country") }, `needs ${BY}`],
    [{ ...base, "fields|email": ref("{{country}}") }, "doesn't list email"], [{ ...base, [BY]: lit(["country", "email"]) }, "fields|email has no value"],
  ] as const) expect([problem(mapping), ask(mapping).error]).toEqual([expect.stringContaining(why), expect.stringContaining(why)]);
});

test("a lookup limited to saved audiences finds only records in one of them that match its fields too, and says what it can't tell", () => {
  const IN = AUDIENCE_LOOKUP.audiences;
  const where = (...items: [string, string][]) => JSON.stringify({ type: "GroupOp", combinationMode: "And", items: items.map(([field, value]) => ({ type: "BinOp", key: field, dataPath: [field], operator: "Equal", value })) });
  const save = (name: string, filter: string, entity = "people") => clay("audiences", "create", "--entity-type", entity, "--name", name, "--filter", filter).id as string;
  const people = clay("audiences", "records", "search-ids", "--entity-type", "people", "--filter", where(["country", "Germany"]), "--limit", "10000").data as (number | { recordId: number })[];
  const [one, two, other] = people.map((x) => (typeof x === "number" ? x : x.recordId)).map((id) => clay("audiences", "records", "get", "--entity-type", "people", "--ids", String(id)).data[0] as { recordId: number; fields: Record<string, string> }).filter((r, i, all) => r.fields.email && all.findIndex((x) => x.fields.email === r.fields.email) === i);
  const only = (r: { fields: Record<string, string> }) => save(`Only ${r.fields.email}`, where(["email", r.fields.email!]));
  const [first, second, companies] = [only(one!), only(two!), save("Firms", where(["country", "Germany"]), "companies")];

  const wf = clay("workflows", "create", "--name", "Lookups").id as string;
  const from = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: inputs({ country: { type: "string" }, email: { type: "string" }, list: { type: "array" } }) })).workflowNodeId as string;
  const base = { entityType: lit("CONTACT"), [BY]: lit(["country"]), "fields|country": ref("{{country}}"), limit: lit(50) };
  const look = (mapping: object, email = "") => {
    const id = clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Look", inputSchema: inputs({ country: pin(from, "$.country"), email: pin(from, "$.email"), list: pin(from, "$.list", "array") }), tools: [{ ...lookupTool()[0], inputMappingConfig: { ...base, ...mapping } }], incomingEdges: [{ sourceNode: from }] })).nodeId as string;
    const valid = clay("workflows", "graph", "validate", wf).errors.filter((e: Json) => e.nodeId === id).map((e: Json) => e.message).join() as string;
    const run = clay("workflows", "nodes", "test", wf, id, "--inputs", JSON.stringify({ country: "Germany", email, list: [first] })).runId as string;
    const step = clay("workflows", "runs", "steps", wf, run).data[0] as Json;
    clay("workflows", "nodes", "delete", wf, id);
    return { valid, ids: (step.stepOutputs?.result?.records as Json[] | undefined)?.map((r) => r.fields.id as number), says: step.stepOutputs?.simulatorAssumption as string | undefined, error: step.errors?.[0] as string | undefined };
  };
  const byId = (ids: number[]) => ids.sort((a, b) => a - b);

  // In at least one of them, and matching: the third person matches the country and is in neither.
  const both = look({ [IN]: lit([first, second]) });
  expect([both.valid, byId(both.ids!)]).toEqual(["", byId([one!.recordId, two!.recordId])]);
  expect(both.ids).not.toContain(other!.recordId);
  expect(both.says).toContain("in Clay they are who was there at each audience's last refresh");
  const email = { [BY]: lit(["email"]), "fields|country": undefined, "fields|email": ref("{{email}}") };
  expect(look({ ...email, [IN]: lit([first]) }, one!.fields.email).ids).toEqual([one!.recordId]);
  expect(look({ ...email, [IN]: lit([first]) }, two!.fields.email).ids).toEqual([]);
  // Left blank it searches every record, and says nothing of audiences.
  const all = look({});
  expect([all.ids!.length, all.says!.includes("last refresh")]).toEqual([50, false]);
  for (const blank of [[], null]) expect(look({ [IN]: lit(blank) }).ids).toEqual(all.ids);

  // Wrong ones are refused before a run and by one.
  for (const [mapping, why] of [
    [{ [IN]: lit([first, "audseg_nowhere"]) }, "this workspace has no saved audience audseg_nowhere"],
    [{ [IN]: lit(Array.from({ length: 21 }, () => first)) }, "names 21 saved audiences in segmentFilters|segmentIds, and it takes at most 20"],
    [{ [IN]: ref("{{list}}") }, "takes only fixed saved-audience IDs in segmentFilters|segmentIds, not a value from a step"],
    [{ [IN]: lit(first) }, "takes a list of saved-audience IDs"],
    [{ "segmentFilters|in": lit([first]) }, "has no input segmentFilters|in"],
  ] as const) {
    const { valid, error } = look(mapping);
    expect([valid, error]).toEqual([expect.stringContaining(why), expect.stringContaining(why)]);
  }
  expect(look({ [IN]: lit(Array.from({ length: 20 }, () => first)) }).ids).toEqual([one!.recordId]);
  expect(look({ [IN]: lit([companies]) }).error).toContain(`the saved audience ${companies} holds companies, and this lookup is for people`);
  // Who is in it can't be worked out: it says so, and finds nobody and nothing.
  editTwin(t.f, (s) => { (s as unknown as { audiences: ({ id: string; filter: unknown } | null)[] }).audiences.find((a) => a?.id === second)!.filter = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "created_at", dataPath: ["created_at"], operator: "Equal", value: "2026-01-01" }] }; });
  const open = look({ [IN]: lit([first, second]) });
  expect([open.ids, open.error]).toEqual([undefined, expect.stringContaining(`simulated Clay can't tell who is in the saved audience ${second}: it does not model`)]);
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
  // By display name, as Clay's published skills say, or by id: no real run has shown which.
  const no = { Email: "a@x.example ", "Email Opt-Out": false };
  const forFound = RECORDS_CHECK.replace("EMAIL_FOUND = False", "EMAIL_FOUND = True");
  expect([
    judge(found(no)), judge(found(no, { email: "A@x.example", audf_opt_out: null })),
    judge(found(no, { ...no, "Email Opt-Out": true })), judge(found({ email: "a@x.example", audf_opt_out: true })), judge(found({ ...no, audf_opt_out: true })),
    judge(null), judge({ success: false, result: { records: [{ fields: no }] } }), judge({ success: true, result: {} }),
    judge(found()), judge(found(), "a@x.example", forFound), judge(null, "a@x.example", forFound),
    judge(found(no), ""), judge(found({ Email: "a@x.example" })), judge(found(no, { Email: "b@x.example" }, { email: "a@x.example" })), judge(found({ ...no, "Email Opt-Out": "yes" })), judge(found(no, { ...no, Email: "b@x.example" })),
  ]).toEqual(["clear", "clear", "opted_out", "opted_out", "opted_out", "lookup_failed", "lookup_failed", "lookup_failed", "no_records", "clear", "lookup_failed", "no_email", "opt_out_not_shown", "opt_out_not_shown", "cannot_tell", "cannot_tell"]);
  // As many as the lookup can return: there may be one more.
  const many = (n: number, last: Json = no) => judge(found(...Array.from({ length: n - 1 }, () => no), last));
  expect([many(49), many(50), many(50, { ...no, "Email Opt-Out": true })]).toEqual(["clear", "cannot_tell", "opted_out"]);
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
const member = (value: string) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["segments"], operator: "NotContain", value }] });
const SECOND = "Greenware hasn't confirmed that a second record with the same email is checked too.";
const CANT_TELL = "Greenware can't tell which opt-out field or list this play uses, or whether it uses one.";
const NOR = "Nor has it confirmed that a second record with the same email is checked.";
const FIELD = "the opt-out field Email Opt-Out (audf_opt_out)";
/** What the gate says of opt-outs: first the field or list, then each audience the plan lists and doesn't surely use. */
const gateLines = (play: Parameters<typeof gateReviewLines>[1], gate: "A" | "B") => gateReviewLines(t.f, play, gate).map((l) => ({ ...l, text: l.text.trim() }))
  .filter((l) => /^Opt-outs:|as a suppression|^The plan names /.test(l.text)).sort((a, b) => Number(b.text.startsWith("Opt-outs:")) - Number(a.text.startsWith("Opt-outs:")));
/** A play whose signed snapshot is what Build records of a draft. */
function played(plan = PLAN) {
  const play = createPlay(t.f, "acme", "Reach out to champions who changed jobs", { id: "p" });
  const dir = playDir(t.f, play);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.md"), plan);
  const sign = (more: object) => writeSignedRecord(t.f, join(dir, "snapshot.json"), "snapshot.json", { play: "acme/p", workflowId: "wf_1", snapshotId: "s1", takenAt: "2026-12-27T00:00:00Z", estimatedCredits: null, draftNodes: { a: { name: "Write the email", hash: "h", nodeType: "agent", tools: [] } }, ...more });
  const record = (graph: Json, edits: GoLiveEdit[] = [], rawTriggers: Json = {}, read = exec) => {
    sign(builtOptOuts(t.f, play, { graph, rawTriggers }, edits, new Map(), read));
    return gateLines(play, "B")[0]!;
  };
  return { play, dir, sign, record };
}
const edit = (kind: "node" | "trigger", name: string, path: string[], to: unknown): GoLiveEdit => ({ line: 3, target: (kind === "node" ? { kind, name } : { kind, triggerType: name }) as GoLiveEdit["target"], path, from: null, to });
/** The graph with one step changed. */
const but = (graph: Json, id: string, change: (n: Json) => void) => { const copy = structuredClone(graph); change(copy.nodes.find((n: Json) => (n.id ?? n.nodeId) === id)); return copy; };

test("Gate B names the opt-out field that goes live, and says that a second record isn't confirmed, recipe or not", () => {
  const g = build();
  const graph = graphOf(g.wf);
  const { record, sign, play } = played();
  const plain = { text: `Opt-outs: this play reads ${FIELD}. ${SECOND}` };
  expect(record(graph)).toEqual(plain);
  // Without the recipe: a step that reads it on the person's own record.
  const none = but(graph, g.check, (n) => { n.code = "def handler(context):\n    return {}\n"; });
  const reads = (change: (n: Json) => void) => record(but(none, g.check, change));
  const cannot = { text: `Opt-outs: ${CANT_TELL} ${NOR}`, tone: "warn" as const };
  expect(reads(() => {})).toEqual(cannot);
  expect(reads((n) => { n.inputSchema.properties.stop = pin(g.start, "$.audf_opt_out"); })).toEqual(plain);
  expect(reads((n) => { n.inputSchema.properties.stop = pin(g.lookup, "$.result.records[0].fields.Email Opt-Out"); })).toEqual(plain);
  expect(reads((n) => { n.code = 'def handler(context):\n    return {"ok": not context.get_input("person").get("audf_opt_out")}\n'; })).toEqual(plain);
  expect(record(but(none, g.draft, (n) => { n.agentPrompt = "Write, unless {{audf_opt_out}}"; }))).toEqual(plain);
  // Said, written or commented out is not read.
  for (const change of [
    (n: Json) => { n.name = "Check {{audf_opt_out}}"; n.description = "Reads {{audf_opt_out}}"; },
    (n: Json) => { n.code = '# person["audf_opt_out"]\ndef handler(context):\n    """person["audf_opt_out"]"""\n    out = {}\n    out["audf_opt_out"] = "#"  # person.get("audf_opt_out")\n    return out\n'; },
    (n: Json) => { n.outputSchema = { audf_opt_out: "boolean", why: "{{audf_opt_out}}" }; },
    (n: Json) => { n.inputSchema.properties.audf_opt_out = pin(g.start, "$.fields.first_name"); n.code = 'def handler(context):\n    return {"x": context.get_input("audf_opt_out")}\n'; },
    (n: Json) => { n.inputSchema = { ...n.inputSchema.properties, audf_opt_out: pin(g.start, "$.fields.first_name") }; n.code = 'def handler(context):\n    return {"x": context.get_input("audf_opt_out")}\n'; }, // the same as flat fields
    (n: Json) => { n.inputSchema.properties.x = pin(g.draft, "$.audf_opt_out"); }, // an agent's own output of that name
    (n: Json) => { n.nodeType = "tool"; n.tools = [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record", inputMappingConfig: { "mappedFields|audf_opt_out": lit(true) } }]; },
  ]) expect(reads(change)).toEqual(cannot);

  // What golive.md changes is what counts, and a difference shows both.
  const other = RECORDS_CHECK.replace("audf_opt_out", "audf_buying_role");
  expect(record(graph, [edit("node", "Opted out on any record?", ["code"], other)])).toEqual({ text: `Opt-outs: once published, this play reads the opt-out field Buying Role (audf_buying_role). The tested draft reads ${FIELD}. Buying Role (audf_buying_role) isn't a yes-or-no field. ${SECOND}`, tone: "warn" as const });
  expect(record(graph, [edit("node", "Opted out on any record?", ["code"], "def handler(context):\n    return {}\n")])).toEqual({ text: `Opt-outs: once published, ${CANT_TELL} The tested draft reads ${FIELD}. ${NOR}`, tone: "warn" as const });
  expect(record(none, [edit("node", "Opted out on any record?", ["code"], RECORDS_CHECK)])).toEqual({ text: `Opt-outs: once published, this play reads ${FIELD}. Greenware can't tell that the tested draft reads any. ${SECOND}`, tone: "warn" as const });
  expect(record(graph, [edit("node", "Write the email", ["agentName"], "Writer 2")])).toEqual(plain);

  // Whether the field is there, and is a yes-or-no one.
  const wrong = but(graph, g.check, (n) => { n.code = RECORDS_CHECK.replace("audf_opt_out", "audf_optout"); });
  expect(record(wrong)).toEqual({ text: `Opt-outs: this play reads the opt-out field audf_optout. Clay has no field audf_optout on people. ${SECOND}`, tone: "warn" as const });
  expect(record(graph, [], {}, () => ({ exitCode: 1, json: {}, stderr: "" }))).toEqual({ text: `Opt-outs: this play reads the opt-out field audf_opt_out. Greenware couldn't check that audf_opt_out is a yes-or-no field on people. ${SECOND}`, tone: "warn" as const });

  // An email list is one too, a list of domains isn't.
  const listed = (kind: "email" | "domain") => record(but(none, g.check, (n) => { n.code = suppressionCode({ name: "stop-list", kind, values: ["a@x.example"], skipped: 0, skippedExamples: [], source: "stop.csv" }); }));
  expect(listed("email")).toEqual({ text: `Opt-outs: this play reads the suppression list stop-list. ${SECOND}` });
  expect(listed("domain")).toEqual(cannot);

  // A draft from before this was kept, and steps that surely reach nobody.
  sign({});
  expect(gateLines(play, "B")).toEqual([cannot]);
  sign({ draftNodes: { a: { name: "Send an email", hash: "h", nodeType: "code", tools: [] } } });
  expect(gateLines(play, "B")).toEqual([]);
});

test("a saved audience counts by whom it leaves out, and only one that a step or trigger is set to is used", () => {
  const g = build();
  const none = but(graphOf(g.wf), g.check, (n) => { n.code = "x"; });
  const { record, play } = played();
  const unused = { text: "The plan lists Email opt-outs (audseg_84cojy) as a suppression, and nothing that goes live uses it. Unless something else leaves the same people out, they can still be contacted.", tone: "warn" as const };
  const trigger = (segmentId: string) => ({ t1: { triggerType: "audience_scheduled", segmentId } });
  const outs = clay("audiences", "list", "--entity-type", "people").data.find((a: Json) => a.name === "Email opt-outs").id as string;
  expect(outs).toBe("audseg_84cojy");
  expect(record(none, [], trigger(outs)).text).toContain(`this play reads ${FIELD}.`);
  expect(gateLines(play, "B")).toHaveLength(1);
  // Swapped at go-live: gone from what is used, too.
  expect(record(none, [edit("trigger", "audience_scheduled", ["segmentId"], "audseg_other1")], trigger(outs)).text).toContain(`once published, ${CANT_TELL} The tested draft reads ${FIELD}.`);
  expect(gateLines(play, "B")[1]).toEqual(unused);
  // Named in a step's name, description, prompt, code or the text of a message is not used.
  for (const change of [(n: Json) => { n.name = `Skip ${outs}`; }, (n: Json) => { n.description = outs; }, (n: Json) => { n.agentPrompt = `Leave out ${outs}`; }, (n: Json) => { n.code = `skip = "${outs}"`; }, (n: Json) => { n.message = { body: outs }; }]) {
    record(but(none, g.draft, change));
    expect(gateLines(play, "B")[1]).toEqual(unused);
  }
  const sends = (text: string) => (n: Json) => { n.nodeType = "tool"; n.tools = [{ toolType: "clay_action", actionPackageId: "pkg_slack", actionKey: "send-message", inputMappingConfig: { text: lit(text) } }]; };
  record(but(none, g.draft, sends(`Nobody checked ${outs}`)));
  expect(gateLines(play, "B")[1]).toEqual(unused);
  record(none, [], { t1: { triggerType: "manual", name: `Without ${outs}`, description: outs } });
  expect(gateLines(play, "B")[1]).toEqual(unused);
  // Nor inside a longer text: only a lookup in Audiences, a rule and a saved filter go by one.
  const given = (tool: Json) => (n: Json) => { n.nodeType = "tool"; n.tools = [tool]; };
  for (const change of [
    given({ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "use-ai", inputMappingConfig: { prompt: lit(`Say no for anyone in ${outs}`) } }),
    given({ toolType: "function", functionId: "fn_1", inputMappingConfig: { note: lit(`skip ${outs}`) } }),
    (n: Json) => { n.tools = [{ toolType: "function", functionId: "fn_1", inputMappingConfig: { note: lit(`skip ${outs}`) } }]; },
  ]) {
    record(but(none, g.draft, change));
    expect(gateLines(play, "B")[1]).toEqual(unused);
  }
  record(but(none, g.lookup, (n) => { n.tools[0].inputMappingConfig.email = { ...ref("{{email}}"), description: `Not checked against ${outs}` }; }));
  expect(gateLines(play, "B")[1]).toEqual(unused);
  for (const text of [`not checked against ${outs}`, outs]) {
    record(none, [], { t1: { triggerType: "manual", inputSchema: inputs({ email: { type: "string", description: text } }) } });
    expect(gateLines(play, "B")[1]).toEqual(unused);
  }
  record(none, [], { t1: { triggerType: "manual", note: `without ${outs}` } });
  expect(gateLines(play, "B")[1]).toEqual(unused);
  // Set as the whole value, it counts in any step, and in a trigger's own settings however deep.
  record(but(none, g.draft, given({ toolType: "function", functionId: "fn_1", inputMappingConfig: { leave_out: lit(outs) } })));
  expect(gateLines(play, "B")).toHaveLength(1);
  record(none, [], { t1: { triggerType: "audience_scheduled", filters: { not: [{ segment: outs }] } } });
  expect(gateLines(play, "B")).toHaveLength(1);
  // Used, whole, inside a query, or in a rule.
  for (const [id, change] of [
    [g.lookup, (n: Json) => { n.tools[0].inputMappingConfig[AUDIENCE_LOOKUP.audiences] = lit([outs]); }],
    [g.lookup, (n: Json) => { n.tools[0].inputMappingConfig.query = lit(`count from people where segment = "${outs}"`); }],
    [g.gate, (n: Json) => { n.rulesConditionalConfig.rules[0].condition.items.push({ type: "BinOp", dataPath: ["segments"], operator: "NotContain", value: outs }); }],
  ] as const) {
    record(but(none, id, change));
    expect(gateLines(play, "B")).toHaveLength(1);
  }
  record(but(none, g.gate, (n) => { n.rulesConditionalConfig.rules[0].name = `Not in ${outs}`; }));
  expect(gateLines(play, "B")[1]).toEqual(unused);
  // In the filter of the saved audience it starts from, whose members it leaves out.
  const from = (other: string) => record(none, [], trigger("audseg_from1"), (args) => (args[1] === "get" && args[2] === "audseg_from1" ? { exitCode: 0, json: { filter: member(other) }, stderr: "" } : exec(args)));
  expect(from(outs).text).toContain(`this play reads ${FIELD}.`);
  expect(gateLines(play, "B")).toHaveLength(1);
  from("audseg_other1");
  expect(gateLines(play, "B")[1]).toEqual(unused);
});

test("Gate A names the field the plan's steps are given, and an audience no step is given", () => {
  const { play, dir } = played();
  const unused = { text: "The plan lists Email opt-outs (audseg_84cojy) as a suppression, and no step of the plan is given it. Unless something else leaves the same people out, they can still be contacted.", tone: "warn" as const };
  const plan = (from: string, to: string) => { writeFileSync(join(dir, "plan.md"), PLAN.replace(from, to)); return gateLines(play, "A"); };
  const reads = (more = "") => `Opt-outs: this play reads ${FIELD}.${more} ${SECOND}`;
  const facts = (fields: Json[]) => writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify({ collectedAt: "2026-12-27T00:00:00Z", workspaceId: null, recordCounts: {}, audiences: {}, fields: { people: fields }, audiencesAvailable: true }));
  facts([{ id: "audf_opt_out", name: "Email Opt-Out", dataType: "boolean" }]);
  expect(plan("", "")).toEqual([{ text: reads() }, unused]);
  expect(plan("`$.audf_opt_out`", "`$.email`, `Email Opt-Out`")[0]).toEqual({ text: reads() });
  // Only a step's inputs count: not its outputs, its other words, or another section.
  for (const [from, to] of [["`$.audf_opt_out`", "`$.email`"], ["inputs: `$.audf_opt_out`;", "reads `audf_opt_out`;"], ["inputs: `$.audf_opt_out`; outputs: `$.ok`", "inputs: `$.email`; outputs: `$.audf_opt_out`"], ["inputs: `$.audf_opt_out`; outputs: `$.ok`", "inputs: `$.email`. It ignores `audf_opt_out`"]] as const) expect(plan(from, to)[0]).toEqual({ text: `Opt-outs: ${CANT_TELL} ${NOR}`, tone: "warn" as const });
  facts([{ id: "audf_opt_out", name: "Email Opt-Out", dataType: "text" }]);
  expect(plan("", "")[0]).toEqual({ text: reads(" Email Opt-Out (audf_opt_out) isn't a yes-or-no field."), tone: "warn" as const });
  facts([]);
  expect(plan("", "")[0]!.text).toContain("Clay has no field audf_opt_out on people.");

  // A list of names is what a step is given.
  for (const [from, to] of [
    ["inputs: `$.audf_opt_out`", "inputs: Email opt-outs, `$.audf_opt_out`"], ["inputs: `$.audf_opt_out`", "inputs: `$.audf_opt_out`, `audseg_84cojy`"], ["inputs: `$.audf_opt_out`", "inputs: `$.audf_opt_out` and Email opt-outs (`audseg_84cojy`)"],
    ["inputs: `$.audf_opt_out`;", "inputs:\n   - `$.audf_opt_out`\n   - `audience.suppression.opt-outs`\n   outputs:"], ["1. Code:", "1. Tool (clay_action): `lookup-in-audiences`; inputs: `audseg_84cojy`; outputs: `$.result`\n2. Code:"],
  ] as const) expect([to, plan(from, to).length]).toEqual([to, 1]);
  // A sentence can say either, so it never keeps the gate quiet.
  const cannot = (steps: string, those = "that step leaves") => ({ text: `The plan names Email opt-outs (audseg_84cojy) in ${steps}, and Greenware can't tell whether ${those} those people out.`, tone: "warn" as const });
  for (const [from, to] of [
    ["1. Code:", "1. Trigger: audience_scheduled, weekly. It doesn't use audseg_84cojy.\n2. Code:"], ["1. Code:", "1. Trigger: audience_scheduled on Champions. Email opt-outs are removed later, in step 4.\n2. Code:"],
    ["1. Code:", "1. Trigger: audience_scheduled on Champions, without audseg_84cojy\n2. Code:"], ["1. Code:", "1. Look up in Audiences: is the person in audseg_84cojy?\n2. Code:"],
    ["inputs: `$.audf_opt_out`;", "inputs: `$.audf_opt_out`. audseg_84cojy is not applied anywhere;"], ["inputs: `$.audf_opt_out`;", "inputs: `$.audf_opt_out`, audseg_84cojy, which is not applied anywhere;"], ["inputs: `$.audf_opt_out`;", "inputs: `$.audf_opt_out` but not `audseg_84cojy`;"],
    ["inputs: `$.audf_opt_out`;", "inputs: `$.audf_opt_out`; not checked against audseg_84cojy;"], ["outputs: `$.ok`", "outputs: `$.ok`. Leaves out Email opt-outs (audseg_84cojy)."],
  ] as const) expect([to, plan(from, to)[1]]).toEqual([to, cannot("step 1")]);
  expect(plan("2. Agent: Write the email;", "2. Agent: Write the email, never to audseg_84cojy;")[1]).toEqual(cannot("step 2"));
  expect(plan("1. Code: Check person; inputs: `$.audf_opt_out`; outputs: `$.ok`\n2. Agent: Write the email;", "1. Code: Check person, not in audseg_84cojy\n2. Agent: Write the email, never to audseg_84cojy;")[1]).toEqual(cannot("steps 1 and 2", "those steps leave"));
  // A saved source whose own filter leaves them out.
  const facts2 = (value: string) => writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify({ collectedAt: "2026-12-27T00:00:00Z", workspaceId: null, recordCounts: {}, audiences: { people: [{ id: "audseg_moved1", name: "Champions who moved", description: null, count: 16, filter: member(value) }] }, fields: { people: [{ id: "audf_opt_out", name: "Email Opt-Out", dataType: "boolean" }] }, audiencesAvailable: true }));
  // A damaged prereqs.json is another line's to say, and stops no page.
  writeFileSync(join(dir, "prereqs.json"), '{"audiences":[{"name":"x"}]}');
  expect(plan("", "").map((l) => l.text)).toEqual([expect.stringContaining("Opt-outs: "), unused.text]);
  rmSync(join(dir, "prereqs.json"));
  facts2("audseg_84cojy");
  expect(plan("", "")).toEqual([{ text: reads() }]);
  facts2("audseg_other");
  expect(plan("", "")).toEqual([{ text: reads() }, unused]);
  for (const [from, to] of [["inputs: `$.audf_opt_out`;", "inputs: `$.audf_opt_out`, audseg_84cojy2;"], ["Check person runs first.", "It runs against audseg_84cojy.\n\n## Risks\nEmail opt-outs (audseg_84cojy) may be stale."]] as const) expect(plan(from, to)[1]).toEqual(unused);
  // Nor is a field read because a sentence names a saved audience that compares it.
  const other = "1. Trigger: audience_scheduled on Champions. It doesn't use audseg_other2.\n2. Code: Check person; inputs: `$.email`;";
  writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify({ collectedAt: "2026-12-27T00:00:00Z", workspaceId: null, recordCounts: {}, audiences: { people: [{ id: "audseg_other2", name: "Others", description: null, count: 1, filter: { type: "BinOp", dataPath: ["audf_opt_out"], operator: "True" } }] }, fields: { people: [{ id: "audf_opt_out", name: "Email Opt-Out", dataType: "boolean" }] }, audiencesAvailable: true }));
  expect(plan("1. Code: Check person; inputs: `$.audf_opt_out`;", other)[0]!.text).toContain(CANT_TELL);
  expect(plan("1. Code: Check person; inputs: `$.audf_opt_out`;", other.replace("inputs: `$.email`", "inputs: `$.email`, `audseg_other2`"))[0]!.text).toBe(reads());
  // The same for an audience the plan itself wants made.
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ role: "suppression", name: "[GREENWARE] p: others", description: "Others", entityType: "people", query: 'count from people where audf_opt_out = true', filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["audf_opt_out"], operator: "True" }] } }] }));
  expect(plan("1. Code: Check person; inputs: `$.audf_opt_out`;", other.replace("audseg_other2", "[GREENWARE] p: others"))[0]!.text).toContain(CANT_TELL);
  expect(plan("1. Code: Check person; inputs: `$.audf_opt_out`;", other.replace("inputs: `$.email`", "inputs: `$.email`, `[GREENWARE] p: others`"))[0]!.text).toBe(reads());
});

test("both gates draw the opt-out line under WHO and an unused audience first, on the command line and on the board", () => {
  const { play, sign, dir } = played();
  const shown = (stage: "gate_a" | "gate_b") => {
    savePlay(t.f, { ...loadPlay(t.f, play), stage, status: "gate" });
    const now = loadPlay(t.f, play);
    const cli = Bun.spawnSync(["bun", join(PACKAGE_ROOT, "src", "cli", "main.ts"), "show", "acme/p"], { env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "100", NO_COLOR: "1" } });
    const flat = (text: string) => text.replace(/\s+/g, " ");
    return { block: gateBlock(t.f, now, stage === "gate_a" ? "A" : "B").sections, cli: flat(cli.stdout.toString()), board: flat(detailLines(t.f, now, "Now", 100).map((l) => l.text).join("\n")) };
  };
  const has = (x: ReturnType<typeof shown>, field: { text: string; severity: string }, audience: string) => {
    expect(x.block.find((s) => s.id === "who")!.lines).toContainEqual(field as never);
    expect(x.block.find((s) => s.id === "first")!.lines).toContainEqual({ text: audience, severity: "warn" });
    for (const drawn of [x.cli, x.board]) for (const text of [field.text, `! ${audience}`]) expect(drawn).toContain(text);
  };
  const plain = (what: string) => ({ text: `Opt-outs: this play reads ${what}. ${SECOND}`, severity: "info" });
  const lists = (where: string) => `The plan lists Email opt-outs (audseg_84cojy) as a suppression, and ${where}. Unless something else leaves the same people out, they can still be contacted.`;
  writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify({ collectedAt: "2026-12-27T00:00:00Z", workspaceId: null, recordCounts: {}, audiences: {}, fields: { people: [{ id: "audf_opt_out", name: "Email Opt-Out", dataType: "boolean" }] }, audiencesAvailable: true }));
  has(shown("gate_a"), plain(FIELD), lists("no step of the plan is given it"));
  writeFileSync(join(dir, "plan.md"), PLAN.replace("inputs: `$.audf_opt_out`", "for all but audseg_84cojy; inputs: `$.email`"));
  has(shown("gate_a"), { text: `Opt-outs: ${CANT_TELL} ${NOR}`, severity: "warn" }, "The plan names Email opt-outs (audseg_84cojy) in step 1, and Greenware can't tell whether that step leaves those people out.");

  const reads = { fields: [{ id: "audf_opt_out", name: "Email Opt-Out" }], lists: [] };
  sign({ optOuts: { tested: reads, live: reads }, unusedSuppressions: ["Email opt-outs (audseg_84cojy)"] });
  has(shown("gate_b"), plain(FIELD), lists("nothing that goes live uses it"));
  sign({ unusedSuppressions: ["Email opt-outs (audseg_84cojy)"] });
  has(shown("gate_b"), { text: `Opt-outs: ${CANT_TELL} ${NOR}`, severity: "warn" }, lists("nothing that goes live uses it"));
});

test("a plan has the line unless every step of it surely reaches nobody, judged by what the step is", () => {
  const steps = (...x: string[]) => planReaches(`## Primitives\n${x.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n`);
  for (const inside of ["Code: Send emails", "Tool (clay_action): `lookup-audiences-record`", "Tool (clay_action `pkg_clay` / `enrich-company`): `Enrich`", `Tool (clay_action): \`${AUDIENCE_LOOKUP.packageId}\` / \`lookup-in-audiences\`; \`limit: 50\``, "Write to Audiences (`pkg_clay` / `upsert-audiences-record`): status", "**Trigger (audience_scheduled):** weekly", "Conditional (rules): `Send?`"]) expect([inside, steps(inside)]).toEqual([inside, false]);
  for (const reaches of [
    "Tool (clay_action): `outreach-add-to-sequence`; inputs: `$.email`; it runs before the Write to Audiences step", "Email: send it to the person when the trigger fires", "Trigger the email sequence",
    "Tool (clay_action): `salesforce-create-task`", "Tool (clay_action): `send_email`, after `lookup-in-audiences`", "Tool (clay_action): enroll them, see `lookup-in-audiences` above, with `outreach-create-task`", "Message: hello", "Tool: send it on a trigger", "Tool: something new", "Agent: write the email", "Write to Audiences, then email them", "Email them, then Code: x",
  ]) expect([reaches, steps("Code: x", reaches)]).toEqual([reaches, true]);
  expect(planReaches("")).toBe(true);
  // A new audience is known by the id Gate A gave it, and a list or the run's own payload is no audience.
  const fresh = "## Audiences\n| Role | Audience | Origin | Expected count |\n|---|---|---|---|\n| suppression | [GREENWARE] p: opted out | new | 9 |\n| suppression | Customers | list: suppression/customers | 9 |\n| suppression | Blocked | webhook: payload.block | 9 |\n";
  const ids = { "[GREENWARE] p: opted out": "audseg_n1" };
  expect([unusedSuppressions(fresh, ids, new Set()), unusedSuppressions(fresh, ids, new Set(["audseg_n1"])), unusedSuppressions(fresh, ids, new Set(["audseg_n12"]))]).toEqual([["[GREENWARE] p: opted out (audseg_n1)"], [], ["[GREENWARE] p: opted out (audseg_n1)"]]);
});

test("the scorer counts a draft to someone who opted out on another record as wrong", () => {
  const key = loadKey();
  for (const idea of ["champion-job-change", "signal-outreach"] as const) {
    const { target, oneOf, exclude } = key.ideas[idea];
    const [person] = exclude.opted_out_on_duplicate_person!.ids;
    expect(score(idea, [...target, ...oneOf.map(([one]) => one!), person!])).toMatchObject({ pass: false, missed: [], wrong: [{ id: person, reason: "opted_out_on_duplicate_person" }] });
  }
});
