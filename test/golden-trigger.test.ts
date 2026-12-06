import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** GitHub #161 and ORCHID-431: the plan's machine-readable triggers decide golden-record and real-row coverage at Plan. */

let t: TempFactory;
afterEach(() => t?.cleanup());

const golden = { key: "customer.definition", rule: "r", implementation: "", golden: [{ entityType: "companies", recordId: 101, expect: "excluded" }], version: 1, by: "b", at: "x" };
const plain = { ...golden, key: "geo.default", golden: [] };
const MAPPED = "## Standards\n| Standard | Node | Why |\n|---|---|---|\n| `customer.definition` | 4 | suppression_check |";
const VIA_TEST_DATA = { id: "A1", statement: "std:customer.definition: company 101 is excluded as a customer", kind: "deterministic", evidence: "std:customer.definition run over the golden record", tool: "gw clay workflows test-data run" };
const VIA_NODE_TEST = { ...VIA_TEST_DATA, tool: "gw clay workflows nodes test <wf> <gate node> --inputs gold/101.json" };
const NODE_ONLY = { id: "A1", statement: "A1: routes to the owner", kind: "deterministic", evidence: "nodes test over the gate node", tool: "gw clay workflows nodes test <wf> <gate node> --inputs gold/101.json" };
const ROWS: Trigger = { need: "sweep", type: "audience_scheduled", recordOrigin: "record", name: "closed-won" };

type Trigger = { name: string; need: string; type: string; recordOrigin: string };

/** The lookalikes fixture plan, with its triggers, standards and contract swapped. */
function play(opts: { triggers?: Trigger[]; planTrigger?: string; standards?: unknown[]; standardsSection?: string; assertions?: Array<Record<string, string>> }) {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "standards.json"), JSON.stringify({ standards: opts.standards ?? [golden] }));
  let plan = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");
  if (opts.planTrigger) plan = plan.replace('1. Trigger: audience_scheduled, weekly, segment "Closed-won last 45d".', `1. Trigger: ${opts.planTrigger}.`).replace("(audience_scheduled)", `(${opts.planTrigger.split(",")[0]})`);
  writeFileSync(join(dir, "plan.md"), plan.replace("\n## Function reuse", `\n${opts.standardsSection ?? MAPPED}\n\n## Function reuse`));
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  const prereqs = JSON.parse(readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json"), "utf8"));
  prereqs.triggers = opts.triggers ?? [ROWS];
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify(prereqs));
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ assertions: opts.assertions ?? [VIA_TEST_DATA] }));
  return validateStage("plan", dir, t.f.config);
}

test("an audience_signal plan whose golden records Verify would load as test rows fails, naming the trigger and a node test", () => {
  const signal = { name: "job-change", need: "signal-event", type: "audience_signal", recordOrigin: "ai" };
  const errors = play({ triggers: [signal] });
  const golden = errors.filter((e) => e.startsWith("plan.md: the trigger (audience_signal) can't hold record test samples"));
  expect(golden).toHaveLength(1);
  expect(golden[0]).toContain("std:customer.definition (companies 101)");
  expect(golden[0]).toContain('"Only audience triggers hold record test samples"');
  expect(golden[0]).toContain("gw clay workflows nodes test");
  expect(golden[0]).toContain("audience_segment or audience_scheduled entry point");
});

test("webhook and csv_upload triggers can't hold record samples either", () => {
  const webhook = play({ triggers: [{ name: "form", need: "incoming-webhook", type: "webhook", recordOrigin: "ai" }] });
  expect(webhook.find((e) => e.startsWith("plan.md: the trigger (webhook)"))).toBeDefined();
  const csv = play({ triggers: [{ name: "upload", need: "file-upload", type: "csv_upload", recordOrigin: "csv" }] });
  expect(csv.find((e) => e.startsWith("plan.md: the trigger (csv_upload)"))).toBeDefined();
});

test("an audience trigger with golden assertions still passes", () => {
  expect(play({})).toEqual([]);
  expect(play({ triggers: [{ name: "on-entry", need: "on-membership", type: "audience_segment", recordOrigin: "record" }] })).toEqual([]);
});

test("a plan with a segment entry point next to its signal trigger passes", () => {
  expect(play({ triggers: [{ name: "job-change", need: "signal-event", type: "audience_signal", recordOrigin: "ai" }, { name: "weekly", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }] })).toEqual([]);
});

test("a plan without a machine-readable trigger is refused, and prose is not read", () => {
  const missing = play({ triggers: [], planTrigger: "daily schedule" });
  expect(missing.some((e) => e.startsWith("prereqs.json: triggers is missing"))).toBe(true);
  const daily = play({ triggers: [], planTrigger: "a daily schedule over closed-won" });
  expect(daily.some((e) => e.startsWith("prereqs.json: triggers is missing"))).toBe(true);
});

test("prose that names a trigger never decides: the declared type is the read, and the prose is a hint", () => {
  // plan.md still says audience_scheduled, but the plan declares an ai-origin signal: the real-row rule fails, and
  // the error says the prose is only a suggestion.
  const errors = play({ triggers: [{ name: "job-change", need: "signal-event", type: "audience_signal", recordOrigin: "ai" }], assertions: [VIA_TEST_DATA] });
  const rows = errors.find((e) => e.startsWith("prereqs.json: none of the declared triggers can produce real test rows"));
  expect(rows).toBeDefined();
  expect(rows).toContain("plan.md's prose mentions audience_scheduled, but that is a suggestion only");
});

test("a signal plan with no golden assertions passes only when its assertions are named node tests", () => {
  const signal = { name: "job-change", need: "signal-event", type: "audience_signal", recordOrigin: "ai" };
  const standards = "## Standards\n| `geo.default` | 4 | US only |";
  expect(play({ triggers: [signal], standards: [plain], standardsSection: standards, assertions: [NODE_ONLY] })).toEqual([]);
  expect(play({ triggers: [signal], standardsSection: "## Standards\n| `customer.definition` | n/a | contacts only, no customer check |", assertions: [NODE_ONLY] })).toEqual([]);
  const rows = play({ triggers: [signal], standards: [plain], standardsSection: standards });
  expect(rows.some((e) => e.startsWith("prereqs.json: none of the declared triggers can produce real test rows"))).toBe(true);
});

test("a signal plan whose std: assertion tests the gate logic with a node test passes", () => {
  expect(play({ triggers: [{ name: "job-change", need: "signal-event", type: "audience_signal", recordOrigin: "ai" }], assertions: [VIA_NODE_TEST] })).toEqual([]);
});

test("a non-segment trigger that claims record rows is refused", () => {
  const errors = play({ triggers: [{ name: "job-change", need: "signal-event", type: "audience_signal", recordOrigin: "record" }], assertions: [VIA_NODE_TEST] });
  expect(errors.some((e) => e.includes('trigger "job-change"') && e.includes("can't hold record test samples"))).toBe(true);
});

test("two triggers with the same plan name are refused", () => {
  const errors = play({ triggers: [{ name: "same", need: "on-membership", type: "audience_segment", recordOrigin: "record" }, { name: "same", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }] });
  expect(errors.some((e) => e.includes('two triggers are named "same"'))).toBe(true);
});
