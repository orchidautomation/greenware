import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryConfig } from "../src/core/schemas.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";

const config = FactoryConfig.parse({ schema: "greenware.factory/v1" });
let dir = "";
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

function stageDir(stage: string): string {
  dir = mkdtempSync(join(tmpdir(), "gw-val-"));
  cpSync(join(SCRIPTED_DIR, "lookalikes", stage), dir, { recursive: true });
  return dir;
}

test("every recorded lookalikes fixture passes its own stage validator", () => {
  for (const stage of ["decompose", "clarify", "research", "spec", "plan"] as const) {
    const d = stageDir(stage);
    expect({ stage, errors: validateStage(stage, d, config) }).toEqual({ stage, errors: [] });
    rmSync(d, { recursive: true, force: true });
    dir = "";
  }
});

test("clarify rejects more open human questions than the per-round limit", () => {
  const d = stageDir("clarify");
  const qs = Array.from({ length: 6 }, (_, i) => ({
    id: `Q${i + 1}`, question: "q", why: "w", default: "d", source: "human", priority: "P1", status: "open",
  }));
  writeFileSync(join(d, "questions.json"), JSON.stringify({ round: 1, questions: qs }));
  const errors = validateStage("clarify", d, config);
  expect(errors.some((e) => e.includes("6 open human questions"))).toBe(true);
});

test("clarify rejects an auto question left open and an answered question with no answer", () => {
  const d = stageDir("clarify");
  writeFileSync(join(d, "questions.json"), JSON.stringify({ round: 1, questions: [
    { id: "Q1", question: "q", why: "w", default: "d", source: "auto", priority: "P0", status: "open" },
    { id: "Q2", question: "q", why: "w", default: "d", source: "human", priority: "P0", status: "answered" },
  ] }));
  const errors = validateStage("clarify", d, config);
  expect(errors).toContain("questions.json: Q1 is source=auto but still open; answer it or mark it human");
  expect(errors).toContain("questions.json: Q2 is answered but has no answer");
});

test("spec rejects a contract with pre-passed assertions or no holdout", () => {
  const d = stageDir("spec");
  writeFileSync(join(d, "contract.json"), JSON.stringify({ schema: "greenware.contract/v1", play: "x/y", assertions: [
    { id: "A1", statement: "s", kind: "deterministic", evidence: "e", tool: "t", status: "passed" },
    { id: "A2", statement: "s", kind: "deterministic", evidence: "e", tool: "t", status: "pending" },
    { id: "A3", statement: "s", kind: "judgment", evidence: "e", tool: "t", status: "pending" },
  ] }));
  const errors = validateStage("spec", d, config);
  expect(errors).toContain("contract.json: every assertion must start as pending; only Verify may change status");
  expect(errors).toContain("contract.json: at least one holdout assertion is required");
});

test("plan rejects a workflow.mmd that is not a Mermaid flowchart", () => {
  const d = stageDir("plan");
  writeFileSync(join(d, "workflow.mmd"), "sequenceDiagram\n A->>B: hi\n");
  expect(validateStage("plan", d, config)).toContain("workflow.mmd must start with a Mermaid `flowchart LR` (or TD) declaration");
});

test("Research must report decision field profiles and activity/signal evidence", () => {
  const d = stageDir("research");
  const path = join(d, "research.md");
  writeFileSync(path, readFileSync(path, "utf8").replace(/^## (Decision field profiles|Activities and signals).*$/gm, ""));
  expect(validateStage("research", d, config)).toEqual(expect.arrayContaining([
    'research.md is missing the heading "## Decision field profiles"',
    'research.md is missing the heading "## Activities and signals"',
  ]));
});

test("Plan requires an AST twin and a canonical DSL query on the same entity type", () => {
  const d = stageDir("plan");
  const a = { entityType: "companies", name: "[GREENWARE] Test cut", description: "Test", query: "count from companies", filter: { type: "GroupOp", combinationMode: "And", items: [] } };
  for (const invalid of [{ ...a, query: undefined }, { ...a, filter: undefined }, { ...a, query: "count from people" }]) {
    writeFileSync(join(d, "prereqs.json"), JSON.stringify({ audiences: [invalid] }));
    expect(validateStage("plan", d, config)).toContainEqual(expect.stringMatching(/prereqs.json: audiences\.0/));
  }
});
