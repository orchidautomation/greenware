import { type GraphNode, graphNodes } from "./function-contracts.ts";
import { nodeFacts, nodeReach } from "./golive.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";

/**
 * What the later steps do with an opt-out list step's answer (ORCHID-762). The generated step only answers `suppressed`:
 * nobody is left out unless a later step acts on it. "Stops" is a claim a person relies on at Gate B, so one shape earns
 * it, read from the graph alone: a rule step that routes on the answer, and from its route for whoever is on the list
 * nothing outside Clay can be reached, and no result with the person in it. What code does with the answer isn't read.
 */
export interface ListUse {
  /** A later step reads `suppressed`, or the whole output. */
  used: boolean;
  /** The one shape is there. */
  stops: boolean;
  /** The step that reads the answer, a rule step first: where a person looks. */
  by?: { id: string; name: string };
  /** The function gives the list step's own output back: it is a last step, or a step outside reads it. */
  handed: boolean;
  /** The name of a step whoever is on the list can still get to, when a rule step routes on the answer. */
  past?: string;
}

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => v !== null && typeof v === "object" && !Array.isArray(v);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (name: string) => new RegExp(`(?<![\\w])${escape(name)}(?![\\w])`);
const refers = (v: unknown, name: string): boolean => (typeof v === "string" ? new RegExp(`\\{\\{\\s*${escape(name)}\\s*[}.[]`).test(v) : Array.isArray(v) ? v.some((x) => refers(x, name)) : isRecord(v) && Object.values(v).some((x) => refers(x, name)));

/** The list step's answer, as a field of its output. */
const ANSWER = "suppressed";

/** An input taken from a step's output (`{sourceNodeId, sourcePath}`), under the name it is given. */
interface Pin {
  name: string;
  from: string;
  /** `$` for all of the output, else the field its path starts with, and whether that is all of the path. `?`: a path nobody can read here. */
  field: string;
  exact: boolean;
}
function pinOf(name: string, v: unknown): Pin | null {
  if (!isRecord(v)) return null;
  const from = edgeSource(v);
  const path = typeof v.sourcePath === "string" ? v.sourcePath : typeof v.path === "string" ? v.path : null;
  if (from === null || (path === null && v.sourceNodeId === undefined)) return null;
  const m = /^\$?\.?(?:\[["'])?([A-Za-z0-9_]+)(?:["']\])?(.*)$/.exec(path ?? "$");
  return { name, from, field: m ? m[1]! : /^\$?$/.test(path ?? "$") ? "$" : "?", exact: !m || m[2] === "" };
}
/** Every input a step takes from another, wherever it keeps it; its edges are no inputs. */
function pins(node: Raw): Pin[] {
  const out: Pin[] = [];
  const walk = (v: unknown, key: string): void => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, key));
    if (!isRecord(v)) return;
    const pin = pinOf(key, v);
    if (pin) out.push(pin);
    for (const [k, x] of Object.entries(v)) if (!/Edges$/.test(k)) walk(x, k);
  };
  walk(node, "");
  return out;
}
/** The named inputs of a step: `inputSchema.properties`, or `inputSchema` itself. */
function inputs(node: Raw): Raw {
  const schema = isRecord(node.inputSchema) ? node.inputSchema : {};
  return isRecord(schema.properties) ? schema.properties : schema;
}

