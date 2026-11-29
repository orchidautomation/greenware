import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GATE_ARTIFACTS } from "../src/core/gates.ts";
import { expectedReplan, replanScopeIssue } from "../src/core/replan.ts";

const artifacts = GATE_ARTIFACTS.A;
const original = "# Plan\n## Primitives\n1. Search: cap 25 per seed.\n2. Find contacts: max 3.\n## Cost estimate\nCap 25 per seed.\n";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gw-replan-"));
  for (const file of artifacts.filter((f) => !f.endsWith("?"))) {
    const stage = ["plan.md", "workflow.mmd"].includes(file) ? "plan" : "spec";
    writeFileSync(join(dir, file), readFileSync(join(import.meta.dir, "../fixtures/scripted/lookalikes", stage, file)));
  }
  writeFileSync(join(dir, "plan.md"), original);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a prose ruling covers unchanged Gate A files, not edits to a file it names", () => {
  const expected = expectedReplan(dir, artifacts, "Tighten the cap in plan.md.");
  expect(replanScopeIssue(dir, artifacts, expected)).toBeNull();
  writeFileSync(join(dir, "plan.md"), original.replace("cap 25", "cap 10"));
  expect(replanScopeIssue(dir, artifacts, expected)).toContain("plan.md");
});

test("an explicit plan limit covers only its exact numeric change", () => {
  const expected = expectedReplan(dir, artifacts, "Lower the search limit.\nPlan limit: cap 25 -> 10");
  expect(replanScopeIssue(dir, artifacts, expected)).toContain("plan.md");
  const ruled = original.replace("cap 25 per seed", "cap 10 per seed");
  writeFileSync(join(dir, "plan.md"), ruled);
  expect(replanScopeIssue(dir, artifacts, expected)).toBeNull();
  for (const changed of [ruled + "Also create a test audience.\n", ruled.replace("Cap 25", "Cap 10"), ruled.replace("cap 10", "cap 11")]) {
    writeFileSync(join(dir, "plan.md"), changed);
    expect(replanScopeIssue(dir, artifacts, expected)).toContain("plan.md");
  }
});

test("max and batch size match whole primitive limits and preserve other bytes, including CRLF", () => {
  for (const term of ["Max", "Batch size"]) {
    const before = original.replace("max 3", term + " 3").replaceAll("\n", "\r\n");
    writeFileSync(join(dir, "plan.md"), before);
    const expected = expectedReplan(dir, artifacts, `Plan limit: ${term.toLowerCase()} 3 -> 2`);
    writeFileSync(join(dir, "plan.md"), before.replace(term + " 3", term + " 2"));
    expect(replanScopeIssue(dir, artifacts, expected)).toBeNull();
  }
});

test("ambiguous, malformed, misplaced and partial-number authorizations cannot arm", () => {
  for (const comment of ["Plan limit: cap 25 -> 10\nPlan limit: max 3 -> 1", "Plan limit: plan.md", "Plan limit: cap 0 -> 10", "Plan limit: cap 25 -> 25"]) {
    expect(() => expectedReplan(dir, artifacts, comment)).toThrow(/Plan limit/);
  }
  for (const before of [
    original.replace("cap 25", "cap 250"),
    original.replace("cap 25", "cap 25.5"),
    original.replace("cap 25", "cap 25,000"),
    original.replace("cap 25", "recap 25"),
    original.replace("cap 25", "cap 25 and cap 25"),
    original.replace("cap 25", "cap 25\n2. Another search: cap 25"),
    original.replace("## Primitives", "## Audiences"),
    original.replace("1. Search", "Plain prose"),
  ]) {
    writeFileSync(join(dir, "plan.md"), before);
    expect(() => expectedReplan(dir, artifacts, "Plan limit: cap 25 -> 10")).toThrow(/exactly one/);
  }
});

