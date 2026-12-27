import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type ClayCallResult, clayx, clayxReads, notFound } from "../clay/clayx.ts";
import { classify } from "../clay/classes.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { goLiveEdits, goLiveTriggers, signedTriggerNames, triggerAudience } from "./golive.ts";
import { contentChanges } from "./graph-diff.ts";
import { canonical } from "./integrity.ts";
import { recordedAudiences } from "./live-audience.ts";
import type { LivePlay } from "./live-plays.ts";
import type { LiveState } from "./pause-record.ts";
import { playDir } from "./play.ts";
import type { NamesRep } from "./rep-code.ts";
import { loadSetup } from "./setup.ts";
import { playSnapshot } from "./snapshot.ts";

/**
 * What a published workflow is in Clay now, read whole: the version it serves, its budget and failure handling, every
 * trigger with its published settings, and the filter of each audience it runs on. `gw check` compares it with what
 * Gate B approved, `gw resume` with what it was when `gw pause` stopped it.
 */

export type ReadJson = (args: string[]) => unknown;

/** Clay says there is no such thing. Any other failure says nothing about what is there. */
export class NotInClay extends FactoryError {}

const failed = (args: readonly string[], r: Pick<ClayCallResult, "exitCode" | "stderr">) =>
  new (notFound(r) ? NotInClay : FactoryError)(`\`clay ${args.slice(0, 3).join(" ")}\` failed (exit ${r.exitCode}): ${r.stderr.trim().split("\n").at(-1)?.slice(0, 160) ?? ""}`);

export interface LiveReader {
  /** The answer whatever it is, a failure included. */
  call: (args: string[]) => ClayCallResult;
  read: ReadJson;
  /** The same, with null for what Clay says doesn't exist. Any other failure still throws. */
  tryRead: ReadJson;
  readAll: (argsList: string[][]) => Promise<ClayCallResult[]>;
}
/**
 * Clay's reads as a person's, failing loudly. Anything that is not a `read` is refused here, before clayx sees it. No
 * play is named on the call, so a check every few minutes never grows a play's event log.
 */
export function liveReader(f: Factory, client: string, who = "gw check"): LiveReader {
  const o = { factory: f, client: loadClient(f, client), stage: "human" as const, mode: f.config.clay };
  const call = (args: string[]) => {
    const cls = classify(args).cls;
    if (cls !== "read") throw new Error(`${who} only reads; refused \`clay ${args.join(" ")}\` (${cls})`);
    return clayx(args, o);
  };
  return {
    call,
    read: (args) => {
      const r = call(args);
      if (r.exitCode !== 0) throw failed(args, r);
      return r.json;
    },
    tryRead: (args) => {
      const r = call(args);
      if (r.exitCode === 0) return r.json;
      if (notFound(r)) return null;
      throw failed(args, r);
    },
    readAll: (list) => clayxReads(list, o, 6),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** A value without its empty members: Clay may write an unset setting as null, or leave it out. */
function set(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(set);
  if (!isObject(v)) return v ?? null;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== undefined).map(([k, x]) => [k, set(x)]));
}

/** What the live list returns of a trigger's published settings (clay workflows triggers list --help). */
const PUBLISHED_SETTINGS = ["segmentId", "entityType", "scheduleConfig", "skipWhileRunsActive", "batchProcessing"] as const;
/**
 * What neither list returns, read from the trigger itself. `dataSource` (where a source trigger finds its records)
 * applies at once, without a publish, so it is always the live one; `signalId` is only when no edit waits to be published.
 */
const OWN_SETTINGS: Record<string, "dataSource" | "signalId"> = { action_source_scheduled: "dataSource", audience_signal: "signalId" };
const COMPARED = [...PUBLISHED_SETTINGS, "dataSource", "signalId"] as const;
const comparable = (settings: Record<string, unknown>) => Object.fromEntries(COMPARED.flatMap((k) => (settings[k] === null || settings[k] === undefined || settings[k] === false ? [] : [[k, set(settings[k])]])));

export interface ListedTrigger {
  id: string;
  triggerType: string;
  status: string;
  settings: Record<string, unknown>;
  /** The draft holds an edit of it that isn't live. */
  unpublished: boolean;
  /** Settings Clay couldn't show, so nothing compares them. */
  unread?: string[];
  /** The version it runs, when Clay names one: it can differ from the published one. */
  pinned?: string;
}

