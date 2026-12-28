import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { decideConfirmed as decideGate, decideShown } from "./helpers.ts";
import { liveSiblingsAtGateB } from "../src/core/live-workflows.ts";
import { signRecord } from "../src/core/integrity.ts";
import type { Machine } from "../src/core/notice-channels.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { SnapshotRecord } from "../src/core/schemas.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";

/**
 * Twin fixtures for what happens to a workflow after Greenware publishes it (ORCHID-280): runs that fail, a
 * workflow someone unpublished or paused, a draft edited and republished in Clay, runs that cost more than the
 * estimate, a schedule that stopped firing. Each edits the twin's saved state the way live Clay would change.
 */

const scripted = new ScriptedRunner("lookalikes");

/** Drive the scripted lookalikes play through both gates to a published workflow on the twin. */
export async function publishedPlay(f: Factory, id = "lookalikes"): Promise<{ ref: PlayRef; workflowId: string; publishedSnapshotId: string; publishedAt: string }> {
  const ref = createPlay(f, "acme", "lookalikes off last 45 days of closed-won", { id });
  await advance(f, ref, { runner: scripted });
  acceptAllDefaults(f, ref);
  await advance(f, ref, { runner: scripted });
  decideGate(f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  await advance(f, ref, { runner: scripted });
  // A second published play of the same job would stay live next to the first: keep both, as a person can.
  const ackLive = liveSiblingsAtGateB(f, ref).map((s) => s.id);
  decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true, ...(ackLive.length ? { ackLive } : {}) });
  const play = await advance(f, ref, { runner: scripted });
  if (play.status !== "done") throw new Error(`expected the play to publish, got ${play.stage}/${play.status}: ${play.statusMessage}`);
  const pub = JSON.parse(readFileSync(join(playDir(f, ref), "published.json"), "utf8")) as { workflowId: string; publishedSnapshotId: string; publishedAt: string };
  return { ref, ...pub };
}

const statePath = (f: Factory) => join(f.root, ".greenware", "twin", "state.json");
type State = {
  seq: number;
  workflows: Record<string, { publishedSnapshotId: string | null; snapshots: Array<{ id: string; hash: string; createdAt: string; nodeCount: number; edgeCount: number }>; triggers: Array<{ id: string; triggerType: string; status: string; settings: Record<string, unknown> }> }>;
  runs: Record<string, Record<string, unknown>>;
};

function edit(f: Factory, fn: (s: State) => void): void {
  const s = JSON.parse(readFileSync(statePath(f), "utf8")) as State;
  fn(s);
  writeFileSync(statePath(f), JSON.stringify(s, null, 2));
}

/** Live runs of the published workflow, oldest first (the twin lists the last one added first). */
export function addRuns(f: Factory, workflowId: string, runs: Array<{ status: "completed" | "failed"; credits?: number; at?: string }>): string[] {
  const ids: string[] = [];
  edit(f, (s) => {
    const snap = s.workflows[workflowId]!.publishedSnapshotId ?? "snap_none";
    for (const r of runs) {
      s.seq += 1;
      const id = `wfr_live${s.seq}`;
      ids.push(id);
      s.runs[id] = {
        id, workflowId, rowId: "live", snapshotId: snap, startedAt: r.at ?? new Date(Date.now() + s.seq).toISOString(), status: r.status,
        ...(r.status === "failed" ? { error: "Provider returned 500" } : {}), dataCreditsUsed: r.credits ?? 0, actionCreditsUsed: 0,
      };
    }
  });
  return ids;
}

/** Someone unpublished it in Clay. */
export function unpublish(f: Factory, workflowId: string): void {
  edit(f, (s) => {
    s.workflows[workflowId]!.publishedSnapshotId = null;
  });
}

/** Someone paused every trigger in Clay. */
export function pauseTriggers(f: Factory, workflowId: string): void {
  edit(f, (s) => {
    for (const t of s.workflows[workflowId]!.triggers) t.status = "paused";
  });
}

/** Someone edited the draft in Clay and published that: a new snapshot is live. */
export function republishEdited(f: Factory, workflowId: string): string {
  let id = "";
  edit(f, (s) => {
    const w = s.workflows[workflowId]!;
    s.seq += 1;
    id = `snap_twin${s.seq}`;
    w.snapshots.unshift({ id, hash: "edited-in-clay", createdAt: new Date().toISOString(), nodeCount: 9, edgeCount: 8 });
    const kept = (w as unknown as FullWorkflow).publishedGraphs;
    kept[id] = structuredClone(kept[w.publishedSnapshotId!]!);
    w.publishedSnapshotId = id;
  });
  return id;
}