test("adding fields, audiences or assertions requires review even alongside the authorized edit", () => {
  const prereqs = { fields: [], audiences: [] };
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify(prereqs));
  const expected = expectedReplan(dir, artifacts, "Plan limit: cap 25 -> 10");
  writeFileSync(join(dir, "plan.md"), original.replace("cap 25", "cap 10"));
  expect(replanScopeIssue(dir, artifacts, expected)).toBeNull();
  for (const overrides of [
    { fields: [{ entityType: "people", name: "[GREENWARE] Outcome", dataType: "text", purpose: "routing" }] },
    { audiences: [{ entityType: "people", name: "[GREENWARE] Pending", description: "pending review", filter: {} }] },
  ]) {
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ ...prereqs, ...overrides }));
    expect(replanScopeIssue(dir, artifacts, expected)).toContain("prereqs.json");
  }
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify(prereqs));
  const contract = JSON.parse(readFileSync(join(dir, "contract.json"), "utf8"));
  contract.assertions.push({ ...contract.assertions[0], id: "A99", statement: "A new assertion" });
  writeFileSync(join(dir, "contract.json"), JSON.stringify(contract));
  expect(replanScopeIssue(dir, artifacts, expected)).toContain("contract.json");
});

test("contract key order, formatting and verdicts are not definitions; pathNode and other properties are", () => {
  const path = join(dir, "contract.json");
  const contract = JSON.parse(readFileSync(path, "utf8"));
  contract.assertions[0].pathNode = "Qualified";
  writeFileSync(path, JSON.stringify(contract, null, 2));
  const expected = expectedReplan(dir, artifacts, "Batch 10.");
  const verified = { assertions: contract.assertions, play: contract.play, schema: contract.schema };
  verified.assertions[0] = { verdictEvidence: "Matched three records", ...Object.fromEntries(Object.entries(verified.assertions[0]).reverse()), status: "passed" };
  writeFileSync(path, JSON.stringify(verified));
  expect(replanScopeIssue(dir, artifacts, expected)).toBeNull();
  for (const patch of [{ pathNode: "Unqualified" }, { statement: "A different assertion" }, { futureDefinition: "changed" }]) {
    writeFileSync(path, JSON.stringify({ ...verified, assertions: [{ ...verified.assertions[0], ...patch }, ...verified.assertions.slice(1)] }));
    expect(replanScopeIssue(dir, artifacts, expected)).toContain("contract.json");
  }
  writeFileSync(path, JSON.stringify({ ...verified, play: "another/client" }));
  expect(replanScopeIssue(dir, artifacts, expected)).toContain("contract.json");
  writeFileSync(path, "not JSON");
  expect(replanScopeIssue(dir, artifacts, expected)).toContain("contract.json");
  expect(() => expectedReplan(dir, artifacts, "Batch 10.")).toThrow(/contract.json/);
});

test("adding or removing an optional file, altering requirements, and missing required files need review", () => {
  for (const file of ["prereqs.json", "golive.md", "requirements.json"]) {
    const expected = expectedReplan(dir, artifacts, "Batch 10.");
    writeFileSync(join(dir, file), "");
    expect(replanScopeIssue(dir, artifacts, expected)).toContain(file);
    const present = expectedReplan(dir, artifacts, "Batch 10.");
    writeFileSync(join(dir, file), "changed");
    expect(replanScopeIssue(dir, artifacts, present)).toContain(file);
    rmSync(join(dir, file));
    expect(replanScopeIssue(dir, artifacts, present)).toContain(file);
  }
  const expected = expectedReplan(dir, artifacts, "Batch 10.");
  rmSync(join(dir, "spec.md"));
  expect(replanScopeIssue(dir, artifacts, expected)).toContain("spec.md");
  expect(() => expectedReplan(dir, artifacts, "Batch 10.")).toThrow(/spec.md/);
});

test("missing or incomplete signed expectations and changes to the artifact list fail closed", () => {
  const expected = expectedReplan(dir, artifacts, "Batch 10.");
  expect(replanScopeIssue(dir, artifacts, undefined)).not.toBeNull();
  expect(replanScopeIssue(dir, artifacts, {})).not.toBeNull();
  expect(replanScopeIssue(dir, artifacts, { ...expected, "legacy.md": null })).not.toBeNull();
  expect(replanScopeIssue(dir, [...artifacts, "future.md?"], expected)).not.toBeNull();
});
