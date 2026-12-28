import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { handoffAnswer } from "../src/clay/twin-crm.ts";
import { directoryAnswer } from "../src/clay/twin-directory.ts";
import { enterWorld, RECORDS } from "../src/clay/twin-records.ts";
import { savedRecordsPath, withSaved } from "../src/clay/twin-saved-records.ts";
import { blockLines, gateBlock } from "../src/core/gate-block.ts";
import { draftStepLines, openSteps } from "../src/core/gate-steps.ts";
import { loadPlay } from "../src/core/play.ts";
import { runNodes, provenNodes, unprovenNodeTest } from "../src/core/verify-evidence.ts";
import { builtDraft, type Draft } from "./draft-fixture.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** What a run saves on a person's or company's record is there for the next run (ORCHID-744). */
setDefaultTimeout(120_000);

let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

type Json = Record<string, any>;
const twin = () => new ClayTwin(t.f.root);
function clay(...args: string[]): Json {
  const r = twin().exec(args, t.f.root)!;
  if (r.exitCode !== 0) throw new Error(`clay ${args.join(" ")} → ${r.exitCode}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}
const ref = (expression: string) => ({ type: "reference", expression });
const lit = (value: unknown) => ({ type: "static", value });
const save = (value: unknown, field: string, more: object = {}) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record", inputMappingConfig: {
  entityType: lit("CONTACT"), "lookupFields|selectedLookupFields": lit(["id"]), "lookupFields|id": ref("{{id}}"), "recordFields|selectedRecordFields": lit([field]), [`recordFields|${field}`]: value, ...more,
} }] });

type Run = (...args: string[]) => Json;
/** A published workflow function that runs these steps in a row on its inputs, as the spec of a step that calls it with what `given` maps. */
function asFunction(run: Run, given: Record<string, unknown>, types: Record<string, string>, steps: (object | ((start: string) => object))[]): Json {
  const wf = run("workflows", "create", "--name", "Function").id as string;
  const properties = Object.fromEntries(Object.entries(types).map(([k, type]) => [k, { type }]));
  const start = run("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: { type: "object", properties } })).workflowNodeId as string;
  let last = start;
  for (const s of steps) last = run("workflows", "nodes", "create", wf, "--input", JSON.stringify({ ...(typeof s === "function" ? s(start) : s), incomingEdges: [{ sourceNode: last }] })).nodeId;
  run("workflows", "publish", wf, "--no-launch-sequences");
  return { nodeType: "subworkflow_call", subworkflowId: wf, inputMappingConfig: given };
}

/** A weekly play that briefs each person once: it runs on the people with no brief yet, writes one, and saves when, in a function this many calls deep. */
function briefOnce(saved: unknown = lit("2026-12-27"), deep = 0) {
  const field = clay("audiences", "fields", "create", "--entity-type", "people", "--name", "Briefed on", "--data-type", "text").id as string;
  const filter = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: field, operator: "Empty" }] };
  const audience = clay("audiences", "create", "--entity-type", "people", "--name", "To brief", "--filter", JSON.stringify(filter)).id as string;
  const wf = clay("workflows", "create", "--name", "Brief once").id as string;
  const trigger = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({
    triggerType: "audience_scheduled", entityType: "CONTACT", audienceId: audience, scheduleConfig: { recurrenceType: "simple", value: { periodUnit: "weekly", startDate: "2026-11-01", timezone: "UTC" } },
    inputSchema: { type: "object", properties: { id: { type: "number" }, first_name: { type: "string" } } },
  }));
  const node = (name: string, spec: object, from: string) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name, ...spec, incomingEdges: [{ sourceNode: from }] })).nodeId as string;
  const brief = node("Brief", { nodeType: "message", message: { subject: "Brief", body: "About {{first_name}}" } }, trigger.workflowNodeId);
  let saving: object = save(saved, field);
  for (let i = 0; i < deep; i++) saving = asFunction(clay, { id: ref("{{id}}") }, { id: "number" }, [{ name: "Save inside", ...saving }]);
  const write = node("Save briefed on", saving, brief);
  clay("workflows", "publish", wf, "--no-launch-sequences");
  const waiting = () => clay("audiences", "records", "search-count", "--entity-type", "people", "--audience-id", audience).count as number;
  /** One week: who got a brief. */
  const week = () => twin().livePass(wf).map((run) => {
    const { nodes } = clay("workflows", "runs", "get", run, "--verbose") as { nodes: Json[] };
    expect(nodes.find((n) => n.nodeId === brief)!.status).toBe("completed");
    const { inputs } = nodes.find((n) => n.nodeId === write)!;
    return (inputs["lookupFields|id"] ?? inputs.id) as number;
  });
  return { field, wf, week, waiting };
}

test("two weeks of a play that briefs a person once: nobody comes twice, until the records start clean", () => {
  const play = briefOnce();
  expect(play.waiting()).toBe(3);
  expect(play.week()).toEqual([101, 102, 103]);
  // The second week reads what the first one saved: in the audience, its count, a query and the record itself.
  expect(play.waiting()).toBe(0);
  expect(play.week()).toEqual([]);
  expect(clay("audiences", "records", "get", "--entity-type", "people", "--ids", "101").data[0].fields).toMatchObject({ first_name: "Ada", [play.field]: "2026-12-27" });
  expect(clay("audiences", "records", "search-count", "--query", `count from people where ${play.field} = "2026-12-27"`).count).toBe(3);
  // A clean start: the records are as they began, and the workflow is still there.
  rmSync(savedRecordsPath(t.f.root, "ws_demo"));
  expect(play.week()).toEqual([101, 102, 103]);
});

test("the same play with its saving step broken briefs everybody again the next week", () => {
  const play = briefOnce(ref("{{briefed_on}}"));
  expect([play.week(), play.week()]).toEqual([[101, 102, 103], [101, 102, 103]]);
});

test("a save inside a function, or a function in a function, is there for the next week too: 3 people, then nobody", () => {
  for (const deep of [1, 2]) {
    const play = briefOnce(lit("2026-12-27"), deep);
    expect([play.week(), play.waiting(), play.week()], `${deep} deep`).toEqual([[101, 102, 103], 0, []]);
  }
});

test("a Repeat of a function that saves: each save inside is judged over every item, and the calling step says which proves nothing", () => {
  const item = (path: string) => ({ type: "item", path: `$.${path}` });
  const types = { id: "number", first: "string", second: "string", ok: "string" };
  const pass = Object.fromEntries(Object.keys(types).map((k) => [k, ref(`{{${k}}}`)]));
  // Without an "ok", real Clay fails this step for its empty required output, and simulated Clay lets it pass.
  const check = (start: string) => ({ nodeType: "code", name: "Check", code: 'def handler(context):\n    return {"v": context.get_input("ok")}\n', inputSchema: { type: "object", properties: { ok: { type: "string", sourceNodeId: start, sourcePath: "$.ok" } } }, outputSchema: { v: { type: "string", description: "v" } } });
  const steps = [check, { name: "Save first", ...save(ref("{{first}}"), "job_title") }, { name: "Save second", ...save(ref("{{second}}"), "country") }];
  const person = (first: string, second: string, more: object = {}) => ({ id: 101, first, second, ok: "yes", ...more });
  const cases: [string, object[], string[]][] = [
    ["each save works for one item", [person("CFO", ""), person("", "FR")], []],
    ["one item is blank", [person("CFO", "FR"), person("", "")], []],
    ["one save is blank for every item", [person("CFO", ""), person("COO", "")], ["Save second"]],
    ["both are", [person("", ""), person("", "")], ["Save first", "Save second"]],
    ["it works only for an item real Clay leaves out", [person("CFO", "FR", { ok: undefined }), person("", "FR")], ["Save first"]],
    ["one item's save isn't recorded", [person("CFO", "FR"), person("CFO", "FR", { id: 9001 })], ["Save first", "Save second"]],
  ];
  for (const deep of [1, 2]) {
    let call = asFunction(clay, pass, types, steps);
    for (let i = 1; i < deep; i++) call = asFunction(clay, pass, types, [{ name: "Call inside", ...call }]);
    const wf = clay("workflows", "create", "--name", "Each").id as string;
    const start = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: { type: "object", properties: { list: { type: "array" } } } })).workflowNodeId as string;
    const each = { ...call, listMode: true, listFailureMode: "ignore_errors", inputMappingConfig: Object.fromEntries(Object.keys(types).map((k) => [k, item(k)])) };
    clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name: "Each", ...each, listEntriesRef: { sourceNodeId: start, path: "$.list" }, incomingEdges: [{ sourceNode: start }] }));
    for (const [what, list, named] of cases) {
      const row = clay("workflows", "test-data", "add", wf, "--rows", JSON.stringify([{ inputs: { list } }])).data[0].id as string;
      const id = clay("workflows", "test-data", "run", wf, "--rows", row).data[0].run.id as string;
      const n = clay("workflows", "runs", "get", id, "--nodes").nodes[0] as Json;
      const said = (n.unprovenSave ?? "") as string;
      expect([deep, what, n.status, ["Save first", "Save second"].filter((s) => said.includes(`inside the function: ${s}: `))]).toEqual([deep, what, "completed", named]);
      expect(said.split("inside the function: Call inside: ").length - 1, what).toBe(deep === 2 ? named.length : 0);
    }
  }
});

test("records are kept for one simulated workspace: another factory starts clean", () => {
  briefOnce().week();
  const other = tempFactory();
  try {
    const r = new ClayTwin(other.f.root).exec(["audiences", "records", "get", "--entity-type", "people", "--ids", "101"], other.f.root)!;
    expect(Object.keys(JSON.parse(r.stdout).data[0].fields)).toEqual(["first_name", "last_name", "email", "job_title", "company_domain", "country"]);
    expect(existsSync(savedRecordsPath(other.f.root, "ws_demo"))).toBe(false);
  } finally {
    other.cleanup();
  }
});

test("a save follows Clay's write modes, creates a record it can't match, and a test row reads the record as it is by then", () => {
  const wf = clay("workflows", "create", "--name", "Saves").id as string;
  const trigger = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "audience_segment", entityType: "CONTACT", inputSchema: { type: "object", properties: { id: { type: "number" }, job_title: { type: "string" } } } }));
  const node = clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name: "Save", ...save(lit("CFO"), "job_title"), incomingEdges: [{ sourceNode: trigger.workflowNodeId }] })).nodeId as string;
  const row = clay("workflows", "test-data", "add", wf, "--rows", '[{"recordId":101}]').data[0].id as string;
  const run = (value: unknown, more: object = {}) => {
    clay("workflows", "nodes", "update", wf, node, "--input", JSON.stringify(save(value, "job_title", more)));
    const id = clay("workflows", "test-data", "run", wf, "--rows", row).runs[0].workflowRunId as string;
    return clay("workflows", "runs", "get", id, "--verbose").nodes[0] as Json;
  };
  const title = () => clay("audiences", "records", "get", "--entity-type", "people", "--ids", "101").data[0].fields.job_title;
  const mode = (m: string) => ({ "recordFields|writeMode|job_title": lit(m) });
  run(lit("COO"), mode("write_if_empty"));
  expect(title()).toBe("VP Finance");
  // The row was added when the title was VP Finance. Its next run hands on what the record says now.
  run(lit("CFO"));
  expect(run(ref("{{job_title}}")).inputs["recordFields|job_title"]).toBe("CFO");
  expect(run(ref("{{nothing}}")).unprovenSave).toContain('it saved nothing on people record 101: "job_title" was blank');
  expect(title()).toBe("CFO");
  const created = run(lit("New"), { "lookupFields|selectedLookupFields": lit(["email"]), "lookupFields|email": lit("new@northwind.example") });
  expect(created.outputs.result).toMatchObject({ created: true, recordId: "104" });
  expect(clay("audiences", "records", "get", "--entity-type", "people", "--ids", "104").data[0].fields).toEqual({ email: "new@northwind.example", job_title: "New" });
});

test("a save to a field the workspace doesn't have fails, and one Clay's help leaves open is kept nowhere and proves nothing", () => {
  const field = (name: string, type: string) => clay("audiences", "fields", "create", "--entity-type", "people", "--name", name, "--data-type", type).id as string;
  const [score, seen, vip] = [field("Score", "number"), field("Seen", "date"), field("VIP", "boolean")] as const;
  const wf = clay("workflows", "create", "--name", "Saves").id as string;
  const trigger = clay("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "audience_segment", entityType: "CONTACT", inputSchema: { type: "object", properties: { id: { type: "number" } } } }));
  const node = clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name: "Save", ...save(lit("CFO"), "job_title"), incomingEdges: [{ sourceNode: trigger.workflowNodeId }] })).nodeId as string;
  const row = clay("workflows", "test-data", "add", wf, "--rows", '[{"recordId":101}]').data[0].id as string;
  const run = (name: string, value: unknown, more: object = {}) => {
    clay("workflows", "nodes", "update", wf, node, "--input", JSON.stringify(save(lit(value), name, more)));
    return clay("workflows", "runs", "get", clay("workflows", "test-data", "run", wf, "--rows", row).runs[0].workflowRunId as string, "--verbose").nodes[0] as Json;
  };
  const people = () => clay("audiences", "records", "get", "--entity-type", "people", "--ids", "101,102,103,104").data as Json[];
  const before = people();
  const failed = run("briefed_onn", "2026-12-27");
  expect([failed.status, JSON.stringify(failed)]).toEqual(["failed", expect.stringContaining("this workspace has no people field")]);

  const open: [string, unknown, object, string][] = [
    [score, "about ten", {}, `the value for "${score}" isn't one a number field holds`],
    [seen, "last week", {}, `the value for "${seen}" isn't one a date field holds`],
    [vip, "maybe", {}, `the value for "${vip}" isn't one a boolean field holds`],
    ["job_title", "CFO", { "recordFields|writeMode|job_title": lit("overwrite") }, `"job_title" has a write mode Clay's help doesn't name`],
    ["job_title", null, { "recordFields|writeMode|job_title": lit("always_write_including_blanks") }, `it clears "job_title"`],
    ["job_title", "CFO", { "lookupFields|id": lit("9001") }, "no people record has the id it looks up"],
    ["linkedin_url", "https://linkedin.com/in/ada", {}, `"linkedin_url" is Clay's own field`],
  ];
  for (const [name, value, more, why] of open) {
    const n = run(name, value, more);
    expect([n.status, n.unprovenSave], why).toEqual(["completed", expect.stringContaining("what real Clay does with this save is not recorded: ")]);
    expect(n.unprovenSave).toContain(why);
    expect(JSON.stringify(n.unprovenSave)).not.toContain("about ten");
    const { proven, unproven } = provenNodes([n]);
    expect([proven, unproven.size], why).toEqual([[], 1]);
  }
  expect(people()).toEqual(before);

  // What the field holds is saved, and proves the step.
  // Text that says a number or a yes is kept as that, so a search finds it (a checkbox is ticked only by a real yes).
  const counted = (query: string) => clay("audiences", "records", "search-count", "--query", `count from people where ${query}`).count as number;
  for (const [name, value, held, query] of [
    [score, "12.5", 12.5, `${score} = 12.5`], [score, 3, 3, `${score} = 3`], [seen, "2026-12-27", "2026-12-27", `${seen} is_not_null`], [seen, "2026-12-27T09:00:00Z", "2026-12-27T09:00:00Z", `${seen} is_not_null`],
    [vip, "true", true, `${vip} = true`], [vip, "false", false, `${vip} = false`], [vip, true, true, `${vip} = true`],
  ] as const) {
    const n = run(name, value);
    expect(n.unprovenSave).toBeUndefined();
    expect(people()[0]!.fields[name]).toBe(held);
    // Everybody's box but this person's is blank, which counts as unticked.
    expect([name, value, counted(query)]).toEqual([name, value, held === false ? 3 : 1]);
  }
});

