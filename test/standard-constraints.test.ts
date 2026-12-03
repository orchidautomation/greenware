import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir } from "../src/core/factory.ts";
import { loadStandards, parsePrecedes, parseRequiresInput, setStandard, type Standard } from "../src/core/standards.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const BASE_PLAN = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");
const BASE_MMD = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "workflow.mmd"), "utf8");

const std = (key: string, extra: Partial<Standard>): Standard => ({ key, rule: "r", implementation: "", golden: [], version: 2, by: "b", at: "x", ...extra });

const PERSONA = std("persona.buckets", { requiresInput: [{ function: "t_verify01", input: "Persona buckets", matches: "A, B, C" }] });
const FREE_FIRST = std("enrich.free-first", { precedes: [{ first: "t_freecheck", then: "findymail" }] });

/** A play folder at the end of Plan: the lookalikes fixture plus the given primitives node, standards rows and graph. */
function play(o: { standards: Standard[]; node?: string; rows?: string; mmd?: string; reuse?: string; catalog?: Array<{ id: string; name: string }> }) {
  const dir = join(t.f.root, "play");
  const ctx = join(dir, ".greenware", "context", "client");
  mkdirSync(ctx, { recursive: true });
  writeFileSync(join(ctx, "standards.json"), JSON.stringify({ standards: o.standards }));
  if (o.catalog) {
    writeFileSync(join(ctx, "functions.json"), JSON.stringify({ collectedAt: "x", workspaceId: "ws", functions: o.catalog.map((c) => ({ ...c, kind: "table_function", source: "custom", description: null, createdAt: null, inputs: [], outputs: [] })) }));
  }
  let plan = BASE_PLAN.replace("11. Rep task to seed AE.", `11. Rep task to seed AE.${o.node ? `\n12. ${o.node}` : ""}`);
  plan = plan.replace("\n## Function reuse", `\n## Standards\n| Standard | Node | Why |\n|---|---|---|\n${o.rows ?? ""}\n\n## Function reuse`);
  if (o.reuse) plan = plan.replace("| suppression_check (`t_suppress`)", `${o.reuse}\n| suppression_check (\`t_suppress\`)`);
  writeFileSync(join(dir, "plan.md"), plan);
  writeFileSync(join(dir, "workflow.mmd"), o.mmd ?? BASE_MMD);
  writeFileSync(join(dir, "prereqs.json"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json")));
  writeFileSync(join(dir, "contract.json"), '{"assertions":[]}');
  return validateStage("plan", dir, t.f.config);
}

const VERIFY_NODE = "Tool (clay_function): person verification `t_verify01`, `Persona buckets: A, B, C`.";
const PERSONA_ROW = "| `persona.buckets` | 12 | passes `Persona buckets: A, B, C` |";

test("a prose-only standard file loads unchanged, and setting one writes no constraint keys", () => {
  t = tempFactory();
  const legacy = { key: "customer.definition", rule: "Active on any brand", implementation: "", golden: [], version: 1, by: "sam", at: "2026-01-01T00:00:00Z" };
  writeFileSync(join(clientDir(t.f, "acme"), "standards.json"), JSON.stringify({ standards: [legacy] }));
  expect(loadStandards(t.f, "acme")).toEqual([legacy]);
  setStandard(t.f, "acme", { key: "geo.default", rule: "US only", by: "sam" });
  const written = JSON.parse(readFileSync(join(clientDir(t.f, "acme"), "standards.json"), "utf8")).standards;
  expect(written[0]).toEqual(legacy);
  expect(Object.keys(written[1]).sort()).toEqual(["at", "by", "golden", "implementation", "key", "rule", "version"]);
});

test("requiresInput: a compliant plan passes; a missing or different value fails, naming the standard", () => {
  t = tempFactory();
  expect(play({ standards: [PERSONA], node: VERIFY_NODE, rows: PERSONA_ROW })).toEqual([]);
  // The function is called with no persona line.
  expect(play({ standards: [PERSONA], node: "Tool (clay_function): person verification `t_verify01`.", rows: PERSONA_ROW })).toEqual([
    'plan.md: standard `persona.buckets` (v2) requires every node that calls t_verify01 to pass `Persona buckets: A, B, C`; node 12 under "## Primitives" doesn\'t. Write it in that node, in backticks, as `Persona buckets: <value>`',
  ]);
  // A narrower value is still not the standard's value.
  expect(play({ standards: [PERSONA], node: "person verification `function:t_verify01`, `Persona buckets: A, B`", rows: "| `persona.buckets` | 12 | `Persona buckets: A, B` |" })).toEqual([
    "plan.md: standard `persona.buckets` (v2): node 12 passes `Persona buckets: A, B` to t_verify01, but the standard requires exactly \"A, B, C\"",
    'plan.md "## Standards": `persona.buckets`\'s row must quote, in backticks, the input that satisfies it (`Persona buckets: A, B, C`), so a reviewer sees it at Gate A',
  ]);
  // Blank is the case the standard exists for.
  expect(play({ standards: [PERSONA], node: "`t_verify01` with `Persona buckets: `", rows: PERSONA_ROW })[0]).toContain('passes `Persona buckets: ` to t_verify01, but the standard requires exactly "A, B, C"');
});

test("requiresInput: the function is found by its catalog name too, and a reuse row can't hide it", () => {
  t = tempFactory();
  const catalog = [{ id: "t_suppress", name: "suppression_check" }, { id: "t_verify01", name: "person_verification" }];
  expect(play({ standards: [PERSONA], node: "Tool (clay_function): person_verification.", rows: PERSONA_ROW, catalog })[0]).toContain("node 12 under \"## Primitives\" doesn't");
  // Function reuse says it's used, Primitives never names it.
  expect(play({ standards: [PERSONA], reuse: "| verifier (`t_verify01`) | node 8 | persona check |", rows: PERSONA_ROW })).toEqual([
    'plan.md "## Function reuse" marks t_verify01 as used, but no node under "## Primitives" names it. Name t_verify01 in the node that calls it, with `Persona buckets: …`, so standard `persona.buckets` (v2) can be checked',
  ]);
  // "not used" rows and plans that never call it: the constraint doesn't apply, and n/a is fine.
  expect(play({ standards: [PERSONA], reuse: "| verifier (`t_verify01`) | not used | no people in this play |", rows: "| `persona.buckets` | n/a | no people in this play |" })).toEqual([]);
});

test("requiresInput: n/a is refused while the function is called, and the row must quote the value", () => {
  t = tempFactory();
  expect(play({ standards: [PERSONA], node: VERIFY_NODE, rows: "| `persona.buckets` | n/a | not relevant |" })).toEqual([
    'plan.md "## Standards": `persona.buckets` can\'t be n/a: the plan calls t_verify01, so its constraints apply',
  ]);
  expect(play({ standards: [PERSONA], node: VERIFY_NODE, rows: "| `persona.buckets` | 12 | verified |" })).toEqual([
    'plan.md "## Standards": `persona.buckets`\'s row must quote, in backticks, the input that satisfies it (`Persona buckets: A, B, C`), so a reviewer sees it at Gate A',
  ]);
});

test("requiresInput with a regex: a full match passes, a partial one fails", () => {
  t = tempFactory();
  const s = std("persona.buckets", { requiresInput: [{ function: "t_verify01", input: "Persona buckets", matches: "A, B(, C)?", regex: true }] });
  expect(play({ standards: [s], node: "`t_verify01`, `Persona buckets: A, B`", rows: "| `persona.buckets` | 12 | `Persona buckets: A, B` |" })).toEqual([]);
  expect(play({ standards: [s], node: "`t_verify01`, `Persona buckets: A, B, C, D`", rows: "| `persona.buckets` | 12 | `Persona buckets: A, B, C, D` |" })[0]).toBe(
    "plan.md: standard `persona.buckets` (v2): node 12 passes `Persona buckets: A, B, C, D` to t_verify01, but the standard requires a value matching /^(?:A, B(, C)?)$/",
  );
});

const ORDER_ROW = "| `enrich.free-first` | 4 → 5 | `Free check t_freecheck` runs first |";
const mmd = (edges: string) => `flowchart LR\n${edges}\n`;

test("precedes: the free check must sit on every path to the paid node", () => {
  t = tempFactory();
  const node = "Tool (clay_action): findymail email, after `t_freecheck`.";
  const good = mmd("  T[Trigger] --> F[Free check t_freecheck]\n  F -- ok --> P[Findymail email]\n  F -- default --> X[Skip]");
  expect(play({ standards: [FREE_FIRST], node, rows: ORDER_ROW, mmd: good })).toEqual([]);
  // A branch that reaches the paid node without the check.
  const branch = mmd("  T[Trigger] --> C{Has domain}\n  C -- yes --> F[Free check t_freecheck]\n  F --> P[Findymail email]\n  C -- default --> P");
  expect(play({ standards: [FREE_FIRST], node, rows: ORDER_ROW, mmd: branch })).toEqual([
    'workflow.mmd: standard `enrich.free-first` (v2) requires t_freecheck to run before findymail on every path, but Trigger → Has domain → Findymail email reaches "Findymail email" without passing it',
  ]);
  // The check after the paid node.
  const after = mmd("  T[Trigger] --> P[Findymail email] --> F[Free check t_freecheck]");
  expect(play({ standards: [FREE_FIRST], node, rows: ORDER_ROW, mmd: after })[0]).toContain("Trigger → Findymail email reaches");
  // No check at all.
  expect(play({ standards: [FREE_FIRST], node, rows: ORDER_ROW, mmd: mmd("  T[Trigger] --> P[Findymail email]") })).toEqual([
    "workflow.mmd: standard `enrich.free-first` (v2) requires t_freecheck to run before findymail on every path, but no node in the graph names t_freecheck",
  ]);
});

test("precedes: a paid node only in Primitives can't hide from the graph; a plan without it is unconstrained", () => {
  t = tempFactory();
  expect(play({ standards: [FREE_FIRST], node: "Tool (clay_action): findymail email.", rows: ORDER_ROW })).toEqual([
    'workflow.mmd: standard `enrich.free-first` (v2) requires t_freecheck before findymail; node 12 under "## Primitives" names findymail, but workflow.mmd has no node for it. Draw it as its own node (its label naming findymail) so its order can be checked',
  ]);
  expect(play({ standards: [FREE_FIRST], rows: "| `enrich.free-first` | n/a | no paid email step |" })).toEqual([]);
  // n/a and an unquoted row are refused once the paid node is in the graph.
  const good = mmd("  T[Trigger] --> F[Free check t_freecheck] --> P[Findymail email]");
  expect(play({ standards: [FREE_FIRST], rows: "| `enrich.free-first` | n/a | not needed here |", mmd: good })).toEqual([
    'plan.md "## Standards": `enrich.free-first` can\'t be n/a: the plan has findymail, so its constraints apply',
  ]);
  expect(play({ standards: [FREE_FIRST], rows: "| `enrich.free-first` | 4 | free check first |", mmd: good })).toEqual([
    'plan.md "## Standards": `enrich.free-first`\'s row must quote, in backticks, the node that runs first (it names t_freecheck), so a reviewer sees it at Gate A',
  ]);
});

test("gw client standard flags parse into constraints, and bad ones are refused with an example", () => {
  expect(parseRequiresInput("function:t_verify01:Persona buckets=A, B, C")).toEqual({ function: "t_verify01", input: "Persona buckets", matches: "A, B, C" });
  expect(parseRequiresInput("wf_crmsave01: Mode = ^(test|dry)$", true)).toEqual({ function: "wf_crmsave01", input: "Mode", matches: "^(test|dry)$", regex: true });
  expect(() => parseRequiresInput("Persona buckets=A")).toThrow(/must look like t_abc123:Persona buckets=A, B, C/);
  expect(() => parseRequiresInput("t_verify01:Persona buckets=")).toThrow(/must look like/);
  expect(() => parseRequiresInput("t_verify01:Mode=(unclosed", true)).toThrow(/isn't a valid regular expression/);
  expect(parsePrecedes("t_freecheck before findymail")).toEqual({ first: "t_freecheck", then: "findymail" });
  expect(() => parsePrecedes("t_freecheck, findymail")).toThrow(/must look like t_freecheck before findymail/);
});

test("constraints are versioned with the standard: kept when omitted, replaced when given, cleared on request", () => {
  t = tempFactory();
  const req = parseRequiresInput("t_verify01:Persona buckets=A, B, C");
  setStandard(t.f, "acme", { key: "persona.buckets", rule: "Pass the buckets", requiresInput: [req], precedes: [parsePrecedes("t_freecheck before findymail")] });
  const v2 = setStandard(t.f, "acme", { key: "persona.buckets", rule: "Pass the buckets, always" });
  expect(v2.version).toBe(2);
  expect(v2.requiresInput).toEqual([req]);
  expect(v2.precedes).toEqual([{ first: "t_freecheck", then: "findymail" }]);
  const md = readFileSync(join(clientDir(t.f, "acme"), "standards.md"), "utf8");
  expect(md).toContain("- Requires: every node that calls `t_verify01` passes `Persona buckets: A, B, C`");
  expect(md).toContain("- Order: `t_freecheck` runs before `findymail` on every path");
  const v3 = setStandard(t.f, "acme", { key: "persona.buckets", rule: "Pass the buckets", clearConstraints: true });
  expect(v3.requiresInput).toBeUndefined();
  expect(v3.precedes).toBeUndefined();
});
