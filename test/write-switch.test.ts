import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir } from "../src/core/factory.ts";
import { draftWrites } from "../src/core/draft-reach.ts";
import type { DoorSwitch } from "../src/core/golive.ts";
import { declaredWriteSwitches, shortlistWriteSwitches } from "../src/core/standard-constraints.ts";
import { parseWriteSwitch, setStandard, type Standard } from "../src/core/standards.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/**
 * Write switches (ORCHID-296) guard writes to a client's system of record. Every way a plan could reach Gate A
 * with writes on, a switch input missing, or a text value Clay won't treat as a boolean must fail Plan.
 */

let t: TempFactory;
afterEach(() => t?.cleanup());

const BASE_PLAN = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");

const SWITCH = { function: "wf_crmsave01", writesWhen: { Production: true, "Dry Run": false } };
const CRM = (extra: Partial<Standard> = {}): Standard => ({ key: "crm.writes", rule: "CRM writes only behind the switch", implementation: "", golden: [], version: 3, by: "b", at: "x", writeSwitch: [SWITCH], ...extra });

const DRY = "`Production: false`, `Dry Run: true`";
const NODE = `Tool (clay_function): save to CRM \`wf_crmsave01\`, ${DRY}.`;
const ROW = `| \`crm.writes\` | 12 | dry run: ${DRY} |`;
const ASSERTION = { id: "A9", kind: "deterministic", statement: "switch:wf_crmsave01 in dry run nothing is written to the CRM", status: "pending", pathNode: "save to CRM", evidence: "the dry-run row's node outputs", tool: "gw clay workflows runs get" };

/** A play at the end of Plan: the lookalikes fixture plus a node 12, a Standards table, a contract and maybe golive.md / functions.md. */
function play(o: { standards?: Standard[]; node?: string; nodes?: string[]; row?: string; assertions?: unknown[]; golive?: string; shortlist?: string; reuse?: string; catalog?: Array<{ id: string; name: string }> }) {
  const dir = join(t.f.root, "play");
  const ctx = join(dir, ".greenware", "context", "client");
  mkdirSync(ctx, { recursive: true });
  writeFileSync(join(ctx, "standards.json"), JSON.stringify({ standards: o.standards ?? [] }));
  if (o.shortlist) writeFileSync(join(ctx, "functions.md"), o.shortlist);
  if (o.catalog) {
    writeFileSync(join(ctx, "functions.json"), JSON.stringify({ collectedAt: "x", workspaceId: "ws", functions: o.catalog.map((c) => ({ ...c, kind: "workflow_function", source: "custom", description: null, createdAt: null, inputs: [], outputs: [] })) }));
  }
  const extra = (o.nodes ?? (o.node === undefined ? [NODE] : o.node ? [o.node] : [])).map((n, i) => `\n${12 + i}. ${n}`).join("");
  let plan = BASE_PLAN.replace("11. Rep task to seed AE.", `11. Rep task to seed AE.${extra}`);
  // The contract's switch assertion names this node, so the plan's Graph table has it (ORCHID-733).
  plan = plan.replace("| Rep task: seed AE | rep task | — |", "| Rep task: seed AE | rep task | — |\n| save to CRM | tool | — |");
  if (o.standards?.length) plan = plan.replace("\n## Function reuse", `\n## Standards\n| Standard | Node | Why |\n|---|---|---|\n${o.row ?? ROW}\n\n## Function reuse`);
  if (o.reuse) plan = plan.replace("| suppression_check (`t_suppress`)", `${o.reuse}\n| suppression_check (\`t_suppress\`)`);
  writeFileSync(join(dir, "plan.md"), plan);
  writeFileSync(join(dir, "workflow.mmd"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "workflow.mmd")));
  writeFileSync(join(dir, "prereqs.json"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json")));
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ assertions: o.assertions ?? [ASSERTION] }));
  if (o.golive) writeFileSync(join(dir, "golive.md"), o.golive);
  return validateStage("plan", dir, t.f.config);
}

const LABEL = "standard `crm.writes` (v3)";