/** A Python handler without its comments and doc strings: a name only written there is not read. */
const uncommented = (code: string) => code.replace(/("""|''')[\s\S]*?\1/g, '""').replace(/(^|\s)#.*$/gm, "");

interface Edge {
  from: string;
  to: string;
  /** The rule or branch it belongs to; undefined when Clay doesn't say. */
  route?: string;
  fallback: boolean;
}
function edgesOf(graph: unknown, nodes: ReadonlyMap<string, GraphNode>): Edge[] {
  const all: Edge[] = [];
  const add = (e: unknown, from: string | null, to: string | null) => {
    if (!from || !to || !nodes.has(to)) return;
    const x = e as Raw;
    const route = [x.ruleId, x.routeId, x.transitionId, x.routingCriteria].find((y): y is string => typeof y === "string" && y !== "default");
    all.push({ from, to, ...(route ? { route } : {}), fallback: x.isDefaultRoute === true || x.routingCriteria === "default" });
  };
  const list = (v: unknown) => (Array.isArray(v) ? v : []);
  for (const [id, n] of nodes) {
    for (const e of list(n.incomingEdges)) add(e, edgeSource(e), id);
    for (const e of list(n.outgoingEdges)) add(e, id, edgeTarget(e));
  }
  const g = graph as { edges?: unknown; summary?: { edges?: unknown } } | null;
  for (const e of [...list(g?.edges), ...list(g?.summary?.edges)]) add(e, edgeSource(e), edgeTarget(e));
  // The same edge is listed in more than one place, and not everywhere with its rule.
  const says = (e: Edge) => e.route !== undefined || e.fallback;
  return all.filter((e) => says(e) || !all.some((o) => o.from === e.from && o.to === e.to && says(o)));
}

/** Whether a condition holds when the answer is `value`; null when that also depends on something else. */
function decided(condition: unknown, about: (path: string[]) => boolean, value: boolean): boolean | null {
  if (!isRecord(condition)) return null;
  if (Array.isArray(condition.items)) {
    const each = condition.items.map((x) => decided(x, about, value));
    const wins = /^or$/i.test(String(condition.combinationMode));
    return each.includes(wins) ? wins : each.includes(null) || !each.length ? null : !wins;
  }
  if (!about((Array.isArray(condition.dataPath) ? condition.dataPath : [condition.dataPath]).map(String))) return null;
  const equals = condition.value === value || condition.value === String(value);
  switch (condition.operator) {
    case "True": return value;
    case "False": return !value;
    case "Equal": return equals;
    case "NotEqual": return !equals;
    case "NotEmpty": return true;
    case "Empty": return false;
  }
  return null;
}

const idOf = (n: GraphNode) => String(n.id ?? n.nodeId ?? "");
const byId = (graph: unknown) => new Map(graphNodes(graph).flatMap((n): Array<[string, GraphNode]> => (idOf(n) ? [[idOf(n), n]] : [])));

/**
 * What is wrong with the input a list step looks people up by: `none` when nothing is pinned to any of `fields`, `late`
 * when the step it is pinned to doesn't run before the list step, `unknown` when the graph doesn't show that step. Null:
 * pinned to an earlier step or the trigger.
 */
export function listInput(graph: unknown, id: string, fields: readonly string[]): "none" | "late" | "unknown" | null {
  const nodes = byId(graph);
  const pinned = Object.entries(inputs(nodes.get(id) ?? {})).flatMap(([name, v]) => (fields.includes(name) ? (pinOf(name, v) ?? []) : []));
  if (!pinned.length) return "none";
  const edges = edgesOf(graph, nodes);
  const before = new Set([id]);
  for (const x of before) for (const e of edges) if (e.to === x) before.add(e.from);
  const open = pinned.filter((p) => p.from === id || !before.has(p.from));
  return !open.length ? null : open.some((p) => nodes.has(p.from)) ? "late" : "unknown";
}

/** What the later steps do with the answer of the list step `id`. `members`: the steps that become a function; what is outside them stays behind. */
export function listUse(graph: unknown, id: string, members?: readonly string[]): ListUse {
  const all = byId(graph);
  const nodes = new Map([...all].filter(([x]) => !members || members.includes(x)));
  const edges = edgesOf(graph, all);
  const next = (from: string) => edges.filter((e) => e.from === from).map((e) => e.to);
  const after = (from: Iterable<string>, stop: ReadonlySet<string> = new Set()): Set<string> => {
    const seen = new Set(from);
    for (const x of seen) if (nodes.has(x) && !stop.has(x)) next(x).forEach((y) => seen.add(y));
    return seen;
  };
  // A step a function leaves behind isn't in `nodes`, and nobody can tell what it reaches.
  const outside = (x: string) => {
    const { nodeType, tools } = nodeFacts(nodes.get(x) ?? {});
    return !nodeReach(nodeType ?? "", tools).inside;
  };
  // What a function gives back: its last steps, and whatever a step it leaves behind follows or reads.
  const taken = new Set(members ? [...all].filter(([x]) => !nodes.has(x)).flatMap(([, n]) => pins(n).map((p) => p.from)) : []);
  const handedOut = (x: string) => taken.has(x) || next(x).some((y) => !nodes.has(y));
  const result = (x: string) => !!members && (!next(x).length || handedOut(x));
  // It says nothing of the person when all it reads is the answer itself.
  const carries = (x: string) => {
    if (x === id) return true; // its `key` is the person
    const { code: _code, ...rest } = nodes.get(x)!;
    return pins(rest).some((p) => p.from !== id || p.field !== ANSWER || !p.exact) || /\{\{/.test(JSON.stringify(rest));
  };

  const name = (x: string) => String(all.get(x)?.name ?? x);
  let past: string | undefined;
  /** Whether a rule step sends whoever is on the list, whatever else is so, where nothing outside Clay and no result with them in it can be reached. */
  const parts = (n: GraphNode, at: string): boolean => {
    if (n.conditionalMode !== "rules" || !isRecord(n.rulesConditionalConfig) || !Array.isArray(n.rulesConditionalConfig.rules)) return false;
    const rules = n.rulesConditionalConfig.rules.filter(isRecord);
    const mine = Object.entries(inputs(n)).flatMap(([name, v]) => pinOf(name, v) ?? []).filter((p) => p.from === id && p.exact);
    const about = (path: string[]) => mine.some((p) => (p.field === "$" ? path.length === 2 && path[1] === ANSWER : path.length === 1 && p.field === ANSWER) && path[0] === p.name);
    const out = edges.filter((e) => e.from === at);
    const known = new Set(rules.map((r) => String(r.id)));
    // A rule that also depends on something else may hold or not, so both ways are open.
    const leads = (value: boolean): Set<string> => {
      // An edge that names no rule of this step may be taken by anyone.
      const ways = out.filter((e) => !e.fallback && (e.route === undefined || !known.has(e.route)));
      let holds: boolean | null = false;
      for (const r of rules) {
        holds = decided(r.condition, about, value);
        if (holds !== false) ways.push(...out.filter((e) => e.route === String(r.id)));
        if (holds) break;
      }
      if (!holds) ways.push(...out.filter((e) => e.fallback));
      return after(ways.map((e) => e.to));
    };
    const listed = leads(true);
    const reached = (x: string) => outside(x) || (result(x) && carries(x));
    const got = [...listed].find(reached);
    if (got !== undefined) past ??= name(got);
    // And the others go somewhere else: else it parts nobody from anything.
    return got === undefined && [...leads(false)].some((x) => !listed.has(x));
  };

  const downstream = after([id]);
  const readers: string[] = [];
  const stopping = new Set<string>();
  for (const [at, n] of nodes) {
    if (at === id) continue;
    const mine = pins(n).filter((p) => p.from === id && (p.field === ANSWER || p.field === "$"));
    let reads: boolean;
    if (n.nodeType === "conditional" && n.conditionalMode !== "code") {
      const text = JSON.stringify([n.rulesConditionalConfig, n.agentConditionalConfig]) ?? "";
      reads = mine.some((p) => word(p.name).test(text));
      if (reads && parts(n, at)) stopping.add(at);
    } else if (typeof n.code === "string") {
      // A whole output is read by the field's own name in it.
      const code = uncommented(n.code);
      reads = mine.some((p) => word(p.field === "$" ? ANSWER : p.name).test(code));
    } // Clay takes a bare {{suppressed}} from the nearest step before it.
    else reads = mine.length > 0 || (downstream.has(at) && refers(n, ANSWER));
    if (reads) readers.push(at);
  }
  const by = [...stopping, ...readers.filter((x) => nodes.get(x)!.nodeType === "conditional"), ...readers][0];
  const use = { used: readers.length > 0, handed: result(id), ...(by === undefined ? {} : { by: { id: by, name: name(by) } }) };
  if (!stopping.size) return { ...use, stops: false, ...(past === undefined ? {} : { past }) };

  // A way round every step that acts, before it or beside it: whoever is on the list goes on there like everyone else.
  // It may come in anywhere a trigger leads, or for a function a step outside it, also where other steps lead too.
  const starts = [...nodes.keys()].filter((x) => { const into = edges.filter((e) => e.to === x); return !into.length || into.some((e) => !nodes.has(e.from)); });
  const before = new Set([id]);
  for (const x of before) for (const e of edges) if (e.to === x) before.add(e.from);
  const round = [...after(starts, stopping)].filter((x) => nodes.has(x) && !stopping.has(x));
  const got = round.find((x) => outside(x) || (before.has(x) ? handedOut(x) && carries(x) : result(x)));
  return { ...use, stops: got === undefined, ...(got === undefined ? {} : { past: name(got) }) };
}
