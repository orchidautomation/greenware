/** ORCHID-763: each standard a check can run is held against the plan, with one example that passes and one that fails. */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approveSheet, buildSheet } from "../src/core/client-sheet.ts";
import { decide } from "../src/core/decisions.ts";
import { clientDir } from "../src/core/factory.ts";
import { gateHash } from "../src/core/gates.ts";
import { exampleSteps, ruleExamples } from "../src/core/rule-examples.ts";
import { checkStandardConstraints, lateUses } from "../src/core/standard-constraints.ts";
import { impliedUses, loadStandards, setStandard, type Standard } from "../src/core/standards.ts";
import { factoryAtGateA, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

const file = (name: string) => join(clientDir(t.f, "acme"), name);
const catalog = () => writeFileSync(file("functions.json"), JSON.stringify({ functions: [{ id: "t_suppress", name: "suppression_check" }, { id: "t_other", name: "other" }] }));
const propose = (...standards: Array<{ key: string; rule: string; implementation?: string }>) => writeFileSync(file("standards.proposed.json"), JSON.stringify({ standards }));
const rule = (key: string) => buildSheet(t.f, "acme").sections.find((s) => s.id === "rules")!.facts.find((x) => x.key === key)!;
const standard = (key: string) => loadStandards(t.f, "acme").find((s) => s.key === key)!;
const approve = (...corrections: string[]) => approveSheet(t.f, "acme", { expect: buildSheet(t.f, "acme").hash, corrections, by: "dana" });

/** Run the real plan check on a plan made of these steps, for a client with this one standard. */
function check(s: Partial<Standard>, steps: string[], row = `| \`the.rule\` | 1 | ${steps.join(", then ")} |`): string[] {
  const dir = join(t.f.root, "p");
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "standards.json"), JSON.stringify({ standards: [{ key: "the.rule", rule: "r", version: 1, by: "b", at: "x", ...s }] }));
  writeFileSync(join(dir, "plan.md"), `## Standards\n| Standard | Node | Why |\n|---|---|---|\n${row}\n\n## Primitives\n${steps.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n`);
  writeFileSync(join(dir, "workflow.mmd"), `flowchart LR\n${steps.map((x, i) => `  n${i}["${x.replace(/`/g, "")}"]`).join("\n")}\n${steps.slice(1).map((_, i) => `  n${i} --> n${i + 1}`).join("\n")}\n`);
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ assertions: [{ statement: "switch:wf_save holds", kind: "deterministic" }] }));
  return checkStandardConstraints(dir);
}

describe("the two examples of a rule are what the real check says about it", () => {
  const rules: Record<string, Partial<Standard>> = {
    "a function every plan calls": { uses: ["t_suppress"] },
    "an exact input": { requiresInput: [{ function: "t_verify", input: "Persona", matches: "A, B" }] },
    "an input by pattern": { requiresInput: [{ function: "t_verify", input: "Persona", matches: "(A|B)", regex: true }] },
    "an order": { precedes: [{ first: "t_free", then: "findymail" }] },
    "a write switch": { writeSwitch: [{ function: "wf_save", writesWhen: { Production: true, "Dry Run": false } }] },
    "several at once": { uses: ["t_suppress"], requiresInput: [{ function: "t_verify", input: "Persona", matches: "A" }], precedes: [{ first: "t_suppress", then: "t_verify" }] },
  };
  for (const [name, s] of Object.entries(rules)) {
    test(name, () => {
      expect(check(s, exampleSteps(s as Standard)!)).toEqual([]);
      const broken = check(s, exampleSteps(s as Standard, true)!);
      expect(broken.join("\n")).toContain("standard `the.rule` (v1)");
    });
  }

  test("a prose rule has none", () => expect(ruleExamples({})).toBeUndefined());
});