function listed(raw: unknown, id: string): ListedTrigger[] {
  const data = (raw as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) throw new FactoryError(`Clay didn't list the triggers of ${id}`);
  return data.map((t: Record<string, unknown>) => {
    if (typeof t?.id !== "string" || typeof t.status !== "string") throw new FactoryError(`Clay listed a trigger of ${id} without an id or a status`);
    return { id: t.id, triggerType: String(t.triggerType ?? "trigger"), status: t.status, settings: isObject(t.settings) ? t.settings : {}, unpublished: t.hasUnpublishedChanges === true, ...(isObject(t.reactionSettings) && typeof t.reactionSettings.snapshotId === "string" ? { pinned: t.reactionSettings.snapshotId } : {}) };
  });
}

/**
 * Every trigger that is live or paused, from both lists Clay keeps: the published one holds triggers deleted in the
 * draft that still run, and the draft one holds a trigger the published list can't reconstruct. When either says a
 * trigger is live, it is. Without `draftToo`: only what the published list says.
 */
export function readTriggers(read: ReadJson, workflowId: string, draftToo = true): ListedTrigger[] {
  const list = ["workflows", "triggers", "list", "--workflow-id", workflowId];
  const live = listed(read([...list, "--scope", "live"]), workflowId);
  if (!draftToo) return live;
  const draft = listed(read(list), workflowId);
  const out = new Map(live.map((t) => [t.id, t]));
  for (const t of draft) {
    const was = out.get(t.id);
    if (was) out.set(t.id, { ...was, status: t.status === "live" ? "live" : was.status, unpublished: was.unpublished || t.unpublished });
    else if (t.status !== "draft") out.set(t.id, t);
  }
  return [...out.values()];
}

/** The workflow as Clay serves it now. Throws when any part can't be read. */
export function readLiveState(read: ReadJson, tryRead: ReadJson, workflowId: string): LiveState {
  const wf = read(["workflows", "get", workflowId]) as Record<string, unknown> | undefined;
  if (wf?.id !== workflowId) throw new FactoryError(`Clay didn't return workflow ${workflowId}`);
  // Clay's help: null means no publication is recorded, left out means the server doesn't know. Not knowing is not "off".
  if (wf.publishedSnapshotId === undefined) throw new FactoryError(`Clay doesn't say whether workflow ${workflowId} is published`);
  const triggers = readTriggers(read, workflowId).map((t) => {
    const own = OWN_SETTINGS[t.triggerType];
    if (!own) return t;
    const got = tryRead(["workflows", "triggers", "get", t.id]) as Record<string, unknown> | null;
    if (!got || (own === "signalId" && t.unpublished)) return { ...t, unread: [own] };
    return { ...t, settings: { ...t.settings, [own]: got[own] } };
  });
  const audiences: LiveState["audiences"] = {};
  for (const id of new Set(triggers.flatMap((t) => triggerAudience(t.settings) ?? []))) {
    if (id === "ALL") continue;
    const got = tryRead(["audiences", "get", id]) as { name?: unknown; filter?: unknown } | null;
    audiences[id] = got ? { name: String(got.name ?? id), filter: got.filter ?? null } : null;
  }
  return {
    workflowId, name: String(wf.name ?? workflowId),
    publishedSnapshotId: typeof wf.publishedSnapshotId === "string" ? wf.publishedSnapshotId : null,
    settings: Object.fromEntries(WORKFLOW_SETTINGS.map((k) => [k, wf[k] ?? null])),
    triggers: triggers.map((t) => ({ id: t.id, type: t.triggerType, status: t.status, settings: comparable(t.settings), ...(t.unread ? { unread: t.unread } : {}), ...(t.pinned ? { pinned: t.pinned } : {}) })),
    audiences,
  };
}

const WORKFLOW_SETTINGS = ["budget", "budgetId", "onNodeFailure"] as const;

/** One difference, as a person reads it. `key` names what changed, `facts` what it is now. */
export interface StateChange {
  key: string;
  text: string;
  facts: string;
}

