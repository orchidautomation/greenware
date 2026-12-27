import type { DraftFreeze } from "./freeze.ts";
import type { DraftParts, SnapshotRecord } from "./schemas.ts";
import { edgesContent, matchesEdges, matchesFingerprint, stepContent } from "./graph-diff.ts";
import { canonical, fingerprintOf } from "./integrity.ts";
import { oneLine } from "./reasons.ts";
import { changedSettings } from "./trigger-record.ts";

/**
 * A draft in the parts a person knows it by: its steps, its triggers, how the steps are connected and grouped, and the
 * workflow's settings, each with a fingerprint. Two of them compared say what changed in between, by name. Where a step
 * sits on the canvas is not part of it, and neither is what Clay rewrites by itself (graph-diff.ts).
 */

/** What was read of a draft (freeze.ts `readDraftFreeze`), as far as its parts need it. */
type Read = Pick<DraftFreeze, "parts" | "graph" | "rawTriggers" | "workflowSettings">;
type Settings = Record<string, unknown>;

const EDGES = "(edges)";
const GROUPS = "(groups)";
const SETTINGS = "(settings)";
const TRIGGER = "trigger:";

/**
 * The parts of the graph as it was read from Clay (`workflows graph get --mode full`), with the settings read beside it.
 * Each is a fingerprint under the factory's secret: snapshot.json is committed, and a plain hash would let anyone try
 * values for what its record of the draft leaves out.
 */
export function draftParts(root: string, graph: unknown, triggers: Record<string, Settings>, workflowSettings: Settings): DraftParts {
  const print = (x: unknown) => fingerprintOf(root, canonical(x));
  const g = graph as { nodes?: Settings[]; summary?: { edges?: unknown; nodeGroups?: { id?: unknown; nodes?: { id?: unknown }[] }[] } };
  const groups = (g.summary?.nodeGroups ?? []).map((x) => [String(x.id), (x.nodes ?? []).map((n) => String(n.id)).sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return {
    ...Object.fromEntries((g.nodes ?? []).map((n) => [String(n.id ?? n.nodeId), { name: typeof n.name === "string" ? n.name : "", hash: print(stepContent(n)) }])),
    [EDGES]: { name: "", hash: print(edgesContent(g.summary?.edges ?? null)) },
    [GROUPS]: { name: "", hash: print(groups) },
    ...Object.fromEntries(Object.entries(triggers).map(([id, x]) => [`${TRIGGER}${id}`, { name: String(x.triggerType ?? ""), hash: print(x) }])),
    [SETTINGS]: { name: "", hash: print(workflowSettings) },
  };
}

/**
 * The parts of a snapshot an earlier gw recorded without them, for a comparison with the draft as it is `now`: a part its
 * own fingerprints match is given the one it has now, and any other keeps the recorded one. A step's own fingerprint
 * holds its connections and its place too. Groups weren't recorded.
 */
function olderParts(root: string, snap: SnapshotRecord, now: Read): DraftParts {
  const nodes = new Map(((now.graph.nodes ?? []) as Settings[]).map((n) => [String(n.id ?? n.nodeId), n]));
  const part = (id: string, name: string, same: boolean, hash = "") => [id, { name, hash: same ? now.parts[id]!.hash : `was:${hash}` }] as const;
  const { [EDGES]: edges, ...steps } = snap.draftNodes ?? {};
  return Object.fromEntries([
    ...Object.entries(steps).map(([id, n]) => part(id, n.name, nodes.has(id) && matchesFingerprint(root, n.hash, nodes.get(id)!), n.hash)),
    part(EDGES, "", edges !== undefined && matchesEdges(root, edges.hash, (now.graph.summary as { edges?: unknown } | undefined)?.edges)),
    [GROUPS, now.parts[GROUPS]!],
    ...Object.entries(snap.triggerSettings ?? {}).map(([id, was]) => part(`${TRIGGER}${id}`, String(was.triggerType ?? ""), id in now.rawTriggers && !changedSettings(root, id, { settings: was, hashes: snap.triggerHashes?.[id] }, now.rawTriggers[id]!).length)),
    part(SETTINGS, "", canonical(snap.workflowSettings ?? null) === canonical(now.workflowSettings)),
  ]);
}

/** Characters that show nothing by themselves, also the ones `oneLine` keeps for scripts and emoji that need them. */
const BLANK = /[\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;

/** An agent's words inside quotes: cleaned first and then cut, and a quote mark of its own can't end them. */
export function agentWords(text: string, max: number): string {
  const t = [...oneLine(text.replace(BLANK, "")).replace(/["“”„‟«»＂]/g, "'")];
  return t.length > max ? `${t.slice(0, max - 1).join("")}…` : t.join("");
}

/** Whether there is anything to read in it: a text of characters nobody can see says nothing. */
export const saysSomething = (text: string | undefined): text is string => /[\p{L}\p{N}]/u.test(agentWords(text ?? "", Number.MAX_SAFE_INTEGER));

const quoted = (name: string, id: string) => `"${agentWords(name, 80) || agentWords(id, 80)}"`;

function label(id: string, was: DraftParts[string] | undefined, now: DraftParts[string] | undefined): string {
  if (id === EDGES) return "how the steps are connected";
  if (id === GROUPS) return "which steps are in a group";
  if (id === SETTINGS) return "the workflow's budget or failure settings";
  const how = !was ? " (new)" : !now ? " (removed)" : "";
  if (id.startsWith(TRIGGER)) return `the ${agentWords((now ?? was)!.name, 40) || "workflow's"} trigger${how}`;
  if (was && now && was.name !== now.name) return `${quoted(now.name, id)} (${was.hash === now.hash ? "" : "changed, and "}renamed from ${quoted(was.name, id)})`;
  return `${quoted((now ?? was)!.name, id)}${how}`;
}

/** What is different between two drafts, by name: the steps first. */
export function partsChanged(was: DraftParts, now: DraftParts): string[] {
  const ids = [...new Set([...Object.keys(was), ...Object.keys(now)])];
  const differs = ids.filter((id) => was[id]?.hash !== now[id]?.hash || was[id]?.name !== now[id]?.name);
  const rest = (id: string) => (id.startsWith(TRIGGER) ? 1 : id.startsWith("(") ? 2 : 0);
  return differs.sort((a, b) => rest(a) - rest(b)).map((id) => label(id, was[id], now[id]));
}

/** The steps one draft has and the other hasn't, by name: all that can be compared of two drafts in different workflows. */
export function stepNamesChanged(was: DraftParts, now: DraftParts): string[] {
  const names = (d: DraftParts) => Object.entries(d).filter(([id]) => !id.startsWith(TRIGGER) && !id.startsWith("(")).map(([id, x]) => quoted(x.name, id));
  const left = names(was);
  const added = names(now).filter((n) => {
    const i = left.indexOf(n);
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
  return [...left.map((n) => `${n} (removed)`), ...added.map((n) => `${n} (new)`)];
}

/** What is different in the draft since the snapshot was recorded, or null when that snapshot can't say. */
export function changedSinceSnapshot(root: string, snap: SnapshotRecord, now: Read): string[] | null {
  if (snap.draftParts) return partsChanged(snap.draftParts, now.parts);
  return snap.draftNodes ? partsChanged(olderParts(root, snap, now), now.parts) : null;
}