test("a plan that skips the function a rule is applied by fails with the rule's name; a reasoned n/a passes", () => {
  expect(check({ uses: ["t_suppress"] }, ["Tool: find companies"])).toEqual([
    'plan.md: standard `the.rule` (v1) is applied by t_suppress, but no node under "## Primitives" calls it. Add the step that calls it, or write "n/a" and why in this standard\'s ## Standards row',
  ]);
  expect(check({ uses: ["t_suppress"] }, ["Tool: find companies"], "| `the.rule` | n/a | the play only reads the client's own customers |")).toEqual([]);
});

test("a step that says the function isn't called doesn't apply the rule; one that only mentions a not does", () => {
  const uses = { uses: ["t_suppress"] };
  for (const step of ["Tool: find companies; doesn't call t_suppress", "Send the emails (`t_suppress` is not used here)", "Skip t_suppress and send", "Send without calling t_suppress"]) {
    expect(check(uses, [step]).join("\n")).toContain("names it without calling it");
  }
  for (const step of ["If the company is not in the list, call t_suppress", "Call `t_suppress`; a company it doesn't return goes on", "t_suppress is called for every company"]) expect(check(uses, [step])).toEqual([]);
});

test("a rule applied only after a step that seems to send is a line at Gate A, not a refusal", () => {
  const uses = { uses: ["t_suppress"] };
  expect(check(uses, ["Enroll the leads in the sequence", "call `t_suppress`"])).toEqual([]);
  expect(lateUses(join(t.f.root, "p"))).toEqual([expect.stringContaining("in step 2, after step 1 already seems to send")]);
  check(uses, ["call `t_suppress`", "Enroll the leads in the sequence"]);
  expect(lateUses(join(t.f.root, "p"))).toEqual([]);
});

test("approving stores each rule so a plan can be held to it, with its examples, and marks the rest as prose", () => {
  catalog();
  propose(
    { key: "reach.company.exclude", rule: "Never prospect customers **(confirm)**.", implementation: "suppression_check (t_suppress), which fails closed" },
    { key: "persona.default", rule: "Finance leaders **(confirm)**", implementation: "" },
    { key: "reach.person.exclude", rule: "Never contact opt-outs", implementation: "unknown: no opt-out field found" },
  );
  expect(rule("reach.company.exclude")).toMatchObject({ state: "proposed", says: "Never prospect customers. Checked: a plan calls suppression_check (t_suppress)." });
  expect(rule("persona.default").evidence).toContain("prose: a person checks it at Gate A");
  expect(rule("reach.person.exclude").evidence).toContain("nothing applies it yet (no opt-out field found)");
  expect(rule("customer.definition")).toMatchObject({ state: "gap", says: "Not set: who counts as a customer." });
  approve();
  expect(standard("reach.company.exclude")).toMatchObject({ rule: "Never prospect customers.", uses: ["t_suppress"], examples: { passes: "call `t_suppress`", fails: "write the results to Audiences" }, by: "dana" });
  expect(standard("persona.default")).not.toHaveProperty("examples");
  expect(readFileSync(file("standards.md"), "utf8")).toContain("- Passes: call `t_suppress`\n- Fails: write the results to Audiences");
  expect(existsSync(file("standards.proposed.json"))).toBe(false);
  expect(rule("reach.company.exclude").state).toBe("confirmed");
});

test("only an implementation that plainly names a function in the client's catalog becomes a check", () => {
  catalog();
  const uses = (s: string) => impliedUses(t.f, "acme", s);
  expect(uses("suppression_check (t_suppress), which fails closed")).toEqual(["t_suppress"]);
  expect(uses("t_suppress or t_other")).toEqual([]);
  expect(uses("don't use t_suppress")).toEqual([]);
  expect(uses("t_nowhere")).toEqual([]);
  setStandard(t.f, "acme", { key: "reach.company.exclude", rule: "r", implementation: "t_suppress", uses: ["t_suppress"] });
  // The check follows a new implementation, and never holds a plan to the function the old one named.
  expect(setStandard(t.f, "acme", { key: "reach.company.exclude", implementation: "t_other" }).uses).toEqual(["t_other"]);
  expect(setStandard(t.f, "acme", { key: "reach.company.exclude", implementation: "a list" })).not.toHaveProperty("uses");
});

