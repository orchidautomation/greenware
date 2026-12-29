import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TRIGGER_TYPES } from "../clay/triggers.ts";
import { parseMermaid } from "./briefs.ts";
import { nodeKind as primitiveKind } from "./contract-plan.ts";
import { foldName, saysNothing } from "./lenient.ts";
import { primitiveNodes } from "./standard-constraints.ts";

/**
 * The graph Gate A approved, compared with the draft Build made (ORCHID-425).
 *
 * The plan's `## Graph` table names each node Build must create, its type and where it goes; `workflow.mmd` is the
 * picture for the person. Build reads the real draft with `workflows graph get --mode full`. Every difference is a
 * failure unless `build.json` records it in `planDeltas` with a reason, and every contract assertion's `pathNode`
 * must exist in the built graph. Node settings are out of scope here: the draft freeze (`snapshot.json`) and
 * `golive.md` already bind them.
 */

export interface PlanGraphNode {
  name: string;
  /** The table's type word, or null when the row gives none. */
  type: string | null;
  /** The "Who gets it" cell (send-to.ts), when the table has that column. */
  gets?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
}

export interface StructuralGraph {
  nodes: PlanGraphNode[];
  edges: GraphEdge[];
  /** Step names the plan's table gives more than one row. Only the first row is read, so a new plan may not have any (send-to.ts). */
  repeated?: string[];
}

export interface PlanGraph {
  /** The graph Gate A approved, from `plan.md`'s node table: the only machine-readable plan graph. */
  source: "table";
  graph: StructuralGraph;
}

/**
 * The one key a step goes by, in the plan, in the draft and in every list of steps: its whole name, however it is spaced
 * and cased. Never compare step names any other way, and never one that was cut for a screen.
 */
export const stepKey = (name: string): string => name.replace(/\s+/g, " ").trim().toLowerCase();
const norm = stepKey;
const plain = (s: string) => s.replace(/\*\*/g, "").trim().replace(/^`+|`+$/g, "").trim();