const short = (v: unknown) => {
  const text = v === undefined || v === null ? "(unset)" : canonical(v);
  return text.length > 90 ? `${text.slice(0, 87)}...` : text;
};
const TRIGGER_WORDS: Record<string, string> = { segmentId: "its audience", entityType: "its record type", scheduleConfig: "its schedule", skipWhileRunsActive: "whether it skips while runs are active", batchProcessing: "its batch size", dataSource: "where it finds records", signalId: "the signal it listens to" };
const SETTING_WORDS: Record<string, string> = { budget: "its budget", budgetId: "its budget", onNodeFailure: "what it does when a step fails" };

/**
 * What differs between two readings of a workflow, its graph aside (graphChanges reads that). Whether each trigger is
 * running isn't a change here: callers say that in their own words. An audience missing from `before.audiences` was
 * never recorded, so it isn't compared.
 */
export function stateChanges(before: LiveState, after: LiveState): StateChange[] {
  const out: StateChange[] = [];
  const settings = Object.keys(before.settings).filter((k) => !isDeepStrictEqual(set(before.settings[k]), set(after.settings[k])));
  if (settings.length) {
    out.push({ key: "settings", facts: canonical(after.settings), text: `${[...new Set(settings.map((k) => SETTING_WORDS[k] ?? k))].join(" and ")} changed: ${settings.map((k) => `${k} ${short(before.settings[k])} → ${short(after.settings[k])}`).join(", ")}` });
  }
  const now = new Map(after.triggers.map((t) => [t.id, t]));
  for (const was of before.triggers) {
    const t = now.get(was.id);
    if (!t) {
      out.push({ key: `trigger:${was.id}`, facts: "gone", text: `the ${was.type} trigger ${was.id} is gone` });
      continue;
    }
    const a = comparable(was.settings);
    const b = comparable(t.settings);
    const unread = new Set([...(was.unread ?? []), ...(t.unread ?? [])]);
    const keys = COMPARED.filter((k) => !unread.has(k) && !isDeepStrictEqual(a[k], b[k]));
    if (keys.length) out.push({ key: `trigger:${was.id}`, facts: canonical(b), text: `the ${t.type} trigger changed ${keys.map((k) => `${TRIGGER_WORDS[k] ?? k}: ${short(a[k])} → ${short(b[k])}`).join(", ")}` });
  }
  // A trigger can stay on an older version than the published one, or be moved to one.
  for (const t of after.triggers) {
    const was = before.triggers.find((x) => x.id === t.id)?.pinned ?? before.publishedSnapshotId;
    if (t.pinned && t.pinned !== was && t.pinned !== after.publishedSnapshotId) out.push({ key: `pin:${t.id}`, facts: t.pinned, text: `the ${t.type} trigger runs another version of the workflow (${t.pinned})` });
  }
  const known = new Set(before.triggers.map((t) => t.id));
  // Clay keeps a companion next to a trigger that works by hand: nobody added it.
  for (const t of after.triggers) if (!known.has(t.id) && t.type !== "audience_manual") out.push({ key: `trigger:${t.id}`, facts: canonical(comparable(t.settings)), text: `a ${t.type} trigger was added (${t.id}, ${t.status})` });
  for (const [id, was] of Object.entries(before.audiences)) {
    if (!was || !(id in after.audiences)) continue;
    const is = after.audiences[id];
    if (!is) out.push({ key: `audience:${id}`, facts: "gone", text: `the audience "${was.name}" (${id}) no longer exists` });
    else if (canonical(set(was.filter)) !== canonical(set(is.filter))) out.push({ key: `audience:${id}`, facts: canonical(is.filter ?? null), text: `the filter of the audience "${is.name}" (${id}) changed, so it runs on different records` });
  }
  return out;
}

type SnapshotNode = Record<string, unknown> & { id?: string; name?: string };
interface SnapshotGraph {
  nodes: SnapshotNode[];
  edges: unknown[];
}

export function readSnapshotGraph(read: ReadJson, workflowId: string, snapshotId: string): SnapshotGraph {
  return snapshotGraph(read(["workflows", "snapshots", "get", workflowId, snapshotId]), snapshotId);
}

export function snapshotGraph(raw: unknown, snapshotId: string): SnapshotGraph {
  const g = raw as { nodes?: unknown; edges?: unknown } | undefined;
  if (!Array.isArray(g?.nodes) || !g.nodes.every(isObject)) throw new FactoryError(`Clay returned no steps for the published version ${snapshotId}`);
  return { nodes: g.nodes as SnapshotNode[], edges: Array.isArray(g.edges) ? g.edges : [] };
}