test("a plan that calls a switched function in dry run, with real booleans, passes", () => {
  t = tempFactory();
  expect(play({ standards: [CRM()] })).toEqual([]);
  // Writes go on at go-live, as a real boolean.
  expect(play({ standards: [CRM()], golive: '# Go-live\n- node "save to CRM" inputMappingConfig.Production.value: false → true\n- node "save to CRM" inputMappingConfig.dryRun.value: true → false\n' })).toEqual([]);
});

test("a switch input left out fails, naming the input and the dry-run values", () => {
  t = tempFactory();
  expect(play({ standards: [CRM()], node: "save to CRM `wf_crmsave01`, `Production: false`." })).toEqual([
    `plan.md: ${LABEL}: node 12 calls wf_crmsave01 without the switch input \`Dry Run\`. Pass every switch input explicitly, as a real boolean, starting in dry run: ${DRY}`,
  ]);
  // Written in prose, not as a backticked input, is the same as left out.
  expect(play({ standards: [CRM()], node: "save to CRM `wf_crmsave01` with Production false and Dry Run true." })).toHaveLength(2);
});

test("text, quoted, capitalized, numeric or mapped values are not booleans", () => {
  t = tempFactory();
  const node = (v: string) => `save to CRM \`wf_crmsave01\`, \`Production: ${v}\`, \`Dry Run: true\`.`;
  const notBoolean = (v: string) =>
    `plan.md: ${LABEL}: node 12 passes \`Production: ${v}\` to wf_crmsave01, which isn't a real boolean. Clay doesn't turn text or other values into a boolean, so the switch must be the literal \`Production: false\` (no quotes)`;
  for (const v of ['"true"', '"false"', "'false'", "True", "FALSE", "1", "0", "yes", "{{Production}}", "/Production"]) {
    expect(play({ standards: [CRM()], node: node(v), row: `| \`crm.writes\` | 12 | ${DRY} |` })).toEqual([notBoolean(v)]);
  }
});

test("a play that doesn't start in dry run fails, even one input away from writing", () => {
  t = tempFactory();
  const on = (input: string, v: string, dry: string) => `plan.md: ${LABEL}: node 12 passes \`${input}: ${v}\` to wf_crmsave01, which turns writes on. A play starts in dry run (${dry}); turning writes on is a golive.md edit, after Verify's dry run`;
  // Production on, Dry Run still true: one flip from a live write.
  expect(play({ standards: [CRM()], node: "save to CRM `wf_crmsave01`, `Production: true`, `Dry Run: true`." })).toEqual([on("Production", "true", DRY)]);
  // Both at their write values.
  expect(play({ standards: [CRM()], node: "save to CRM `wf_crmsave01`, `Production: true`, `Dry Run: false`." })).toEqual([on("Production", "true", DRY), on("Dry Run", "false", DRY)]);
  // Two nodes call it; the second writes.
  expect(play({ standards: [CRM()], nodes: [NODE, "retry save `wf_crmsave01`, `Production: false`, `Dry Run: false`."] })).toEqual([
    `plan.md: ${LABEL}: node 13 passes \`Dry Run: false\` to wf_crmsave01, which turns writes on. A play starts in dry run (${DRY}); turning writes on is a golive.md edit, after Verify's dry run`,
  ]);
});

test("the contract needs a deterministic switch: assertion for Verify's dry run", () => {
  t = tempFactory();
  expect(play({ standards: [CRM()], assertions: [] })).toEqual([
    `contract.json needs an assertion tagged switch:wf_crmsave01 (its statement starts with the tag, kind deterministic): Verify runs wf_crmsave01's path in dry run (${DRY}) and proves from the run's nodes that nothing was written`,
  ]);
  expect(play({ standards: [CRM()], assertions: [{ ...ASSERTION, kind: "judgment" }] })).toEqual([
    "contract.json: the switch:wf_crmsave01 assertion is a judgment; make it deterministic, so Verify proves the dry run from the run's nodes",
  ]);
  // A tag for another function doesn't count.
  expect(play({ standards: [CRM()], assertions: [{ ...ASSERTION, statement: "switch:wf_crmsave01x dry run" }] })[0]).toContain("needs an assertion tagged switch:wf_crmsave01");
});