/** The workflow runs on a schedule (`weekly`, `daily`, …), as Gate B approved it. */
export function schedule(f: Factory, workflowId: string, periodUnit: string, value: Record<string, unknown> = {}): void {
  const scheduleConfig = { recurrenceType: "simple", value: { periodUnit, startDate: "2026-11-01", timezone: "UTC", ...value } };
  editPublished(f, workflowId, (g) => void (g.triggers[0]!.settings.scheduleConfig = scheduleConfig));
  for (const play of listPlays(f)) if (snapshotOf(f, play)?.workflowId === workflowId) signSnapshot(f, play, (s) => Object.values(s.triggerSettings!).forEach((t) => (t.scheduleConfig = scheduleConfig)));
}

/** Change what Build recorded and Gate B approved, signed as the engine signs it. Read as it stands, whoever's it is. */
export function signSnapshot(f: Factory, ref: PlayRef, fn: (s: SnapshotRecord) => void): void {
  const { mac: _mac, ...snap } = JSON.parse(readFileSync(join(playDir(f, ref), "snapshot.json"), "utf8")) as SnapshotRecord & { mac?: string };
  fn(snap);
  writeFileSync(join(playDir(f, ref), "snapshot.json"), JSON.stringify(signRecord(f.root, snap)));
}

/** The signed snapshot Gate B binds a published workflow play to, for a play a test put live by hand. */
export function liveSnapshot(f: Factory, ref: PlayRef, workflowId: string, snapshotId: string): void {
  writeFileSync(join(playDir(f, ref), "snapshot.json"), JSON.stringify(signRecord(f.root, { play: `${ref.client}/${ref.id}`, workflowId, snapshotId, triggerSettings: {}, workflowSettings: {}, suppressionHashes: {}, takenAt: new Date().toISOString(), estimatedCredits: null })));
}

type TwinTrigger = { id: string; nodeId?: string; triggerType: string; status: string; settings: Record<string, unknown> };
export type TwinNode = Record<string, unknown> & { id: string; name: string; nodeType: string };
type Graph = { nodes: TwinNode[]; triggers: TwinTrigger[] };
type FullWorkflow = { id: string; name: string; publishedSnapshotId: string | null; nodes: TwinNode[]; triggers: TwinTrigger[]; publishedGraphs: Record<string, Graph>; budgetId: string | null; onNodeFailure: string | null; snapshots: unknown[] };
type FullState = { seq: number; workflows: Record<string, FullWorkflow>; runs: Record<string, Record<string, unknown>>; sequences: Record<string, unknown>; routines: Record<string, unknown>; lifecycles?: { schedules: Record<string, unknown> } };

/** Change the twin's saved state directly: what someone did in the Clay UI, or what live Clay did by itself. */
export function editTwin(f: Factory, fn: (s: FullState) => void): void {
  edit(f, (s) => fn(s as unknown as FullState));
}

/** What the published version holds, and what the draft holds: a change to both is one published in Clay. */
export function editPublished(f: Factory, workflowId: string, fn: (g: Graph) => void): void {
  editTwin(f, (s) => {
    const w = s.workflows[workflowId]!;
    fn(w.publishedGraphs[w.publishedSnapshotId!]!);
    fn(w);
  });
}

/** Someone edited the workflow in Clay and published it: the change is in a new version. */
export function republishWith(f: Factory, workflowId: string, fn: (g: Graph) => void): string {
  let id = "";
  editTwin(f, (s) => {
    const w = s.workflows[workflowId]!;
    s.seq += 1;
    id = `snap_twin${s.seq}`;
    w.publishedGraphs[id] = structuredClone(w.publishedGraphs[w.publishedSnapshotId!]!);
    w.snapshots.unshift({ id, hash: `edited-${s.seq}`, createdAt: new Date().toISOString(), nodeCount: 9, edgeCount: 8 });
    w.publishedSnapshotId = id;
    fn(w.publishedGraphs[id]!);
    fn(w);
  });
  return id;
}

