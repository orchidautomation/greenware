import { findSecrets } from "./secrets.ts";

/**
 * The fields that say what a step does, by the names Clay's own documentation gives them (ORCHID-796). Clay may keep a
 * field it doesn't know without a word, and then nobody can tell what the step runs: `"type": "clay_action"` where
 * `"toolType"` belongs leaves a lookup that can't be told from a write. Build fails on one, and a test refused for one
 * names it. A step with a field in question is never taken for safe.
 *
 * The names are in Clay's skills for its CLI (knowledge/clay-official: workflows/SKILL.md, workflows/data-passing.md,
 * workflows-discover-actions) and in `nodes insert --help` for a waterfall. test/step-fields.test.ts holds them to those files.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** The two kinds of tool a tool step can hold, with the fields each one needs beside it. */
export const TOOL_TYPES: Readonly<Record<string, { is: string; needs: readonly string[] }>> = {
  clay_action: { is: "a Clay action", needs: ["actionKey", "actionPackageId"] },
  clay_function: { is: "a table function", needs: ["tableId"] },
};
const TYPES = Object.entries(TOOL_TYPES).map(([type, { is }]) => `"${type}" (${is})`).join(" or ");

/** What else a field gets called: the words its wrong name is likely to have in it. */
const ALIAS: Readonly<Record<string, RegExp>> = {
  toolType: /type|kind/i, actionKey: /key|action/i, actionPackageId: /package|pkg/i, tableId: /table|function|fn/i, subworkflowId: /workflow|function|fn/i,
  tools: /tool|action|function/i, nodeType: /type|kind/i, agentPrompt: /prompt|claygent|instructions/i, providers: /provider|step|action/i,
};
/** Fields that are right as they are, so none of them is what stands in for another. */
const OWN = new Set(["id", "nodeId", "name", "description", "nodeType", "toolType", "actionKey", "actionPackageId", "tableId", "subworkflowId", "inputMappingConfig", "inputSchema", "outputSchema", "appAccountId", "authAccountId", "agentName", "agentModel", "functionName", "actionPackageVersion"]);

/** A value short and plain enough to repeat: a type, a key, an id. Anything else is named by its field alone. */
const plain = (v: unknown): string | null => (typeof v === "string" && /^[\w.:/-]{1,60}$/.test(v) && !findSecrets(v).length ? `"${v}"` : null);
const quoted = (key: string) => `"${key.replace(/[^\w.|:-]+/g, " ").slice(0, 40)}"`;

/** What a record holds where `field` belongs: `it has "type": "clay_action" instead`. */
function instead(holder: Raw, field: string): string {
  const others = Object.keys(holder).filter((k) => !OWN.has(k));
  const alike = others.find((k) => plain(holder[k]) !== null && field === "toolType" && Object.hasOwn(TOOL_TYPES, String(holder[k]))) ?? others.find((k) => ALIAS[field]?.test(k));
  if (alike !== undefined) {
    const value = plain(holder[alike]);
    return `it has ${quoted(alike)}${value ? `: ${value}` : ""} instead`;
  }
  const has = Object.keys(holder).slice(0, 6).map(quoted);
  return has.length ? `it has only ${has.join(", ")}` : "it is empty";
}

export interface FieldProblem {
  /** The field as Clay names it. */
  field: string;
  /** What is wrong, for after the step's name: `has no "toolType" in its tools entry (it has "type": "clay_action" instead)`. */
  says: string;
  /** What it must be. */
  must: string;
  /** Without this field nobody can tell what the step runs, so it can't be tested. Missing for a value whose kind is unnamed. */
  hides?: true;
}

