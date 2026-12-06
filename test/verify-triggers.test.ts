import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { loadClient } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, loadPlay, playDir, refString } from "../src/core/play.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { holdsTestDataset, TEST_DATASET_TRIGGERS } from "../src/core/trigger-plan.ts";
import { readTriggerType, verifyRows } from "../src/core/verify-evidence.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** ORCHID-410: Verify reads test rows only from the triggers Clay gives a test dataset, and skips the rest. */

let temps: TempFactory[] = [];
afterEach(() => {
  for (const t of temps) t.cleanup();
  temps = [];
});

/**
 * A play whose engine-signed snapshot names a twin draft carrying exactly these triggers, as Build records it.
 * Seeding only the dataset-capable ones is what live Clay would allow: `test-data seed`/`list` refuses the rest.
 */
function draft(...triggerTypes: string[]) {
  const t = tempFactory();
  temps.push(t);
  const ref = createPlay(t.f, "acme", "scheduled refresh");
  const o = { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin" as const };
  const wf = (clayx(["workflows", "create", "--name", "Scheduled refresh"], { ...o, stage: "build" }).json as { id: string }).id;
  for (const triggerType of triggerTypes) {
    const created = clayx(["workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType })], { ...o, stage: "build" });
    expect(created.exitCode).toBe(0);
    if (!holdsTestDataset(triggerType)) continue;
    const seeded = clayx(["workflows", "test-data", "seed", wf, "--trigger", (created.json as { resourceId: string }).resourceId], { ...o, stage: "verify" });
    expect(seeded.exitCode).toBe(0);
  }
  const latest = (clayx(["workflows", "snapshots", "list", wf], { ...o, stage: "build" }).json as { data: Array<{ id: string }> }).data[0]!;
  writeFileSync(
    join(playDir(t.f, ref), "snapshot.json"),
    JSON.stringify(signRecord(t.f.root, { play: refString(ref), workflowId: wf, snapshotId: latest.id, takenAt: new Date().toISOString(), estimatedCredits: null })),
  );
  return { f: t.f, ref };
}

test("a scheduled trigger beside an audience trigger verifies on the audience's rows (ORCHID-410)", () => {
  const { f, ref } = draft("audience_scheduled", "scheduled");
  const rows = verifyRows(f, loadPlay(f, ref));
  expect(rows.size).toBeGreaterThan(0);
  expect([...rows.values()]).toContain("record");
});

test("a scheduled trigger alone is skipped rather than blocking Verify (ORCHID-410)", () => {
  const { f, ref } = draft("scheduled");
  expect(verifyRows(f, loadPlay(f, ref)).size).toBe(0);
});

test("every trigger type Clay refuses is skipped, and a type the graph doesn't name is still read", () => {
  const { f, ref } = draft("scheduled", "clay_table", "ad_lead_form", "reps_sequence", "audience_manual");
  expect(verifyRows(f, loadPlay(f, ref)).size).toBe(0);
  // Not silently dropped: the read still asks, and says which trigger and type it couldn't read.
  const unknown = draft("mystery_trigger");
  expect(() => verifyRows(unknown.f, loadPlay(unknown.f, unknown.ref))).toThrow(/Cannot read the test dataset of trigger trg_\w+ \(mystery_trigger\)/);
});

test("a graph that doesn't name the type falls back to triggers get (ORCHID-410)", () => {
  const { f, ref } = draft("scheduled");
  const play = loadPlay(f, ref);
  const o = { factory: f, client: loadClient(f, "acme"), play, mode: "twin" as const, stage: "verify" as const };
  const wf = snapshotOf(f, play)!.workflowId;
  const trigger = (clayx(["workflows", "graph", "get", wf], o).json as { summary: { triggers: Array<{ id: string }> } }).summary.triggers[0]!.id;
  expect(readTriggerType(f, play, trigger)).toBe("scheduled");
});

test("the dataset list is exactly the seven trigger types Clay names", () => {
  expect([...TEST_DATASET_TRIGGERS]).toEqual(["audience_segment", "audience_scheduled", "audience_signal", "csv_upload", "manual", "webhook", "action_source_scheduled"]);
  for (const type of ["scheduled", "clay_table", "ad_lead_form", "reps_sequence", "audience_manual"]) expect(holdsTestDataset(type)).toBe(false);
});
