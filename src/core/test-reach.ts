import { isUseAi } from "../clay/action-reach.ts";
import { type DoorSwitch, inputKey, inRunOrder, isDryRun, nodeFacts, nodeReach, type OutsideStep } from "./golive.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";

/**
 * Which steps of a workflow a test would run that can send or write outside Clay (ORCHID-752). golive.ts
 * `outsideSteps` answers that from the draft alone. This adds the two things a test needs and a draft doesn't show:
 *
 *   - routes the draft itself holds shut: a rules route that needs `run_mode` = `live` (or a declared write switch on)
 *     while the draft fixes another value. A value that a row, a workflow input or another step brings proves nothing.
 *   - what is inside the functions and Claygents a step calls, read from Clay.
 *
 * An empty list is the only "safe". Whatever is missing, cut off, too deep or can't be read is in the list.
 *
 * Temporary: #340 moves its own reader to draft-reach.ts, and the guard then uses that one and this file goes.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const idOf = (n: Raw) => str(n.id) || str(n.nodeId);
const nameOf = (n: Raw) => str(n.name).trim() || idOf(n) || "a step with no name or id";

/** Reads Clay: the answer, or undefined or null when there is none. */
export type ReadJson = (args: string[]) => unknown;

export interface Known {
  switches: readonly DoorSwitch[];
  read: ReadJson;
  /** Told each of the graph's own steps that is proven to stay inside Clay whatever its inputs are. */
  proven?: (body: Raw) => void;
}

/** What a command runs of a graph. */
export type RunScope =
  /** Every step a run from any trigger can reach. */
  | { kind: "whole" }
  /** One step and everything after it, with the values an earlier run left. `replaced`: the first step may also take other inputs than the draft's. */
  | { kind: "from"; nodeId: string; replaced?: true }
  /** One step, with inputs the command or an earlier run gives. `aiSettled`: those can't change what an AI step does. */
  | { kind: "node"; nodeId: string; aiSettled: boolean };

/** Functions calling functions: deeper than this is unread. */
const MAX_DEPTH = 5;

// ---------------------------------------------------------------------------------------------------------------------
// Routes

export interface Route { from: string; to: string; rule?: string; isDefault: boolean }

/**
 * Every connection with its route; null when one has an end that can't be read. A step's own incoming edges carry the
 * route. The same connection listed elsewhere without one adds nothing, and with another known route it is a second way in.
 */
export function routesOf(nodes: readonly Raw[], summary: unknown): Route[] | null {
  if (!Array.isArray(summary)) return null;
  let complete = true;
  const route = (e: unknown, from: string | null, to: string | null): Route[] => {
    if (!from || !to || !isRecord(e)) {
      complete = false;
      return [];
    }
    const handle = isRecord(e.metadata) ? e.metadata.conditionalSourceHandle : undefined;
    const rule = e.ruleId ?? e.routeId ?? e.routingCriteria ?? handle;
    const isDefault = e.isDefaultRoute === true || rule === "default";
    return [{ from, to, ...(typeof rule === "string" && !isDefault ? { rule } : {}), isDefault }];
  };
  const edges = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const own = nodes.flatMap((n) => edges(n.incomingEdges).flatMap((e) => route(e, edgeSource(e), idOf(n))));
  const others = [
    ...nodes.flatMap((n) => edges(n.outgoingEdges).flatMap((e) => route(e, idOf(n), edgeTarget(e)))),
    ...summary.flatMap((e) => route(e, edgeSource(e), edgeTarget(e))),
  ];
  if (!complete) return null;
  const ruleIds = new Map(nodes.map((n) => [idOf(n), new Set(rulesOf(n).map((r) => r.id))]));
  const adds = (e: Route) => {
    const same = own.filter((o) => o.from === e.from && o.to === e.to);
    if (!same.length) return true;
    return e.isDefault ? !same.some((o) => o.isDefault) : e.rule !== undefined && !!ruleIds.get(e.from)?.has(e.rule) && !same.some((o) => o.rule === e.rule);
  };
  return [...own, ...others.filter(adds)];
}

