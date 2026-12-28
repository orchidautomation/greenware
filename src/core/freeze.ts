import { writeSignedRecord } from "./artifacts.ts";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clayx, factoryAudiences, throwIfClayUnavailable } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { canonical } from "./integrity.ts";
import { edgesFingerprint, matchesEdges, matchesFingerprint, recordedFingerprint } from "./graph-diff.ts";
import { goLiveEdits, nodeFacts, stepsBefore } from "./golive.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { draftParts } from "./draft-parts.ts";
import type { DraftParts, SetupRecord, SnapshotRecord } from "./schemas.ts";
import { keepFilter, keptAt, sameAsKept } from "./kept-filter.ts";
import { printable } from "./printable.ts";
import { changedSettings, recordTrigger } from "./trigger-record.ts";
import { fieldKey } from "./field-budget.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { readSnapshot, snapshotOf } from "./snapshot.ts";
import { calledVersions, withOutputs } from "./list-reads.ts";
import { leftSinceBuild } from "./play-reps.ts";
import { suppressionListDrift } from "./suppression.ts";
import { idleLists, listEdits, listVerdicts, specLists, type StepLists, stepLists, uncheckedNow } from "./held-lists.ts";

/**
 * The reviewed draft stays frozen from Gate A to Publish. Live Clay takes no snapshot for a settings-only
 * trigger edit and a saved audience's filter is not part of a workflow snapshot, so the snapshot id alone
 * can't show either change. The engine records both (setup.json for the Gate A cuts, snapshot.json for the
 * trigger settings) and re-reads them at Gate B and Publish.
 */

type Settings = Record<string, unknown>;
type Fingerprints = NonNullable<SnapshotRecord["draftNodes"]>;
type ReadStage = "build" | "publish" | "human";

export interface DraftFreeze {
  /** What snapshot.json keeps: the settings a person may read, and keyed hashes of the ones Clay has. */
  triggerSettings: Record<string, Settings>;
  triggerHashes: Record<string, Record<string, string>>;
  /** The settings as Clay answered them. Never written to a file git keeps. */
  rawTriggers: Record<string, Settings>;
  workflowSettings: Settings;
  draftNodes: Fingerprints;
  /** The same draft by its parts, to say what is different by name. */
  parts: DraftParts;
  /** The graph as Clay answered it: for the committed record of what was built (core/built-graph.ts), and to judge its opt-out lists. */
  graph: Settings;
}

/** Fields Clay recomputes or rotates; they say nothing about how the trigger behaves. */
const VOLATILE = new Set(["updatedAt", "createdAt", "lastRunAt", "lastTriggeredAt", "webhookUrl", "outputSchema"]);

/** The workflow-level settings Build may set with `workflows update`: what it spends from and how a failed step behaves. */
const WORKFLOW_SETTINGS = ["budget", "budgetId", "onNodeFailure"];

/** The pseudo-node that fingerprints the graph's wiring. */
const EDGES = "(edges)";

