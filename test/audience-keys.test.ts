/**
 * ORCHID-419: every source and suppression audience in plan.md's `## Audiences` table carries a stable key
 * (`audience.<role>.<slug>`) and a justification (a recipe, a client standard, a Research candidate, or why no
 * candidate fits). Staging, held and output rows are structural and may leave both out.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Prereqs } from "../src/core/schemas.ts";
import { AUDIENCE_HEADER, audienceTable, planExistingAudiences, validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const DIVIDER = "|---|---|---|---|---|---|";
const SOURCE = "| source | `audseg_real1` (Active customers) | audience.source.active-customers | existing | 4,812 |";
const TRIGGERS = [{ name: "closed-won", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }];

/** A play folder whose client has one saved audience (audseg_real1), optionally standards and Research's audiences.json. */
function folder(opts: { standards?: string[]; candidates?: string[] } = {}) {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  const client = join(dir, ".greenware", "context", "client");
  mkdirSync(client, { recursive: true });
  writeFileSync(join(client, "workspace.json"), JSON.stringify(wsFacts({ audiences: { companies: [{ id: "audseg_real1", name: "Active customers", description: null }, { id: "audseg_dnc", name: "Do not contact", description: null }] } })));
  if (opts.standards) {
    const standards = opts.standards.map((key) => ({ key, rule: "Customers are accounts with an active contract", implementation: "audseg_real1", version: 3, by: "test", at: "2026-01-01T00:00:00.000Z" }));
    writeFileSync(join(client, "standards.json"), JSON.stringify({ standards }));
  }
  if (opts.candidates) {
    const target = { type: "GroupOp", combinationMode: "And", items: [] };
    const candidates = [
      ...opts.candidates.map((id, i) => ({ id, name: id, verdict: "reuse", rank: i + 1, missing: [], extra: [], count: 1, expected: 1, delta: 0, standards: [], usedBy: [], pinnedBy: [] })),
      { id: null, name: "new audience from the target cut", verdict: "new", rank: opts.candidates.length + 1, missing: [], extra: [], count: null, expected: 1, delta: null, standards: [], usedBy: [], pinnedBy: [] },
    ];
    writeFileSync(join(dir, "audiences.json"), JSON.stringify({ roles: [{ role: "source", entityType: "companies", target, expected: 1, candidates, chosen: opts.candidates[0] ?? "new" }] }));
  }
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ triggers: TRIGGERS, audiences: [] }));
  return dir;
}

const fixturePlan = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");

