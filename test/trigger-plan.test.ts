import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateStage } from "../src/core/validate.ts";
import { lacksTestDataset, holdsTestDataset, TEST_DATASET_TRIGGERS, TRIGGER_BY_NEED, TRIGGER_NEEDS } from "../src/core/trigger-plan.ts";
import { TRIGGER_TYPES } from "../src/clay/triggers.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

/** ORCHID-422: the trigger follows from the role need through a validated table, and every plan needs a trigger
 * that can hold a test sample (ORCHID-252's CSV/webhook data plan excepted). */

let t: TempFactory;
afterEach(() => t?.cleanup());

/** The lookalikes fixture plan (an Audiences plan) with the triggers a plan declares in prereqs.json. */
function audienced(triggers: unknown[]) {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.md"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8"));
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  const prereqs = JSON.parse(readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ ...prereqs, triggers }));
  return validateStage("plan", dir, t.f.config);
}

/** The no-audiences fixture plan (a data plan: a CSV source) on a workspace without Audiences. */
function data(triggers: unknown[]) {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  const client = join(dir, ".greenware", "context", "client");
  mkdirSync(client, { recursive: true });
  writeFileSync(join(client, "workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  writeFileSync(join(dir, "plan.md"), readFileSync(join(SCRIPTED_DIR, "no-audiences", "plan", "plan.md"), "utf8"));
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  const prereqs = JSON.parse(readFileSync(join(SCRIPTED_DIR, "no-audiences", "plan", "prereqs.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ ...prereqs, triggers }));
  return validateStage("plan", dir, t.f.config);
}

/** A plan trigger in the unified model: rule need, Clay type, a plan name and the test-row origin Clay gives it. */
const ORIGIN: Record<string, string> = {
  audience_segment: "record", audience_scheduled: "record", csv_upload: "csv", action_source_scheduled: "search",
  audience_signal: "ai", webhook: "ai", manual: "ai", scheduled: "manual", clay_table: "manual", ad_lead_form: "manual", reps_sequence: "manual", audience_manual: "manual",
};
const tr = (need: string, type: string) => ({ name: `${type}-${need}`.replaceAll("_", "-"), need, type, recordOrigin: ORIGIN[type] ?? "manual" });

test("a plan that declares no triggers is refused: triggers are facts now, not prose", () => {
  expect(audienced([]).join("\n")).toContain("prereqs.json: triggers is missing");
});

test("a source audience marked on-membership produces audience_segment, and another type is refused", () => {
  const errors = audienced([tr("on-membership", "scheduled")]);
  expect(errors.join("\n")).toContain('trigger 1 pairs need "on-membership" with "scheduled", but the table gives audience_segment');
  expect(errors.join("\n")).toContain("Use \"audience_segment\", or change the need");
});

test("a design whose only trigger can hold no sample is refused, naming both remedies", () => {
  const errors = audienced([tr("timer", "scheduled")]).join("\n");
  expect(errors).toContain("none of this plan's triggers (scheduled) can hold a test dataset");
  expect(errors).toContain("add a segment entry point");
  expect(errors).toContain("make the assertions node tests");
  expect(errors).toContain("gw clay workflows nodes test <wf> <node> --inputs <file>");
});

test("a signal trigger holds a dataset, so a signal-only plan is not refused", () => {
  expect(audienced([tr("signal-event", "audience_signal")])).toEqual([]);
});

test("audience_manual is refused unless a segment entry point exists", () => {
  const alone = audienced([tr("manual-audience", "audience_manual")]).join("\n");
  expect(alone).toContain("audience_manual, which holds no test dataset, and no segment entry point is declared");
  expect(alone).toContain("add an audience_segment or audience_scheduled trigger (need");
  // A webhook beside it gives Verify rows but never exercises the manual audience, so the rule still fires.
  const besideWebhook = audienced([tr("manual-audience", "audience_manual"), tr("incoming-webhook", "webhook")]).join("\n");
  expect(besideWebhook).toContain("the manual audience itself is never exercised in a test");
  expect(besideWebhook).not.toContain("no row to run on");
  expect(audienced([tr("manual-audience", "audience_manual"), tr("on-membership", "audience_segment")])).toEqual([]);
});

test("a no-Audiences plan whose data arrives by CSV keeps ORCHID-252's path even with a timer trigger", () => {
  expect(data([tr("timer", "scheduled")])).toEqual([]);
});

test("the table covers every Clay trigger type once, and its dataset flag is the engine's one dataset list", () => {
  const types = TRIGGER_NEEDS.map((need) => TRIGGER_BY_NEED[need].type);
  expect([...types].sort()).toEqual([...TRIGGER_TYPES].sort());
  expect(new Set(types).size).toBe(types.length);
  for (const type of TRIGGER_TYPES) {
    const rule = TRIGGER_NEEDS.map((need) => TRIGGER_BY_NEED[need]).find((r) => r.type === type)!;
    expect(rule.dataset).toBe(holdsTestDataset(type));
  }
  for (const type of TRIGGER_TYPES) expect(lacksTestDataset(type)).toBe(!holdsTestDataset(type));
  expect([...TEST_DATASET_TRIGGERS].sort() as string[]).toEqual([...TRIGGER_TYPES].filter((type) => !lacksTestDataset(type)).sort());
});

/** ORCHID-604: a design with no test dataset is provable by assertions that need no row, and only by those. */
function scheduledWith(assertions: Array<{ id: string; tool: string; kind: string }>): string {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.md"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8"));
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ assertions: assertions.map((a) => ({ ...a, statement: a.id, threshold: "yes", evidence: "tool output" })) }));
  const prereqs = JSON.parse(readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ ...prereqs, triggers: [tr("timer", "scheduled")] }));
  return validateStage("plan", dir, t.f.config).filter((e) => e.includes("can hold a test dataset")).join("\n");
}

test("node tests, code tests and deterministic graph checks each let a dataset-less design through (ORCHID-604)", () => {
  expect(scheduledWith([
    { id: "A1", kind: "judgment", tool: "gw clay workflows nodes test <wf> <node> --inputs <file>" },
    { id: "A2", kind: "deterministic", tool: "gw clay workflows code test --file rank.py --inputs <file>" },
    { id: "A3", kind: "deterministic", tool: "gw clay workflows graph get <wf> --mode full" },
  ])).toBe("");
});

test("one assertion that only a row can prove, or a graph check of a score, keeps a dataset-less design refused", () => {
  const nodeTest = { id: "A1", kind: "deterministic", tool: "gw clay workflows nodes test <wf> <node> --inputs <file>" };
  expect(scheduledWith([nodeTest, { id: "A2", kind: "deterministic", tool: "gw clay workflows test-data run <wf>" }])).toContain("can hold a test dataset");
  // Naming a graph read beside a run does not make a run provable without rows.
  expect(scheduledWith([nodeTest, { id: "A2", kind: "deterministic", tool: "test-data run, then workflows graph get" }])).toContain("can hold a test dataset");
  expect(scheduledWith([nodeTest, { id: "A2", kind: "holdout", tool: "gw clay workflows graph get <wf> --mode full" }])).toContain("can hold a test dataset");
  expect(scheduledWith([])).toContain("can hold a test dataset");
});
