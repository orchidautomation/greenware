import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** GitHub #161: golden-record assertions on a trigger whose test dataset can't take record rows fail at Plan. */

let t: TempFactory;
afterEach(() => t?.cleanup());

const golden = { key: "customer.definition", rule: "r", implementation: "", golden: [{ entityType: "companies", recordId: 101, expect: "excluded" }], version: 1, by: "b", at: "x" };
const plain = { ...golden, key: "geo.default", golden: [] };
const MAPPED = "## Standards\n| Standard | Node | Why |\n|---|---|---|\n| `customer.definition` | 4 | suppression_check |";
const VIA_TEST_DATA = { statement: "std:customer.definition: company 101 is excluded as a customer", kind: "deterministic", tool: "gw clay workflows test-data run" };

/** The lookalikes fixture plan (an audience_scheduled trigger), with its trigger swapped and a standard mapped. */
function play(opts: { trigger?: string; standards?: unknown[]; standardsSection?: string; assertion?: Record<string, string> }) {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "standards.json"), JSON.stringify({ standards: opts.standards ?? [golden] }));
  let plan = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");
  if (opts.trigger) {
    plan = plan.replace('1. Trigger: audience_scheduled, weekly, segment "Closed-won last 45d".', `1. Trigger: ${opts.trigger}.`).replace("(audience_scheduled)", `(${opts.trigger.split(",")[0]})`);
  }
  writeFileSync(join(dir, "plan.md"), plan.replace("\n## Function reuse", `\n${opts.standardsSection ?? MAPPED}\n\n## Function reuse`));
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json")));
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ assertions: [opts.assertion ?? VIA_TEST_DATA] }));
  return validateStage("plan", dir, t.f.config);
}

test("an audience_signal plan whose golden records Verify would load as test rows fails, naming the trigger and a node test", () => {
  const errors = play({ trigger: "audience_signal, JobChange on CONTACT" });
  expect(errors).toHaveLength(1);
  expect(errors[0]).toStartWith("plan.md: the trigger (audience_signal) can't hold record test samples, so Verify can't load the golden records of std:customer.definition (companies 101)");
  expect(errors[0]).toContain('"Only audience triggers hold record test samples"');
  expect(errors[0]).toContain("gw clay workflows nodes test");
  expect(errors[0]).toContain("audience_segment or audience_scheduled entry point");
});

test("webhook and csv_upload triggers can't hold record samples either", () => {
  expect(play({ trigger: "webhook from the form tool" })[0]).toContain("the trigger (webhook)");
  expect(play({ trigger: "csv_upload" })[0]).toContain("the trigger (csv_upload)");
});

test("an audience trigger with golden assertions still passes", () => {
  expect(play({})).toEqual([]);
  expect(play({ trigger: "audience_segment, on entry to Closed-won last 45d" })).toEqual([]);
});

test("a plan with a segment entry point next to its signal trigger passes", () => {
  expect(play({ trigger: "audience_signal (JobChange), plus an audience_scheduled weekly re-check over Champions" })).toEqual([]);
});

test("a signal plan with no golden assertions passes", () => {
  expect(play({ trigger: "audience_signal", standards: [plain], standardsSection: "## Standards\n| `geo.default` | 4 | US only |", assertion: { statement: "A1: routes to the owner" } })).toEqual([]);
  expect(play({ trigger: "audience_signal", standardsSection: "## Standards\n| `customer.definition` | n/a | contacts only, no customer check |", assertion: { statement: "A1: routes to the owner" } })).toEqual([]);
});

test("a signal plan whose std: assertion tests the gate logic with a node test passes", () => {
  const assertion = { ...VIA_TEST_DATA, tool: "gw clay workflows nodes test <wf> <gate node> --inputs gold/101.json" };
  expect(play({ trigger: "audience_signal", assertion })).toEqual([]);
});

test("a plan whose trigger type can't be read is left to Verify", () => {
  expect(play({ trigger: "a signal, JobChange" })).toEqual([]);
});
