import { teamNote } from "../clay/action-reach.ts";
import { type GraphNode, graphNodes } from "./function-contracts.ts";
import { type GoLiveEdit, nodeFacts, nodeReach, withValueAt } from "./golive.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";

/**
 * What a draft does with the people on an opt-out list (ORCHID-762). The generated list step only answers `suppressed`:
 * nobody is left out unless a later step acts on it. "Applies" is a claim a person relies on at Gate B, so it is one
 * question about paths, never about which steps exist: with the routes that only people who are not on the list can take
 * closed, can a run still get to a step that reaches anybody? What code does with the answer isn't read.
 */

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
/** Every connection of a draft, wherever it lists one. `whole` is false when one has an end nobody can read. */
function edgesOf(graph: unknown, nodes: ReadonlyMap<string, GraphNode>): { edges: Edge[]; whole: boolean } {
  const all: Edge[] = [];
  let whole = true;
  const add = (e: unknown, from: string | null, to: string | null) => {
    if (!from || !to || !nodes.has(to)) {
      whole = false;
      return;
    }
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
  return { edges: all.filter((e) => says(e) || !all.some((o) => o.from === e.from && o.to === e.to && says(o))), whole };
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

/** Bindings of a function's outputs to its steps (`workflows get-outputs`), when the graph carries them. */
const outputRefs = (graph: unknown): Pin[] => {
  const refs = (graph as { outputRefs?: unknown } | null)?.outputRefs;
  return isRecord(refs) ? Object.entries(refs).flatMap(([name, v]) => pinOf(name, v) ?? []) : [];
};

/** A graph as go-live edits leave it: Publish applies them to the draft that was tested, so this is what goes live. */
export function withEdits(graph: unknown, edits: readonly GoLiveEdit[]): unknown {
  const nodes = graphNodes(graph).map((n) => edits.reduce<GraphNode>((body, e) => {
    if (e.target.kind !== "node" || e.target.name !== n.name) return body;
    try {
      return withValueAt(body, e.path, e.to) as GraphNode;
    } catch {
      return body; // nothing there to set: Build and Publish both refuse such an edit
    }
  }, n));
  return edits.length ? { ...(graph as object), nodes } : graph;
}

/** The names of the steps that leave out whoever is on a list: the list steps, and every rule step that reads the answer of one. */
export function listStepNames(graph: unknown, lists: readonly string[]): Map<string, "holds" | "acts on"> {
  const nodes = byId(graph);
  const out = new Map<string, "holds" | "acts on">();
  for (const [id, n] of nodes) {
    if (n.nodeType === "conditional" && pins(n).some((p) => lists.includes(p.from) && (p.field === ANSWER || p.field === "$"))) out.set(String(n.name ?? id), "acts on");
    if (lists.includes(id)) out.set(String(n.name ?? id), "holds");
  }
  return out;
}

/**
 * What is wrong with the input a list step looks people up by: `none` when nothing is pinned to any of `fields`, `late`
 * when the step it is pinned to never runs before the list step, `unknown` when the graph doesn't show that step. Null:
 * pinned to an earlier step or the trigger. Whether that one runs on every path is for listPaths.
 */
export function listInput(graph: unknown, id: string, fields: readonly string[]): "none" | "late" | "unknown" | null {
  const nodes = byId(graph);
  const pinned = lookedUp(nodes.get(id) ?? {}, fields);
  if (!pinned.length) return "none";
  const { edges } = edgesOf(graph, nodes);
  const before = new Set([id]);
  for (const x of before) for (const e of edges) if (e.to === x) before.add(e.from);
  const open = pinned.filter((p) => p.from === id || !before.has(p.from));
  return !open.length ? null : open.some((p) => nodes.has(p.from)) ? "late" : "unknown";
}
const lookedUp = (n: Raw, fields: readonly string[]): Pin[] => Object.entries(inputs(n)).flatMap(([name, v]) => (fields.includes(name) ? (pinOf(name, v) ?? []) : []));

/** The steps that run, of a workflow or of the function `members` become, and what they hand on. */
function world(graph: unknown, members?: readonly string[]) {
  const all = byId(graph);
  const nodes = new Map([...all].filter(([x]) => !members || members.includes(x)));
  const { edges: every, whole } = edgesOf(graph, all);
  const edges = every.filter((e) => nodes.has(e.to));
  const next = (x: string) => every.filter((e) => e.from === x).map((e) => e.to);
  // A run comes in by any trigger. A function's comes in wherever a step outside it leads.
  const starts = new Set([...edges.map((e) => e.from).filter((x) => !nodes.has(x)), ...[...nodes].filter(([x, n]) => n.nodeType === "trigger" || !edges.some((e) => e.to === x)).map(([x]) => x)]);
  /** Every step some run can get to: without taking the edges in `closed`, and without running the step `without`. */
  const reach = ({ closed, without }: { closed?: ReadonlySet<Edge>; without?: string } = {}): Set<string> => {
    const seen = new Set([...starts].filter((x) => x !== without));
    for (const x of seen) for (const e of edges) if (e.from === x && e.to !== without && !closed?.has(e)) seen.add(e.to);
    return seen;
  };
  const after = (x: string): Set<string> => {
    const seen = new Set([x]);
    for (const y of seen) for (const e of edges) if (e.from === y) seen.add(e.to);
    return seen;
  };
  const loop = [...nodes.keys()].some((x) => edges.some((e) => e.from === x && after(e.to).has(x)));
  // What a function gives back: its last steps, and whatever a step it leaves behind, or a binding, reads of it.
  const taken = members ? [...[...all].filter(([x]) => !nodes.has(x)).flatMap(([, n]) => pins(n)), ...outputRefs(graph)] : [];
  const bound = !!members && outputRefs(graph).length > 0;
  const last = (x: string) => !!members && (!next(x).length || next(x).some((y) => !nodes.has(y)));
  return { all, nodes, edges, every, whole, loop, reach, after, taken, bound, last, name: (x: string) => String(all.get(x)?.name ?? x) };
}

/** Why go-live edits can't go live with the list steps: each touches a step that leaves people out. Nothing honest needs one. */
export function listEditErrors(graph: unknown, lists: readonly string[], edits: readonly GoLiveEdit[]): string[] {
  const steps = listStepNames(graph, lists);
  return edits.flatMap((e) => {
    const does = e.target.kind === "node" ? steps.get(e.target.name) : undefined;
    return does ? [`golive.md line ${e.line} changes ${JSON.stringify((e.target as { name: string }).name)}, a step that ${does} an opt-out list, so what goes live could leave out other people than what was tested. Take that edit out of golive.md`] : [];
  });
}

export interface ListUse {
  /** A later step reads `suppressed`, or the whole output. */
  used: boolean;
  /** The caller gets the answer: every last step of the function gives it, or an output is bound to it. */
  handed: boolean;
  /** The step that reads the answer, a rule step first: where a person looks. */
  by?: string;
}

/** Which later step reads the answer of the list step `id`. `members`: the steps that become a function; what is outside them stays behind. */
export function listUse(graph: unknown, id: string, members?: readonly string[]): ListUse {
  const w = world(graph, members);
  const downstream = w.after(id);
  const readers = [...w.nodes].filter(([at, n]) => {
    if (at === id) return false;
    const mine = pins(n).filter((p) => p.from === id && (p.field === ANSWER || p.field === "$"));
    if (n.nodeType === "conditional" && n.conditionalMode !== "code") {
      const text = JSON.stringify([n.rulesConditionalConfig, n.agentConditionalConfig]) ?? "";
      return mine.some((p) => word(p.name).test(text));
    }
    // A whole output is read by the field's own name in it.
    if (typeof n.code === "string") return mine.some((p) => word(p.field === "$" ? ANSWER : p.name).test(uncommented(n.code as string)));
    // Clay takes a bare {{suppressed}} from the nearest step before it.
    return mine.length > 0 || (downstream.has(at) && refers(n, ANSWER));
  }).map(([at]) => at);
  const by = [...readers.filter((x) => w.nodes.get(x)!.nodeType === "conditional"), ...readers][0];
  const answer = (p: Pin) => p.from === id && p.field === ANSWER && p.exact;
  const lasts = [...w.nodes.keys()].filter(w.last);
  // What a code step returns isn't read, so only a step that maps its outputs can be seen to pass the answer on.
  const passes = (x: string) => x === id || (w.nodes.get(x)!.nodeType === "merge" && pins(w.nodes.get(x)!).some(answer));
  return { used: readers.length > 0, handed: !!members && (w.bound ? outputRefs(graph).some(answer) : lasts.length > 0 && lasts.every(passes)), ...(by === undefined ? {} : { by }) };
}

export interface ListPaths {
  /** Nobody on the list gets to a step that reaches anybody, on any path from any start. */
  applies: boolean;
  /** Why not, in words that follow "stops whoever is on it". */
  doubt?: string;
  /** The step to look at. */
  step?: string;
  /** Steps nobody here can see inside, that run before the list step: "applies" is from the list step on. */
  before: string[];
  /** Steps that only tell the client's own team, on the route only people on the list take. */
  reaches: string[];
  /** The step that can reach somebody and may run for people on the list, whatever a function gives back. */
  contact?: string;
  /** Nobody can tell which paths there are, or whom the list step looks up on one of them, and why. */
  blind?: string;
  /** Steps only somebody on the list gets to. */
  aside: string[];
}

/** The name of a result `gw export` and the table handoffs read (validate.ts RESULT_NODE). */
const RESULT = "[GREENWARE] result";

type Kind = "inside" | "note" | "unseen" | "contact";
/** What a step can do to a person: nothing (it stays inside Clay), tell the client's own team, contact them, or nobody can see. */
function kindOf(n: GraphNode): Kind {
  const { nodeType, tools = [] } = nodeFacts(n);
  // Another live play may run on what is written to Audiences.
  if (tools.some((x) => /^clay_action:[^/]*\/(?:upsert|update)-audiences-/.test(x))) return "contact";
  if (nodeReach(nodeType ?? "", tools).inside) return "inside";
  if ((nodeType === "agent" && !tools.length) || (tools.length && tools.every((x) => /^(?:clay_function:|subworkflow:)/.test(x) || /^clay_action:[^/]*\/use-ai$/.test(x) || nodeReach("tool", [x]).inside))) return "unseen";
  const note = (x: string) => { const m = /^clay_action:([^/]*)\/(.*)$/.exec(x); return !!m && teamNote(m[1]!, m[2]!); };
  return tools.length && tools.every(note) ? "note" : "contact";
}

/**
 * Whether the draft keeps the people on one list out, by every step that holds it (`lists`, each with the inputs its code
 * looks people up by). For somebody on the list, a rule that reads the list step's own answer never takes the routes that
 * need it to be false. That holds only when every path to the rule runs the list step, and every path to the list step
 * runs the step its input is pinned to. With those routes closed, whatever a run can still get to is what they get to.
 */
export function listPaths(graph: unknown, lists: ReadonlyArray<{ id: string; fields: readonly string[] }>, members?: readonly string[]): ListPaths {
  const w = world(graph, members);
  const draft = members ? world(graph) : w;
  const name = (x: string) => JSON.stringify(w.name(x));
  let doubt: string | undefined;
  let step: string | undefined;
  let blind = !w.whole ? "one of the draft's connections can't be read" : w.loop ? "its steps run in a loop" : undefined;
  const closed = new Set<Edge>();
  /** Edges only people on the list take. */
  const theirs = new Set<Edge>();
  for (const { id, fields } of lists) {
    const list = w.nodes.get(id);
    if (!list) continue;
    let why: string | undefined;
    if (list.listMode === true) why = `${name(id)} runs once for each item, so its answer is a list`;
    for (const p of lookedUp(list, fields)) {
      if (w.all.get(p.from)?.listMode === true) why ??= `${name(p.from)}, which ${name(id)} looks people up by, gives a list`;
      // Over the whole draft: a step that a function leaves behind gives it an input too.
      if (draft.reach({ without: p.from }).has(id)) why ??= `${name(id)} can run without ${w.all.has(p.from) ? name(p.from) : "the trigger"} before it, and then looks up nobody`;
    }
    if (listInput(graph, id, fields) !== null) why ??= `${name(id)} may look up nobody`;
    blind ??= why;
    for (const [at, n] of w.nodes) {
      if (n.nodeType !== "conditional" || n.conditionalMode !== "rules" || n.listMode === true || !isRecord(n.rulesConditionalConfig) || !Array.isArray(n.rulesConditionalConfig.rules)) continue;
      const mine = Object.entries(inputs(n)).flatMap(([key, v]) => pinOf(key, v) ?? []).filter((p) => p.from === id && p.exact && (p.field === "$" || p.field === ANSWER));
      if (!mine.length) continue;
      const rules = n.rulesConditionalConfig.rules.filter(isRecord);
      const about = (path: string[]) => mine.some((p) => path[0] === p.name && (p.field === "$" ? path.length === 2 && path[1] === ANSWER : path.length === 1));
      const out = w.edges.filter((e) => e.from === at);
      /**
       * The edges a run may take when the answer is `value`. A rule that also depends on something else may hold or not. An
       * edge that names no rule of this step is in neither set, so it is never closed: anyone may take it.
       */
      const ways = (value: boolean): Set<Edge> => {
        const open: Edge[] = [];
        let holds: boolean | null = false;
        for (const r of rules) {
          holds = decided(r.condition, about, value);
          if (holds !== false) open.push(...out.filter((e) => e.route === String(r.id)));
          if (holds) break;
        }
        if (!holds) open.push(...out.filter((e) => e.fallback));
        return new Set(open);
      };
      const listed = ways(true);
      const others = ways(false);
      const only = [...others].filter((e) => !listed.has(e));
      if (!only.length && ![...listed].some((e) => !others.has(e))) continue;
      step ??= at;
      const gap = why ?? (w.reach({ without: id }).has(at) ? `it can run without ${name(id)} before it` : undefined);
      if (gap) {
        doubt ??= gap;
        continue;
      }
      if (!closed.size) step = at;
      only.forEach((e) => closed.add(e));
      [...listed].filter((e) => !others.has(e)).forEach((e) => theirs.add(e));
    }
  }

  const reached = [...w.reach({ closed })].filter((x) => w.nodes.has(x));
  const anyone = w.reach({ closed: theirs });
  const ids = new Set(lists.map((x) => x.id));
  /** It gives the person back: all it reads being the answer itself, it doesn't. */
  const carries = (x: string) => {
    const { code: _code, ...rest } = w.nodes.get(x)!;
    return pins(rest).some((p) => !ids.has(p.from) || p.field !== ANSWER || !p.exact) || /\{\{/.test(JSON.stringify(rest));
  };
  const answer = (p: Pin) => ids.has(p.from) && p.field === ANSWER && p.exact;
  const result = (x: string) => (members ? (w.last(x) || w.taken.some((p) => p.from === x && !answer(p))) && carries(x) : w.name(x).startsWith(RESULT));

  const before: string[] = [];
  const reaches: string[] = [];
  let contact: string | undefined;
  let back: string | undefined;
  for (const x of reached) {
    if (result(x)) back ??= x;
    const kind = kindOf(w.nodes.get(x)!);
    if (kind === "inside") continue;
    // Before every step that holds the list: past one of them, it runs for somebody who was found on it.
    if (kind === "unseen" && [...ids].some((id) => w.after(x).has(id)) && ![...ids].some((id) => w.after(id).has(x))) before.push(w.name(x));
    else if (kind === "note" && !anyone.has(x)) reaches.push(w.name(x));
    else contact ??= x;
  }
  const bad = contact ?? back;
  const all = w.reach();
  const parts = closed.size > 0 && reached.length < [...all].filter((x) => w.nodes.has(x)).length;
  if (closed.size && bad !== undefined) doubt = `${name(bad)} can still run for them`;
  if (blind) doubt = blind;
  return {
    applies: parts && bad === undefined && !blind,
    ...(doubt === undefined ? {} : { doubt }), ...(step === undefined ? {} : { step }),
    ...(contact === undefined ? {} : { contact: w.name(contact) }), ...(blind === undefined ? {} : { blind }),
    before, reaches, aside: [...w.nodes.keys()].filter((x) => all.has(x) && !anyone.has(x)),
  };
}