const missing = (holder: Raw, field: string, where: string, must: string): FieldProblem => {
  const set = holder[field] !== undefined && holder[field] !== null && holder[field] !== "";
  const value = set ? plain(holder[field]) : null;
  return { field, must, hides: true, says: set ? `has ${value ? `"${field}": ${value}` : `a "${field}" that isn't one`}${where}` : `has no "${field}"${where} (${instead(holder, field)})` };
};

/** The inputs a mapping fixes or takes from another step: each says which by its `type`. */
function mappingProblems(config: unknown, where: string): FieldProblem[] {
  if (!isRecord(config)) return [];
  return Object.entries(config).flatMap(([input, v]): FieldProblem[] => (v === null || (isRecord(v) && text(v.type)) ? [] : [{
    field: "type",
    says: `has no "type" for the input ${quoted(input)}${where} (${isRecord(v) ? instead(v, "type") : "it holds the value itself"})`,
    must: `write each input as { "type": "static", "value": … } for a fixed value, or { "type": "reference", "expression": "{{name}}" } for one from another step`,
  }]));
}

/** One action of a waterfall: a provider, or the check of what a provider finds. */
const actionProblems = (x: unknown, where: string): FieldProblem[] =>
  isRecord(x) ? ["actionKey", "actionPackageId"].filter((k) => !text(x[k])).map((k) => missing(x, k, where, `copy "${k}" from \`workflows actions search\``)) : [{ field: "actionKey", hides: true, says: `has no action${where}`, must: 'give it its "actionKey" and "actionPackageId"' }];

/** Every field of one step that Clay's documentation names and this step doesn't have, or gives a value Clay doesn't list. */
export function fieldProblems(body: Raw): FieldProblem[] {
  const config = isRecord(body.nodeConfig) ? body.nodeConfig : {};
  // Clay may keep a setting on the step or under nodeConfig.
  const at = (key: string) => (body[key] === undefined || body[key] === null ? config[key] : body[key]);
  const type = at("nodeType");
  if (!text(type)) return [missing(body, "nodeType", "", 'say what kind of step it is in "nodeType"')];
  const waterfall = at("waterfallConfig");
  if (isRecord(waterfall)) {
    if (!Array.isArray(waterfall.providers) || !waterfall.providers.length) return [missing({ ...waterfall, providers: undefined }, "providers", " in its waterfallConfig", 'list its providers in "providers"')];
    return [...waterfall.providers.flatMap((p, i) => actionProblems(p, ` in provider ${i + 1} of its waterfallConfig`)), ...(isRecord(waterfall.validation) ? actionProblems(waterfall.validation, " in its waterfallConfig's validation") : [])];
  }
  if (type === "subworkflow_call") return text(at("subworkflowId")) ? [] : [missing(body, "subworkflowId", "", 'name the workflow function it calls in "subworkflowId", which is set when the step is created')];
  if (type === "agent") return text(at("agentPrompt")) || text(at("agentClaygentId")) ? [] : [missing(body, "agentPrompt", ' and no "agentClaygentId"', 'give it a "agentPrompt" with a unique "agentName", or a saved Claygent in "agentClaygentId"')];
  if (type !== "tool" || at("message") || at("repTask")) return [];
  const tools = at("tools");
  if (!Array.isArray(tools) || !tools.length) return [missing({ ...body, tools: undefined }, "tools", "", `give it one "tools" entry with a "toolType": ${TYPES}`)];
  return tools.flatMap((tool: unknown, i): FieldProblem[] => {
    const where = tools.length === 1 ? " in its tools entry" : ` in entry ${i + 1} of its tools`;
    if (!isRecord(tool)) return [{ field: "toolType", hides: true, says: `has no "toolType"${where} (it holds no object)`, must: `write ${TYPES}` }];
    const known = text(tool.toolType) && Object.hasOwn(TOOL_TYPES, tool.toolType) ? TOOL_TYPES[tool.toolType]! : undefined;
    if (!known) return [missing(tool, "toolType", where, `"toolType" must be ${TYPES}`)];
    return [
      ...known.needs.filter((k) => !text(tool[k])).map((k) => missing(tool, k, where, `${known.is} needs "${k}", copied from \`workflows actions search\``)),
      ...mappingProblems(tool.inputMappingConfig, where),
    ];
  });
}

/** What is wrong with a tool entry's `toolType`, as simulated Clay says it: `has no "toolType" in its tools entry (…)`. */
export const toolTypeProblem = (tool: Raw): string | undefined => fieldProblems({ nodeType: "tool", tools: [tool] }).find((x) => x.field === "toolType")?.says;

/** What Greenware can't read of a step, in a few words after its name, when that is why it can't tell what the step does. */
export function hiddenBy(body: Raw): string | undefined {
  const hides = fieldProblems(body).filter((x) => x.hides);
  return hides.length ? hides.map((x) => x.says).join(" and ") : undefined;
}

/** Build's own check of its draft (`graph get --mode full`): each step with a wrongly named field, the field, what is there, and what to write. */
export function stepFieldErrors(graph: unknown): string[] {
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) ? graph.nodes.filter(isRecord) : [];
  return nodes.flatMap((n) => {
    const id = [n.id, n.nodeId].find(text);
    const name = text(n.name) ? n.name.replace(/[\s\p{C}]+/gu, " ").replaceAll('"', "'").trim().slice(0, 80) : id ?? "a step with no name";
    return fieldProblems(n).map((x) => `the step "${name}"${id && id !== name ? ` (${id})` : ""} ${x.says}. ${x.must[0]!.toUpperCase()}${x.must.slice(1)}. Correct it with \`nodes update\`${x.field === "subworkflowId" ? ", or create the step again," : ""} and read the step back`);
  });
}
