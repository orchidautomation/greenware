import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { liveSiblingsAtGateB } from "../src/core/live-workflows.ts";
import { createPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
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
  decideGate(f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true, ...(ackLive.length ? { ackLive } : {}) });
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
    w.publishedSnapshotId = id;
  });
  return id;
}

/** Put the workflow's trigger on a schedule (`weekly`, `daily`, …). */
export function schedule(f: Factory, workflowId: string, periodUnit: string): void {
  edit(f, (s) => {
    const t = s.workflows[workflowId]!.triggers[0]!;
    t.triggerType = "audience_scheduled";
    t.settings.scheduleConfig = { recurrenceType: "simple", value: { periodUnit, startDate: "2026-11-01", timezone: "UTC" } };
  });
}
