import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { Prereqs } from "../src/core/schemas.ts";
import { validateRequirements } from "../src/core/requirements.ts";
import { audienceRows, planSuppressionLists, validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { wsFacts } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

/** A play folder on a client whose Clay plan has no Audiences (the factory TAM play's shape). */
function folder() {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  const client = join(dir, ".greenware", "context", "client");
  mkdirSync(client, { recursive: true });
  writeFileSync(join(client, "workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  return dir;
}

const header = "| Role | Audience | Origin | Expected count |\n|---|---|---|---|\n";
/** The TAM plan's rows: a search source, a CSV fallback, a list suppression, the run export. No Audiences anywhere. */
const tamRows = [
  "| source | Cut A: US financial services, 10,001+ | search: Find leads `cpj_criteria` | ~800 |",
  "| source | Cut B: US mid-market software | search: same trigger, `dslQuery` swapped | ~5,000 |",
  "| source | Fallback if Find leads isn't enabled | csv: Clay Search export, ≤30 rows | 30 |",
  "| suppression | customers | list: suppression/customers | 22 |",
  "| output | [GREENWARE] result | export: deliverables/results.csv | 1 per account |",
].join("\n");
const secondTable = "\n\nCut breakdown:\n\n| # | Cut | Size |\n|---|---|---|\n| 1 | US FS | 800 |\n| 2 | US software | 5,000 |\n";

function write(dir: string, rows: string, extra: string, prereqs: unknown, destinations?: string[]) {
  const fx = join(SCRIPTED_DIR, "no-audiences", "plan");
  const plan = readFileSync(join(fx, "plan.md"), "utf8").replace(/## Audiences[\s\S]*?(?=## Function reuse)/, `## Audiences\n${header}${rows}${extra}\n\n`);
  writeFileSync(join(dir, "plan.md"), plan);
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify(prereqs));
  if (destinations) {
    const dx = join(SCRIPTED_DIR, "lookalikes", "decompose");
    writeFileSync(join(dir, "breakdown.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dx, "breakdown.json"), "utf8")), destinations }));
  }
  return validateStage("plan", dir, t.f.config);
}
const empty = { triggers: [{ name: "closed-won-csv", need: "file-upload", type: "csv_upload", recordOrigin: "csv" }], fields: [], audiences: [], records: [], external: [] };

test("a TAM-shaped plan passes: search/list/export rows, a second table in the section, a second table output, neededBy gate_a", () => {
  const dir = folder();
  const prereqs = { ...empty, external: [
    { key: "clay.find-leads", what: "Enable Find leads on the workspace before approving", neededBy: "gate_a" },
    { key: "table.accounts", what: "Create the Clay table '[GREENWARE] accounts', then import deliverables/results.csv", neededBy: "launch" },
  ] };
  const destinations = ["Run export: deliverables/results.csv", "[GREENWARE] factory-tam: accounts (Clay table, requested)"];
  expect(write(dir, tamRows, secondTable, prereqs, destinations)).toEqual([]);
});

test("only the first Role | Audience | Origin | Expected count table is read; other tables never become audience rows", () => {
  const body = `${header}${tamRows}${secondTable}`;
  expect(audienceRows(body)).toHaveLength(5);
  // The same second table above the audience table is ignored too.
  expect(audienceRows(`Numbered cuts:\n\n| # | Cut |\n|---|---|\n| 1 | A |\n\n${header}${tamRows}`).map((r) => r.split("|")[1]!.trim())).toEqual(["source", "source", "source", "suppression", "output"]);
  expect(planSuppressionLists(`## Audiences\n${body}`)).toEqual(["customers"]);
  const dir = folder();
  expect(write(dir, tamRows, secondTable, empty).join("\n")).not.toContain('role "1"');
});

test("an Audiences section without the table says what to write", () => {
  const dir = folder();
  const fx = readFileSync(join(SCRIPTED_DIR, "no-audiences", "plan", "plan.md"), "utf8").replace(/## Audiences[\s\S]*?(?=## Function reuse)/, "## Audiences\nnone\n\n");
  writeFileSync(join(dir, "plan.md"), fx);
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify(empty));
  expect(validateStage("plan", dir, t.f.config).join("\n")).toContain("| Role | Audience | Key | Origin | Expected count | Justification |");
});

test("neededBy accepts gate_a and any other bad value names every allowed value and what each means", () => {
  expect(Prereqs.safeParse({ external: [{ key: "a.b", what: "x", neededBy: "gate_a" }] }).success).toBe(true);
  const bad = Prereqs.safeParse({ external: [{ key: "a.b", what: "x", neededBy: "before_approval" }] });
  expect(bad.success).toBe(false);
  const msg = JSON.stringify(bad.error?.issues);
  for (const v of ["gate_a", "build", "verify", "gate_b", "launch"]) expect(msg).toContain(v);
  expect(msg).toContain("before go-live, the default");
  expect(Prereqs.parse({ external: [{ key: "a.b", what: "x" }] }).external[0]!.neededBy).toBe("launch");
});

test("Gate A's review reads a gate_a prerequisite as due before go-live, and says so", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Review to-dos", { id: "todo-play" });
  writeFileSync(join(playDir(t.f, ref), "prereqs.json"), JSON.stringify({ ...empty, external: [
    { key: "clay.find-leads", what: "Enable Find leads", neededBy: "gate_a" },
    { key: "table.accounts", what: "Create the accounts table", neededBy: "launch" },
  ] }));
  const texts = gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text.trim());
  expect(texts.join("\n")).not.toContain("Do these before you approve");
  expect(texts).toContain("This plan put 1 to-do before Gate A or Build. Greenware reads it as due before go-live: Build goes on without it, and Gate B waits for it.");
  expect(texts).toContain("Before go-live, you: clay.find-leads: Enable Find leads. Until then: the plan doesn't say what depends on it");
  expect(texts).toContain("Before go-live, you: table.accounts: Create the accounts table. Until then: the plan doesn't say what depends on it");
});

test("results asked into Clay tables that don't exist yet route to the run export plus a person's to-do, never a dead end", () => {
  const dir = folder();
  const destinations = ["Run export: deliverables/results.csv", "[GREENWARE] factory-tam: accounts (Clay table, requested)", "[GREENWARE] factory-tam: tier1 contacts (Clay table)"];
  const missing = write(dir, tamRows, "", empty, destinations);
  expect(missing).toHaveLength(1);
  expect(missing[0]).toContain("2 Clay tables with no id yet");
  expect(missing[0]).toContain('"key":"table.accounts"');
  expect(missing[0]).toContain("deliverables/results.csv");
  const todo = (key: string) => ({ key, what: `Create ${key}, then import deliverables/results.csv`, neededBy: "launch" });
  expect(write(dir, tamRows, "", { ...empty, external: [todo("table.accounts"), todo("table.tier1-contacts")] }, destinations)).toEqual([]);
  // Placeholder ids are not allowed in existingTables: the error says what to do instead.
  const placeholder = Prereqs.safeParse({ existingTables: ["destination:t_TBD_accounts-x", "[GREENWARE] accounts"] });
  expect(placeholder.success).toBe(false);
  expect(JSON.stringify(placeholder.error?.issues)).toContain("leave it out of existingTables");
  // A table that already has an id still needs its destination use declared.
  expect(write(dir, tamRows, "", empty, ["Existing Clay table t_abc123 (manual import)"])[0]).toContain('add "destination:t_abc123"');
});

test("plan-stage messages say what to write instead", () => {
  const dir = folder();
  const out = write(dir, "| staging | x | csv: a | 1 |\n| source | y | foo | 2 |", "", empty).join("\n");
  expect(out).toContain("e.g. | source | Weekly signups | csv: signups.csv | ~40 |");
  expect(out).toContain("must start with csv, webhook, schedule, search, list, export, table");
  expect(out).toContain('"export: deliverables/results.csv"');
  expect(out).toContain("| output | [GREENWARE] result | export: deliverables/results.csv |");
});

test("a blocked requirement conflict may cite an existing gate ruling, but not a missing or absent citation", () => {
  const dir = folder();
  mkdirSync(join(dir, "feedback"), { recursive: true });
  writeFileSync(join(dir, "questions.json"), JSON.stringify({ round: 1, questions: [] }));
  writeFileSync(join(dir, "feedback", "gate-A-rulings-1.md"), "# Gate A rulings\n\nRuling F1: check former customers first.\n");
  const file = {
    decisions: [{ id: "D1", title: "Customer filter" }],
    requirements: [{
      key: "crm.customer.flag",
      decisions: ["D1"],
      need: "Whether the account is a former customer",
      status: "blocked",
      answer: "Check former customers first",
      source: "client",
      evidence: "feedback/gate-A-rulings-1.md",
      recommendation: "Use the person's ruling",
      conflict: "Current customer text also contains the former phrase",
    }],
  };
  writeFileSync(join(dir, "requirements.json"), JSON.stringify(file));
  expect(validateRequirements(dir)).toEqual([]);
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({ ...file, requirements: [{ ...file.requirements[0], evidence: "ruling:F1" }] }));
  expect(validateRequirements(dir)).toEqual([]);
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({ ...file, requirements: [{ ...file.requirements[0], evidence: "feedback/missing.md" }] }));
  expect(validateRequirements(dir).join(" ")).toContain("feedback/missing.md is missing");
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({ ...file, requirements: [{ ...file.requirements[0], evidence: "" }] }));
  expect(validateRequirements(dir).join(" ")).toContain("cites no human answer or existing ruling");
});
