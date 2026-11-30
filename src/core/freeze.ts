import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clayx, throwIfClayUnavailable } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { signRecord } from "./integrity.ts";
import { writeJson } from "./fsutil.ts";
import type { SnapshotRecord } from "./schemas.ts";
import { loadSetup } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * The reviewed draft stays frozen from Gate A to Publish. Live Clay takes no snapshot for a settings-only
 * trigger edit and a saved audience's filter is not part of a workflow snapshot, so the snapshot id alone
 * can't show either change. The engine records both (setup.json for the Gate A cuts, snapshot.json for the
 * trigger settings) and re-reads them at Gate B and Publish.
 */

/** The go-live edits Gate A approved; the go-live pass may change only what this file names. */
export const GOLIVE_FILE = "golive.md";

type Settings = Record<string, unknown>;
type Fingerprints = NonNullable<SnapshotRecord["draftNodes"]>;
type ReadStage = "build" | "publish" | "human";

export interface DraftFreeze {
  triggerSettings: Record<string, Settings>;
  workflowSettings: Settings;
  draftNodes: Fingerprints;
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
  for (const node of body.nodes) {
    const id = node.id ?? node.nodeId;
    if (typeof id !== "string") return "Cannot fingerprint a draft node without an id";
    draftNodes[id] = { name: typeof node.name === "string" ? node.name : "", hash: sha256([canonical(node)]) };
  }
  draftNodes[EDGES] = { name: "edges", hash: sha256([canonical(body.summary?.edges ?? null)]) };
  const triggerSettings: Record<string, Settings> = {};
  for (const { id } of body.summary.triggers) {
    if (typeof id !== "string") return "Cannot read a trigger without an id";
    const trigger = read(["workflows", "triggers", "get", id]);
    if (trigger.exitCode !== 0 || !trigger.json || typeof trigger.json !== "object") return `Cannot read trigger ${id}'s settings (triggers get exit ${trigger.exitCode})`;
    triggerSettings[id] = Object.fromEntries(Object.entries(trigger.json as Settings).filter(([key]) => !VOLATILE.has(key)));
  }
  return { triggerSettings, workflowSettings, draftNodes };
}

function short(value: unknown): string {
  const text = value === undefined ? "(unset)" : canonical(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** What differs between the settings recorded at Build and the live triggers. */
function triggerDrift(recorded: Record<string, Settings>, live: Record<string, Settings>): Array<{ id: string; text: string }> {
  const drift: Array<{ id: string; text: string }> = [];
  for (const [id, was] of Object.entries(recorded)) {
    const now = live[id];
    if (!now) {
      drift.push({ id, text: `trigger ${id} was removed after Build` });
      continue;
    }
    const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((key) => !isDeepStrictEqual(was[key], now[key]));
    if (changed.length) drift.push({ id, text: `trigger ${id} changed after Build: ${changed.map((key) => `${key} ${short(was[key])} → ${short(now[key])}`).join(", ")}` });
  }
  for (const id of Object.keys(live)) if (!recorded[id]) drift.push({ id, text: `trigger ${id} was added after Build` });
  return drift;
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
    else if (canonical((live.json as { filter?: unknown } | undefined)?.filter ?? null) !== canonical(approved)) {
      // Build and Verify may not change a Gate A cut (clayx refuses --filter on it), so the remedy is a person's.
      const filter = `'${canonical(approved).replace(/'/g, "'\\''")}'`;
      errors.push(`the filter of ${key} (${id}) ${CUT_DRIFT}; no stage may change it, so a person restores it with \`gw clay --client ${ref.client} audiences update ${id} --filter ${filter}\`, or reopens Gate A (\`gw reopen ${refString(ref)} --gate A\`) to approve a new cut`);
    }
  }
  return errors;
}

/** Everything about the reviewed draft that a snapshot id can't show: the Gate A cuts and the trigger settings recorded at Build. */
export function draftDrift(f: Factory, ref: PlayRef, stage: "publish" | "human", snap = snapshotOf(f, ref)): string[] {
  if (!snap) return ["snapshot.json is missing or was not written by the engine"];
  const errors = audienceFilterDrift(f, ref, stage);
  if (!snap.triggerSettings || !snap.workflowSettings) return [...errors, `snapshot.json records no trigger or workflow settings (it predates the draft freeze); Build records them on its next run: ${recordCommand(f, ref, stage)}`];
  const live = readDraftFreeze(f, ref, snap.workflowId, stage);
  if (typeof live === "string") return [...errors, live];
  return [...errors, ...triggerDrift(snap.triggerSettings, live.triggerSettings).map((d) => d.text), ...workflowDrift(snap.workflowSettings, live.workflowSettings)];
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
  const audienceFilters = { ...setup.audienceFilters };
  for (const [key, id] of missing) {
    const live = read(["audiences", "get", id]);
    const filter = (live.json as { filter?: unknown } | undefined)?.filter;
    if (live.exitCode !== 0 || !filter || typeof filter !== "object") return `Cannot read audience ${key} (${id}) to record its filter (audiences get exit ${live.exitCode})`;
    audienceFilters[key] = filter;
  }
  const { mac: _mac, ...record } = setup as typeof setup & { mac?: string };
  writeJson(join(playDir(f, ref), "setup.json"), signRecord(f.root, { ...record, audienceFilters } as unknown as Record<string, unknown>));
  return null;
}

/**
 * The go-live pass applies exactly golive.md. Every node and trigger that differs from the tested draft must be
 * named in golive.md, the wiring may not change, and no node may be added or removed. Without a baseline (a
 * play that was mid go-live when it upgraded) nothing is compared.
 */
export function goLiveDiff(
  tested: { draftNodes?: Fingerprints; triggerSettings?: Record<string, Settings>; workflowSettings?: Settings },
  now: DraftFreeze,
  golive: string,
): string[] {
  if (!tested.draftNodes) return [];
  const named = (id: string, name: string) => golive.includes(id) || (name.length > 0 && golive.includes(name));
  const errors: string[] = [];
  for (const [id, node] of Object.entries(now.draftNodes)) {
    const before = tested.draftNodes[id];
    if (!before) errors.push(`go-live added node ${id} (${node.name}); golive.md may only edit existing nodes`);
    else if (before.hash !== node.hash && id === EDGES) errors.push("go-live changed the graph's edges; golive.md edits node fields, not wiring");
    else if (before.hash !== node.hash && !named(id, node.name || before.name)) errors.push(`go-live changed node ${id} (${node.name}), which golive.md does not name`);
  }
  for (const [id, node] of Object.entries(tested.draftNodes)) if (!now.draftNodes[id]) errors.push(`go-live removed node ${id} (${node.name}); golive.md may only edit existing nodes`);
  for (const { id, text } of triggerDrift(tested.triggerSettings ?? {}, now.triggerSettings)) {
    if (!golive.includes(id)) errors.push(`go-live: ${text}, and golive.md does not name trigger ${id}`);
  }
  const squash = (text: string) => text.toLowerCase().replace(/[^a-z]/g, "");
  for (const key of WORKFLOW_SETTINGS) {
    if (tested.workflowSettings && !isDeepStrictEqual(tested.workflowSettings[key], now.workflowSettings[key]) && !squash(golive).includes(squash(key))) {
      errors.push(`go-live changed the workflow's ${key} (${short(tested.workflowSettings[key])} → ${short(now.workflowSettings[key])}), and golive.md does not name it`);
    }
  }
  return errors;
}
