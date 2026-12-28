import { teamNote } from "../clay/action-reach.ts";
import { type GraphNode, graphNodes } from "./function-contracts.ts";
import { type GoLiveEdit, nodeFacts, nodeReach, withValueAt } from "./golive.ts";
import { inputs, isRecord, type ListStep, lookedUp, type Pin, pinOf, pins, type Raw } from "./pins.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";
import { elsewhere, fieldText } from "./recipients.ts";

/**
 * What a draft does with the people on an opt-out list (ORCHID-762). The generated list step answers `clear`: true only
 * for somebody it looked up and didn't find. Nobody is left out unless a later step acts on it. "Applies" is a claim a
 * person relies on at Gate B, so it is two questions, never one about which steps exist: with the routes closed that only
 * somebody who was cleared can take, can a run still get to a step that reaches anybody? And does each step that does go
 * to the very address that was cleared (recipients.ts)? What code does with the answer isn't read.
 */

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (name: string) => new RegExp(`(?<![\\w])${escape(name)}(?![\\w])`);
const refers = (v: unknown, name: string): boolean => (typeof v === "string" ? new RegExp(`\\{\\{\\s*${escape(name)}\\s*[}.[]`).test(v) : Array.isArray(v) ? v.some((x) => refers(x, name)) : isRecord(v) && Object.values(v).some((x) => refers(x, name)));

/** The list step's answer, as a field of its output. An earlier gw's step has only `suppressed` (suppression.ts isOlderCode). */
export const ANSWER = "clear";
export const OLDER_ANSWER = "suppressed";
/** What it says of the person without naming them. */
const SAYS: readonly string[] = [ANSWER, OLDER_ANSWER, "reason"];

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

/**
 * Whether a condition holds when `clear` is `value`, undefined when the step gave no answer. Null when that isn't known:
 * it also depends on something else, or it asks in another way than the two operators Clay has for a yes or no.
 */
function decided(condition: unknown, about: (path: string[]) => boolean, value: boolean | undefined): boolean | null {
  if (!isRecord(condition)) return null;
  if (Array.isArray(condition.items)) {
    const each = condition.items.map((x) => decided(x, about, value));
    const wins = /^or$/i.test(String(condition.combinationMode));
    return each.includes(wins) ? wins : each.includes(null) || !each.length ? null : !wins;
  }
  if (!about((Array.isArray(condition.dataPath) ? condition.dataPath : [condition.dataPath]).map(String))) return null;
  if (condition.operator === "True") return value === true;
  return condition.operator !== "False" ? null : value === undefined ? null : !value;
}

const idOf = (n: GraphNode) => String(n.id ?? n.nodeId ?? "");
const byId = (graph: unknown) => new Map(graphNodes(graph).flatMap((n): Array<[string, GraphNode]> => (idOf(n) ? [[idOf(n), n]] : [])));

/** Bindings of a function's outputs to its steps (`workflows get-outputs`), when the graph carries them (withOutputs). */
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
    if (n.nodeType === "conditional" && pins(n).some((p) => lists.includes(p.from) && (SAYS.includes(p.field) || p.field === "$"))) out.set(String(n.name ?? id), "acts on");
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
/** The inputs one list step of a draft looks people up by. */
export const lookups = (graph: unknown, id: string, fields: readonly string[]): Pin[] => lookedUp(byId(graph).get(id) ?? {}, fields);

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
  const outputs = outputRefs(graph);
  const taken = [...(members ? [...all].filter(([x]) => !nodes.has(x)).flatMap(([, n]) => pins(n)) : []), ...outputs];
  const last = (x: string) => !!members && (!next(x).length || next(x).some((y) => !nodes.has(y)));
  return { all, nodes, edges, every, whole, loop, reach, after, taken, outputs, last, name: (x: string) => String(all.get(x)?.name ?? x) };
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
  /** A later step reads the answer, or the whole output. */
  used: boolean;
  /** The caller gets the answer: every last step of the function gives it, or an output is bound to it. */
  handed: boolean;
  /** The step that reads the answer, a rule step first: where a person looks. */
  by?: string;
}

