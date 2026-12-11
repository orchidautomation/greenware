import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir } from "../src/core/factory.ts";
import { loadStandards, parseGolden, setStandard } from "../src/core/standards.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("standards are keyed and versioned, with history and a rendered page for agents", () => {
  t = tempFactory();
  setStandard(t.f, "acme", { key: "customer.definition", rule: "Active on any brand", golden: [parseGolden("companies:101=excluded as customer")], by: "sam" });
  const v2 = setStandard(t.f, "acme", { key: "customer.definition", rule: "Active on Acme, Acme Gifts or Acme Mail", by: "sam" });
  expect(v2.version).toBe(2);
  expect(v2.golden).toEqual([{ entityType: "companies", recordId: 101, expect: "excluded as customer" }]); // kept from v1
  expect(loadStandards(t.f, "acme").length).toBe(1);
  expect(readFileSync(join(clientDir(t.f, "acme"), "standards-history.jsonl"), "utf8").trim().split("\n").length).toBe(2);
  expect(readFileSync(join(clientDir(t.f, "acme"), "standards.md"), "utf8")).toContain("`customer.definition` (v2)");
  expect(() => parseGolden("company 101")).toThrow(/must look like/);
});

function planDir(standards: unknown[], planExtra: string, contractExtra = "") {
  const dir = join(t.f.root, "play");
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "standards.json"), JSON.stringify({ standards }));
  const plan = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");
  writeFileSync(join(dir, "plan.md"), plan.replace("\n## Function reuse", `\n${planExtra}\n\n## Function reuse`));
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json")));
  const assertion = { id: "A1", kind: "deterministic", statement: contractExtra || "every routed row names an AE", evidence: "the test rows' node outputs", tool: "gw clay workflows runs get" };
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ assertions: [assertion] }));
  return dir;
}

const std = (key: string, golden = false) => ({ key, rule: "r", implementation: "", golden: golden ? [{ entityType: "companies", recordId: 101, expect: "excluded" }] : [], version: 1, by: "b", at: "x" });

test("a plan must map every standard, and applied standards with golden records need a std: assertion", () => {
  t = tempFactory();
  const ok = planDir([std("customer.definition", true), std("geo.default")], "## Standards\n| Standard | Node | Why |\n|---|---|---|\n| `customer.definition` | 14 | resolver + flags |\n| `geo.default` | n/a | no geography in this play |", "std:customer.definition: 101 excluded");
  expect(validateStage("plan", ok, t.f.config)).toEqual([]);

  const missing = planDir([std("customer.definition", true), std("geo.default")], "## Standards\n| Standard | Node | Why |\n|---|---|---|\n| `customer.definition` | 14 | x |", "std:customer.definition: 101 excluded");
  expect(validateStage("plan", missing, t.f.config)).toEqual(['plan.md "## Standards" leaves out `geo.default`: map it to a node, or write "n/a" and why']);

  const noAssertion = planDir([std("customer.definition", true)], "## Standards\n| `customer.definition` | 14 | x |");
  expect(validateStage("plan", noAssertion, t.f.config)[0]).toContain("needs an assertion tagged std:customer.definition");

  const noSection = planDir([std("customer.definition")], "");
  expect(validateStage("plan", noSection, t.f.config)[0]).toContain('missing the heading "## Standards"');
});
