import { type GraphNode, graphNodes } from "./function-contracts.ts";
import { nodeFacts, nodeReach } from "./golive.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";

/**
 * What the later steps do with an opt-out list step's answer (ORCHID-762). The generated step only answers `suppressed`:
 * nobody is left out unless a later step acts on it. Read from the graph alone, and only what it shows: "stops" is a
 * claim a person relies on at Gate B, so anything unclear is not one.
 */
export interface ListUse {
  /** A later step reads `suppressed`, or the whole output. */
  used: boolean;
  /** A later step visibly keeps whoever is on the list out: a rule on another route, or code that returns early or blank. */
  stops: boolean;
}

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => v !== null && typeof v === "object" && !Array.isArray(v);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (name: string) => new RegExp(`(?<![\\w])${escape(name)}(?![\\w])`);
const refers = (v: unknown, name: string): boolean => (typeof v === "string" ? new RegExp(`\\{\\{\\s*${escape(name)}\\s*[}.[]`).test(v) : Array.isArray(v) ? v.some((x) => refers(x, name)) : isRecord(v) && Object.values(v).some((x) => refers(x, name)));

/** An answer on its way through the steps: the output of a step that carries it. `own`: the list step's, whose value is known to be true for whoever is on the list. */
interface Answer {
  from: string;
  field: string;
  own: boolean;
}