test("a save on a record reaches neither the CRM nor the company directory", () => {
  const leave = enterWorld(withSaved({ people: { "101": { job_title: "Saved title" } }, companies: { "101": { industry: "Saved industry" } } }));
  try {
    expect([RECORDS.people[0]!.fields.job_title, RECORDS.companies[0]!.fields.industry]).toEqual(["Saved title", "Saved industry"]);
    expect(JSON.stringify(handoffAnswer("salesforce-lookup-via-soql", { soql_query: "SELECT Title FROM Contact WHERE Email != null" })!.result)).not.toContain("Saved title");
    expect(directoryAnswer("enrich-company", { domain: RECORDS.companies[0]!.fields.domain })!.result).toMatchObject({ industry: expect.not.stringContaining("Saved") });
  } finally {
    leave();
  }
});

const saveIndustry = (value: unknown, more: object = {}) => ({ nodeType: "tool", tools: [{
  toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record",
  inputMappingConfig: { entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": ref("{{domain}}"), "recordFields|selectedRecordFields": lit(["industry"]), "recordFields|industry": value, ...more },
}] });
const add = (d: Draft, name: string, spec: object) => d.twin("workflows", "nodes", "create", d.wf, "--input", JSON.stringify({ name, incomingEdges: [{ sourceNode: d.twin("workflows", "graph", "get", d.wf, "--mode", "full").summary.triggers[0].nodeId }], ...spec })).nodeId as string;
const saves = (d: Draft, value: unknown) => add(d, "Save briefed on", saveIndustry(value));

/** What the part of Gate B a person decides on says of one step's tests: the details below it are read only on request. */
const decides = (d: Awaited<ReturnType<typeof builtDraft>>, name: string): string[] => {
  const play = loadPlay(d.t.f, d.play);
  return blockLines(gateBlock(d.t.f, play, "B", { steps: openSteps(d.t.f, play, "files")!.list }), "decide").map((l) => l.text.trim()).filter((l) => l.startsWith(`"${name}":`));
};

test("a saving step that completes and saves nothing is no proof at Verify, and Gate B names it", async () => {
  for (const [value, broken] of [[lit("Briefed"), false], [ref("{{briefed_on}}"), true]] as const) {
    const d = await builtDraft("brief-once");
    try {
      const step = saves(d, value);
      const row = d.twin("workflows", "test-data", "add", d.wf, "--trigger", d.segment, "--rows", '[{"recordId":101}]').data[0].id as string;
      const run = d.ran(row);
      const nodes = runNodes(d.t.f, loadPlay(d.t.f, d.play), run);
      expect(nodes.find((n) => n.nodeId === step)!.status).toBe("completed");
      const { proven, unproven } = provenNodes(nodes);
      expect(proven.some((n) => n.nodeId === step)).toBe(!broken);
      const why = '"Save briefed on" completed, but it saved nothing on companies record 101: "industry" was blank, and Clay keeps what a record holds when the new value is blank. Whatever reads that record later finds no trace of this step';
      expect(unproven.get(step)).toBe(broken ? why : undefined);
      expect(unprovenNodeTest(d.t.f, step, [run], () => nodes)).toEqual(broken ? expect.stringContaining("completed, but it saved nothing") : undefined);
      const named = draftStepLines(openSteps(d.t.f, loadPlay(d.t.f, d.play), "files")!.list).map((l) => l.text.trim()).filter((l) => l.includes("Save briefed on"));
      expect(named).toEqual(broken ? [expect.stringContaining('Tests ran it for 1 test row. It completed there, but it saved nothing on companies record 101')] : []);
      expect(decides(d, "Save briefed on")).toEqual(named);
    } finally {
      d.t.cleanup();
    }
  }
});

test("a save inside a function that proves nothing counts against the step that calls it, at Verify and at Gate B, two functions deep too", async () => {
  const d = await builtDraft("brief-inside");
  try {
    const call = (saving: Json, deep: number): Json => asFunction(d.twin, { domain: ref("{{domain}}") }, { domain: "string" }, [deep === 1 ? { name: "Save briefed on", ...saving } : { name: "Call inside", ...call(saving, deep - 1) }]);
    const kinds: [string, Json, string | null][] = [
      ["works", saveIndustry(lit("Briefed")), null],
      ["blank", saveIndustry(ref("{{briefed_on}}")), 'it saved nothing on companies record 101: "industry" was blank'],
      ["open", saveIndustry(lit("Briefed"), { "recordFields|writeMode|industry": lit("overwrite") }), "what real Clay does with this save is not recorded: "],
    ];
    const made = [1, 2].flatMap((deep) => kinds.map(([kind, saving, why]) => {
      const name = `Call ${kind} ${deep}`;
      return { name, id: add(d, name, call(saving, deep)), why: why && `${"inside the function: Call inside: ".repeat(deep - 1)}inside the function: Save briefed on: ${why}` };
    }));
    const row = d.twin("workflows", "test-data", "add", d.wf, "--trigger", d.segment, "--rows", '[{"recordId":101}]').data[0].id as string;
    const run = d.ran(row);
    const nodes = runNodes(d.t.f, loadPlay(d.t.f, d.play), run);
    const { proven, unproven } = provenNodes(nodes);
    const lines = draftStepLines(openSteps(d.t.f, loadPlay(d.t.f, d.play), "files")!.list).map((l) => l.text);
    for (const { name, id, why } of made) {
      expect([name, nodes.find((n) => n.nodeId === id)!.status, proven.some((n) => n.nodeId === id)]).toEqual([name, "completed", why === null]);
      expect(unproven.get(id) ?? null, name).toEqual(why && expect.stringContaining(why));
      expect(unprovenNodeTest(d.t.f, id, [run], () => nodes) ?? null, name).toEqual(why && expect.stringContaining(why));
      expect(lines.filter((l) => l.includes(name)), name).toEqual(why ? [expect.stringContaining(`It completed there, but ${why}`)] : []);
      expect(decides(d, name), name).toEqual(why ? [expect.stringContaining(`It completed there, but ${why}`)] : []);
    }
  } finally {
    d.t.cleanup();
  }
});

test("a save inside a function that ran in no test stays on Gate B's list by name, and a create-or-update function still passes Verify", async () => {
  const d = await builtDraft("brief-branches");
  try {
    /** A function whose rule sends Globex to `yes`, and every other company to `no`. Its own first step saves when `first` is given. */
    const branches = (yes: Json, no: Json, first?: Json): Json => {
      const wf = d.twin("workflows", "create", "--name", "Function").id as string;
      const start = d.twin("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "manual", inputSchema: { type: "object", properties: { domain: { type: "string" } } } })).workflowNodeId as string;
      const node = (spec: Json, from: object) => d.twin("workflows", "nodes", "create", wf, "--input", JSON.stringify({ ...spec, incomingEdges: [from] })).nodeId as string;
      const before = first ? node(first, { sourceNode: start }) : start;
      const rule = node({ name: "Which one", nodeType: "conditional", conditionalMode: "rules", inputSchema: { type: "object", properties: { domain: { type: "string", sourceNodeId: start, sourcePath: "$.domain" } } }, rulesConditionalConfig: { rules: [{ id: "globex", name: "Globex", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["domain"], operator: "Equal", value: "globex.example" }] } }] } }, { sourceNode: before });
      node(yes, { sourceNode: rule, ruleId: "globex" });
      node(no, { sourceNode: rule, isDefaultRoute: true });
      d.twin("workflows", "publish", wf, "--no-launch-sequences");
      return { nodeType: "subworkflow_call", subworkflowId: wf, inputMappingConfig: { domain: ref("{{domain}}") } };
    };
    const mark = { name: "Mark handled", ...saveIndustry(lit("Handled")) };
    const other = { name: "Save the other", ...saveIndustry(lit("Other")) };
    const rest = { name: "Nothing to do", nodeType: "code", code: "def handler(context):\n    return {}\n" };
    const made = {
      branch: add(d, "Call branch", branches(mark, rest)),
      two: add(d, "Call two saves", branches(mark, rest, other)),
      either: add(d, "Create or update", branches(mark, other)),
      deep: add(d, "Call deep", asFunction(d.twin, { domain: ref("{{domain}}") }, { domain: "string" }, [{ name: "Call inside", ...branches(mark, rest) }])),
    };
    const row = (record: number) => d.twin("workflows", "test-data", "add", d.wf, "--trigger", d.segment, "--rows", JSON.stringify([{ recordId: record }])).data[0].id as string;
    const lines = () => draftStepLines(openSteps(d.t.f, loadPlay(d.t.f, d.play), "files")!.list).map((l) => l.text.trim());
    const about = (name: string) => lines().filter((l) => l.includes(`"${name}":`));
    const never = 'It completed there, but inside the function: "Mark handled" ran in no test';

    const run = d.ran(row(101));
    const nodes = runNodes(d.t.f, loadPlay(d.t.f, d.play), run);
    // Verify counts every one of them: a row takes one of two branches, so nothing could pass if it had to take both.
    const { proven, unproven } = provenNodes(nodes);
    for (const [name, id] of Object.entries(made)) expect([name, proven.some((n) => n.nodeId === id), unproven.get(id), unprovenNodeTest(d.t.f, id, [run], () => nodes)]).toEqual([name, true, undefined, undefined]);
    for (const name of ["Call branch", "Call two saves", "Create or update"]) expect(about(name)).toEqual([expect.stringContaining(never)]);
    for (const name of ["Call branch", "Call two saves", "Create or update", "Call deep"]) expect(decides(d, name)).toEqual(about(name));
    expect(about("Call two saves")[0]).not.toContain('"Save the other" ran in no test');
    expect(about("Call deep")).toEqual([expect.stringContaining('It completed there, but inside the function: Call inside: inside the function: "Mark handled" ran in no test')]);

    // Once a second row took the other branch, each save has run in some test.
    d.ran(row(102));
    for (const name of ["Call branch", "Call two saves", "Create or update", "Call deep"]) expect(about(name)).toEqual([]);
  } finally {
    d.t.cleanup();
  }
});

