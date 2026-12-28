/**
 * S1: intake and plan validators check substance, not just shape (GREE-12 #8 #11 #12 #13 #18 #19, GREE-13 #10 #13 #18 #20).
 * Each test is built from the finding's repro and fails on the code before this change.
 */
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { holdoutGoldGaps } from "../src/core/coverage.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { isGateApproved } from "../src/core/gates.ts";
import { importGoldCsv } from "../src/core/gold.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { FactoryConfig } from "../src/core/schemas.ts";
import { validateStage } from "../src/core/validate.ts";
import { ScriptedRunner, SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { decideRead as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

const config = FactoryConfig.parse({ schema: "greenware.factory/v1" });
let dirs: string[] = [];
let t: TempFactory | undefined;
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  t?.cleanup();
  t = undefined;
});

function fixture(scenario: string, stage: string): string {
  const d = mkdtempSync(join(tmpdir(), "gw-sub-"));
  dirs.push(d);
  cpSync(join(SCRIPTED_DIR, scenario, stage), d, { recursive: true });
  return d;
}

const read = (d: string, file: string) => readFileSync(join(d, file), "utf8");
const edit = (d: string, file: string, fn: (text: string) => string) => writeFileSync(join(d, file), fn(read(d, file)));
const editJson = (d: string, file: string, fn: (o: any) => void) => {
  const o = JSON.parse(read(d, file));
  fn(o);
  writeFileSync(join(d, file), JSON.stringify(o));
};