/** Which later step reads the answer of the list step `id`: one of the outputs `says`. `members`: the steps that become a function; what is outside them stays behind. */
export function listUse(graph: unknown, id: string, members?: readonly string[], says: readonly string[] = [ANSWER]): ListUse {
  const w = world(graph, members);
  const downstream = w.after(id);
  const readers = [...w.nodes].filter(([at, n]) => {
    if (at === id) return false;
    const mine = pins(n).filter((p) => p.from === id && (says.includes(p.field) || p.field === "$"));
    if (n.nodeType === "conditional" && n.conditionalMode !== "code") {
      const text = JSON.stringify([n.rulesConditionalConfig, n.agentConditionalConfig]) ?? "";
      return mine.some((p) => word(p.name).test(text));
    }
    // A whole output is read by the field's own name in it.
    if (typeof n.code === "string") return mine.some((p) => (p.field === "$" ? says : [p.name]).some((x) => word(x).test(uncommented(n.code as string))));
    // Clay takes a bare {{clear}} from the nearest step before it.
    return mine.length > 0 || (downstream.has(at) && says.some((x) => refers(n, x)));
  }).map(([at]) => at);
  const by = [...readers.filter((x) => w.nodes.get(x)!.nodeType === "conditional"), ...readers][0];
  const answer = (p: Pin) => p.from === id && says.includes(p.field) && p.exact;
  const lasts = [...w.nodes.keys()].filter(w.last);
  // What a code step returns isn't read, so only a step that maps its outputs can be seen to pass the answer on.
  const passes = (x: string) => x === id || (w.nodes.get(x)!.nodeType === "merge" && pins(w.nodes.get(x)!).some(answer));
  return { used: readers.length > 0, handed: !!members && (w.outputs.length ? w.outputs.some(answer) : lasts.length > 0 && lasts.every(passes)), ...(by === undefined ? {} : { by }) };
}

export interface ListPaths {
  /** Nobody gets to a step that reaches anybody, or back to a caller, unless every list step cleared them, on any path from any start. */
  applies: boolean;
  /** Why not, in words that follow "stops whoever is on it". */
  doubt?: string;
  /** The step to look at. */
  step?: string;
  /** Steps that only tell the client's own team, on the route only people who weren't cleared take. */
  reaches: string[];
  /** The step that can reach somebody, or that nobody can see into, and may run for people on the list, whatever a function gives back. */
  contact?: string;
  /** Nobody can tell which paths there are, or whom the list step looks up on one of them, and why. */
  blind?: string;
  /**
   * Steps only somebody who wasn't cleared gets to, which contact nobody and give nobody back: no ordinary row gets there,
   * whatever else is in doubt. None where the rule lets others on too, or a path goes round it.
   */
  aside: string[];
  /** The fields the list steps look up, as a person reads them: `$.email of the trigger`. */
  checked: string[];
  /** A rule that reads the answer and sends whoever was cleared and whoever wasn't to one and the same step, while no other rule tells them apart. */
  joined?: string;
  /** Steps that may contact an address the list didn't look up, though only people it cleared get to them: the first one, and why. */
  other?: { step: string; why: string };
}

/** The published version of a workflow function a draft calls, as `workflows snapshots get` shows it. Null: nobody can read it. */
export type Called = (workflowId: string) => unknown;

/** The name of a result `gw export` and the table handoffs read (validate.ts RESULT_NODE). */
const RESULT = "[GREENWARE] result";

type Kind = "inside" | "note" | "unseen" | "contact";
const WORST: readonly Kind[] = ["inside", "note", "unseen", "contact"];
/**
 * What a step can do to a person: nothing (it stays inside Clay), tell the client's own team, contact them, or nobody can
 * see. A workflow function is what its steps are, when it can be read; `by` is the one that decides.
 */