function section(text: string, heading: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

function tableCells(line: string): string[] {
  return line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function isDivider(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => !c || /^:?-{2,}:?$/.test(c));
}

/**
 * The `Goes to` cell as node names: `A, B`, `pass → A, default → B`, or `—`, `End`, `Done` or `End of run` where nothing follows. A listed node whose
 * own name holds a comma or semicolon is lifted out whole before the cell is split (ORCHID-604).
 */
function edgeTargets(cell: string, listed: readonly string[]): { to: string; on: string | null }[] {
  const held: string[] = [];
  let rest = cell;
  for (const name of listed.filter((n) => /[,;]/.test(n)).sort((a, b) => b.length - a.length)) {
    const pattern = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    rest = rest.replace(new RegExp(`(?<![\\w])${pattern}(?![\\w])`, "gi"), () => `\u0000${held.push(name) - 1}\u0000`);
  }
  return rest
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter((s) => s && !/^(none|n\/a|—|-)$/i.test(s))
    .map((s) => ({ to: plain(s.replace(/^[^→]*→\s*/, "")).replace(/\u0000(\d+)\u0000/g, (_, i) => held[Number(i)]!), on: /^([^→]*?)\s*→/.exec(s)?.[1]?.trim() || null }))
    .filter((x) => x.to && !(/^(?:end|done|end of (?:the )?run)$/i.test(x.to) && !listed.some((n) => norm(n) === norm(x.to))));
}

/** One row of the plan's node table as written: `on` is the word before the arrow (`default → B`). */
export interface PlanRow {
  name: string;
  type: string | null;
  goes: { to: string; on: string | null }[];
  /** The "Who gets it" cell (send-to.ts), when the table has that column. */
  gets?: string;
}

/** Every row of the node table under `## Graph`, also two with one name. Null when the plan has no such table. */
export function planRows(text: string): PlanRow[] | null {
  const lines = section(text, "## Graph")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const headerAt = lines.findIndex((l) => l.startsWith("|") && /^\|\s*node\s*\|/i.test(l) && tableCells(l).length >= 3);
  if (headerAt < 0) return null;
  const header = tableCells(lines[headerAt]!).map((c) => c.toLowerCase());
  const column = (...names: string[]) => header.findIndex((h) => names.some((n) => h === n || h.startsWith(`${n} `)));
  const nodeCol = column("node", "name");
  const typeCol = column("type");
  const edgeCol = column("goes to", "edges", "to");
  const getsCol = column("who gets it");
  if (nodeCol < 0 || edgeCol < 0) return null;
  const rows: string[][] = [];
  for (let i = headerAt + 1; i < lines.length && lines[i]!.startsWith("|"); i++) rows.push(tableCells(lines[i]!));
  const real = rows.filter((cells) => !isDivider(cells));
  // Every listed name first: an edge may point at a row further down.
  const listed = real.map((cells) => plain(cells[nodeCol] ?? "")).filter(Boolean);
  return real.flatMap((cells) => {
    const name = plain(cells[nodeCol] ?? "");
    return name ? [{ name, type: typeCol >= 0 ? plain(cells[typeCol] ?? "") || null : null, goes: edgeTargets(cells[edgeCol] ?? "", listed), ...(getsCol >= 0 ? { gets: (cells[getsCol] ?? "").trim() } : {}) }] : [];
  });
}

/** The node table under `## Graph` (`| Node | Type | Goes to |`), or null when the plan has none. */
export function parsePlanNodeTable(text: string): StructuralGraph | null {
  const rows = planRows(text);
  if (!rows) return null;
  const nodes: PlanGraphNode[] = [];
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  const repeated: string[] = [];
  for (const { name, type, goes, gets } of rows) {
    if (seen.has(norm(name))) {
      if (!repeated.includes(name)) repeated.push(name);
      continue;
    }
    seen.add(norm(name));
    nodes.push({ name, type, ...(gets !== undefined ? { gets } : {}) });
    for (const { to } of goes) edges.push({ from: name, to });
  }
  // An edge to a name the table doesn't list still plans a node: make it visible to the diff instead of dropping it.
  for (const e of edges) {
    if (!seen.has(norm(e.to))) {
      seen.add(norm(e.to));
      nodes.push({ name: e.to, type: null });
    }
  }
  return nodes.length ? { nodes, edges, ...(repeated.length ? { repeated } : {}) } : null;
}

/** The graph Gate A approved: `plan.md`'s `## Graph` node table. `workflow.mmd` alone is a picture, not a contract. */
export function planGraph(dir: string): PlanGraph | null {
  const planFile = join(dir, "plan.md");
  if (!existsSync(planFile)) return null;
  const table = parsePlanNodeTable(readFileSync(planFile, "utf8"));
  return table ? { source: "table", graph: table } : null;
}

/**
 * The type words a plan table and Clay's `nodeType` both map onto. Message, rep-task and Write-to-Audiences
 * nodes are `tool` nodes in Clay, so they map to `tool`. A type neither side names is kept as `other:<type>`,
 * so an unmapped built type never compares equal to a planned one (the retype check fails closed).
 */
export function nodeKind(raw: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const t = raw.toLowerCase().replace(/[_-]+/g, " ").trim();
  if (/\btrigger\b|audience scheduled|audience segment|csv upload|^manual(?: run)?$/.test(t)) return "trigger";
  // A tool that sends to a webhook or reads signals is still a tool (ORCHID-604).
  if (!/\btool\b/.test(t) && /webhook|schedul|signal/.test(t)) return "trigger";
  if (/^(?:native |custom )?waterfall(?: node)?$/.test(t)) return "waterfall";
  if (/\bmerge\b/.test(t)) return "merge";
  if (/\b(repeat|loop)\b/.test(t)) return "repeat";
  if (/\bmap\b/.test(t)) return "map";
  if (/\breduce\b/.test(t)) return "reduce";
  if (/\bcollect\b/.test(t)) return "collect";
  if (/\bfork\b/.test(t)) return "fork";
  if (/\bjoin\b/.test(t)) return "join";
  if (/condition|rule/.test(t)) return "conditional";
  if (/\bcode\b/.test(t)) return "code";
  if (/claygent|\bagent\b/.test(t)) return "agent";
  if (/\bdelay\b|wait/.test(t)) return "delay";
  if (/subworkflow|workflow function/.test(t)) return "subworkflow";
  if (/tool|action|function|message|rep task|write|enrich|audience|\btask\b/.test(t)) return "tool";
  return `other:${t}`;
}

interface RawNode {
  id?: unknown;
  nodeId?: unknown;
  name?: unknown;
  nodeType?: unknown;
  incomingEdges?: unknown;
  outgoingEdges?: unknown;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** An edge entry's source node id, in either spelling Clay uses (`sourceNode` written, `sourceNodeId` read). */
export function edgeSource(e: unknown): string | null {
  if (!e || typeof e !== "object") return null;
  const o = e as Record<string, unknown>;
  return text(o.sourceNode) ?? text(o.sourceNodeId);
}

export function edgeTarget(e: unknown): string | null {
  if (!e || typeof e !== "object") return null;
  const o = e as Record<string, unknown>;
  return text(o.targetNode) ?? text(o.targetNodeId);
}

/** `workflows graph get --mode full` as structure: non-trigger nodes by name and every edge by endpoint name. */
export function builtGraph(json: unknown): StructuralGraph | null {
  const body = json as {
    summary?: { triggers?: unknown[]; nodes?: unknown[]; edges?: unknown[] };
    nodes?: unknown[];
  } | null;
  const list = Array.isArray(body?.nodes) ? body.nodes : Array.isArray(body?.summary?.nodes) ? body.summary.nodes : null;
  if (!list) return null;
  const byId = new Map<string, PlanGraphNode>();
  for (const raw of list) {
    const n = raw as RawNode;
    const id = text(n.id) ?? text(n.nodeId);
    if (!id) continue;
    byId.set(id, { name: text(n.name) ?? id, type: text(n.nodeType) });
  }
  for (const raw of body?.summary?.triggers ?? []) {
    const t = raw as { nodeId?: unknown; triggerType?: unknown };
    const id = text(t.nodeId);
    if (id && !byId.has(id)) byId.set(id, { name: text(t.triggerType) ?? id, type: "trigger" });
    else if (id && !byId.get(id)!.type) byId.get(id)!.type = "trigger";
  }
  const wired = new Map<string, GraphEdge>();
  const add = (from: string | null, to: string | null) => {
    if (from && to) wired.set(`${from}>${to}`, { from, to });
  };
  for (const raw of list) {
    const n = raw as RawNode;
    const id = text(n.id) ?? text(n.nodeId);
    if (!id) continue;
    for (const e of Array.isArray(n.incomingEdges) ? n.incomingEdges : []) add(edgeSource(e), id);
    for (const e of Array.isArray(n.outgoingEdges) ? n.outgoingEdges : []) add(id, edgeTarget(e));
  }
  for (const e of Array.isArray(body?.summary?.edges) ? body.summary.edges : []) add(edgeSource(e), edgeTarget(e));
  return {
    nodes: [...byId.values()],
    edges: [...wired.values()].map((e) => ({ from: byId.get(e.from)?.name ?? e.from, to: byId.get(e.to)?.name ?? e.to })),
  };
}

export type GraphDifference =
  | { kind: "node-added"; node: string; key: string }
  | { kind: "node-dropped"; node: string; key: string }
  | { kind: "node-retyped"; node: string; plannedType: string; builtType: string; key: string }
  | { kind: "edge-added"; from: string; to: string; key: string }
  | { kind: "edge-removed"; from: string; to: string; key: string };

/** Nodes that are not triggers: trigger wiring is covered by `build.json` `triggerIds`, not by this diff. */
function comparable(nodes: PlanGraphNode[]): Map<string, PlanGraphNode> {
  const out = new Map<string, PlanGraphNode>();
  for (const n of nodes) {
    if (nodeKind(n.type) === "trigger") continue;
    const key = norm(n.name);
    if (!out.has(key)) out.set(key, n);
  }
  return out;
}

function edgeKeys(edges: GraphEdge[], nodes: Map<string, PlanGraphNode>): Set<string> {
  const out = new Set<string>();
  for (const e of edges) {
    const from = norm(e.from);
    const to = norm(e.to);
    if (nodes.has(from) && nodes.has(to)) out.add(`${from}>${to}`);
  }
  return out;
}

/** Every structural difference between the planned graph and the built one, in a stable order. */
export function graphDifferences(planned: StructuralGraph, built: StructuralGraph): GraphDifference[] {
  const was = comparable(planned.nodes);
  const now = comparable(built.nodes);
  const out: GraphDifference[] = [];
  for (const [key, n] of now) {
    if (!was.has(key)) out.push({ kind: "node-added", node: n.name, key });
  }
  for (const [key, n] of was) {
    if (!now.has(key)) out.push({ kind: "node-dropped", node: n.name, key });
  }
  for (const [key, n] of was) {
    const b = now.get(key);
    if (!b) continue;
    const before = nodeKind(n.type);
    const after = nodeKind(b.type);
    if (before && after && before !== after) out.push({ kind: "node-retyped", node: n.name, plannedType: n.type!, builtType: b.type!, key });
  }
  // An edge is compared only when both of its ends are on both sides, so an added or dropped node is reported once.
  const plannedEdges = edgeKeys(planned.edges, was);
  const builtEdges = edgeKeys(built.edges, now);
  const shared = new Set([...was.keys()].filter((k) => now.has(k)));
  const both = (k: string) => {
    const [from, to] = k.split(">") as [string, string];
    return shared.has(from) && shared.has(to);
  };
  const name = (k: string) => {
    const [from, to] = k.split(">") as [string, string];
    return { from: was.get(from)?.name ?? now.get(from)?.name ?? from, to: was.get(to)?.name ?? now.get(to)?.name ?? to };
  };
  for (const k of plannedEdges) if (both(k) && !builtEdges.has(k)) out.push({ kind: "edge-removed", ...name(k), key: k });
  for (const k of builtEdges) if (both(k) && !plannedEdges.has(k)) out.push({ kind: "edge-added", ...name(k), key: k });
  return out.sort((a, b) => a.key.localeCompare(b.key) || a.kind.localeCompare(b.kind));
}

/**
 * A `planDeltas` entry as Build wrote it. The engine computes the difference itself, so all it needs from the entry is
 * which difference it means and why: an edge by `from` and `to` or as `A -> B` in `node`, a retyped node by its name
 * (`type` is read from the draft).
 */
export interface RecordedDelta {
  kind: GraphDifference["kind"];
  node?: string;
  from?: string;
  to?: string;
  type?: string;
  reason?: string;
}

/** The one difference an entry names, or null when it names none, or names two that read the same. */
function differenceOf(delta: RecordedDelta, differences: readonly GraphDifference[]): GraphDifference | null {
  const { from, to, node } = delta;
  const found = differences.filter((d) => {
    if (d.kind !== delta.kind) return false;
    if (d.kind !== "edge-added" && d.kind !== "edge-removed") return !!node && norm(node) === norm(d.node);
    if (from && to) return norm(from) === norm(d.from) && norm(to) === norm(d.to);
    // Compared as a whole, never split: a node name may hold an arrow itself.
    if (!node || foldName(node) !== foldName(`${d.from} -> ${d.to}`)) return false;
    return (!from || norm(from) === norm(d.from)) && (!to || norm(to) === norm(d.to));
  });
  return found.length === 1 ? found[0]! : null;
}

const differenceId = (d: GraphDifference) => `${d.kind}:${d.key}`;

/** Differences `build.json` `planDeltas` does not acknowledge with a reason. */
export function uncoveredDifferences(differences: GraphDifference[], deltas: readonly RecordedDelta[]): GraphDifference[] {
  const recorded = deltaReasons(differences, deltas);
  return differences.filter((d) => !recorded.has(differenceId(d)));
}

/** What a person reads when Build has to record or fix a difference. */
export function describeDifference(d: GraphDifference): string {
  switch (d.kind) {
    case "node-added":
      return `the built graph has node "${d.node}", which the plan's graph does not plan`;
    case "node-dropped":
      return `the plan's graph has node "${d.node}", which the draft does not build`;
    case "node-retyped":
      return `node "${d.node}" is a ${d.builtType} in the draft but a ${d.plannedType} in the plan`;
    case "edge-added":
      return `the draft wires "${d.from}" → "${d.to}", which the plan's graph does not`;
    case "edge-removed":
      return `the plan's graph wires "${d.from}" → "${d.to}", which the draft does not`;
  }
}

const DIFFERS: readonly [RegExp, string][] = [
  [/^the plan's graph has node "(.+?)", which the draft does not build(?: — |$)/, "Planned and not built"],
  [/^the built graph has node "(.+?)", which the plan's graph does not plan(?: — |$)/, "Built and not in the plan"],
  [/^node "(.+?)" is a \S.* in the draft but a \S.* in the plan(?: — |$)/, "Built as another kind of step"],
];
/** Recorded differences (`differenceLine`) as lines to read out, naming every step that differs. How steps are wired names none of its own. */
export function differencesReadOut(differences: readonly string[]): string[] {
  return DIFFERS.flatMap(([is, label]) => {
    const names = differences.flatMap((d) => is.exec(d)?.[1] ?? []);
    return names.length ? [`${label}: ${names.map((n) => `"${n}"`).join(", ")}.`] : [];
  });
}

/** The `planDeltas` entry that records one difference, for the error message. */
export function deltaExample(d: GraphDifference): string {
  switch (d.kind) {
    case "node-added":
    case "node-dropped":
      return JSON.stringify({ kind: d.kind, node: d.node, reason: "<why>" });
    case "node-retyped":
      return JSON.stringify({ kind: d.kind, node: d.node, type: d.builtType, reason: "<why>" });
    case "edge-added":
    case "edge-removed":
      return JSON.stringify({ kind: d.kind, from: d.from, to: d.to, reason: "<why>" });
  }
}

/** The one-line form Build records in `snapshot.json` and Gate B shows. */
export function differenceLine(d: GraphDifference, reason?: string): string {
  return `${describeDifference(d)}${reason ? ` — ${reason}` : ""}`;
}

/** Reasons from the deltas that acknowledge these differences, by difference key (for the recorded summary). */
export function deltaReasons(differences: GraphDifference[], deltas: readonly RecordedDelta[]): Map<string, string> {
  const reasons = new Map<string, string>();
  for (const delta of deltas) {
    const d = saysNothing(delta.reason) ? null : differenceOf(delta, differences);
    if (d) reasons.set(differenceId(d), delta.reason!);
  }
  return reasons;
}

// ---------------------------------------------------------------------------------------------------------
// What a contract assertion's pathNode names (ORCHID-733)

/** A trigger as the plan declares it (prereqs.json `triggers`). */
export interface PathTrigger {
  name: string;
  type: string;
}

/** Where a pathNode is looked up: a graph's nodes (planned or built) and the plan's triggers. */
export interface PathScope {
  nodes: readonly PlanGraphNode[];
  triggers: readonly PathTrigger[];
  /** The trigger rows of the plan's Graph table: a pathNode may use the name a row gives its trigger. */
  triggerRows?: readonly string[];
  /** The names the plan's own words give a trigger ({@link pathTriggers}), with each trigger the name could mean. */
  triggerNames?: ReadonlyArray<{ name: string; triggers: readonly PathTrigger[] }>;
}

/** What a pathNode names: every listed node (rows must reach all of them), or one trigger (rows must enter through it). */
export type PathTarget =
  | { kind: "nodes"; names: string[] }
  | { kind: "trigger"; trigger: PathTrigger }
  | { kind: "ambiguous"; matches: string[]; /** Set when an exact step name is also the name the plan calls its trigger. */ sharedTrigger?: string }
  | { kind: "none" };

/** The word for a node's kind that people put before its name: `Code: fit score`, `Run output: held`. */
const KIND_LABEL = /^(code|tool|conditional|condition|agent|claygent|function|message|rep task|delay|merge|audiences|write to audiences|run output)\s*(?:\([^)]*\))?\s*:\s*(?=\S)/;

function nameParts(raw: string): { label: string | null; core: string } {
  const name = foldName(raw).replace(/^\[greenware\] /, "").replace(/ (?:node|step)$/, "");
  const label = KIND_LABEL.exec(name);
  return label ? { label: label[1]!, core: name.slice(label[0].length) } : { label: null, core: name };
}

/** The nodes a name means: the exact name when there is one, else each node it fits once the kind label is optional. */
function namedNodes(raw: string, nodes: readonly PlanGraphNode[]): string[] {
  const exact = nodes.find((n) => norm(n.name) === norm(raw));
  if (exact) return [exact.name];
  const alike = nodesNamedAlike(raw, nodes);
  if (alike.length) return alike;
  // "Find buyers by persona" for "Find buyers by persona (max 3)": a note in brackets on one side only. Two different
  // notes are two different names.
  const bare = raw.replace(NOTE, "");
  if (bare !== raw) return nodesNamedAlike(bare, nodes);
  return nodes.filter((n) => NOTE.test(n.name) && nodesNamedAlike(raw, [{ ...n, name: n.name.replace(NOTE, "") }]).length).map((n) => n.name);
}

const NOTE = /\s+\([^()]*\)\s*$/;

function nodesNamedAlike(raw: string, nodes: readonly PlanGraphNode[]): string[] {
  const want = nameParts(raw);
  const out = new Map<string, string>();
  for (const n of nodes) {
    const have = nameParts(n.name);
    if (!want.core || have.core !== want.core) continue;
    if (want.label && have.label && want.label !== have.label) continue;
    // A label the node doesn't carry must still agree with the node's type: "Code: score" is not a tool named "Score".
    const labelled = want.label && !have.label ? nodeKind(want.label) : null;
    const type = nodeKind(n.type);
    if (labelled && type && !labelled.startsWith("other:") && labelled !== type) continue;
    out.set(norm(n.name), n.name);
  }
  return [...out.values()];
}

const triggerKey = (raw: string) =>
  foldName(raw)
    .replace(/[-_:]+/g, " ")
    .replace(/^(?:the )?trigger\b|\btrigger$/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** The triggers the plan's own words name this way: its numbered trigger step, or the picture's start node. */
function calledTriggers(raw: string, scope: PathScope): PathTrigger[] {
  const key = triggerKey(raw);
  return key ? [...new Set((scope.triggerNames ?? []).filter((x) => triggerKey(x.name) === key).flatMap((x) => x.triggers))] : [];
}

/** The triggers a name means: by plan name, by Clay type, or by the plan's Graph row; "trigger" alone means the only one. */
function namedTriggers(raw: string, triggers: readonly PathTrigger[], rows: readonly string[]): PathTrigger[] {
  const key = triggerKey(raw);
  const byKey = (k: string) => {
    const byName = triggers.filter((t) => triggerKey(t.name) === k);
    return byName.length ? byName : triggers.filter((t) => triggerKey(t.type) === k);
  };
  if (!key) return /trigger/i.test(raw) ? [...triggers] : [];
  const direct = byKey(key);
  if (direct.length) return direct;
  if (!rows.some((r) => triggerKey(r) === key)) return [];
  // The row carries a name of its own, so only a plan with one trigger and one trigger row says which trigger it is.
  return rows.length === 1 ? [...triggers] : [];
}

/** `A + B`, `A and B`, `A, B`, `A → B`: a path through several nodes. */
const PATH_SEPARATOR = /\s+(?:\+|&|and|then|→|->)\s+|\s*[,;]\s*/i;

/**
 * What a contract's pathNode names in a graph. An exact node name wins, then a trigger, then a node whose name differs
 * only in how it is written, then several nodes joined together, each of which must be found on its own. A name that
 * fits two nodes, or a node and a trigger, is ambiguous, and so is an exact node name the plan also calls its trigger;
 * nothing is ever matched on resemblance.
 */
export function resolvePathNode(pathNode: string, scope: PathScope): PathTarget {
  const nodes = scope.nodes.filter((n) => nodeKind(n.type) !== "trigger");
  const exact = nodes.find((n) => norm(n.name) === norm(pathNode));
  const called = calledTriggers(pathNode, scope);
  const ambiguous = (names: string[], triggers: readonly PathTrigger[]): PathTarget => ({ kind: "ambiguous", matches: [...names, ...triggers.map((t) => `${t.name} (${t.type} trigger)`)] });
  if (exact) {
    if (!called.length) return { kind: "nodes", names: [exact.name] };
    return { kind: "ambiguous", matches: [exact.name, ...called.map((t) => `${t.name} (${t.type} trigger)`)], sharedTrigger: exact.name };
  }
  const triggers = [...new Set([...namedTriggers(pathNode, scope.triggers, scope.triggerRows ?? []), ...called])];
  const loose = namedNodes(pathNode, nodes);
  if (triggers.length + loose.length > 1) return ambiguous(loose, triggers);
  if (triggers.length) return { kind: "trigger", trigger: triggers[0]! };
  if (loose.length) return { kind: "nodes", names: loose };
  const parts = pathNode.split(PATH_SEPARATOR).filter((p) => p.trim());
  if (parts.length < 2) return { kind: "none" };
  const found = parts.map((p) => namedNodes(p, nodes));
  if (found.some((f) => !f.length)) return { kind: "none" };
  const twice = found.find((f) => f.length > 1);
  return twice ? { kind: "ambiguous", matches: twice } : { kind: "nodes", names: [...new Set(found.map((f) => f[0]!))] };
}

/** Words around the one backticked name in "the contract's `Job change event`" that leave it the trigger's name. */
const NAMING_WORDS = /^(?:(?:the|this|its|a|an|contract|spec|plan|canvas|node|trigger|is|named|called|and|A\d+)(?:['’]s)?(?:\s+|$))*$/i;

/** The name a trigger step or a start node's label opens with, as each reading a person could mean. */
function openingNames(text: string): string[] {
  const sentence = text.split(/[.;](?:\s|$)|\n/)[0]!.trim();
  const ticked = [...sentence.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
  if (ticked.length === 1 && NAMING_WORDS.test(sentence.replace(/`[^`]+`/, " ").replace(/[^\w'’]+/g, " ").trim())) return [ticked[0]!];
  return [sentence, sentence.split(/\s*[:,(]|\s+[-–—]\s+/)[0]!];
}

/** The declared triggers a text is about: those it names, else those whose type it gives, else the only one there is. */
function triggersMeant(text: string, triggers: readonly PathTrigger[], alone: boolean): PathTrigger[] {
  const says = (word: string) => new RegExp(`(?<![\\w-])${word}(?![\\w-])`, "i").test(text);
  const named = triggers.filter((t) => says(t.name));
  if (named.length) return named;
  if (TRIGGER_TYPES.some((type) => type.includes("_") && says(type))) return triggers.filter((t) => says(t.type));
  const typed = triggers.filter((t) => says(t.type));
  return typed.length ? typed : alone && triggers.length === 1 ? [...triggers] : [];
}

/**
 * The plan's triggers as a pathNode may name them (ORCHID-733): prereqs.json's names and types, the Graph table's
 * trigger rows, and what the plan calls a trigger where it describes it: its numbered `Trigger (<type>): <name>` step
 * under `## Primitives`, and the start node of workflow.mmd. Plan, Build and Verify all read them here, so a name one
 * accepts the others accept.
 */
export function pathTriggers(dir: string, triggers: readonly PathTrigger[]): Omit<PathScope, "nodes"> {
  const text = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "");
  const plan = text("plan.md");
  const table = parsePlanNodeTable(plan)?.nodes ?? [];
  const steps = primitiveNodes(plan).map((n) => n.text).filter((t) => primitiveKind(t) === "trigger");
  const triggerNames = steps.flatMap((step) => {
    const name = step.replace(/\*\*/g, "").replace(/^\s*trigger\s*(?:\([^)]*\))?\s*[:–—-]?\s*/i, "");
    return openingNames(name).map((n) => ({ name: n, triggers: triggersMeant(step, triggers, steps.length === 1) }));
  });
  const picture = parseMermaid(text("workflow.mmd"));
  const reached = new Set(picture.edges.map((e) => e.to));
  const starts = [...picture.nodes].filter(([id]) => !reached.has(id)).map(([, label]) => label);
  const nodes = table.filter((n) => nodeKind(n.type) !== "trigger");
  for (const label of starts) {
    const typed = new RegExp(`\\(?\\b(?:${triggers.map((t) => t.type).join("|") || "$^"})\\b\\)?`, "gi");
    const bare = label.replace(typed, " ").replace(/^\s*(?:trigger)?\s*[:–—-]\s*/i, "");
    const names = [...new Set([...openingNames(label), ...openingNames(bare)])];
    // A picture that leaves the trigger out starts at a planned node: that label is the node's, not a trigger's.
    if (names.every((n) => !label.match(typed) && namedNodes(n, nodes).length > 0)) continue;
    const meant = triggersMeant(label, triggers, starts.length === 1);
    triggerNames.push(...names.map((name) => ({ name, triggers: meant })));
  }
  return { triggers, triggerRows: table.filter((n) => nodeKind(n.type) === "trigger").map((n) => n.name), triggerNames: triggerNames.filter((x) => x.name.trim() && x.triggers.length) };
}

/** The names a pathNode may use, for an error that says exactly what to write. */
export function pathNodeChoices(scope: PathScope): string {
  const nodes = scope.nodes.filter((n) => nodeKind(n.type) !== "trigger").map((n) => JSON.stringify(n.name));
  const triggers = scope.triggers.map((t) => `${JSON.stringify(t.name)} (the ${t.type} trigger)`);
  return [...nodes, ...triggers].join(", ") || "none";
}

/**
 * The draft trigger a plan trigger became: the one Build recorded under its name, else the only one of its type. Null
 * when the draft has none, or has several and nothing says which.
 */
export function draftTriggerId(trigger: PathTrigger, draft: ReadonlyArray<{ id: string; type: string }>, recorded: ReadonlyMap<string, string>): string | null {
  const id = recorded.get(trigger.name);
  if (id !== undefined) return draft.some((t) => t.id === id) ? id : null;
  const ofType = draft.filter((t) => t.type === trigger.type);
  return ofType.length === 1 ? ofType[0]!.id : null;
}