/** Validate a plan whose `## Audiences` section is `table`, and keep only the errors about the audience table. */
function check(dir: string, table: string, prereqs?: unknown): string[] {
  writeFileSync(join(dir, "plan.md"), fixturePlan.replace(/## Audiences[\s\S]*?(?=## Function reuse)/, `## Audiences\n${table}\n\n`));
  if (prereqs) writeFileSync(join(dir, "prereqs.json"), JSON.stringify(prereqs));
  // The plan's ## Standards section maps no standard: those errors are another check's.
  return validateStage("plan", dir, t.f.config).filter((e) => !e.includes("## Standards") && !e.includes("standards.md"));
}
const table = (...rows: string[]) => [AUDIENCE_HEADER, DIVIDER, ...rows].join("\n");

test("a source row with a key and a justification citing a recipe, a std: key, a candidate or a reason passes", () => {
  const dir = folder({ standards: ["customer.definition"], candidates: ["audseg_real1"] });
  expect(check(dir, table(`${SOURCE} recipe customers.active |`))).toEqual([]);
  expect(check(dir, table(`${SOURCE} std:customer.definition v3 |`))).toEqual([]);
  // The issue's own example: a standard and a recipe together.
  expect(check(dir, table(`${SOURCE} std:customer.definition v3; recipe customers.active |`))).toEqual([]);
  expect(check(dir, table(`${SOURCE} candidate audseg_real1 (reuse, rank 1) |`))).toEqual([]);
  expect(check(dir, table(`${SOURCE} no candidate fits: every saved cut includes churned accounts |`))).toEqual([]);
});

test("a source or suppression row without a key or a justification is refused, naming the row and the forms", () => {
  const dir = folder();
  const noKey = check(dir, table("| source | `audseg_real1` (Active customers) |  | existing | 4,812 | recipe customers.active |"));
  expect(noKey).toEqual(['plan.md "## Audiences": the source row "`audseg_real1` (Active customers)" needs a Key, audience.source.<slug> (lowercase letters, digits and dashes), e.g. audience.source.active-customers; reuse the key an earlier play of this client gave the same cut']);
  const noWhy = check(dir, table(`${SOURCE}  |`));
  expect(noWhy).toHaveLength(1);
  expect(noWhy[0]).toContain('the source row "`audseg_real1` (Active customers)" needs a Justification: `recipe <slug>`, `std:<key>`, `candidate <audience id>` (from audiences.json), or `no candidate fits: <reason>`');
  // A suppression audience is bound the same way.
  const suppression = check(dir, table(`${SOURCE} recipe customers.active |`, "| suppression | `audseg_dnc` (Do not contact) |  | existing | 900 |  |"));
  expect(suppression).toHaveLength(2);
  expect(suppression.join("\n")).toContain('the suppression row "`audseg_dnc` (Do not contact)" needs a Key, audience.suppression.<slug>');
  expect(suppression.join("\n")).toContain('the suppression row "`audseg_dnc` (Do not contact)" needs a Justification');
});

test("a justification that neither reuses nor explains is refused; so are a std: key the client lacks and a candidate Research didn't list", () => {
  const dir = folder({ standards: ["customer.definition"], candidates: ["audseg_real1"] });
  expect(check(dir, table(`${SOURCE} it's the obvious list |`))).toEqual([
    'plan.md "## Audiences": the source row "`audseg_real1` (Active customers)" has Justification "it\'s the obvious list", which names no recipe, standard or candidate and gives no reason; write `recipe <slug>`, `std:<key>`, `candidate <audience id>` (from audiences.json), or `no candidate fits: <reason>`',
  ]);
  // "no candidate fits" needs the reason after its colon.
  expect(check(dir, table(`${SOURCE} no candidate fits: |`))[0]).toContain("names no recipe, standard or candidate and gives no reason");
  expect(check(dir, table(`${SOURCE} std:customer.active |`))).toEqual([
    'plan.md "## Audiences": the source row "`audseg_real1` (Active customers)" cites std:customer.active, which isn\'t one of this client\'s standards (customer.definition)',
  ]);
  expect(check(dir, table(`${SOURCE} candidate audseg_dnc |`))[0]).toContain("cites candidate audseg_dnc, which audiences.json doesn't list for the source role");
  // Without audiences.json there is no candidate to cite.
  const bare = folder();
  expect(check(bare, table(`${SOURCE} candidate audseg_real1 |`))[0]).toContain("has no audiences.json to come from");
});

test("keys are audience.<role>.<slug> with the row's own role, one key per cut", () => {
  const dir = folder();
  const bad = (key: string) => check(dir, table(`| source | \`audseg_real1\` (Active customers) | ${key} | existing | 4,812 | recipe customers.active |`));
  expect(bad("customers")[0]).toContain('has Key "customers", which must be audience.<role>.<slug>');
  expect(bad("audience.source.Active_Customers")[0]).toContain("which must be audience.<role>.<slug> (lowercase letters, digits and dashes)");
  expect(bad("audience.suppression.active-customers")).toEqual(['plan.md "## Audiences": the source row "`audseg_real1` (Active customers)" has Key "audience.suppression.active-customers", whose role is suppression; a source row\'s key starts audience.source.']);
  // A backticked key reads the same as a bare one.
  expect(bad("`audience.source.active-customers`")).toEqual([]);
  const twice = check(dir, table(`${SOURCE} recipe customers.active |`, "| source | `audseg_dnc` (Do not contact) | audience.source.active-customers | existing | 900 | recipe dnc |"));
  expect(twice).toEqual(['plan.md "## Audiences": Key "audience.source.active-customers" names two audiences ("`audseg_real1` (Active customers)" and "`audseg_dnc` (Do not contact)"); one key is one cut']);
});

test("staging, held and output rows are structural: no key or justification needed, but a key given is checked", () => {
  const dir = folder();
  const output = "[GREENWARE] x: qualified";
  const fields = [{ entityType: "companies", name: "[GREENWARE] x: Status", dataType: "text", purpose: "the play's own status" }];
  const prereqs = { triggers: TRIGGERS, fields, audiences: [{ entityType: "companies", name: output, description: "results", role: "output", filter: "field:[GREENWARE] x: Status=held:review" }] };
  for (const role of ["staging", "held", "output"]) {
    expect(check(dir, table(`${SOURCE} recipe customers.active |`, `| ${role} | ${output} |  | new | 0 |  |`), prereqs)).toEqual([]);
  }
  expect(check(dir, table(`${SOURCE} recipe customers.active |`, `| output | ${output} | audience.output.qualified | new | 0 |  |`), prereqs)).toEqual([]);
  expect(check(dir, table(`${SOURCE} recipe customers.active |`, `| output | ${output} | qualified | new | 0 |  |`), prereqs)[0]).toContain('has Key "qualified", which must be audience.<role>.<slug>');
  // prereqs.json may carry the key too, and then it must say the same as the row.
  const keyed = { ...prereqs, audiences: [{ ...prereqs.audiences[0], key: "audience.output.results" }] };
  expect(check(dir, table(`${SOURCE} recipe customers.active |`, `| output | ${output} | audience.output.qualified | new | 0 |  |`), keyed)).toEqual([
    'prereqs.json: audience "[GREENWARE] x: qualified" has key "audience.output.results", but its plan.md row says "audience.output.qualified"; write the same key in both',
  ]);
});

test("a new source row still needs its prereqs.json DSL + AST pair, key and justification or not", () => {
  const dir = folder();
  const name = "[GREENWARE] x: active customers";
  const row = `| source | ${name} | audience.source.active-customers | new | 4,812 | no candidate fits: the saved cut includes churned accounts |`;
  expect(check(dir, table(row))[0]).toContain(`the new source audience ${JSON.stringify(name)} needs a matching prereqs.json entry ("audiences") with that exact name, a "query"`);
  const pair = { entityType: "companies", name, description: "active customers", role: "source", key: "audience.source.active-customers", justification: "no candidate fits: the saved cut includes churned accounts", query: "count from companies", filter: { type: "GroupOp", combinationMode: "And", items: [] } };
  expect(check(dir, table(row), { triggers: TRIGGERS, audiences: [pair] })).toEqual([]);
  expect(Prereqs.safeParse({ audiences: [{ ...pair, key: "active-customers" }] }).success).toBe(false);
});

test("a four-column table with a source audience is refused with the new header, and still reads by position", () => {
  const dir = folder();
  const legacy = "| Role | Audience | Origin | Expected count |\n|---|---|---|---|\n| source | `audseg_real1` (Active customers) | existing | 4,812 |";
  expect(check(dir, legacy)).toEqual([
    `plan.md "## Audiences" needs Key and Justification columns: write the table as ${AUDIENCE_HEADER}, e.g. | source | Closed-won accounts (audseg_…) | audience.source.closed-won | existing | ~40 | recipe closed-won.last-45d |. Every source and suppression row carries a key (audience.<role>.<slug>, the same key every play of this client gives this cut) and a justification: \`recipe <slug>\`, \`std:<key>\`, \`candidate <audience id>\` (from audiences.json), or \`no candidate fits: <reason>\``,
  ]);
  // The older table still reads by position for the engine's own readers (cuts, Gate A's existing audiences).
  expect(planExistingAudiences(`## Audiences\n${legacy}`)).toEqual([{ id: "audseg_real1", role: "source", expected: "4,812" }]);
  // Read by header: after Role | Audience, the other columns may sit in any order.
  const moved = audienceTable("| Role | Audience | Justification | Origin | Key | Expected count |\n|---|---|---|---|---|---|\n| source | `audseg_real1` | recipe a | existing | audience.source.a | 40 |");
  expect(moved).toMatchObject({ keyed: true, rows: [{ role: "source", key: "audience.source.a", audience: "`audseg_real1`", justification: "recipe a", origin: "existing", expected: "40" }] });
});