test("where a run doesn't say what ran inside a function, as on real Clay, Gate B says it can't tell", async () => {
  const d = await builtDraft("brief-unseen");
  try {
    add(d, "Call saver", asFunction(d.twin, { domain: ref("{{domain}}") }, { domain: "string" }, [{ name: "Mark handled", ...saveIndustry(lit("Handled")) }]));
    const row = (record: number) => d.twin("workflows", "test-data", "add", d.wf, "--trigger", d.segment, "--rows", JSON.stringify([{ recordId: record }])).data[0].id as string;
    const about = () => draftStepLines(openSteps(d.t.f, loadPlay(d.t.f, d.play), "files")!.list).map((l) => l.text.trim()).filter((l) => l.includes('"Call saver":'));
    const run = d.ran(row(101));
    const [path] = [...new Bun.Glob(`**/runs/*/${run}.json`).scanSync({ cwd: d.t.f.root, dot: true })];
    const file = join(d.t.f.root, path!);
    const record = JSON.parse(readFileSync(file, "utf8")) as { steps: Json[] };
    expect(record.steps.some((s) => s.savesInside)).toBe(true);
    writeFileSync(file, JSON.stringify({ ...record, steps: record.steps.map(({ savesInside: _, ...s }) => s) }));
    expect(about()).toEqual([expect.stringContaining("Tests ran it for 1 test row. Clay's runs don't show what ran inside what it calls, so Greenware can't tell whether the saves in there were tested")]);
    expect(decides(d, "Call saver")).toEqual(about());
    // A run that does say settles it.
    d.ran(row(102));
    expect(about()).toEqual([]);
  } finally {
    d.t.cleanup();
  }
});