function reader(f: Factory, ref: PlayRef, stage: ReadStage, mustAnswer = stage === "build") {
  const play = loadPlay(f, ref);
  return (args: string[]) => {
    const r = clayx(args, { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
    // Build's checks block the stage when Clay is unreachable instead of scoring the agent's draft as wrong.
    if (mustAnswer && r.exitCode !== 0) throwIfClayUnavailable(r);
    return r;
  };
}

/** The draft's trigger settings (`triggers get` for each trigger in the graph) and a fingerprint of every node and edge. A string is the reason a read failed; with `mustAnswer`, a Clay that can't be reached throws instead. */
export function readDraftFreeze(f: Factory, ref: PlayRef, workflowId: string, stage: ReadStage, mustAnswer?: boolean): DraftFreeze | string {
  const read = reader(f, ref, stage, mustAnswer);
  const graph = read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  const body = graph.json as { summary?: { triggers?: { id?: unknown }[]; edges?: unknown }; nodes?: { id?: unknown; nodeId?: unknown; name?: unknown }[] } | undefined;
  if (graph.exitCode !== 0 || !Array.isArray(body?.summary?.triggers) || !Array.isArray(body.nodes)) {
    return `Cannot read the draft's graph and triggers to record or compare them (graph get exit ${graph.exitCode})`;
  }
  const workflow = read(["workflows", "get", workflowId]);
  if (workflow.exitCode !== 0 || !workflow.json || typeof workflow.json !== "object") return `Cannot read the workflow's budget and failure handling (workflows get exit ${workflow.exitCode})`;
  const workflowSettings = Object.fromEntries(WORKFLOW_SETTINGS.map((key) => [key, (workflow.json as Settings)[key] ?? null]));
  const draftNodes: Fingerprints = {};
  const before = stepsBefore(body.nodes, body.summary?.edges);
  for (const node of body.nodes) {
    const id = node.id ?? node.nodeId;
    if (typeof id !== "string") return "Cannot fingerprint a draft node without an id";
    // On content: a re-created edge or a recent run's output paths are not a change to the draft (GitHub #163).
    // What the node is (type and tools) rides along so Gate B can label go-live edits one-way or two-way (ORCHID-337).
    draftNodes[id] = { name: typeof node.name === "string" ? node.name : "", hash: recordedFingerprint(f.root, node as Record<string, unknown>), ...nodeFacts(node as Record<string, unknown>), ...(before ? { from: before.get(id) ?? [] } : {}) };
  }
  draftNodes[EDGES] = { name: "edges", hash: edgesFingerprint(f.root, body.summary?.edges) };
  const rawTriggers: Record<string, Settings> = {};
  const triggerSettings: Record<string, Settings> = {};
  const triggerHashes: Record<string, Record<string, string>> = {};
  for (const { id } of body.summary.triggers) {
    if (typeof id !== "string") return "Cannot read a trigger without an id";
    const trigger = read(["workflows", "triggers", "get", id]);
    if (trigger.exitCode !== 0 || !trigger.json || typeof trigger.json !== "object") return `Cannot read trigger ${id}'s settings (triggers get exit ${trigger.exitCode})`;
    rawTriggers[id] = Object.fromEntries(Object.entries(trigger.json as Settings).filter(([key]) => !VOLATILE.has(key)));
    ({ settings: triggerSettings[id], hashes: triggerHashes[id] } = recordTrigger(f.root, id, rawTriggers[id]));
  }
  return { triggerSettings, triggerHashes, rawTriggers, workflowSettings, draftNodes, parts: draftParts(f.root, body, rawTriggers, workflowSettings), graph: body as Settings };
}

function short(value: unknown): string {
  const text = value === undefined ? "(unset)" : canonical(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

type TriggerSnapshot = Pick<SnapshotRecord, "triggerSettings" | "triggerHashes">;

/** What differs between the settings recorded at Build and the live triggers, decided on the raw values. */
function triggerDrift(root: string, recorded: TriggerSnapshot, live: Record<string, Settings>): Array<{ id: string; text: string }> {
  const drift: Array<{ id: string; text: string }> = [];
  for (const [id, was] of Object.entries(recorded.triggerSettings ?? {})) {
    const now = live[id];
    if (!now) {
      drift.push({ id, text: `trigger ${id} was removed after Build` });
      continue;
    }
    const changed = changedSettings(root, id, { settings: was, hashes: recorded.triggerHashes?.[id] }, now);
    if (changed.length) drift.push({ id, text: `trigger ${id} changed after Build: ${changed.map((c) => c.text).join(", ")}` });
  }
  for (const id of Object.keys(live)) if (!recorded.triggerSettings?.[id]) drift.push({ id, text: `trigger ${id} was added after Build` });
  return drift;
}

/** Whether the draft Build just read is the one it recorded before: the same nodes, wiring, triggers and workflow settings, whichever way the older record kept them. */
export function sameDraft(root: string, before: SnapshotRecord, now: DraftFreeze): boolean {
  const recorded = before.draftNodes ?? {};
  const nodes = new Map(((now.graph.nodes ?? []) as Settings[]).map((n) => [String(n.id ?? n.nodeId), n]));
  const { [EDGES]: edges, ...rest } = recorded;
  return Object.keys(rest).length === nodes.size
    && Object.entries(rest).every(([id, was]) => nodes.has(id) && matchesFingerprint(root, was.hash, nodes.get(id)!))
    && edges !== undefined && matchesEdges(root, edges.hash, (now.graph.summary as { edges?: unknown } | undefined)?.edges)
    && before.triggerSettings !== undefined && !triggerDrift(root, before, now.rawTriggers).length
    && canonical(before.workflowSettings ?? null) === canonical(now.workflowSettings);
}

/** What differs between the workflow settings recorded at Build and the live workflow. */
function workflowDrift(recorded: Settings, live: Settings): string[] {
  const changed = [...new Set([...Object.keys(recorded), ...Object.keys(live)])].filter((key) => !isDeepStrictEqual(recorded[key], live[key]));
  return changed.length ? [`the workflow's settings changed after Build: ${changed.map((key) => `${key} ${short(recorded[key])} → ${short(live[key])}`).join(", ")}`] : [];
}

/** The command that sends a built play back to Build from where it is: Gate B, or Publish. */
export function rebuildCommand(f: Factory, ref: PlayRef, stage: "publish" | "human", comment: string): string {
  const play = loadPlay(f, ref);
  // Only a workflow's rejection takes --to; any other goes back to Build by itself.
  return stage === "publish" ? `gw reopen ${refString(play)} --gate B --comment "${comment}"` : `gw reject ${refString(play)} --gate B${play.deliverable === "workflow" ? " --to build" : ""} --comment "${comment}"`;
}

/** The one way out for a play whose records predate the draft freeze: Build runs once more and records them. */
const recordCommand = (f: Factory, ref: PlayRef, stage: "publish" | "human") => rebuildCommand(f, ref, stage, "record the draft freeze");

/** The opt-out lists of a draft, against the ones saved now. */
export interface DraftLists {
  /** Held in another version than the one saved now, each with the way back. */
  old: string[];
  /** Steps that leave nobody out as they are built, in a draft whose Build didn't check for that. */
  idle?: string[];
  /** Why the steps of a draft without a full record couldn't be read. Nothing goes live on it, and it is no reason to turn anything down. */
  unread?: string;
  /** Why some aren't known: a person answers for it at Gate B. */
  unknown: string[];
}

/**
 * Opt-out lists the draft holds in another version than the one saved now, and the ones nobody can tell. A draft built
 * before Build recorded every list its steps hold has them read from its steps instead: the same as saved is fine, an old
 * one goes back to Build, which records them. `made`: the workflow Clay made of a function, read in place of the draft it left.
 */
export function draftLists(f: Factory, ref: PlayRef, stage: "publish" | "human", snap: SnapshotRecord, made?: string): DraftLists {
  const unrecorded = snap.suppressionFrom !== "steps" || !snap.suppressionHashes;
  const idle: string[] = [];
  let held: StepLists = { hashes: snap.suppressionHashes ?? {}, unknown: uncheckedNow(f, ref.client, snap) };
  if (unrecorded) {
    const graph = reader(f, ref, stage)(["workflows", "graph", "get", made ?? snap.workflowId, "--mode", "full"]);
    if (graph.exitCode !== 0) return { old: [], unknown: [], unread: `cannot read which opt-out lists this ${snap.functionTarget ? "function" : "workflow"} holds, which its Build didn't record (graph get exit ${graph.exitCode})` };
    if (!made) idle.push(...idleLists(graph.json, snap.functionTarget?.nodeIds, snap.functionTarget ? specLists(f, ref).callers : []));
    const steps = stepLists(f, ref.client, [graph.json], made ? undefined : snap.functionTarget?.nodeIds);
    held = { hashes: { ...held.hashes, ...steps.hashes }, unknown: uncheckedNow(f, ref.client, { uncheckedLists: steps.unknown, uncheckedUnnamed: steps.unnamed }) };
  }
  const old = suppressionListDrift(f, ref, held.hashes).map((name) => `suppression list "${name}" changed after Build (the draft still holds the earlier list)${made ? "" : `; Build puts the updated list in${unrecorded ? ", and records it from now on" : ""}: ${rebuildCommand(f, ref, stage, `rebuild with updated ${name} suppression list`)}`}`);
  return { old, unknown: held.unknown, ...(idle.length ? { idle } : {}) };
}

/** How a drifted Gate A cut is named, so callers can tell a person's restore from a draft change that needs Build. */
export const CUT_DRIFT = "no longer matches the cut Gate A approved";

/** True when every drift is a changed Gate A cut: no stage may restore those, so the remedy is a person's, then a retry. */
export function onlyCutDrift(drift: string[]): boolean {
  return drift.length > 0 && drift.every((d) => d.includes(CUT_DRIFT));
}

/** Whether `live` is the filter Gate A approved for this audience, compared on the raw values. */
export const isApprovedFilter = (root: string, setup: SetupRecord, key: string, live: unknown): boolean => sameAsKept(root, { shown: setup.audienceFilters[key], hash: setup.audienceFilterHashes?.[key] }, live);
/** How a draft is named that an earlier gw built with a list step that leaves nobody out: nothing of it changed. */
const LISTS_IDLE = "an earlier gw built this draft, and this one needs its opt-out list step to leave people out";
/** How it is named that the go-live edits decide otherwise about a list than what a person was shown. */
const LISTS_LIVE = "what would go live no longer leaves out the people it did when it was built";
/** True when nothing about the draft in Clay changed: it goes back for its opt-out lists, and each reason says how. */
export const onlyListFix = (drift: string[]): boolean => drift.length > 0 && drift.every((d) => d.startsWith(LISTS_IDLE) || d.startsWith(LISTS_LIVE));

/** What goes live, by the draft as Clay holds it now with the go-live edits applied: a list Gate B says it applies still stops everyone on it. */
function listsGoingLive(f: Factory, ref: PlayRef, stage: "publish" | "human", snap: SnapshotRecord, graph: unknown): string[] {
  const members = snap.functionTarget?.nodeIds;
  const edits = members ? [] : goLiveEdits(f, ref);
  const read = reader(f, ref, stage);
  if (typeof edits === "string") return []; // Gate B and Publish both refuse those first
  const { applied, onlyChecked } = listVerdicts(members ? withOutputs(read, snap.workflowId, graph) : graph, edits, members, members ? specLists(f, ref).callers : [], calledVersions(read));
  const lost = Object.keys(snap.appliedLists ?? {}).filter((name) => !Object.hasOwn(applied, name)).map((name) => `the opt-out list "${name}" was applied. ${onlyChecked[name]?.why ?? "No step holds it now"}. Build checks it again: ${rebuildCommand(f, ref, stage, "check the opt-out lists again")}`);
  return [...listEdits(ref, graph, edits, members), ...lost].map((why) => `${LISTS_LIVE}: ${why}`);
}

/** The saved cuts Gate A approved, re-read from Clay: any filter that no longer matches setup.json. */
export function audienceFilterDrift(f: Factory, ref: PlayRef, stage: "publish" | "human"): string[] {
  const setup = loadSetup(f, ref);
  if (!setup) return [];
  const read = reader(f, ref, stage);
  const errors: string[] = [];
  for (const [key, id] of Object.entries(setup.audiences)) {
    const approved = setup.audienceFilters[key];
    if (approved === undefined) {
      errors.push(`setup.json has no recorded filter for ${key} (it predates the draft freeze); Build records it on its next run: ${recordCommand(f, ref, stage)}`);
      continue;
    }
    const live = read(["audiences", "get", id]);
    if (live.exitCode !== 0) errors.push(`cannot read audience ${key} (${id}) to compare its filter (exit ${live.exitCode})`);
    else if (!isApprovedFilter(f.root, setup, key, (live.json as { filter?: unknown } | undefined)?.filter)) {
      // Build and Verify may not change a Gate A cut (clayx refuses --filter on it), so the remedy is a person's.
      const hash = setup.audienceFilterHashes?.[key];
      // The message is kept in the play's history, so a filter with opt-outs in it is named by its file.
      const file = hash && printable(keptAt(f.root, hash));
      const filter = file ? "'<filter-json>'" : `'${canonical(approved).replace(/'/g, "'\\''")}'`;
      // \`gw clay\` changes only audiences this factory created: any other one a person restores in Clay.
      const own = factoryAudiences(f, loadClient(f, ref.client)).some((a) => a.id === id);
      const restore = own ? `with \`gw clay --client ${ref.client} audiences update ${id} --filter ${filter}\`${file ? `, the filter being the text of ${file}` : ""}` : `in Clay, to ${file ? `the filter in ${file}` : filter}`;
      errors.push(`the filter of ${key} (${id}) ${CUT_DRIFT}; no stage may change it, so a person restores it ${restore}, or reopens Gate A (\`gw reopen ${refString(ref)} --gate A\`) to approve a new cut`);
    }
  }
  return errors;
}

/** Clay didn't show a part of the draft: nothing is known to have changed, and Build can't put it right. */
export class DraftUnread extends FactoryError {}

/**
 * Everything about the reviewed draft that a snapshot id can't show: the Gate A cuts and the trigger settings recorded at
 * Build. Throws DraftUnread when nothing differs in what was read, and something couldn't be.
 */
export function draftDrift(f: Factory, ref: PlayRef, stage: "publish" | "human", snap = snapshotOf(f, ref), lists = true): string[] {
  const drift = readDrift(f, ref, stage, snap, lists);
  if (!drift.length || !drift.every(readFailed)) return drift;
  throw notRead(ref, stage, drift.join("; "));
}

/** Clay's "no such thing" (exit 6) is an answer: what was deleted doesn't come back with another try. */
export const readFailed = (why: string): boolean => /^cannot read /i.test(why) && !why.includes("exit 6)");

const notRead = (ref: PlayRef, stage: "publish" | "human", why: string) =>
  new DraftUnread(`${why}. Nothing is known to have changed. Try again once Clay answers: ${stage === "publish" ? `gw retry ${refString(ref)}` : `gw approve ${refString(ref)} --gate B`}`);

/** Why some of the draft's lists aren't known, for a person to answer. Throws DraftUnread when its steps couldn't be read: that is no answer. */
export function unknownLists(f: Factory, ref: PlayRef, stage: "publish" | "human", snap: SnapshotRecord): string[] {
  const { unknown, unread } = draftLists(f, ref, stage, snap);
  if (unread) throw notRead(ref, stage, unread);
  return unknown;
}

function readDrift(f: Factory, ref: PlayRef, stage: "publish" | "human", snap: SnapshotRecord | null, lists: boolean): string[] {
  if (!snap) return ["snapshot.json is missing or was not written by the engine"];
  const errors = audienceFilterDrift(f, ref, stage);
  if (lists) {
    const held = draftLists(f, ref, stage, snap);
    errors.push(...held.old, ...(held.idle?.length ? [`${LISTS_IDLE}: ${held.idle.join("; ")}. Send it back: ${rebuildCommand(f, ref, stage, "make the opt-out list step leave people out")}. Build and Verify then run again, which may use credits`] : []), ...(held.unread ? [held.unread] : []));
  }
  // Any other change to the rep list is only said: the draft keeps working with the list it was built and tested with.
  const left = leftSinceBuild(f, ref, snap.repsHash, stage);
  if (left) errors.push(left);
  if (!snap.triggerSettings || !snap.workflowSettings) return [...errors, `snapshot.json records no trigger or workflow settings (it predates the draft freeze); Build records them on its next run: ${recordCommand(f, ref, stage)}`];
  const live = readDraftFreeze(f, ref, snap.workflowId, stage);
  if (typeof live === "string") return [...errors, live];
  if (lists) errors.push(...listsGoingLive(f, ref, stage, snap, live.graph));
  return [...errors, ...triggerDrift(f.root, snap, live.rawTriggers).map((d) => d.text), ...workflowDrift(snap.workflowSettings, live.workflowSettings)];
}

/**
 * True while a play still holds records from before the draft freeze. Build's next run is then a re-record, not a
 * fix, so it needs no draft change to pass.
 */
export function needsFreezeRecord(f: Factory, ref: PlayRef): boolean {
  // One that isn't this play's draft is recorded again too.
  const { snap } = readSnapshot(f, ref);
  const setup = loadSetup(f, ref);
  return !snap?.triggerSettings || !snap.workflowSettings || Object.keys(setup?.audiences ?? {}).some((key) => setup!.audienceFilters[key] === undefined);
}

/**
 * Records the live filter of each Gate A audience that setup.json holds none for (a play from before the freeze).
 * Build can't change those filters, so what Clay holds now is what Gate A approved. A recorded filter is never overwritten.
 */
export function recordMissingAudienceFilters(f: Factory, ref: PlayRef): string | null {
  const setup = loadSetup(f, ref);
  if (!setup) return null;
  const missing = Object.entries(setup.audiences).filter(([key]) => setup.audienceFilters[key] === undefined);
  if (!missing.length) return null;
  const read = reader(f, ref, "build");
  const leavesOut = new Set((loadPrereqs(playDir(f, ref))?.audiences ?? []).filter((a) => a.role === "suppression").flatMap((a) => [a.name, fieldKey(a.entityType, a.name)]));
  const audienceFilters = { ...setup.audienceFilters };
  const audienceFilterHashes = { ...setup.audienceFilterHashes };
  for (const [key, id] of missing) {
    const live = read(["audiences", "get", id]);
    const filter = (live.json as { filter?: unknown } | undefined)?.filter;
    if (live.exitCode !== 0 || !filter || typeof filter !== "object") return `Cannot read audience ${key} (${id}) to record its filter (audiences get exit ${live.exitCode})`;
    const kept = keepFilter(f.root, filter, leavesOut.has(key));
    audienceFilters[key] = kept.shown;
    if (kept.hash) audienceFilterHashes[key] = kept.hash;
  }
  const { mac: _mac, ...record } = setup as typeof setup & { mac?: string };
  writeSignedRecord(f, join(playDir(f, ref), "setup.json"), "setup.json", { ...record, audienceFilters, ...(Object.keys(audienceFilterHashes).length ? { audienceFilterHashes } : {}) } as unknown as Record<string, unknown>);
  return null;
}
