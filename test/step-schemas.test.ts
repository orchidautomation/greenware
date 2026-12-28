import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { schemaOf } from "../src/clay/twin-simulate.ts";
import { codeReads, fixedField, routeTests } from "../src/core/draft-reach.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { returnNode } from "../src/core/function-contracts.ts";
import { idleLists, listVerdicts } from "../src/core/held-lists.ts";
import { settingsOutputs } from "../src/core/open-settings.ts";
import { fieldsOf } from "../src/core/pins.ts";
import { WHO_OUTPUTS } from "../src/core/reps.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// The two forms live Clay takes for a step's inputSchema and outputSchema: flat fields, each with a type and a
// description, and JSON Schema. Its refusals below are what CLI 1.39.0 answered to `workflows nodes create` and `nodes update`.

let t: TempFactory;
afterEach(() => t?.cleanup());

type Json = Record<string, any>;
/** A step with this schema, written to simulated Clay: its exit code, and what it says when it refuses. */
function writer() {
  t = tempFactory();
  const clay = (...args: string[]) => {
    const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
    return { code: r.exitCode, json: r.stdout ? (JSON.parse(r.stdout) as Json) : {}, error: r.stderr ? ((JSON.parse(r.stderr) as Json).error ?? JSON.parse(r.stderr)) : null };
  };
  const wf = clay("workflows", "create", "--name", "Schemas").json.id as string;
  const create = (fields: object) => clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Answer", code: "def handler(context):\n    return {}\n", ...fields }));
  const update = (id: string, fields: object) => clay("workflows", "nodes", "update", wf, id, "--input", JSON.stringify(fields));
  return { create, update };
}

test("simulated Clay takes and refuses the schemas of a step as live Clay does, in its words", () => {
  const { create, update } = writer();
  const taken = [
    { outputSchema: { answer: { type: "string", description: "the answer" } } },
    { outputSchema: { type: "object", properties: { answer: { type: "string" } } } },
    { inputSchema: { q: { type: "string" } } },
  ];
  const TYPES = '"string"|"number"|"boolean"|"email"|"url"|"select"';
  const refused: [object, string][] = [
    [{ outputSchema: { answer: "string" } }, "[outputSchema.answer] Invalid input: expected object, received string"],
    [{ outputSchema: { answer: { type: "string" } } }, "[outputSchema.answer.description] Invalid input: expected string, received undefined"],
    [{ outputSchema: { answer: { type: "array" } } }, `[outputSchema.answer.type] Invalid option: expected one of ${TYPES}; [outputSchema.answer.description] Invalid input: expected string, received undefined`],
    [{ inputSchema: { q: "string" } }, "[inputSchema.q] Invalid input: expected object, received string"],
  ];
  const id = create(taken[0]!).json.nodeId as string;
  for (const fields of taken) expect([fields, create(fields).code, update(id, fields).code]).toEqual([fields, 0, 0]);
  for (const [fields, why] of refused) {
    for (const r of [create(fields), update(id, fields)]) expect([fields, r.code, r.error]).toEqual([fields, 2, expect.objectContaining({ code: "validation_error", message: `Validation failed: ${why}` })]);
  }
});

test("a flat field named `properties` is a field, and JSON Schema's own `properties` are the fields", () => {
  const own = { properties: { type: "string", description: "what they own" }, domain: { type: "string", description: "domain" } };
  expect(Object.keys(fieldsOf(own))).toEqual(["properties", "domain"]);
  expect(schemaOf(own)).toEqual({ properties: own, required: ["properties", "domain"] });
  // JSON Schema that leaves its own type out, also with a field named `type`.
  const full = { properties: { type: { type: "string" }, properties: { type: "string" } } };
  for (const schema of [full, { type: "object", ...full }]) {
    expect(fieldsOf(schema)).toEqual(full.properties);
    expect(schemaOf(schema)).toEqual({ properties: full.properties, required: [] });
  }
  const { create } = writer();
  expect(create({ outputSchema: own }).code).toBe(0);
  expect(create({ outputSchema: { ...own, domain: "string" } }).error.message).toBe("Validation failed: [outputSchema.domain] Invalid input: expected object, received string");
  // A pin under that name is read like any other.
  const pinned = { sourceNodeId: "set", sourcePath: "$.properties" };
  const graph = (inputSchema: object) => ({ nodes: [{ id: "set", nodeType: "code", code: 'def handler(context):\n    return {"properties": "fixed"}' }, { id: "x", nodeType: "code", code: "x", inputSchema }] });
  for (const inputSchema of [{ properties: { type: "string", ...pinned } }, { type: "object", properties: { properties: { type: "string", ...pinned } } }]) expect(fixedField(graph(inputSchema), graph(inputSchema).nodes[1]!, "properties")).toBe("fixed");
});

/** The JSON object that starts at `at`. */
function objectAt(text: string, at: number): string {
  let depth = 0;
  let quoted = false;
  for (let i = at; i < text.length; i++) {
    if (quoted) { if (text[i] === "\\") i++; else if (text[i] === '"') quoted = false; }
    else if (text[i] === '"') quoted = true;
    else if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(at, i + 1);
  }
  throw new Error(`no end to the object at ${at}: ${text.slice(at, at + 80)}`);
}