/** Another published workflow, made in Clay. `calls`: the workflow a step of it calls. */
export function addWorkflow(f: Factory, id: string, name: string, opts: { calls?: string; fn?: boolean; nodes?: TwinNode[]; triggers?: TwinTrigger[] } = {}): void {
  editTwin(f, (s) => {
    const trigger = { id: `trg_${id}`, nodeId: `tn_${id}`, triggerType: "webhook", status: "live", settings: {} };
    const nodes = opts.nodes ?? (opts.calls ? [{ id: `nd_${id}`, name: "Call it", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: opts.calls } }] : []);
    const triggers = opts.triggers ?? (opts.fn ? [] : [trigger]);
    s.workflows[id] = {
      id, name, createdAt: new Date().toISOString(), publishedSnapshotId: `snap_${id}`, versions: 1, budgetId: null, onNodeFailure: null, nodes, triggers, groups: [],
      ...(opts.fn ? { type: "subworkflow" } : {}),
      snapshots: [{ id: `snap_${id}`, hash: id, createdAt: new Date().toISOString(), nodeCount: nodes.length, edgeCount: 0 }],
      publishedGraphs: { [`snap_${id}`]: structuredClone({ nodes, triggers }) },
    } as unknown as FullWorkflow;
  });
}

/** A step that sends through a tool outside Clay. */
export const sendStep = (id: string, name: string, inputs: Record<string, string>, actionKey = "add-lead-to-campaign"): TwinNode => ({
  id, name, nodeType: "tool", tools: [{ toolType: "clay_action", actionKey, actionPackageId: "6e7ab2da-0d97-49ab-ba78-a6b2f3bf2029", inputMappingConfig: Object.fromEntries(Object.entries(inputs).map(([k, value]) => [k, { type: "static", value }])) }],
});

/** The twin's saved state, as a person would see it in Clay. */
export const twinState = (f: Factory) => JSON.parse(readFileSync(statePath(f), "utf8")) as unknown as FullState;

/** A second live play of the client, a copy of `of` with a workflow of its own, published `after` ms later. */
export function clonePlay(f: Factory, of: PlayRef, id: string, after = 1000): { ref: PlayRef; workflowId: string } {
  const ref = { client: of.client, id };
  const from = JSON.parse(readFileSync(join(playDir(f, of), "published.json"), "utf8")) as { workflowId: string; publishedAt: string };
  cpSync(playDir(f, of), playDir(f, ref), { recursive: true });
  const workflowId = `wf_${id}`;
  const play = loadPlay(f, of);
  savePlay(f, { ...play, id, ...(play.builtDraft ? { builtDraft: { ...play.builtDraft, workflowId } } : {}), ...(play.wentLive ? { wentLive: { ...play.wentLive, workflowId } } : {}) });
  editTwin(f, (s) => {
    const w = structuredClone(s.workflows[from.workflowId]!);
    const renamed = JSON.parse(JSON.stringify({ ...w, id: workflowId, name: `${w.name} ${id}` }).replaceAll("trg_twin", `trg_${id}`)) as FullWorkflow;
    s.workflows[workflowId] = renamed;
  });
  signSnapshot(f, ref, (s) => Object.assign(s, JSON.parse(JSON.stringify({ ...s, play: `${ref.client}/${id}`, workflowId }).replaceAll("trg_twin", `trg_${id}`))));
  const setup = join(playDir(f, ref), "setup.json");
  if (existsSync(setup)) {
    const { mac: _, ...record } = JSON.parse(readFileSync(setup, "utf8")) as Record<string, unknown>;
    writeFileSync(setup, JSON.stringify(signRecord(f.root, { ...record, play: `${ref.client}/${id}` })));
  }
  writeFileSync(join(playDir(f, ref), "published.json"), JSON.stringify({ ...from, workflowId, publishedAt: new Date(Date.parse(from.publishedAt) + after).toISOString() }));
  return { ref, workflowId };
}

/** A Mac with somebody at the screen, whose notifier only writes down what it was asked to show. */
export function fakeNotices(): { machine: Machine; shown: { title: string; body: string }[] } {
  const shown: { title: string; body: string }[] = [];
  const run: Machine["run"] = async (argv) => {
    shown.push({ body: argv.at(-3)!, title: argv.at(-1)! });
    return 0;
  };
  return { shown, machine: { env: {}, platform: "darwin", run, post: async () => 200, which: () => null, atScreen: () => true } };
}
