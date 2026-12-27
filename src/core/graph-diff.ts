import { isDeepStrictEqual } from "node:util";
import { sha256 } from "./fsutil.ts";
import { canonical } from "./integrity.ts";

/**
 * What a draft node *is*, as opposed to how Clay happens to return it. `workflows graph get --mode full` returns
 * fields that move without anyone changing the workflow: Clay re-creates a node's incoming edges (new `wfe_` ids,
 * same endpoints) whenever the node is updated, lists each node's `outgoingEdges` with those ids, and records the
 * paths it saw in recent run outputs. Comparing raw reads flagged a correct go-live edit as unnamed changes
 * (GitHub #163), so every draft comparison goes through `nodeContent`.
 */

/** Node fields Clay rewrites on its own: timestamps and what recent runs produced. */
const NODE_VOLATILE = new Set(["updatedAt", "createdAt", "lastRunAt", "recentOutputPaths"]);
/** Edge fields that name the edge record, not the wiring. */
const EDGE_VOLATILE = new Set(["id", "edgeId", "createdAt", "updatedAt"]);
const EDGE_LISTS = ["incomingEdges", "outgoingEdges"] as const;

function edgeEntry(e: unknown): unknown {
  if (!e || typeof e !== "object" || Array.isArray(e)) return e;
  return Object.fromEntries(Object.entries(e).filter(([k]) => !EDGE_VOLATILE.has(k)));
}

/** A node's configuration and wiring: volatile fields dropped, edges without their ids, in a stable order. */
export function nodeContent(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (NODE_VOLATILE.has(k)) continue;
    out[k] = (EDGE_LISTS as readonly string[]).includes(k) && Array.isArray(v) ? v.map(edgeEntry).sort((a, b) => canonical(a).localeCompare(canonical(b))) : v;
  }
  return out;
}

/** What a step does, by itself: without its name, its connections, or where it sits on the canvas. */
export function stepContent(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(nodeContent(body)).filter(([k]) => k !== "name" && k !== "position" && !(EDGE_LISTS as readonly string[]).includes(k)));
}

/** The fingerprint Build records for a node (snapshot.json `draftNodes`). */
export const nodeFingerprint = (body: Record<string, unknown>) => sha256([canonical(nodeContent(body))]);

/** True when `hash` is this node's fingerprint, or (for a play recorded before content fingerprints) its raw-read hash. */
export function matchesFingerprint(hash: string, body: Record<string, unknown>): boolean {
  return hash === nodeFingerprint(body) || hash === sha256([canonical(body)]);
}

/** The graph's summary edges as wiring: no ids, in a stable order (the `(edges)` fingerprint). */
export function edgesContent(edges: unknown): unknown {
  return Array.isArray(edges) ? edges.map(edgeEntry).sort((a, b) => canonical(a).localeCompare(canonical(b))) : edges;
}

type GraphNode = { id: string; name: string; body: Record<string, unknown> };

/**
 * The wiring, counted: one key per edge by what it connects (source, target and every port field: route, rule,
 * transition, default route), however many times it appears. Both views count (a target's `incomingEdges`, a
 * source's `outgoingEdges`), the same way on both reads, so an edge listed twice where it was listed once shows.
 */
function edgeKeys(nodes: GraphNode[]): Map<string, { label: string; count: number }> {
  const name = new Map(nodes.map((n) => [n.id, n.name || n.id]));
  const keys = new Map<string, { label: string; count: number }>();
  const add = (source: unknown, target: unknown, rest: Record<string, unknown>) => {
    if (typeof source !== "string" || typeof target !== "string") return;
    const ports = Object.keys(rest).length ? ` ${canonical(rest)}` : "";
    const key = `${source}>${target}${ports}`;
    keys.set(key, { label: `${name.get(source) ?? source} → ${name.get(target) ?? target}${ports}`, count: (keys.get(key)?.count ?? 0) + 1 });
  };
  for (const n of nodes) {
    for (const e of (n.body.incomingEdges as unknown[] | undefined) ?? []) {
      const { sourceNode, sourceNodeId, ...rest } = (edgeEntry(e) ?? {}) as Record<string, unknown>;
      add(sourceNode ?? sourceNodeId, n.id, rest);
    }
    for (const e of (n.body.outgoingEdges as unknown[] | undefined) ?? []) {
      const { targetNode, targetNodeId, ...rest } = (edgeEntry(e) ?? {}) as Record<string, unknown>;
      add(n.id, targetNode ?? targetNodeId, rest);
    }
  }
  return keys;
}

/** Edges added or removed between two reads of the graph, named by their endpoints. A re-created edge is neither. */
export function edgeChanges(before: GraphNode[], after: GraphNode[]): string[] {
  const was = edgeKeys(before);
  const now = edgeKeys(after);
  const out: string[] = [];
  for (const [k, { label, count }] of now) if (count > (was.get(k)?.count ?? 0)) out.push(`edge ${label} was added`);
  for (const [k, { label, count }] of was) if (count > (now.get(k)?.count ?? 0)) out.push(`edge ${label} was removed`);
  return out;
}

function short(value: unknown): string {
  const text = value === undefined ? "(unset)" : canonical(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** The top-level keys whose content differs, as `key before → after`. Wiring is left to `edgeChanges`. */
export function contentChanges(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const a = nodeContent(before);
  const b = nodeContent(after);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => !(EDGE_LISTS as readonly string[]).includes(k) && !isDeepStrictEqual(a[k], b[k]))
    .map((k) => `${k} ${short(a[k])} → ${short(b[k])}`);
}
