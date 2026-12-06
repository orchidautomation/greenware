import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDecisionConstraints } from "../src/core/decision-constraints.ts";
import { validateStage } from "../src/core/validate.ts";
import { type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

// ORCHID-430: a `constraint.` decision is checked against Plan the way the same shape on a standard is.
let t: TempFactory;
afterEach(() => t?.cleanup());

/** A play folder with a decisions snapshot and nothing else the checks need beyond what each test writes. */
function folder(decisions: Array<{ key: string; value: string }>) {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  const client = join(dir, ".greenware", "context", "client");
  mkdirSync(client, { recursive: true });
  writeFileSync(join(client, "workspace.json"), JSON.stringify(wsFacts()));
  writeFileSync(
    join(client, "decisions.jsonl"),
    decisions.map((d) => JSON.stringify({ ...d, by: "sam", at: "2026-12-01T00:00:00.000Z" })).join("\n") + (decisions.length ? "\n" : ""),
  );
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n  F[t_freecheck] --> A[findymail] --> B[done]\n");
  return dir;
}

const plan = (...nodes: string[]) => `# Plan\n\n## Primitives\n${nodes.map((n, i) => `${i + 1}. ${n}`).join("\n")}\n`;

const persona = (matches: string) =>
  JSON.stringify({ requiresInput: [{ function: "t_persona", input: "Persona", matches }] });

test("a plan that contradicts a checked decision's requiresInput fails at Plan", () => {
  const dir = folder([{ key: "constraint.persona", value: persona("ICP-A") }]);
  writeFileSync(join(dir, "plan.md"), plan("Tool (clay_function): t_persona, with `Persona: ICP-B`."));
  const errors = checkDecisionConstraints(dir).join("\n");
  expect(errors).toContain("decision `constraint.persona`");
  expect(errors).toContain("`Persona: ICP-B`");
  // The stage's own errors include it, so a stage cannot pass with the contradiction.
  expect(validateStage("plan", dir, t.f.config).join("\n")).toContain("decision `constraint.persona`");
});

test("a plan that satisfies the decision, or only has an unrelated decision, passes", () => {
  const satisfied = folder([{ key: "constraint.persona", value: persona("ICP-A") }]);
  writeFileSync(join(satisfied, "plan.md"), plan("Tool (clay_function): t_persona, with `Persona: ICP-A`."));
  expect(checkDecisionConstraints(satisfied)).toEqual([]);

  const unrelated = folder([{ key: "outreach.sequencer", value: "instantly" }]);
  writeFileSync(join(unrelated, "plan.md"), plan("Tool (clay_function): t_persona, with `Persona: ICP-B`."));
  expect(checkDecisionConstraints(unrelated)).toEqual([]);
  expect(validateStage("plan", unrelated, t.f.config).join("\n")).not.toContain("decision `");
});

test("a checked decision's precedes rule catches a graph that reaches the second node without the first", () => {
  const dir = folder([{ key: "constraint.order", value: JSON.stringify({ precedes: [{ first: "t_freecheck", then: "findymail" }] }) }]);
  writeFileSync(join(dir, "plan.md"), plan("Tool: findymail.", "Tool: t_freecheck."));
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n  A[findymail] --> B[done]\n  F[t_freecheck] --> B\n");
  expect(checkDecisionConstraints(dir).join("\n")).toContain("decision `constraint.order` requires t_freecheck to run before findymail");
});

test("a checked decision's writeSwitch rule keeps the plan in dry run and needs the switch assertion", () => {
  const dir = folder([{ key: "constraint.crm", value: JSON.stringify({ writeSwitch: [{ function: "wf_crmsave", writesWhen: { Production: true } }] }) }]);
  writeFileSync(join(dir, "plan.md"), plan("Tool (clay_function): wf_crmsave, with `Production: true`."));
  let errors = checkDecisionConstraints(dir).join("\n");
  expect(errors).toContain("decision `constraint.crm`");
  expect(errors).toContain("turns writes on");

  writeFileSync(join(dir, "plan.md"), plan("Tool (clay_function): wf_crmsave, with `Production: false`."));
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ assertions: [{ id: "s1", statement: "switch:wf_crmsave stays in dry run", kind: "deterministic" }] }));
  errors = checkDecisionConstraints(dir).join("\n");
  expect(errors).not.toContain("turns writes on");
  expect(errors).not.toContain("needs an assertion");
});

test("only the latest value of a re-decided constraint binds the plan", () => {
  // The log is append-only: ICP-A stays in it, but ICP-B is the decision in force for every stage.
  const dir = folder([
    { key: "constraint.persona", value: persona("ICP-A") },
    { key: "constraint.persona", value: persona("ICP-B") },
  ]);
  writeFileSync(join(dir, "plan.md"), plan("Tool (clay_function): t_persona, with `Persona: ICP-B`."));
  expect(checkDecisionConstraints(dir)).toEqual([]);
});

test("a checked decision whose value can't be read is reported, never skipped", () => {
  const dir = folder([{ key: "constraint.broken", value: "not json" }]);
  writeFileSync(join(dir, "plan.md"), plan("Tool: t_persona."));
  expect(checkDecisionConstraints(dir).join("\n")).toContain("decision `constraint.broken` can't be checked");
});