test("the Standards row quotes the dry-run values and can't be n/a while the function is called", () => {
  t = tempFactory();
  expect(play({ standards: [CRM()], row: "| `crm.writes` | n/a | no CRM here |" })).toEqual(["plan.md \"## Standards\": `crm.writes` can't be n/a: the plan calls wf_crmsave01, so its constraints apply"]);
  expect(play({ standards: [CRM()], row: "| `crm.writes` | 12 | dry run first |" })).toEqual([
    "plan.md \"## Standards\": `crm.writes`'s row must quote, in backticks, the switch's dry-run value (`Production: false`), so a reviewer sees it at Gate A",
    "plan.md \"## Standards\": `crm.writes`'s row must quote, in backticks, the switch's dry-run value (`Dry Run: true`), so a reviewer sees it at Gate A",
  ]);
  // Not called: the switch doesn't apply, and n/a with a reason is fine.
  expect(play({ standards: [CRM()], node: "", row: "| `crm.writes` | n/a | this play writes nothing to the CRM |", assertions: [] })).toEqual([]);
});

test("a call by catalog name is checked, and a Function reuse row can't hide one", () => {
  t = tempFactory();
  const catalog = [{ id: "t_suppress", name: "suppression_check" }, { id: "wf_crmsave01", name: "save_to_crm" }];
  expect(play({ standards: [CRM()], node: "Tool (clay_function): save_to_crm, `Production: true`, `Dry Run: false`.", catalog })).toHaveLength(2);
  expect(play({ standards: [CRM()], node: "", reuse: "| save_to_crm (`wf_crmsave01`) | node 9 | CRM save |", assertions: [] })).toEqual([
    `plan.md "## Function reuse" marks wf_crmsave01 as used, but no node under "## Primitives" names it. Name wf_crmsave01 in the node that calls it, passing ${DRY}, so ${LABEL} can be checked`,
  ]);
});

test("golive.md must flip a switch to a real boolean, never to text", () => {
  t = tempFactory();
  const errs = play({ standards: [CRM()], golive: '- node "save to CRM" inputMappingConfig.Production.value: false → "true"\n- node "save to CRM" inputMappingConfig.dry_run.value: true → false\n' });
  expect(errs).toEqual([
    'golive.md line 1: the go-live edit of `Production` (node "save to CRM" inputMappingConfig.Production.value: false → "true") sets it to "true", not a real boolean; write true or false without quotes. Clay doesn\'t turn text into a boolean',
  ]);
  // The go-live edit of a switch input names its node and path: a free-form line is refused as not an edit.
  const loose = play({ standards: [CRM()], golive: "- node 12, Production: false → true\n" });
  expect(loose).toHaveLength(1);
  expect(loose[0]).toStartWith("golive.md line 1 has an arrow but is not an edit");
});

const SHORTLIST = (line: string) =>
  `# Acme: function shortlist\n\n## Use these\n### save_to_crm\n- Id: \`wf_crmsave01\`\n- Does: saves accounts to the CRM\n${line}\n- Use when: writing\n- Covers: crm write\n\n### suppression_check\n- Id: \`t_suppress\`\n- Does: x\n\n## Candidates\nNone.\n`;