test("every step schema gw shows an agent is one Clay takes", () => {
  const files = ["prompts", "knowledge/synthesis", "blueprints", "docs", "claude-plugin/skills", "examples"].flatMap((dir) =>
    (readdirSync(join(PACKAGE_ROOT, dir), { recursive: true }) as string[]).filter((x) => /\.(md|mdx|json)$/.test(x)).map((x) => join(dir, x)));
  const shown = files.flatMap((file) => {
    const text = readFileSync(join(PACKAGE_ROOT, file), "utf8");
    return [...text.matchAll(/"(inputSchema|outputSchema)":\s*(?=\{)/g)].map((m) => ({ at: `${file}:${text.slice(0, m.index).split("\n").length}`, key: m[1]!, schema: JSON.parse(objectAt(text, m.index + m[0].length)) as Json }));
  });
  const setting = { key: "a", name: "reviewer", kind: "text", required: true, what: "who reviews", value: null } as unknown as Parameters<typeof settingsOutputs>[0][number];
  shown.push({ at: "the reps step", key: "outputSchema", schema: WHO_OUTPUTS }, { at: "the settings step", key: "outputSchema", schema: settingsOutputs([setting]) });
  for (const stage of ["prompts/stages/build.md", "prompts/stages/function-build.md", "knowledge/synthesis/07-handoffs-graph.md"]) for (const key of ["inputSchema", "outputSchema"]) expect(shown.some((x) => x.at.startsWith(stage) && x.key === key)).toBe(true);
  const { create } = writer();
  expect(shown.map((x) => [x.at, create({ [x.key]: x.schema }).error?.message ?? null])).toEqual(shown.map((x) => [x.at, null]));
});

test("a list step, the rule on it and the step it reads from are recognized in both forms", () => {
  t = tempFactory();
  const csv = join(t.f.root, "dnc.csv");
  writeFileSync(csv, "email\nkim@northwind.example\n");
  const list = readFileSync(saveSuppressionList(t.f, "acme", readSuppressionCsv("do-not-contact", csv)).code, "utf8");
  type Fields = Record<string, { type: string } & Json>;
  const flat = (x: Fields) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, { description: k, ...v }]));
  const full = (x: Fields) => ({ type: "object", properties: x, required: Object.keys(x) });
  const pin = (sourceNodeId: string, name: string, type = "string") => ({ type, sourceNodeId, sourcePath: `$.${name}` });
  const draft = (form: (x: Fields) => object, reads = "email"): Json => ({ summary: { edges: [], triggers: [{ id: "trg", nodeId: "in" }] }, nodes: [
    { id: "in", name: "webhook", nodeType: "trigger" },
    { id: "clean", name: "Clean", nodeType: "code", code: "x", inputSchema: form({ raw: pin("in", "email") }), outputSchema: form({ email: { type: "string" }, name: { type: "string" } }), incomingEdges: [{ sourceNode: "in" }] },
    { id: "list", name: "[GREENWARE] suppress: do-not-contact", nodeType: "code", code: list, inputSchema: form({ email: pin("clean", reads) }),
      outputSchema: form({ clear: { type: "boolean" }, suppressed: { type: "boolean" }, reason: { type: "string" }, key: { type: "string" } }), incomingEdges: [{ sourceNode: "clean" }] },
    { id: "rule", name: "Cleared?", nodeType: "conditional", conditionalMode: "rules", inputSchema: form({ clear: pin("list", "clear", "boolean") }), incomingEdges: [{ sourceNode: "list" }],
      rulesConditionalConfig: { rules: [{ id: "clear", name: "Cleared", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["clear"], operator: "True" }] } }] } },
    { id: "send", name: "Send", nodeType: "tool", inputSchema: form({ to: pin("list", "key") }), incomingEdges: [{ sourceNode: "rule", ruleId: "clear" }],
      tools: [{ toolType: "clay_action", actionKey: "gmail-send-email", inputMappingConfig: { to: { type: "reference", expression: "{{to}}" } } }] },
    { id: "stop", name: "Stopped", nodeType: "code", code: "x", inputSchema: form({ reason: pin("list", "reason") }), outputSchema: form({ reason: { type: "string" } }), incomingEdges: [{ sourceNode: "rule", isDefaultRoute: true }] },
  ] });
  const read = () => ({ exitCode: 0, json: { inputSchema: full({ email: { type: "string" } }) } });
  for (const form of [flat, full]) {
    expect(idleLists(draft(form), undefined, [], read)).toEqual([]);
    expect(idleLists(draft(form, "phone"), undefined, [], read)).toEqual([expect.stringContaining("is pinned to `$.phone` of \"Clean\", which doesn't give that")]);
    expect(listVerdicts(draft(form))).toMatchObject({ applied: { "do-not-contact": expect.anything() }, onlyChecked: {}, steps: { "do-not-contact": ["list"] } });
    expect(routeTests(draft(form), "rule", "send")).toEqual([expect.objectContaining({ row: ["clear"] })]);
    expect(codeReads({ ...draft(form), nodes: draft(form).nodes.map((n: Json) => (n.id === "rule" ? { ...n, conditionalMode: "code", code: "x" } : n)) }, "rule")).toEqual(["clear"]);
    expect(returnNode([{ id: "r", nodeType: "return", outputSchema: form({ email: { type: "string" } }) }])).toEqual({ id: "r", outputs: ["email"] });
  }
});