const std = (key: string, golden: number[] = []) => ({
  key, rule: "r", implementation: "", version: 1, by: "b", at: "x",
  golden: golden.map((recordId) => ({ entityType: "companies", recordId, expect: "excluded" })),
});
function withStandards(d: string, standards: unknown[]) {
  mkdirSync(join(d, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(d, ".greenware", "context", "client", "standards.json"), JSON.stringify({ standards }));
}
const A_STD = (statement: string, extra: object = {}) => ({ id: "A5", pathNode: "Suppression check", statement, kind: "deterministic", evidence: "runs the golden records", tool: "gw clay workflows runs entries", status: "pending", ...extra });

/** The lookalikes plan with a ## Standards table, and a contract that has the given extra assertion. */
function planErrors(standards: unknown[], table: string, assertion?: object): string[] {
  const d = fixture("lookalikes", "plan");
  cpSync(join(SCRIPTED_DIR, "lookalikes", "spec", "contract.json"), join(d, "contract.json"));
  if (assertion) editJson(d, "contract.json", (c) => c.assertions.push(assertion));
  withStandards(d, standards);
  appendFileSync(join(d, "plan.md"), `\n## Standards\n| Standard | Where | Note |\n|---|---|---|\n${table}\n`);
  return validateStage("plan", d, config).filter((e) => /Standards|std:/.test(e));
}

// ---------------------------------------------------------------------------------------------------------
// GREE-12 #13, GREE-13 #18: standards

test("an n/a that is only prose in the row doesn't turn a standard off (12 #13)", () => {
  const row = "| `customer.definition` | Excluded via Is Customer = true (partner accounts n/a: none in this cut) | x |";
  expect(planErrors([std("customer.definition", [101])], row)[0]).toContain("needs an assertion tagged std:customer.definition");
  expect(planErrors([std("customer.definition", [101])], row, A_STD("std:customer.definition: company 101 is excluded as a customer"))).toEqual([]);
});

test("n/a counts only at the start of the implementation cell and needs a reason (13 #18)", () => {
  const key = std("geo.default");
  expect(planErrors([key], "| `geo.default` | n/a | no geography in this play |")).toEqual([]);
  expect(planErrors([key], "| `geo.default` | n/a: account-level play, it finds no people | |")).toEqual([]);
  expect(planErrors([key], "| `geo.default` | n/a | |")[0]).toContain("is n/a with no reason");
  expect(planErrors([key], "| `geo.default` | n/a: | — |")[0]).toContain("is n/a with no reason");
  expect(planErrors([key], "| `geo.default` | | n/a, see below |")[0]).toContain("maps to nothing");
});

test("the std tag must start the statement of a deterministic or holdout assertion that names the golden records (13 #18)", () => {
  const golden = [std("customer.definition", [101, 2077])];
  const row = "| `customer.definition` | node 4 | x |";
  const ok = A_STD("std:customer.definition: companies 101 and 2077 come out excluded");
  expect(planErrors(golden, row, ok)).toEqual([]);
  expect(planErrors(golden, row, A_STD("Suppression is applied", { evidence: "see std:customer.definition, 101 and 2077" }))[0]).toContain("needs an assertion tagged std:customer.definition");
  expect(planErrors(golden, row, A_STD("A customer check (std:customer.definition) on 101 and 2077"))[0]).toContain("needs an assertion tagged");
  expect(planErrors(golden, row, A_STD("std:customer.definition_extra: 101 and 2077"))[0]).toContain("needs an assertion tagged");
  expect(planErrors(golden, row, { ...ok, kind: "judgment" })[0]).toContain("is a judgment");
  expect(planErrors(golden, row, A_STD("std:customer.definition: company 101 is excluded"))[0]).toContain("must name every golden record it runs (companies 101, companies 2077)");
});

// ---------------------------------------------------------------------------------------------------------
// GREE-12 #8: a one-off search applies a standard that has golden records

function searchSpecErrors(table: string, standards = [std("reach.company.exclude", [123])]): string[] {
  const d = fixture("search", "spec");
  const bd = fixture("search", "decompose");
  cpSync(join(bd, "breakdown.json"), join(d, "breakdown.json"));
  editJson(d, "search.json", (s) => (s.query += " and not (is_customer = true)"));
  edit(d, "spec.md", (s) => s.replace("No additional client standards were supplied.", `| Standard | Query | Note |\n|---|---|---|\n${table}`));
  withStandards(d, standards);
  return validateStage("spec", d, config, "acme/search-01", "one_off_search");
}

test("a one-off search can apply a standard with golden records by quoting the query part that does it (12 #8)", () => {
  expect(searchSpecErrors("| `reach.company.exclude` | `not (is_customer = true)` drops customers; company 123 is one, so it is absent | x |")).toEqual([]);
});

test("a one-off search standard must quote a query part that is in search.json, and say where each golden record falls (12 #8)", () => {
  expect(searchSpecErrors("| `reach.company.exclude` | the query excludes customers; company 123 is absent | x |")[0]).toContain("quote the part of the query");
  expect(searchSpecErrors("| `reach.company.exclude` | `not (is_competitor = true)`; company 123 is absent | x |")[0]).toContain("quote the part of the query");
  expect(searchSpecErrors("| `reach.company.exclude` | `not (is_customer = true)` drops customers | x |")[0]).toContain("say how the query treats the golden record");
  expect(searchSpecErrors("| `reach.company.exclude` | n/a: a one-off list | |")).toEqual([]);
  expect(searchSpecErrors("| `reach.company.exclude` | n/a | |")[0]).toContain("is n/a with no reason");
});

// ---------------------------------------------------------------------------------------------------------
// GREE-12 #11, GREE-13 #13 part one: gold

test("a holdout that names gold/<name>.csv is met by the .jsonl gw client gold writes (12 #11)", () => {
  t = tempFactory();
  const csv = join(t.f.root, "wins.csv");
  writeFileSync(csv, "domain,close_date\nnorthbeam.io,2026-11-01\nledgerly.com,2026-11-02\n");
  importGoldCsv(t.f, "acme", "closed_won", csv);
  const holdout = (evidence: string) => [{ id: "A2", kind: "holdout" as const, evidence }];
  expect(holdoutGoldGaps(clientDir(t.f, "acme"), holdout("verification over gold/closed_won.csv"))).toEqual([]);
  expect(holdoutGoldGaps(clientDir(t.f, "acme"), holdout("verification over gold/closed_won.jsonl"))).toEqual([]);
  expect(holdoutGoldGaps(clientDir(t.f, "acme"), holdout("verification over gold/other.csv"))[0]).toContain("provide gold/other.csv");
});

test("Gate A approves a play whose holdout names closed_won.csv once gw client gold wrote closed_won.jsonl (12 #11)", async () => {
  t = tempFactory();
  const csv = join(t.f.root, "wins.csv");
  writeFileSync(csv, "domain,close_date\nnorthbeam.io,2026-11-01\nledgerly.com,2026-11-02\n");
  importGoldCsv(t.f, "acme", "closed_won", csv);
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
});

test("Spec's context lists the client's gold sets by name, entity type and count, and never a row (12 #11)", () => {
  t = tempFactory();
  const csv = join(t.f.root, "wins.csv");
  writeFileSync(csv, "domain,close_date\nnorthbeam.io,2026-11-01\nledgerly.com,2026-11-02\n");
  importGoldCsv(t.f, "acme", "closed_won_12m", csv);
  const ref = createPlay(t.f, "acme", "x", { id: "p1" });
  const dirs_ = prepareStageContext(t.f, loadPlay(t.f, ref));
  const index = readFileSync(join(dirs_.client, "gold-index.json"), "utf8");
  expect(JSON.parse(index).sets).toEqual([{ name: "closed_won_12m", file: "gold/closed_won_12m.jsonl", records: 2, entityType: "rows" }]);
  expect(index).not.toContain("northbeam");
  expect(() => readFileSync(join(dirs_.client, "gold", "closed_won_12m.jsonl"))).toThrow();
});

// ---------------------------------------------------------------------------------------------------------
// GREE-12 #12: blueprint ids

test("an unknown blueprint id fails Decompose; a real folder id and null pass (12 #12)", () => {
  const d = fixture("lookalikes", "decompose");
  for (const id of ["lookalike", "Lookalikes", "champion-job-change"]) {
    editJson(d, "breakdown.json", (b) => (b.blueprint = id));
    expect(validateStage("decompose", d, config)[0]).toMatch(new RegExp(`blueprint "${id}" has no folder under blueprints/ \\(available: [^)]*\\blookalikes\\b`));
  }
  editJson(d, "breakdown.json", (b) => (b.blueprint = "lookalikes"));
  expect(validateStage("decompose", d, config)).toEqual([]);
  editJson(d, "breakdown.json", (b) => (b.blueprint = null));
  expect(validateStage("decompose", d, config)).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------
// GREE-12 #18: artifacts that only have their headings

test("empty sections fail every intake and plan artifact, as onboarding's do (12 #18)", () => {
  const blank = (stage: string, file: string) => {
    const d = fixture("lookalikes", stage);
    edit(d, file, (s) => s.split("\n").filter((l) => !l.trim() || /^#{1,2} /.test(l)).join("\n") + "\n");
    return validateStage(stage as "spec", d, config);
  };
  expect(blank("spec", "spec.md")).toContain('spec.md: "## Goal" is empty (write "none" and why, never leave it blank)');
  expect(blank("research", "research.md")).toContain('research.md: "## Client context" is empty (write "none" and why, never leave it blank)');
  expect(blank("plan", "plan.md")).toContain('plan.md: "## Audiences" is empty (write "none" and why, never leave it blank)');
  expect(blank("decompose", "breakdown.md")).toContain('breakdown.md: "## Job" is empty (write "none" and why, never leave it blank)');
});

test("a contract for another play, blank strings and a holdout without a threshold fail Spec (12 #18)", () => {
  const spec = () => fixture("lookalikes", "spec");
  const check = (fn: (c: any) => void) => {
    const d = spec();
    editJson(d, "contract.json", fn);
    return validateStage("spec", d, config, "acme/lookalikes-01");
  };
  expect(check(() => {})).toEqual([]);
  expect(check((c) => (c.play = "other-client/some-other-play"))).toContain('contract.json: play is "other-client/some-other-play", but this play is "acme/lookalikes-01"');
  expect(check((c) => (c.assertions[0].statement = " "))[0]).toContain("contract.json: assertions.0.statement");
  expect(check((c) => (c.assertions[1].evidence = "  "))[0]).toContain("contract.json: assertions.1.evidence");
  expect(check((c) => (c.assertions[0].tool = ""))[0]).toContain("assertions.0.tool");
  expect(check((c) => delete c.assertions[1].threshold)).toContain('contract.json: holdout A2 needs a threshold (the score Verify must reach, like "recall@20% >= 0.60")');
  expect(check((c) => (c.assertions[1].threshold = "  "))[0]).toContain("holdout A2 needs a threshold");
});

test("acceptance criteria must cite assertion ids that exist (12 #18)", () => {
  const check = (fn: (s: string) => string) => {
    const d = fixture("lookalikes", "spec");
    edit(d, "spec.md", fn);
    return validateStage("spec", d, config, "acme/lookalikes-01");
  };
  expect(check((s) => s.replace("(A4)", "(A9)"))).toContain('spec.md: "## Acceptance criteria" cites A9, which is not in contract.json');
  expect(check((s) => s.replace("(A4)", ""))[0]).toContain("1 acceptance criterion doesn't cite a contract assertion id");
});

// ---------------------------------------------------------------------------------------------------------
// GREE-12 #19: Decompose's unknowns

test("every Decompose unknown must become a question (12 #19)", () => {
  const d = fixture("lookalikes", "clarify");
  cpSync(join(SCRIPTED_DIR, "lookalikes", "decompose", "breakdown.json"), join(d, "breakdown.json"));
  expect(validateStage("clarify", d, config)).toEqual([]);
  editJson(d, "questions.json", (q) => q.questions.forEach((x: any) => x.id === "Q5" && delete x.unknowns));
  expect(validateStage("clarify", d, config)).toEqual([expect.stringContaining('unknown U4 ("Customer names in copy") has no question')]);
  editJson(d, "questions.json", (q) => (q.questions[0].unknowns = ["U2", "U9"]));
  expect(validateStage("clarify", d, config).join("\n")).toContain("Q1 cites U9, but breakdown.json lists 4 unknowns");
});

test("a native route settles each unknown in the spec's Assumptions (12 #19)", () => {
  const d = fixture("segment", "spec");
  cpSync(join(SCRIPTED_DIR, "segment", "decompose", "breakdown.json"), join(d, "breakdown.json"));
  editJson(d, "breakdown.json", (b) => (b.unknowns = ["Which source counts as the approved one"]));
  const errors = validateStage("spec", d, config, "acme/segment-01", "segment");
  expect(errors).toEqual([expect.stringContaining('"## Assumptions" must settle breakdown.json unknown U1 ("Which source counts as the approved one")')]);
  edit(d, "spec.md", (s) => s.replace("## Assumptions\n", "## Assumptions\nU1: the source already synced into Audiences, as the person's idea says.\n"));
  expect(validateStage("spec", d, config, "acme/segment-01", "segment")).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------
// GREE-13 #20: existing audiences need an id

test("an existing audience row must name its saved audience id (13 #20)", () => {
  const d = fixture("lookalikes", "plan");
  expect(validateStage("plan", d, config)).toEqual([]);
  edit(d, "plan.md", (s) => s.replace("| source | `audseg_closedwon45d` (Closed-won last 45d) | audience.source.closed-won-45d | existing |", "| source | Closed-won last 45d | audience.source.closed-won-45d | existing |"));
  expect(validateStage("plan", d, config)).toContain('plan.md "## Audiences": the existing row "Closed-won last 45d" must name the saved audience\'s id in its Audience cell, e.g. | source | Closed-won accounts (audseg_abc123) | audience.source.closed-won | existing | ~40 | recipe closed-won |; Gate A reads it back and counts it');
});