const rulesOf = (n: Raw): Raw[] => (isRecord(n.rulesConditionalConfig) && Array.isArray(n.rulesConditionalConfig.rules) ? n.rulesConditionalConfig.rules.filter(isRecord) : []);

/**
 * The fixed value a step's input holds, or undefined when a row, another step or nothing decides it. A merge step may
 * fix it for others, as long as it runs in this run too: `settled` says so.
 */
function fixedInput(node: Raw, input: string, byId: ReadonlyMap<string, Raw>, settled: (mergeId: string) => boolean): { value: unknown; own: boolean } | undefined {
  const own = isRecord(node.inputMappingConfig) ? node.inputMappingConfig[input] : undefined;
  if (own !== undefined) return isRecord(own) && own.type === "static" ? { value: own.value, own: true } : undefined;
  const props = isRecord(node.inputSchema) && isRecord(node.inputSchema.properties) ? node.inputSchema.properties : {};
  const pin = isRecord(props[input]) ? props[input] : {};
  const source = byId.get(str(pin.sourceNodeId));
  const key = /^\$\.([A-Za-z_]\w*)$/.exec(str(pin.sourcePath))?.[1];
  if (!source || !key || source.nodeType !== "merge" || !settled(idOf(source))) return undefined;
  const set = isRecord(source.mergeInputMappingConfig) ? source.mergeInputMappingConfig[key] : undefined;
  if (!isRecord(set)) return undefined;
  if (set.type === "static") return { value: set.value, own: false };
  // A merge takes its first value that isn't empty, so only a fixed first one settles it.
  const first = Array.isArray(set.candidates) ? set.candidates[0] : undefined;
  return isRecord(first) && first.type === "static" && first.value !== null && first.value !== "" ? { value: first.value, own: false } : undefined;
}

