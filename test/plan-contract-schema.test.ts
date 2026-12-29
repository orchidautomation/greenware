import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Assertion } from "../src/core/schemas.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-564: a planner that writes a contract.json outside its schema fails Plan (and retries with the error)
// instead of passing Plan and crashing Gate A. The 2026-12-11 case: a ruling read as `"status": "waived"`.

let t: TempFactory;
afterEach(() => t?.cleanup());

const fixture = (stage: string, file: string) => readFileSync(join(SCRIPTED_DIR, "lookalikes", stage, file), "utf8");

function planErrors(contract: unknown): string[] {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, "plan.md"), fixture("plan", "plan.md"));
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), fixture("plan", "prereqs.json"));
  writeFileSync(join(dir, "contract.json"), JSON.stringify(contract));
  return validateStage("plan", dir, t.f.config);
}

const contract = () => JSON.parse(fixture("spec", "contract.json")) as { assertions: Array<Record<string, unknown>> };

test("a contract assertion the planner marked waived fails Plan, naming the assertion and --waive-gold", () => {
  const c = contract();
  c.assertions[1]!.status = "waived";
  c.assertions[1]!.waiver = "gate-A: A2 will be waived (no labeled ICP set)";
  const errors = planErrors(c).filter((e) => e.startsWith("contract.json"));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("contract.json: assertions.1.status:");
  expect(errors[0]).toContain(`(${c.assertions[1]!.id})`);
  expect(errors[0]).toContain('--waive-gold "<reason>"');
  expect(errors[0]).toContain("not a contract status");
});

test("a contract that matches its schema adds no Plan error, whatever statuses Verify left", () => {
  const c = contract();
  c.assertions[0]!.status = "passed"; // a replan after Verify keeps verdicts
  expect(planErrors(c).filter((e) => e.startsWith("contract.json"))).toEqual([]);
});

test("other schema errors in the contract are reported as they are", () => {
  const c = contract();
  delete c.assertions[0]!.statement;
  const errors = planErrors(c).filter((e) => e.startsWith("contract.json"));
  expect(errors.some((e) => e.startsWith("contract.json: assertions.0.statement:"))).toBe(true);
  expect(errors.join("\n")).not.toContain("--waive-gold");
});

test("a cost cap needs no tool, while every other assertion still does (GitHub #461)", () => {
  const base = { id: "A1", statement: "cost:12/run", kind: "deterministic", evidence: "a person set a cap", status: "pending" };
  expect(Assertion.safeParse(base).success).toBe(true);
  expect(Assertion.safeParse({ ...base, statement: "The cap keeps the ten highest-ranked" }).success).toBe(false);
  expect(Assertion.safeParse({ ...base, tool: "gw clay workflows test-data run" }).success).toBe(true);
});

test("the parts of the contract Plan doesn't edit are left to Spec's check", () => {
  const c = contract() as Record<string, unknown>;
  delete c.play;
  expect(planErrors(c as never).filter((e) => e.startsWith("contract.json"))).toEqual([]);
});
