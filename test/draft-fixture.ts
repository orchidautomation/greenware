import { expect } from "bun:test";
import { join } from "node:path";
import { clayx, extractTestRuns } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { StageId } from "../src/core/schemas.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

export type Row = { id: string; origin: string; createdAt: string; inputs: Record<string, unknown> };
export const refused = (r: { stderr: string }) => (JSON.parse(r.stderr) as { error: { code: string; message: string; details?: { hint?: string } } }).error;
export const rowsIn = (r: { json?: unknown }) => (r.json as { data: Row[] }).data;
const lit = (value: unknown) => ({ type: "static", value });
const domain = { type: "reference", expression: "{{domain}}" };
const SAVE = { nodeType: "tool", tools: [{
  toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record",
  inputMappingConfig: { entityType: lit("ACCOUNT"), "lookupFields|selectedLookupFields": lit(["domain"]), "lookupFields|domain": domain, "recordFields|selectedRecordFields": lit(["domain"]), "recordFields|domain": domain },
}] };
const LOOK = { nodeType: "code", code: "def handler(context):\n    return {}\n" };

/** The sample play, built, with a draft of one step that only reads: enough for what a test may run on which row. */
export async function builtDraft(id: string) {
  const t: TempFactory = tempFactory();
  const play = { client: "acme", id };
  const runner = new ScriptedRunner("lookalikes");
  createPlay(t.f, "acme", "lookalikes", { id });
  await advance(t.f, play, { runner });
  acceptAllDefaults(t.f, play);
  await advance(t.f, play, { runner });
  decideGate(t.f, play, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history" });
  await advance(t.f, play, { runner, maxSteps: 1 });
  const wf = snapshotOf(t.f, loadPlay(t.f, play))!.workflowId;
  const twin = (...args: string[]) => {
    const r = new ClayTwin(t.f.root, { workspaceName: "Acme (twin)", configHome: join(t.f.root, "clients/acme/.clay") }).exec(args, t.f.root)!;
    if (r.exitCode !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout);
  };
  const as = (stage: StageId, ...args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play, stage, mode: "twin" });
  for (const n of twin("workflows", "graph", "get", wf).summary.nodes as { id: string }[]) twin("workflows", "nodes", "delete", wf, n.id);
  const { nodeId: first, id: segment } = (twin("workflows", "graph", "get", wf, "--mode", "full").summary.triggers as { nodeId: string; id: string }[])[0]!;
  const step = (body: object, name: string, from = first) => twin("workflows", "nodes", "create", wf, "--input", JSON.stringify({ ...body, name, incomingEdges: [{ sourceNode: from }] })).nodeId as string;
  const look = (name = "Look", from?: string) => step(LOOK, name, from);
  look();
  return {
    t, play, wf, segment, runner, twin, as, look,
    save: (from?: string) => step(SAVE, "Save it", from),
    /** Changes a step that only reads into one that saves to Audiences. */
    nowSaves: (node: string) => as("build", "workflows", "nodes", "update", wf, node, "--input", JSON.stringify(SAVE)),
    trigger: (triggerType: string, more: object = {}) => {
      const made = twin("workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType, ...more }));
      return { id: made.resourceId as string, node: made.workflowNodeId as string };
    },
    rows: (trigger: string) => twin("workflows", "test-data", "list", wf, "--trigger", trigger).data as Row[],
    /** Runs a row while nothing in its way writes, and gives the run. */
    ran: (row: string, trigger = segment) => {
      const r = as("verify", "workflows", "test-data", "run", wf, "--rows", row, "--trigger", trigger);
      expect(r.stderr).toBe("");
      const run = extractTestRuns(r.json)[0]!.runId;
      as("verify", "workflows", "runs", "get", run, "--wait", "5");
      return run;
    },
  };
}
export type Draft = Awaited<ReturnType<typeof builtDraft>>;