/** Whether a rule can't be true in this graph: it needs `run_mode` live, or a declared switch on, and the graph fixes another value. */
function neverTrue(condition: unknown, value: (input: string) => { value: unknown; own: boolean } | undefined, switches: readonly DoorSwitch[]): boolean {
  if (!isRecord(condition)) return false;
  if (condition.type === "GroupOp") {
    const items = Array.isArray(condition.items) ? condition.items : [];
    if (condition.combinationMode === "And") return items.some((i) => neverTrue(i, value, switches));
    return condition.combinationMode === "Or" && items.length > 0 && items.every((i) => neverTrue(i, value, switches));
  }
  if (condition.type !== "BinOp" || !Array.isArray(condition.dataPath) || condition.dataPath.length !== 1) return false;
  const input = String(condition.dataPath[0]);
  const held = value(input);
  if (!held) return false;
  if (input === "run_mode") {
    return condition.operator === "Equal" && condition.value === "live" && typeof held.value === "string" && held.value.trim() !== "" && held.value.trim().toLowerCase() !== "live";
  }
  return switches.some((s) => {
    if (!Object.hasOwn(s.writesWhen, input)) return false;
    const on = s.writesWhen[input]!;
    if (held.value !== !on) return false;
    if (condition.operator === "Equal") return condition.value === on || condition.value === String(on);
    // "False" is also true of a value that isn't there, as when the merge that fixes it was skipped.
    return condition.operator === (on ? "True" : "False") && (on || held.own);
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// What a run reaches

const FUNCTION = /^(?:clay_function:(?:function:)?([^/]+)\/|subworkflow:(.+)$)/;

/** One graph judgment: a function called twice is read once. */
interface Judging extends Known {
  verdicts: Map<string, string | null>;
}

/**
 * The steps a run of `graph` (`workflows graph get --mode full`, or the same parts of a captured snapshot) would execute
 * that can reach outside Clay, in the order they run.
 */
export function reachesOutside(graph: unknown, scope: RunScope, known: Known): OutsideStep[] {
  return judge(graph, scope, { ...known, verdicts: new Map() }, []);
}

function judge(graph: unknown, scope: RunScope, known: Judging, inside: readonly string[]): OutsideStep[] {
  const unread = (why: string): OutsideStep => ({ id: "", name: "the graph", why });
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) && graph.nodes.every(isRecord) ? (graph.nodes as Raw[]) : null;
  const summary = isRecord(graph) && isRecord(graph.summary) ? graph.summary : null;
  if (!nodes || !summary || !nodes.every(idOf)) return [unread("its steps can't be read, so Greenware can't tell what would run")];
  const byId = new Map(nodes.map((n) => [idOf(n), n]));
  if (byId.size !== nodes.length) return [unread("two of its steps have the same id, so Greenware can't tell what would run")];
  const routes = routesOf(nodes, summary.edges);
  const steps = nodes.filter((n) => n.nodeType !== "trigger");
  const order = (list: readonly Raw[]) => inRunOrder(list.map((n) => ({ id: idOf(n), n })), (routes ?? []).map((e) => [e.from, e.to] as const)).map((x) => x.n);
  const judged = (list: readonly Raw[], trust: (n: Raw) => Trust) => order(list).flatMap((n): OutsideStep[] => {
    const held: string[] = [];
    const why = whyOutside(n, trust(n), known, inside, held);
    if (!why && !held.length && !inside.length) known.proven?.(n);
    return why ? [{ id: idOf(n), name: nameOf(n), why }] : [];
  });
  const DRAFT: Trust = { switches: true, ai: true };

  if (scope.kind === "node") {
    const node = byId.get(scope.nodeId);
    return node ? judged([node], () => ({ switches: false, ai: scope.aiSettled })) : [{ id: scope.nodeId, name: scope.nodeId, why: "it is not in the draft's graph" }];
  }
  if (!routes) return [unread("it has a connection whose ends can't be read, so Greenware can't tell what would run"), ...judged(steps, () => DRAFT)];

  const start = scope.kind === "from" ? scope.nodeId : null;
  // A run from the middle takes a merge step's value from an earlier run, unless that step is the one it starts with.
  const settled = (mergeId: string) => start === null || mergeId === start;
  const shut = (e: Route): boolean => {
    const from = byId.get(e.from);
    if (!from || e.isDefault || !e.rule || from.nodeType !== "conditional" || from.conditionalMode !== "rules") return false;
    if (scope.kind === "from" && scope.replaced && e.from === start) return false;
    const matching = rulesOf(from).filter((r) => r.id === e.rule);
    return matching.length === 1 && neverTrue(matching[0]!.condition, (input) => fixedInput(from, input, byId, settled), known.switches);
  };
  const walk = (from: Iterable<string>, open: (e: Route) => boolean) => {
    const reached = new Set(from);
    for (const id of reached) for (const e of routes) if (e.from === id && open(e)) reached.add(e.to);
    return reached;
  };
  let starts: string[];
  if (start !== null) starts = [start];
  else {
    // Whatever feeds a step and isn't one itself starts a run. A step no start leads to counts as running: the wiring doesn't show what starts it.
    const entries = routes.map((e) => e.from).filter((id) => !byId.has(id) || byId.get(id)!.nodeType === "trigger");
    const led = walk(entries, () => true);
    starts = [...entries, ...steps.map(idOf).filter((id) => !led.has(id))];
  }
  const reached = walk(starts, (e) => !shut(e));
  const missing = [...reached].filter((id) => !byId.has(id) && (start !== null || !starts.includes(id)));
  const replaced = scope.kind === "from" && scope.replaced === true;
  return [
    ...judged(steps.filter((n) => reached.has(idOf(n))), (n) => (replaced && idOf(n) === start ? { switches: false, ai: false } : DRAFT)),
    ...missing.map((id): OutsideStep => ({ id, name: id, why: "it is not in the draft's graph" })),
  ];
}

/** The steps that come before any of `ids`, in the order they run, without those steps themselves or a trigger. */
export function stepsLeadingTo(graph: { nodes: Raw[]; summary: Raw }, ids: readonly string[]): string[] {
  const routes = routesOf(graph.nodes, graph.summary.edges) ?? [];
  const found = new Set(ids);
  for (const id of found) for (const e of routes) if (e.to === id) found.add(e.from);
  const steps = graph.nodes.filter((n) => n.nodeType !== "trigger" && found.has(idOf(n)) && !ids.includes(idOf(n)));
  return inRunOrder(steps.map((n) => ({ id: idOf(n) })), routes.map((e) => [e.from, e.to] as const)).map((x) => x.id);
}

/** Whether the graph's own values are what the step runs with: its write switches, and the settings of a Use AI step. */
interface Trust {
  switches: boolean;
  ai: boolean;
}

const actionOf = (tool: string) => /^clay_action:([^/]*)\/([^?]*)/.exec(tool);

/** What one step could do outside Clay when it runs, or null when it is proven to do nothing there. `dryRun` collects the functions that is only true of while their write switch is off. */
function whyOutside(body: Raw, trust: Trust, known: Judging, inside: readonly string[], dryRun: string[]): string | null {
  const { nodeType, tools = [] } = nodeFacts(body);
  if (!nodeType) return "its type is unknown";
  const calls: string[] = [];
  for (const tool of tools) {
    const fn = FUNCTION.exec(tool);
    if (!fn) {
      const action = actionOf(tool);
      if (!trust.ai && action && isUseAi(action[1]!, action[2]!)) return "it is an AI step, and the inputs this test gives it could change what it does";
      calls.push(tool);
      continue;
    }
    const id = fn[1] ?? fn[2]!;
    const declared = known.switches.filter((w) => w.function === id);
    if (declared.length) {
      if (trust.switches && isDryRun(body, tool, known.switches)) {
        dryRun.push(id);
        continue;
      }
      const name = declared[0]!.name ? `${declared[0]!.name} (${id})` : id;
      return trust.switches
        ? `calls ${name}, which writes, and this draft doesn't hold its write switch at the dry-run value`
        : `calls ${name}, which writes, and the inputs a one-step test uses can replace its write switch`;
    }
    const why = functionWhy(id, known, inside);
    if (why) return `calls the function ${id}, ${why}`;
  }
  if (nodeType === "agent") {
    const why = claygentWhy(body, known, inside);
    if (why) return why;
    const reach = calls.map((x) => nodeReach("tool", [x])).find((r) => !r.inside);
    return reach ? reach.why : null;
  }
  // Every call it makes is a function, and each one is proven.
  if (tools.length && !calls.length && (nodeType === "tool" || nodeType === "subworkflow_call")) return null;
  const reach = nodeReach(nodeType, calls);
  return reach.inside ? null : reach.why;
}

/** What a called function could do outside Clay, or null when every step in it is proven to stay inside. */
function functionWhy(ref: string, known: Judging, inside: readonly string[]): string | null {
  const id = ref.replace(/^(?:function|workflow):/, "");
  if (inside.includes(id)) return "which calls itself, so Greenware can't tell what it does";
  if (inside.length >= MAX_DEPTH) return `which is ${MAX_DEPTH + 1} functions deep, further than Greenware reads`;
  const before = known.verdicts.get(id);
  if (before !== undefined) return before;
  const why = /^wf_[A-Za-z0-9_-]+$/.test(id) ? workflowFunctionWhy(id, known, [...inside, id])
    : /^t_[A-Za-z0-9_-]+$/.test(id) ? tableFunctionWhy(id, known)
    : "whose id Greenware doesn't recognise";
  known.verdicts.set(id, why);
  return why;
}

const UNREAD = "whose steps Greenware couldn't read";

/** A caller runs the published version, so that is the one read. */
function workflowFunctionWhy(id: string, known: Judging, inside: readonly string[]): string | null {
  const wf = known.read(["workflows", "get", id]);
  const published = isRecord(wf) && wf.id === id ? str(wf.publishedSnapshotId) : "";
  if (!published) return UNREAD;
  const graph = snapshotGraph(known.read(["workflows", "snapshots", "get", id, published]), id, published);
  if (!graph) return UNREAD;
  if (!graph.nodes.length) return "which shows no steps, so Greenware can't tell what it does";
  const [first] = judge(graph, { kind: "whole" }, known, inside);
  return first ? `whose step "${first.name}" isn't proven safe (${first.why})` : null;
}

/**
 * `workflows snapshots get` as a graph the judge reads, or null when it isn't the version asked for.
 * ASSUMED: `nodeConfig` holds a step's settings under the names `graph get` uses. Settings under other names prove
 * nothing, so the step or route they would have settled counts as outside or open.
 */
export function snapshotGraph(json: unknown, workflowId: string, snapshotId: string): { nodes: Raw[]; summary: { edges: unknown[] } } | null {
  if (!isRecord(json) || json.id !== snapshotId || !isRecord(json.workflow) || json.workflow.id !== workflowId) return null;
  if (!Array.isArray(json.nodes) || !json.nodes.every(isRecord) || !Array.isArray(json.edges)) return null;
  const nodes = (json.nodes as Raw[]).map((n) => ({ ...(isRecord(n.nodeConfig) ? n.nodeConfig : {}), ...Object.fromEntries(Object.entries(n).filter(([, v]) => v !== null && v !== undefined)) }));
  return { nodes, summary: { edges: json.edges } };
}

/** A table function's steps are its table's action columns. The table has no published version: this reads it as it is now. */
function tableFunctionWhy(id: string, known: Judging): string | null {
  const json = known.read(["tables", "columns", "get", id]);
  if (!isRecord(json) || !Array.isArray(json.data) || !json.data.length || !json.data.every(isRecord)) return UNREAD;
  if (str(json.cursor) || json.hasMore === true || json.truncated === true) return "whose columns Clay didn't list in full";
  for (const column of json.data as Raw[]) {
    if (column.type === "basic" || column.type === "source") continue;
    const name = nameOf(column);
    if (column.type !== "action") return `whose column "${name}" is of a kind Greenware doesn't know`;
    const settings = isRecord(column.settings) ? column.settings : {};
    const pkg = str(settings.actionPackageId);
    const key = str(settings.actionKey);
    if (!pkg || !key) return `whose column "${name}" doesn't say what it runs`;
    const reach = nodeReach("tool", [`clay_action:${pkg}/${key.replaceAll("?", "%3F")}`]);
    if (!reach.inside) return `whose column "${name}" isn't proven safe (${reach.why})`;
  }
  return null;
}

/**
 * What an agent step's Claygent could do outside Clay, or null when it has only tools that read. Searching the web and
 * reading documents change nothing. `claygents get` shows the current version, so a step pinned to another isn't proven.
 */
function claygentWhy(body: Raw, known: Judging, inside: readonly string[]): string | null {
  const id = str(body.agentClaygentId);
  if (!id) return "is an agent, and the step doesn't name its Claygent, so Greenware can't tell what tools it has";
  if (body.agentType === "account") return "is an agent with account context, whose tools Clay doesn't show";
  const agent = known.read(["claygents", "get", id]);
  if (!isRecord(agent) || agent.id !== id || !Array.isArray(agent.tools) || !agent.tools.every(isRecord) || !isRecord(agent.version)) return "is an agent whose tools Greenware couldn't read";
  const current = [str(agent.version.id), String(agent.version.number)];
  const pinned = Object.entries(body).some(([k, v]) => /version/i.test(k) && v !== null && v !== undefined && v !== "" && !current.includes(isRecord(v) ? str(v.id) : String(v)));
  if (pinned) return "is an agent that uses an older version of its Claygent, whose tools Clay doesn't show";
  for (const tool of agent.tools as Raw[]) {
    if (tool.type === "document_source") continue;
    if (tool.type === "routine" && isRecord(tool.routine) && str(tool.routine.id)) {
      const why = functionWhy(str(tool.routine.id), known, inside);
      if (why) return `is an agent that can call ${str(tool.routine.id)}, ${why}`;
      continue;
    }
    return `is an agent that can use ${str(tool.key) || "a tool Greenware doesn't know"}, which can act outside Clay`;
  }
  return null;
}

/** The input names `nodes test --inputs` gives, when none of them can change what a Use AI step does; else false. */
export const aiSettled = (inputs: unknown): boolean =>
  isRecord(inputs) && !Object.keys(inputs).some((k) => /usecase|tool|mcp|claygent|browser|model/.test(inputKey(k)));