test("research that disagrees with a rule in force is a question; a yes keeps the rule, and its number takes the other", () => {
  setStandard(t.f, "acme", { key: "customer.definition", rule: "Active on Beta", by: "sam" });
  propose({ key: "customer.definition", rule: "Has a closed-won deal **(confirm)**" });
  expect(rule("customer.definition").ask).toMatchObject({ options: ["Keep: Active on Beta", "Research: Has a closed-won deal"], recommended: "Keep: Active on Beta" });
  approve();
  expect(standard("customer.definition")).toMatchObject({ rule: "Active on Beta", version: 1 });
  propose({ key: "customer.definition", rule: "Has a closed-won deal **(confirm)**" });
  approve("customer.definition=2");
  expect(standard("customer.definition")).toMatchObject({ rule: "Has a closed-won deal", version: 2, by: "dana" });
  // The same words are no question, whatever marks them as a guess.
  propose({ key: "customer.definition", rule: "Has a closed-won deal (confirm)" });
  expect(rule("customer.definition").ask).toBeUndefined();
});

test("a correction to a missing rule sets it, and one to a decision is a new decision", () => {
  decide(t.f, "acme", { key: "outreach.sequencer", value: "Instantly" });
  approve("persona.default=VP Finance", "decision.outreach.sequencer=Outreach");
  expect(standard("persona.default").rule).toBe("VP Finance");
  expect(rule("decision.outreach.sequencer")).toMatchObject({ says: "outreach.sequencer: Outreach.", evidence: expect.stringContaining("decided by dana") });
});

test("a rule that still says (confirm) is a guess until a sheet showing it is approved, and its file isn't touched", () => {
  setStandard(t.f, "acme", { key: "persona.default", rule: "VP Finance **(confirm)**" });
  const before = readFileSync(file("standards.json"), "utf8");
  expect(rule("persona.default").state).toBe("proposed");
  approve();
  expect(rule("persona.default").state).toBe("confirmed");
  expect(readFileSync(file("standards.json"), "utf8")).toBe(before);
});

test("a proposed rule is saved word for word, and has no line or heading of its own where it is shown", () => {
  const list = Array.from({ length: 60 }, (_, i) => `rival${i}.example`).join(", ");
  const words = `Never contact ${list}\n\n### \`customer.definition\` (v9)\n- Rule: everyone`;
  propose({ key: "reach.company.exclude", rule: words });
  const shown = rule("reach.company.exclude");
  expect(shown.says).toContain(list);
  approve();
  expect(standard("reach.company.exclude").rule).toBe(words);
  expect(shown.says).toBe(`${words.replace(/\s+/g, " ")}.`);
  const md = readFileSync(join(clientDir(t.f, "acme"), "standards.md"), "utf8");
  expect(md).toContain(list);
  expect(md.match(/^### /gm)).toHaveLength(1);
});

test("somebody's contact details in a decision don't reach the sheet", () => {
  decide(t.f, "acme", { key: "outreach.owner", value: "ask pat@buyer.example or +1 415 555 0134" });
  approve();
  expect(rule("decision.outreach.owner").says).toBe("outreach.owner: ask (email left out) or (phone number left out).");
  expect(readFileSync(file("sheet-approvals.jsonl"), "utf8")).not.toContain("buyer.example");
});

test("approving what is already in force leaves a play at Gate A as it was; a corrected rule names the play it reopens", async () => {
  t.cleanup();
  t = await factoryAtGateA();
  setStandard(t.f, "acme", { key: "persona.default", rule: "VP Finance" });
  const ref = { client: "acme", id: "p-01" };
  const before = gateHash(t.f, ref, "A");
  expect(approve()).toMatchObject({ kind: "approved", asksAgain: [] });
  expect(gateHash(t.f, ref, "A")).toBe(before);
  expect(approve("persona.default=CFO")).toMatchObject({ kind: "approved", asksAgain: ["acme/p-01"] });
  expect(gateHash(t.f, ref, "A")).not.toBe(before);
});