/** The names a step gives an answer it pins (`{sourceNodeId, sourcePath}`), and whether each is the whole output of the step. */
function pins(node: Raw, a: Answer): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const walk = (v: unknown, key: string): void => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, key));
    if (!isRecord(v)) return;
    const path = typeof v.sourcePath === "string" ? v.sourcePath : typeof v.path === "string" ? v.path : null;
    if ((v.sourceNodeId === a.from || v.sourceNode === a.from) && path !== null) {
      const field = /^\$?\.?(?:\[["'])?([A-Za-z0-9_]+)/.exec(path)?.[1] ?? "$";
      if (field === a.field || field === "$") out.set(key, field === "$");
    }
    for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(node, "");
  return out;
}

/** A Python handler without its comments, and what of it carries the answer. */
interface Code {
  lines: string[];
  carries: (text: string) => boolean;
}
function carried(code: string, names: Map<string, boolean>, field: string): Code {
  // A whole output is read by the field's own name in it.
  const seen = new Set([...names].map(([name, whole]) => (whole ? field : name)));
  const lines = code.replace(/("""|''')[\s\S]*?\1/g, '""').split("\n").map((l) => l.replace(/(^|\s)#.*$/, "").trimEnd());
  const carries = (text: string) => [...seen].some((n) => word(n).test(text));
  for (let more = true; more; ) {
    more = false;
    for (const l of lines) {
      const m = /^\s*([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)\s*(.+)$/.exec(l);
      if (m && !seen.has(m[1]!) && carries(m[2]!)) more = !!seen.add(m[1]!);
    }
  }
  return { lines, carries };
}

const BLANK = String.raw`(?:None|False|""|''|\[\]|\{\}|dict\(\)|list\(\))`;
/** What ends the row there, or takes its data away. Setting a status next to it doesn't. */
const ENDS = new RegExp(`^(?:return|raise|continue|break)\\b|transition_to\\(|(?<![=!<>])=\\s*${BLANK}\\s*$|\\.clear\\(\\)`);

/** Whether a handler does something else for whoever is on the list: an early return, a blank value or another branch. */
function codeActs({ lines, carries }: Code): boolean {
  const indent = (l: string) => l.length - l.trimStart().length;
  return lines.some((l, i) => {
    const head = /^\s*(?:if|elif)\s+(.+?):\s*(.*)$/.exec(l);
    if (head && carries(head[1]!)) {
      if (head[2]) return ENDS.test(head[2]);
      for (let j = i + 1; j < lines.length && (!lines[j]!.trim() || indent(lines[j]!) > indent(l)); j++) if (ENDS.test(lines[j]!.trim())) return true;
      return false;
    }
    const either = /(.*)\bif\b(.+?)\belse\b(.*)/.exec(head ? "" : l);
    if (!either || !carries(either[2]!)) return false;
    const [, first] = either;
    const whole = /^\s*return\b/.test(first!) && first!.replace(/[^{[(]/g, "").length === first!.replace(/[^}\])]/g, "").length;
    return whole || (new RegExp(`${BLANK}\\s*$`).test(first!) || new RegExp(`^\\s*${BLANK}`).test(either[3]!));
  });
}

/** The outputs of a handler that carry the answer on. */
const passedOn = ({ lines, carries }: Code): string[] => [...lines.join("\n").matchAll(/["'](\w+)["']\s*(?::|\]\s*=(?!=))\s*([^,}\n]*)/g)].filter((m) => carries(m[2]!)).map((m) => m[1]!);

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
function decided(condition: unknown, about: (path: string[]) => boolean, own: boolean, value: boolean): boolean | null {
  if (!isRecord(condition)) return null;
  if (Array.isArray(condition.items)) {
    const each = condition.items.map((x) => decided(x, about, own, value));
    const wins = /^or$/i.test(String(condition.combinationMode));
    return each.includes(wins) ? wins : each.includes(null) || !each.length ? null : !wins;
  }
  if (!about((Array.isArray(condition.dataPath) ? condition.dataPath : [condition.dataPath]).map(String))) return null;
  // What another step made of the answer has values nobody here knows: that it decides the route is all there is to see.
  if (!own) return value;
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

/** What the later steps do with the answer of the list step `id`. `members`: the steps that become a function; what is outside them stays behind. */
export function listUse(graph: unknown, id: string, members?: readonly string[]): ListUse {
  const nodes = new Map(graphNodes(graph).flatMap((n): Array<[string, GraphNode]> => {
    const own = String(n.id ?? n.nodeId ?? "");
    return own && (!members || members.includes(own)) ? [[own, n]] : [];
  }));
  const edges = edgesOf(graph, nodes);
  const next = (from: string) => edges.filter((e) => e.from === from).map((e) => e.to);
  const after = (from: Iterable<string>, stop: ReadonlySet<string> = new Set()): Set<string> => {
    const seen = new Set(from);
    for (const x of seen) if (!stop.has(x)) next(x).forEach((y) => seen.add(y));
    return seen;
  };
  const outside = (ids: Iterable<string>) => [...ids].some((x) => {
    const { nodeType, tools } = nodeFacts(nodes.get(x) ?? {});
    return !nodeReach(nodeType ?? "", tools).inside;
  });
  const downstream = after([id]);

  /** Whether a rules conditional leaves out, for whoever is on the list, steps it runs for the others. */
  const parted = (n: GraphNode, at: string, names: Map<string, boolean>, a: Answer): boolean => {
    const config = isRecord(n.rulesConditionalConfig) ? n.rulesConditionalConfig : {};
    const rules = Array.isArray(config.rules) ? config.rules.filter(isRecord) : [];
    const about = ([first, second]: string[]) => names.has(first!) && (!names.get(first!) || second === a.field);
    const leads = (value: boolean): Set<string> => {
      const taken: Edge[] = edges.filter((e) => e.from === at && e.route === undefined && !e.fallback);
      let settled = false;
      for (const r of rules) {
        const holds = decided(r.condition, about, a.own, value);
        if (holds !== false) taken.push(...edges.filter((e) => e.from === at && e.route === String(r.id)));
        if ((settled = holds === true)) break;
      }
      if (!settled) taken.push(...edges.filter((e) => e.from === at && e.fallback));
      return after(taken.map((e) => e.to));
    };
    const [listed, others] = [leads(true), leads(false)];
    const only = (x: Set<string>, y: Set<string>) => [...x].filter((s) => !y.has(s));
    const kept = only(others, listed);
    if (!a.own) return kept.length > 0 || only(listed, others).length > 0;
    // The other way round: the ones on the list are the ones something is sent for.
    return kept.length > 0 && (outside(kept) || !outside(only(listed, others)));
  };

  let used = false;
  const stopping = new Set<string>();
  const answers: Answer[] = [{ from: id, field: "suppressed", own: true }];
  const seen = new Set<string>();
  for (const a of answers) {
    for (const [at, n] of nodes) {
      if (at === id) continue;
      const names = pins(n, a);
      const kind = String(n.nodeType ?? "");
      const code = typeof n.code === "string" ? n.code : null;
      let reads: boolean;
      if (kind === "conditional" && n.conditionalMode !== "code") {
        const text = JSON.stringify([n.rulesConditionalConfig, n.agentConditionalConfig]) ?? "";
        reads = [...names.keys()].some((x) => word(x).test(text));
        if (reads && isRecord(n.rulesConditionalConfig) && n.conditionalMode !== "agentic" && parted(n, at, names, a)) stopping.add(at);
      } else if (code !== null && names.size) {
        const handler = carried(code, names, a.field);
        reads = handler.lines.some(handler.carries);
        const to = new Set(next(at));
        // Its answer has to go somewhere: to a later step, or out as the last one.
        const heard = !to.size || [...nodes].some(([x, m]) => x !== at && JSON.stringify(Object.entries(m).filter(([k]) => !/Edges$/.test(k))).includes(JSON.stringify(at)));
        if (reads && codeActs(handler) && (kind === "conditional" ? to.size > 1 : heard)) stopping.add(at);
        for (const field of passedOn(handler)) {
          const key = `${at} ${field}`;
          if (!seen.has(key)) seen.add(key) && answers.push({ from: at, field, own: false });
        }
      } else {
        // Clay takes a bare {{suppressed}} from the nearest step before it.
        reads = names.size > 0 || (a.own && downstream.has(at) && refers(n, a.field));
        for (const [field, m] of Object.entries(isRecord(n.mergeInputMappingConfig) ? n.mergeInputMappingConfig : {})) {
          const key = `${at} ${field}`;
          if ((pins({ m }, a).size || [...names.keys()].some((x) => refers(m, x))) && !seen.has(key)) seen.add(key) && answers.push({ from: at, field, own: false });
        }
      }
      if (reads && a.own) used = true;
    }
  }
  if (!stopping.size) return { used, stops: false };

  // A way round every step that acts: whoever is on the list goes on there like everyone else.
  const starts = [...nodes.keys()].filter((x) => !edges.some((e) => e.to === x && nodes.has(e.from)));
  const before = new Set([id]);
  for (const x of before) for (const e of edges) if (e.to === x) before.add(e.from);
  const round = [...after(starts, stopping)].filter((x) => nodes.has(x) && !before.has(x) && !stopping.has(x));
  return { used, stops: !outside(round) && !(members && round.some((x) => !next(x).length)) };
}
