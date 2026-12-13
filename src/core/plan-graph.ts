import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PlanDelta } from "./schemas.ts";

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
}

export interface GraphEdge {
  from: string;
  to: string;
}

export interface StructuralGraph {
  nodes: PlanGraphNode[];
  edges: GraphEdge[];
}

export interface PlanGraph {
  /** The graph Gate A approved, from `plan.md`'s node table: the only machine-readable plan graph. */
  source: "table";
  graph: StructuralGraph;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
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
 * The `Goes to` cell as node names: `A, B`, `pass → A, default → B` or `—` for a terminal node. A listed node whose
 * own name holds a comma or semicolon is lifted out whole before the cell is split (ORCHID-604).
 */
function edgeTargets(cell: string, listed: readonly string[]): string[] {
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
    .map((s) => plain(s.replace(/^[^→]*→\s*/, "")).replace(/\u0000(\d+)\u0000/g, (_, i) => held[Number(i)]!))
    .filter(Boolean);
}

/** The node table under `## Graph` (`| Node | Type | Goes to |`), or null when the plan has none. */
export function parsePlanNodeTable(text: string): StructuralGraph | null {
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
  if (nodeCol < 0 || edgeCol < 0) return null;
  const nodes: PlanGraphNode[] = [];
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  const rows: string[][] = [];
  for (let i = headerAt + 1; i < lines.length && lines[i]!.startsWith("|"); i++) rows.push(tableCells(lines[i]!));
  // Every listed name first: an edge may point at a row further down.
  const listed = rows.filter((cells) => !isDivider(cells)).map((cells) => plain(cells[nodeCol] ?? "")).filter(Boolean);
  for (const cells of rows) {
    if (isDivider(cells)) continue;
    const name = plain(cells[nodeCol] ?? "");
    if (!name || seen.has(norm(name))) continue;
    seen.add(norm(name));
    nodes.push({ name, type: typeCol >= 0 ? plain(cells[typeCol] ?? "") || null : null });
    for (const to of edgeTargets(cells[edgeCol] ?? "", listed)) edges.push({ from: name, to });
  }
  // An edge to a name the table doesn't list still plans a node: make it visible to the diff instead of dropping it.
  for (const e of edges) {
    if (!seen.has(norm(e.to))) {
      seen.add(norm(e.to));
      nodes.push({ name: e.to, type: null });
    }
  }
  return nodes.length ? { nodes, edges } : null;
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

function deltaKey(d: PlanDelta): string {
  return d.kind === "edge-added" || d.kind === "edge-removed" ? `${norm(d.from)}>${norm(d.to)}` : norm(d.node);
}

/** Differences `build.json` `planDeltas` does not acknowledge. */
export function uncoveredDifferences(differences: GraphDifference[], deltas: PlanDelta[]): GraphDifference[] {
  const recorded = new Set(deltas.map((d) => `${d.kind === "node-retyped" ? "node-retyped" : d.kind}:${deltaKey(d)}`));
  return differences.filter((d) => !recorded.has(`${d.kind}:${d.key}`));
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
export function deltaReasons(differences: GraphDifference[], deltas: PlanDelta[]): Map<string, string> {
  const reasons = new Map<string, string>();
  for (const d of deltas) reasons.set(`${d.kind}:${deltaKey(d)}`, d.reason);
  return new Map(differences.flatMap((d) => {
    const reason = reasons.get(`${d.kind}:${d.key}`);
    return reason ? [[`${d.kind}:${d.key}`, reason] as const] : [];
  }));
}
