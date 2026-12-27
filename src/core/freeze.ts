import { writeSignedRecord } from "./artifacts.ts";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clayx, factoryAudiences, throwIfClayUnavailable } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { canonical } from "./integrity.ts";
import { edgesFingerprint, matchesEdges, matchesFingerprint, recordedFingerprint } from "./graph-diff.ts";
import { nodeFacts, stepsBefore } from "./golive.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import type { SetupRecord, SnapshotRecord } from "./schemas.ts";
import { keepFilter, keptAt, sameAsKept } from "./kept-filter.ts";
import { printable } from "./printable.ts";
import { changedSettings, recordTrigger } from "./trigger-record.ts";
import { fieldKey } from "./field-budget.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { leftSinceBuild } from "./play-reps.ts";
import { suppressionListDrift } from "./suppression.ts";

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
  /** The graph as Clay answered it, for the committed record of what was built (core/built-graph.ts). */
  graph: Settings;
}

/** Fields Clay recomputes or rotates; they say nothing about how the trigger behaves. */
const VOLATILE = new Set(["updatedAt", "createdAt", "lastRunAt", "lastTriggeredAt", "webhookUrl", "outputSchema"]);

/** The workflow-level settings Build may set with `workflows update`: what it spends from and how a failed step behaves. */
const WORKFLOW_SETTINGS = ["budget", "budgetId", "onNodeFailure"];

/** The pseudo-node that fingerprints the graph's wiring. */
const EDGES = "(edges)";

function reader(f: Factory, ref: PlayRef, stage: ReadStage) {
  const play = loadPlay(f, ref);
  return (args: string[]) => {
    const r = clayx(args, { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
    // Build's checks block the stage when Clay is unreachable instead of scoring the agent's draft as wrong.
    if (stage === "build" && r.exitCode !== 0) throwIfClayUnavailable(r);
    return r;
  };
}

/** The draft's trigger settings (`triggers get` for each trigger in the graph) and a fingerprint of every node and edge. A string is the reason a read failed. */
export function readDraftFreeze(f: Factory, ref: PlayRef, workflowId: string, stage: ReadStage): DraftFreeze | string {
  const read = reader(f, ref, stage);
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
  return { triggerSettings, triggerHashes, rawTriggers, workflowSettings, draftNodes, graph: body as Settings };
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

/** The one way out for a play whose records predate the draft freeze: Build runs once more and records them. */
function recordCommand(f: Factory, ref: PlayRef, stage: "publish" | "human"): string {
  const play = refString(loadPlay(f, ref));
  return stage === "publish" ? `gw reopen ${play} --gate B --comment "record the draft freeze"` : `gw reject ${play} --gate B --to build --comment "record the draft freeze"`;
}

/** How a drifted Gate A cut is named, so callers can tell a person's restore from a draft change that needs Build. */
export const CUT_DRIFT = "no longer matches the cut Gate A approved";

/** True when every drift is a changed Gate A cut: no stage may restore those, so the remedy is a person's, then a retry. */
export function onlyCutDrift(drift: string[]): boolean {
  return drift.length > 0 && drift.every((d) => d.includes(CUT_DRIFT));
}

/** Whether `live` is the filter Gate A approved for this audience, compared on the raw values. */
export const isApprovedFilter = (root: string, setup: SetupRecord, key: string, live: unknown): boolean => sameAsKept(root, { shown: setup.audienceFilters[key], hash: setup.audienceFilterHashes?.[key] }, live);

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

/** Everything about the reviewed draft that a snapshot id can't show: the Gate A cuts and the trigger settings recorded at Build. */
export function draftDrift(f: Factory, ref: PlayRef, stage: "publish" | "human", snap = snapshotOf(f, ref)): string[] {
  if (!snap) return ["snapshot.json is missing or was not written by the engine"];
  const errors = audienceFilterDrift(f, ref, stage);
  for (const name of suppressionListDrift(f, ref, snap.suppressionHashes)) {
    errors.push(`suppression list "${name}" changed after Build (the draft still holds the earlier list); reject to Build to rebuild with the updated list: gw reject ${refString(ref)} --gate B --to build --comment "rebuild with updated ${name} suppression list"`);
  }
  // Any other change to the rep list is only said: the draft keeps working with the list it was built and tested with.
  const left = leftSinceBuild(f, ref, snap.repsHash, stage);
  if (left) errors.push(left);
  if (!snap.triggerSettings || !snap.workflowSettings) return [...errors, `snapshot.json records no trigger or workflow settings (it predates the draft freeze); Build records them on its next run: ${recordCommand(f, ref, stage)}`];
  const live = readDraftFreeze(f, ref, snap.workflowId, stage);
  if (typeof live === "string") return [...errors, live];
  return [...errors, ...triggerDrift(f.root, snap, live.rawTriggers).map((d) => d.text), ...workflowDrift(snap.workflowSettings, live.workflowSettings)];
}

/**
 * True while a play still holds records from before the draft freeze. Build's next run is then a re-record, not a
 * fix, so it needs no draft change to pass.
 */
export function needsFreezeRecord(f: Factory, ref: PlayRef): boolean {
  const snap = snapshotOf(f, ref);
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