test("a switch declared in functions.md is enforced without any standard", () => {
  t = tempFactory();
  const shortlist = SHORTLIST("- Write switch: `Production`=true, `Dry Run`=false");
  expect(shortlistWriteSwitches(shortlist)).toEqual({ switches: [{ function: "wf_crmsave01", writesWhen: { Production: true, "Dry Run": false }, label: "the write switch functions.md declares for wf_crmsave01" }], errors: [] });
  expect(play({ shortlist })).toEqual([]);
  expect(play({ shortlist, node: 'save to CRM `wf_crmsave01`, `Production: "true"`, `Dry Run: true`.' })).toEqual([
    "plan.md: the write switch functions.md declares for wf_crmsave01: node 12 passes `Production: \"true\"` to wf_crmsave01, which isn't a real boolean. Clay doesn't turn text or other values into a boolean, so the switch must be the literal `Production: false` (no quotes)",
  ]);
  expect(play({ shortlist, node: "save to CRM `wf_crmsave01`, `Production: false`." })[0]).toContain("without the switch input `Dry Run`");
  // A standard on the same function takes over (one set of errors, labelled by the standard).
  expect(play({ shortlist, standards: [CRM()], node: "save to CRM `wf_crmsave01`, `Production: false`." })).toEqual([
    `plan.md: ${LABEL}: node 12 calls wf_crmsave01 without the switch input \`Dry Run\`. Pass every switch input explicitly, as a real boolean, starting in dry run: ${DRY}`,
  ]);
});

test("a functions.md switch line that can't be read fails Plan instead of vanishing", () => {
  t = tempFactory();
  for (const line of ["- Write switch: Production=yes", "- Write switch: `Production`", "- Write switch:", "- Write switch: `Production`=true, `Production`=false"]) {
    expect(play({ shortlist: SHORTLIST(line) })).toEqual([
      'functions.md: "save_to_crm" has a "- Write switch:" line that can\'t be read, so the switch can\'t be checked. A person fixes it in the client\'s functions.md as: - Write switch: `Production`=true, `Dry Run`=false (each input and the real boolean that turns writes on), under an entry with a "- Id:" line',
    ]);
  }
});

test("gw client standard --write-switch parses real booleans only and is versioned with the standard", () => {
  expect(parseWriteSwitch("workflow:wf_crmsave01: Production=true, Dry Run = false")).toEqual(SWITCH);
  for (const bad of ["wf_crmsave01", "wf_crmsave01:Production", "wf_crmsave01:Production=\"true\"", "wf_crmsave01:Production=True", "crm:Production=true", "wf_crmsave01:Production=true,Production=false"]) {
    expect(() => parseWriteSwitch(bad)).toThrow(/must look like wf_crmsave:Production=true,Dry Run=false/);
  }
  t = tempFactory();
  setStandard(t.f, "acme", { key: "crm.writes", rule: "CRM writes only behind the switch", writeSwitch: [SWITCH] });
  const v2 = setStandard(t.f, "acme", { key: "crm.writes", rule: "CRM writes only behind the switch, dry run first" });
  expect(v2.writeSwitch).toEqual([SWITCH]);
  expect(readFileSync(join(clientDir(t.f, "acme"), "standards.md"), "utf8")).toContain(
    "- Write switch: `wf_crmsave01` writes only when `Production: true`, `Dry Run: false`. Plans start in dry run: every node that calls it passes `Production: false`, `Dry Run: true`",
  );
  expect(setStandard(t.f, "acme", { key: "crm.writes", clearConstraints: true }).writeSwitch).toBeUndefined();
});

test("the switches a play declares decide whether a test run of the draft would write (ORCHID-752)", () => {
  t = tempFactory();
  play({ standards: [CRM()] });
  const switches = declaredWriteSwitches(join(t.f.root, "play"));
  const outside = (nodes: unknown, declared: DoorSwitch[]) => draftWrites({ nodes, summary: { edges: [] } }, null, { switches: declared, readOnly: [], client: "acme", play: "p", read: () => undefined }).map((s) => s.name);
  const graph = (production: unknown, dryRun: unknown) => [{
    id: "n12", name: "save to CRM", nodeType: "subworkflow_call", subworkflowId: "wf_crmsave01",
    inputMappingConfig: { Production: { type: "static", value: production }, "Dry Run": { type: "static", value: dryRun } },
  }];
  expect(outside(graph(false, true), switches)).toEqual([]);
  // One input at its write value, or text Clay won't read as a boolean, is not a dry run.
  for (const [production, dryRun] of [[true, true], [false, false], ["false", true]]) {
    expect(outside(graph(production, dryRun), switches)).toEqual(["save to CRM"]);
  }
  expect(outside(graph(false, true), [])).toEqual(["save to CRM"]);
});