/** Where a step sits on the canvas says nothing about what it does. */
const LAYOUT = new Set(["position", "isInitial", "isTerminal", "incomingEdges", "outgoingEdges"]);
const content = (n: SnapshotNode) => Object.fromEntries(Object.entries(n).filter(([k]) => !LAYOUT.has(k)));
const wires = (edges: unknown[]) => new Set(edges.filter(isObject).map((e) => {
  const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = e;
  return canonical(rest);
}));

/** What differs between two published versions, step by step: `Send email (tools)`, `added Slack note`. Empty when only the layout moved. */
export function graphChanges(before: SnapshotGraph, after: SnapshotGraph, reps: NamesRep): string[] {
  const label = (n: SnapshotNode) => `"${n.name || n.id || "a step"}"`;
  const was = new Map(before.nodes.map((n) => [n.id, n]));
  const is = new Map(after.nodes.map((n) => [n.id, n]));
  const out: string[] = [];
  for (const [id, n] of is) {
    const old = was.get(id);
    if (!old) out.push(`${label(n)} was added`);
    else {
      const keys = contentChanges(content(old), content(n), reps);
      if (keys.length) out.push(`${label(n)} changed (${keys.map((k) => k.split(" ")[0]).join(", ")})`);
    }
  }
  for (const [id, n] of was) if (!is.has(id)) out.push(`${label(n)} was removed`);
  const a = wires(before.edges);
  const b = wires(after.edges);
  if ([...a].some((x) => !b.has(x)) || [...b].some((x) => !a.has(x))) out.push("the wiring between steps changed");
  return out;
}

/**
 * The live workflow as Gate B approved it, in the shape Clay's live state is read in: the signed snapshot's triggers
 * with golive.md's edits applied, its settings, and the filters Gate A saved. `gaps` and `gap` say what no record covers,
 * `broken` which record is there and can't be used.
 */
export function approvedState(f: Factory, live: LivePlay): { state: LiveState; gaps: string[] } | { gap: string } | { broken: string } {
  const { snap, problem } = playSnapshot(f, live.play, live.kind === "workflow" ? live.workflowId : undefined);
  const lost = "so its triggers and settings can't be compared with what Gate B approved";
  if (problem) return { broken: `${problem}, ${lost}` };
  if (!snap) return { gap: `it has no signed snapshot (snapshot.json), ${lost}` };
  if (snap.workflowId !== live.workflowId) return { broken: `the signed snapshot names ${snap.workflowId}, not the published ${live.workflowId}, ${lost}` };
  if (!snap.triggerSettings || !snap.workflowSettings) return { gap: `it was built before Greenware recorded trigger settings, ${lost}` };
  const edits = goLiveEdits(f, live.play);
  if (typeof edits === "string") return { broken: `${edits}, ${lost}` };
  const triggers = goLiveTriggers(snap, edits, signedTriggerNames(snap));
  const gaps: string[] = [];
  const setup = loadSetup(f, live.play);
  const audiences: LiveState["audiences"] = {};
  for (const [name, id] of Object.entries(setup?.audiences ?? {})) if (setup!.audienceFilters[name] !== undefined) audiences[id] = { name, filter: setup!.audienceFilters[name] };
  // An audience the plan reuses has no Gate A filter: what Greenware read when the play went live stands in for it.
  const seen = recordedAudiences(playDir(f, live.play));
  for (const a of seen?.error ? [] : (seen?.audiences ?? [])) if (!audiences[a.audienceId] && a.name !== null) audiences[a.audienceId] = { name: a.name, filter: a.filter };
  for (const t of triggers) {
    const id = triggerAudience(t.settings);
    if (id && id !== "ALL" && !audiences[id]) gaps.push(`the filter of the audience ${id} was never recorded, so a change to it can't be seen`);
  }
  return {
    state: {
      workflowId: live.workflowId, name: live.ref, publishedSnapshotId: live.publishedSnapshotId, settings: snap.workflowSettings,
      triggers: triggers.map((t) => ({ id: t.id, type: t.type, status: "live", settings: comparable(t.settings) })), audiences,
    },
    gaps,
  };
}