function kindOf(n: GraphNode, called: Called, above: readonly string[] = []): { kind: Kind; by?: string } {
  const { nodeType, tools = [] } = nodeFacts(n);
  // Another live play may run on what is written to Audiences.
  if (tools.some((x) => /^clay_action:[^/]*\/(?:upsert|update)-audiences-/.test(x))) return { kind: "contact" };
  if (nodeReach(nodeType ?? "", tools).inside) return { kind: "inside" };
  if (!tools.length) return { kind: nodeType === "agent" || nodeType === "subworkflow_call" ? "unseen" : "contact" };
  const each = tools.map((x): { kind: Kind; by?: string } => {
    if (nodeReach("tool", [x]).inside) return { kind: "inside" };
    const id = /^subworkflow:(.+)$/.exec(x)?.[1];
    const steps = id && !above.includes(id) ? graphNodes(called(id)) : [];
    // A function that calls itself does nothing more than its other steps do.
    if (id && above.includes(id)) return { kind: "inside" };
    if (steps.length) return steps.map((s) => ({ kind: kindOf(s, called, [...above, id!]).kind, by: String(s.name ?? idOf(s)) })).reduce(worse);
    if (id || /^clay_function:/.test(x) || /^clay_action:[^/]*\/use-ai$/.test(x)) return { kind: "unseen" };
    const m = /^clay_action:([^/]*)\/(.*)$/.exec(x);
    return { kind: m && teamNote(m[1]!, m[2]!) ? "note" : "contact" };
  });
  // What an agent's tools do can be read, and never what it does with them.
  return [...each, ...(nodeType === "agent" ? [{ kind: "unseen" as const }] : [])].reduce(worse);
}
const worse = <T extends { kind: Kind }>(a: T, b: T): T => (WORST.indexOf(b.kind) > WORST.indexOf(a.kind) ? b : a);

