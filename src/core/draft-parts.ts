import { type DraftParts, type SnapshotRecord } from "./schemas.ts";
import { sha256 } from "./fsutil.ts";
import { edgesContent, stepContent } from "./graph-diff.ts";
import { canonical } from "./integrity.ts";
import { oneLine } from "./reasons.ts";

/**
 * A draft in the parts a person knows it by: its steps, its triggers, how the steps are connected and grouped, and the
 * workflow's settings, each with a fingerprint. Two of them compared say what changed in between, by name. Where a step
 * sits on the canvas is not part of it, and neither is what Clay rewrites by itself (graph-diff.ts).
 */

type Read = Pick<SnapshotRecord, "draftNodes" | "triggerSettings" | "workflowSettings">;

const print = (x: unknown) => sha256([canonical(x)]).slice(0, 16);
const EDGES = "(edges)";
const GROUPS = "(groups)";
const SETTINGS = "(settings)";
const TRIGGER = "trigger:";

const around = (d: Read): DraftParts => ({
  ...Object.fromEntries(Object.entries(d.triggerSettings ?? {}).map(([id, x]) => [`${TRIGGER}${id}`, { name: String(x.triggerType ?? ""), hash: print(x) }])),
  [SETTINGS]: { name: "", hash: print(d.workflowSettings ?? null) },
});

/** The parts of the graph as it was read from Clay (`workflows graph get --mode full`), with the settings read beside it. */
export function draftParts(graph: unknown, d: Read): DraftParts {
  const g = graph as { nodes?: Record<string, unknown>[]; summary?: { edges?: unknown; nodeGroups?: { id?: unknown; nodes?: { id?: unknown }[] }[] } };
  const groups = (g.summary?.nodeGroups ?? []).map((x) => [String(x.id), (x.nodes ?? []).map((n) => String(n.id)).sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return {
    ...Object.fromEntries((g.nodes ?? []).map((n) => [String(n.id ?? n.nodeId), { name: typeof n.name === "string" ? n.name : "", hash: print(stepContent(n)) }])),
    [EDGES]: { name: "", hash: print(edgesContent(g.summary?.edges ?? null)) },
    [GROUPS]: { name: "", hash: print(groups) },
    ...around(d),
  };
}

/** The same of a snapshot an earlier gw recorded, from the fingerprints it kept: a step's own holds its connections too. */
const olderParts = (d: Read): DraftParts => ({
  ...Object.fromEntries(Object.entries(d.draftNodes ?? {}).map(([id, n]) => [id, { name: id === EDGES ? "" : n.name, hash: n.hash }])),
  ...around(d),
});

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
export function changedSinceSnapshot(snap: SnapshotRecord, now: Read & { parts: DraftParts }): string[] | null {
  if (snap.draftParts) return partsChanged(snap.draftParts, now.parts);
  return snap.draftNodes ? partsChanged(olderParts(snap), olderParts(now)) : null;
}