/** It hands on something of the person: anything but what the list steps in `ids` say of them. */
function carries(n: GraphNode, ids: ReadonlySet<string>): boolean {
  const { code, ...rest } = n;
  const says = (p: Pin) => ids.has(p.from) && SAYS.includes(p.field) && p.exact;
  const taken = pins(rest);
  if (taken.some((p) => !says(p)) || /\{\{/.test(JSON.stringify(rest))) return true;
  if (typeof code !== "string") return n.nodeType === "code"; // Clay didn't show it
  // Clay gives a code step whatever ran before it under its own name, pinned or not.
  const own = new Set(taken.map((p) => p.name));
  const text = uncommented(code);
  const def = /^def handler\(\s*(\w+)/m.exec(text);
  if (!def) return text.trim() !== "";
  return word(def[1]!).test(text.replace(def[0], "").replace(/\b(\w+)\.get_input\((["'])(\w+)\2\)/g, (all, by, _q, name) => (by === def[1] && own.has(name) ? "" : all)));
}

/**
 * Whether the draft keeps everyone out whom one list doesn't clear, by every step that holds it. For somebody who wasn't
 * cleared, a rule that reads the list step's own answer never takes the routes that need `clear` to be true. That holds
 * only when every path to the rule runs the list step, and every path to the list step runs the step its input is pinned
 * to. With those routes closed, whatever a run can still get to is what they get to. Steps that look up the same input
 * give the same answer; of two that look up different ones, each has to keep out whoever it finds by itself. `every`: the
 * steps of the draft's other lists too, whose stop routes may join this one's.
 */
export function listPaths(graph: unknown, lists: readonly ListStep[], o: { members?: readonly string[]; called?: Called; every?: readonly ListStep[] } = {}): ListPaths {
  const { members, called = () => null, every = lists } = o;
  const w = world(graph, members);
  const draft = members ? world(graph) : w;
  const name = (x: string) => JSON.stringify(w.name(x));
  let blind = !w.whole ? "one of the draft's connections can't be read" : (graph as { outputRefs?: unknown } | null)?.outputRefs === null ? "what the function's outputs are bound to can't be read" : w.loop ? "its steps run in a loop" : undefined;

  /** The routes one list step decides: `cleared` for whoever it clears only, `stopped` for everyone else only. */
  const routes = ({ id, fields }: ListStep) => {
    const out = { cleared: new Set<Edge>(), stopped: new Set<Edge>(), apart: new Set<Edge>(), at: undefined as string | undefined, joined: undefined as string | undefined, parts: false, doubt: undefined as string | undefined, blind: undefined as string | undefined };
    const list = w.nodes.get(id)!;
    if (list.listMode === true) out.blind = `${name(id)} runs once for each item, so its answer is a list`;
    for (const p of lookedUp(list, fields)) {
      if (w.all.get(p.from)?.listMode === true) out.blind ??= `${name(p.from)}, which ${name(id)} looks people up by, gives a list`;
      // Over the whole draft: a step that a function leaves behind gives it an input too.
      if (draft.reach({ without: p.from }).has(id)) out.blind ??= `${name(id)} can run without ${w.all.has(p.from) ? name(p.from) : "the trigger"} before it, and then looks up nobody`;
    }
    if (listInput(graph, id, fields) !== null) out.blind ??= `${name(id)} may look up nobody`;
    for (const [at, n] of w.nodes) {
      if (n.nodeType !== "conditional" || n.conditionalMode !== "rules" || n.listMode === true || !isRecord(n.rulesConditionalConfig) || !Array.isArray(n.rulesConditionalConfig.rules)) continue;
      const mine = Object.entries(inputs(n)).flatMap(([key, v]) => pinOf(key, v) ?? []).filter((p) => p.from === id && p.exact && (p.field === "$" || p.field === ANSWER));
      if (!mine.length) continue;
      const rules = n.rulesConditionalConfig.rules.filter(isRecord);
      const about = (path: string[]) => mine.some((p) => path[0] === p.name && (p.field === "$" ? path.length === 2 && path[1] === ANSWER : path.length === 1));
      const from = w.edges.filter((e) => e.from === at);
      /**
       * The edges a run may take when the answer is `value`. A rule that also depends on something else may hold or not. An
       * edge that names no rule of this step is in no set, so it is never closed: anyone may take it.
       */
      const ways = (value: boolean | undefined): Edge[] => {
        const open: Edge[] = [];
        let holds: boolean | null = false;
        for (const r of rules) {
          holds = decided(r.condition, about, value);
          if (holds !== false) open.push(...from.filter((e) => e.route === String(r.id)));
          if (holds) break;
        }
        if (!holds) open.push(...from.filter((e) => e.fallback));
        return open;
      };
      const cleared = new Set(ways(true));
      const stopped = new Set([...ways(false), ...ways(undefined)]);
      if (cleared.size && stopped.size && new Set([...cleared, ...stopped].map((e) => e.to)).size === 1) out.joined ??= at;
      else out.parts = true;
      const only = [...cleared].filter((e) => !stopped.has(e));
      const aside = [...stopped].filter((e) => !cleared.has(e));
      if (!only.length) out.doubt ??= "its onward route isn't one that only `clear` being True opens";
      if (!only.length && !aside.length) {
        out.at ??= at;
        continue;
      }
      const gap = out.blind ?? (w.reach({ without: id }).has(at) ? `it can run without ${name(id)} before it` : undefined);
      if (gap || !out.cleared.size) out.at ??= at;
      if (gap) {
        out.doubt = gap;
        continue;
      }
      if (!out.cleared.size) out.at = at;
      only.forEach((e) => out.cleared.add(e));
      aside.forEach((e) => out.stopped.add(e));
      if (only.length) aside.forEach((e) => out.apart.add(e));
    }
    return out;
  };
  const decidedBy = new Map([...lists, ...every].filter((x) => w.nodes.has(x.id)).map((x) => [x.id, routes(x)]));
  const mine = lists.filter((x) => decidedBy.has(x.id));
  blind ??= mine.map((x) => decidedBy.get(x.id)!.blind).find((x) => x !== undefined);
  const ids = new Set(decidedBy.keys());
  const anyone = w.reach({ closed: new Set([...decidedBy.values()].flatMap((x) => [...x.stopped])) });
  const all = w.reach();
  const ordinary = w.reach({ closed: new Set([...decidedBy.values()].flatMap((x) => [...x.apart])) });
  const says = (p: Pin) => ids.has(p.from) && SAYS.includes(p.field) && p.exact;
  const result = (x: string) => (!members && w.name(x).startsWith(RESULT)) || (((!!members && w.last(x)) || w.taken.some((p) => p.from === x && !says(p))) && carries(w.nodes.get(x)!, ids));
  // An output bound to the trigger, or to a step a function leaves behind, gives the person back whatever happens.
  const early = w.outputs.find((p) => !w.nodes.has(p.from) || w.nodes.get(p.from)!.nodeType === "trigger");

  let doubt: string | undefined;
  let step: string | undefined;
  let contact: string | undefined;
  const reaches = new Set<string>();
  const alike = new Map<string, ListStep[]>();
  for (const x of mine) {
    const key = JSON.stringify(lookedUp(w.nodes.get(x.id)!, x.fields).map((p) => [p.from, p.path]).sort());
    alike.set(key, [...(alike.get(key) ?? []), x]);
  }
  for (const group of alike.values()) {
    const by = group.map((x) => decidedBy.get(x.id)!);
    const closed = new Set(by.flatMap((x) => [...x.cleared]));
    const reached = [...w.reach({ closed })].filter((x) => w.nodes.has(x));
    let bad: string | undefined;
    let why: string | undefined;
    for (const x of reached) {
      if (result(x)) bad ??= x;
      const { kind, by: inner } = kindOf(w.nodes.get(x)!, called);
      if (kind === "inside") continue;
      if (kind === "note" && !anyone.has(x)) {
        reaches.add(w.name(x));
        continue;
      }
      bad ??= x;
      contact ??= x;
      // Before every step that holds the list: past one of them, it runs for somebody who was found on it.
      const first = kind === "unseen" && group.some((l) => w.after(x).has(l.id)) && !group.some((l) => w.after(l.id).has(x));
      why ??= `${name(x)} ${first ? "runs before it" : "can still run for them"}${kind === "unseen" ? ", and Greenware can't see what it does" : ""}${inner === undefined ? "" : kind === "unseen" ? ` in its step ${JSON.stringify(inner)}` : `, and its step ${JSON.stringify(inner)} reaches outside Clay`}`;
    }
    const at = by.find((x) => x.cleared.size)?.at ?? by.find((x) => x.at)?.at;
    const parts = closed.size > 0 && reached.length < [...all].filter((x) => w.nodes.has(x)).length;
    const no = !closed.size ? by.map((x) => x.doubt).find((x) => x !== undefined) ?? why : why ?? (bad === undefined ? undefined : `${name(bad)} can still run for them`);
    if (parts && bad === undefined) {
      step ??= at;
      continue;
    }
    if (doubt === undefined) {
      doubt = no ?? "";
      step = at;
    }
  }
  if (early) doubt ??= `the function's output ${JSON.stringify(early.name)} is bound to ${w.all.has(early.from) ? name(early.from) : "the trigger"}, so its caller gets it for them too`;
  // The list cleared one address, and says nothing of another one that a step takes from somewhere else.
  const others = (mine.length ? [...all] : []).filter((x) => w.nodes.has(x)).flatMap((x) => {
    const { kind, by } = kindOf(w.nodes.get(x)!, called);
    if (kind === "inside" || kind === "note") return [];
    const why = kind === "unseen" ? `${name(x)} runs after it, and Greenware can't see whom it contacts`
      : by !== undefined ? `${name(x)} contacts somebody in its step ${JSON.stringify(by)}, and Greenware can't see whom`
      : elsewhere(x, w.all, mine, [...lists, ...every]);
    return why === null ? [] : [{ step: x, why }];
  });
  const joined = mine.map((x) => decidedBy.get(x.id)!).find((x) => x.joined !== undefined && !x.parts)?.joined;
  const applies = mine.length > 0 && doubt === undefined && !blind && !others.length;
  if (blind) doubt = blind;
  return {
    applies,
    ...(doubt ? { doubt } : {}), ...(step === undefined ? {} : { step }),
    ...(joined === undefined ? {} : { joined: w.name(joined) }),
    ...(contact === undefined ? {} : { contact: w.name(contact) }), ...(blind === undefined ? {} : { blind }),
    reaches: [...reaches], aside: !w.whole ? [] : [...w.nodes].filter(([x, n]) => all.has(x) && !ordinary.has(x) && !result(x) && ["inside", "note"].includes(kindOf(n, called).kind)).map(([x]) => x),
    checked: [...new Set(mine.flatMap((x) => lookedUp(w.nodes.get(x.id)!, x.fields).map((p) => fieldText(p, w.all))))].sort(),
    ...(others.length ? { other: { step: others[0]!.step, why: [...others.slice(0, 3).map((x) => x.why), ...(others.length > 3 ? [`and ${others.length - 3} more`] : [])].join("; ") } } : {}),
  };
}
