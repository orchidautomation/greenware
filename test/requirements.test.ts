import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { currentAnswers, renderRequirementsMermaid, requirementsDigest, validateRequirements } from "../src/core/requirements.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR, ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideShown, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const base = () => JSON.parse(readFileSync(join(SCRIPTED_DIR, "lookalikes", "research", "requirements.json"), "utf8"));

test("requirements.json: every decision covered, verified cites evidence, guesses carry a recommendation", () => {
  t = tempFactory();
  const dir = join(t.f.root, "r");
  mkdirSync(dir);
  writeFileSync(join(dir, "requirements.json"), JSON.stringify(base()));
  expect(validateRequirements(dir)).toEqual([]);
  const bad = base();
  bad.decisions.push({ id: "D6", title: "Uncovered" });
  bad.requirements[0].evidence = "";
  bad.requirements[3].recommendation = "";
  bad.requirements.push({ ...bad.requirements[1] });
  writeFileSync(join(dir, "requirements.json"), JSON.stringify(bad));
  const errs = validateRequirements(dir);
  expect(errs).toContain("requirements.json: decision D6 (Uncovered) has no requirement");
  expect(errs).toContain("requirements.json: seeds.closed_won is verified but cites no evidence");
  expect(errs).toContain("requirements.json: persona.default is guess without a recommendation");
  expect(errs).toContain("requirements.json: key crm.customer.flag appears twice; merge the decisions it serves");
  expect(renderRequirementsMermaid(base())).toContain("flowchart LR");
});

test("the stage digest lists blocked requirements first and caps its size with a count", () => {
  const file = {
    decisions: [{ id: "D1", title: "Who counts" }],
    requirements: [
      { key: "crm.opp.type", decisions: ["D1"], need: "Which opportunity type", status: "verified" as const, answer: "New Business", source: "workspace" as const, evidence: "fields", recommendation: "", questions: [], conflict: "" },
      { key: "consent.email", decisions: ["D1"], need: "Consent basis", status: "blocked" as const, answer: "", source: "none" as const, evidence: "", recommendation: "Ask legal for the lawful basis", questions: [], conflict: "" },
      { key: "audience.source.play", decisions: ["D1"], need: "Seed audience", status: "inferred" as const, answer: "The closed-won 45d cut", source: "research" as const, evidence: "audiences list", recommendation: "", questions: [], conflict: "" },
    ],
  };
  const digest = requirementsDigest(file);
  expect(digest).toContain("consent.email · blocked · Ask legal for the lawful basis");
  expect(digest.indexOf("consent.email")).toBeLessThan(digest.indexOf("crm.opp.type"));
  expect(digest.indexOf("audience.source.play")).toBeLessThan(digest.indexOf("crm.opp.type"));
  const capped = requirementsDigest(file, 60);
  expect(capped).toContain("more in requirements.json");
  expect(capped.split("\n").length).toBeLessThan(digest.split("\n").length + 1);
  expect(requirementsDigest(null)).toContain("requirements.json is missing");
});

const withBlocked: Runner = {
  name: "blocked",
  runStage: async (ctx: StageContext) => {
    const r = await new ScriptedRunner("lookalikes").runStage(ctx);
    if (ctx.stage === "research") {
      const req = base();
      req.requirements.push({ key: "consent.eu", decisions: ["D5"], need: "Legal basis for EU", status: "blocked", answer: "", source: "none", evidence: "", recommendation: "eGift only" });
      const file = join(ctx.dir, "requirements.json");
      req.agreed = JSON.parse(readFileSync(file, "utf8")).agreed;
      writeFileSync(file, JSON.stringify(req));
    }
    return r;
  },
};

test("Gate A names blocked requirements and renders the graph; precedent waits for Gate B and only verified rows count", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  await advance(t.f, ref, { runner: withBlocked });
  acceptAllDefaults(t.f, ref);
  const p = await advance(t.f, ref, { runner: withBlocked });
  expect(p.stage).toBe("gate_a");
  expect(p.statusMessage).toContain("1 blocked requirement (consent.eu)");
  expect(existsSync(join(playDir(t.f, ref), "requirements.mmd"))).toBe(true);
  // A blocked requirement is a decision only the person can make: approving without a ruling is refused.
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/1 blocked requirement \(consent\.eu\)/);
  expect(loadPlay(t.f, ref).status).toBe("gate");
  decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "consent.eu: eGift only, as recommended" });
  expect(loadPlay(t.f, ref).stage).toBe("build");
  expect(currentAnswers(t.f, "acme")).toEqual([]); // an approved plan is not yet verified
  await advance(t.f, ref, { runner: withBlocked });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  const answers = currentAnswers(t.f, "acme").map((a) => a.key);
  expect(answers).toEqual(["crm.customer.flag"]); // verified and a fact about the client: the guess, the blocked item and the play's seed audience aren't precedent
  expect(readFileSync(join(clientDir(t.f, "acme"), "answers.md"), "utf8")).not.toContain("seeds.closed_won");
}, 30_000);

const KEYED_HEADER = "| Role | Audience | Key | Origin | Expected count | Justification |\n|---|---|---|---|---|---|\n";
/** Four-cell rows (role, audience, origin, count) as ORCHID-419 rows: a key per row and a stated reason. */
const keyed = (rows: string) =>
  rows.split("\n").map((row, i) => {
    const cells = row.split(/(?<!\\)\|/).slice(1, -1);
    const role = cells[0]!.trim();
    return `|${cells[0]}|${cells[1]}| audience.${role}.cut-${i} |${cells[2]}|${cells[3]}| no candidate fits: test cut |`;
  }).join("\n");

test("plan ## Audiences: a source is required, ids must exist, net-new needs a reason", () => {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "workspace.json"), JSON.stringify(wsFacts({ audiences: { companies: [{ id: "audseg_real1", name: "Real", description: null }] } })));
  const plan = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");
  const withAud = (rows: string) => plan.replace(/## Audiences[\s\S]*?(?=## Function reuse)/, `## Audiences\n${KEYED_HEADER}${keyed(rows)}\n\n`);
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), '{"triggers":[{"name":"closed-won","need": "sweep", "type":"audience_scheduled","recordOrigin":"record"}],"audiences":[]}');
  const check = (rows: string) => {
    writeFileSync(join(dir, "plan.md"), withAud(rows));
    return validateStage("plan", dir, t.f.config);
  };
  expect(check("| source | `audseg_real1` | existing | 40 |")).toEqual([]);
  expect(check("| suppression | `audseg_real1` | existing | 900 |")).toContain('plan.md "## Audiences" has no source audience (what the workflow runs on)');
  expect(check("| source | `audseg_ghost9` | existing | 40 |")[0]).toContain("audseg_ghost9, which isn't in the workspace");
  // A reason counts wherever the row gives it (ORCHID-733); with none, the error shows the exact form expected.
  expect(check("| source | lookalike companies | net-new | 200 |")[0]).toContain('written in its Origin cell as "net-new — why not CRM: <reason>"');
  expect(check("| source | lookalike companies | net-new: not in CRM because they're net-new logos | 200 |")).toEqual([]);
  expect(check("| source | lookalike companies (the CRM only holds customers, never prospects) | net-new | 200 |")).toEqual([]);
  // "Not in CRM" alone repeats the claim, and records the CRM holds or a webhook delivers aren't net-new.
  for (const row of [
    "| source | lookalike companies | net-new: not in CRM | 200 |",
    "| source | lookalike companies | net-new: every one of these is already in the CRM, not a new search | 200 |",
    "| source | lookalike companies | net-new: rows a webhook sends that are not in the CRM yet | 200 |",
    "| source | lookalike companies | net-new — why not CRM: <reason> | 200 |",
  ]) expect(check(row)[0]).toContain("needs a stated reason");
  expect(check("| source | lookalike companies | net-new — why not CRM: | 200 |")[0]).toContain("needs a stated reason");
  expect(check("| source | lookalike companies | net-new — why not CRM: they're net-new logos | 200 |")).toEqual([]);
  // ORCHID-252 #3: a Search-sourced net-new row with a real reason passes.
  expect(check("| source | Find leads: US enterprise 5k+ (financial services first) | net-new — why not CRM: the CRM holds no accounts above 5k | 15 |")).toEqual([]);
  expect(check("| driver | `audseg_real1` | existing | 1 |")).toContainEqual(expect.stringContaining('role "driver" must be one of'));
  // A plan without Audiences can't use one at all (the data-plan rules apply, test/no-audiences.test.ts); the
  // empty list it couldn't read is never used to call an id missing.
  writeFileSync(join(dir, ".greenware", "context", "client", "workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  const without = check("| source | `audseg_ghost9` | existing | 40 |");
  expect(without).toContainEqual(expect.stringContaining("must start with csv, webhook"));
  expect(without.join(" ")).not.toContain("isn't in the workspace");
});

test("plan ## Audiences: the origin's leading keyword decides, not words in its prose", () => {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "workspace.json"), JSON.stringify(wsFacts({ audiences: { companies: [{ id: "audseg_real1", name: "Real", description: null }] } })));
  const plan = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), '{"triggers":[{"name":"closed-won","need": "sweep", "type":"audience_scheduled","recordOrigin":"record"}],"audiences":[]}');
  const check = (rows: string) => {
    writeFileSync(join(dir, "plan.md"), plan.replace(/## Audiences[\s\S]*?(?=## Function reuse)/, `## Audiences\n${KEYED_HEADER}${keyed(rows)}\n\n`));
    return validateStage("plan", dir, t.f.config);
  };
  // A real plan failed Plan twice on this cell: "Research" and "Search" matched /search/.
  const live =
    "| source | `audseg_real1` | existing: a saved filter over CRM data. It was saved in Research, and the CRM already holds every record in it, so no Clay Search or net-new step is needed | 1,292 companies |";
  expect(check(live)).toEqual([]);
  expect(check("| source | `audseg_real1` | **Existing** | 40 |")).toEqual([]);
  const newAudience = "| source | `audseg_real1` | existing | 40 |\n| output | [GREENWARE] x: y | new (prereqs.json) | 0 |";
  expect(check(newAudience)).toContainEqual(expect.stringContaining("needs a matching prereqs.json entry"));
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({
    triggers: [{ name: "closed-won", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }],
    audiences: [{ entityType: "companies", name: "[GREENWARE] x: y", description: "qualified records", query: "count from companies", filter: { type: "GroupOp", combinationMode: "And", items: [] } }],
  }));
  expect(check(newAudience)).toEqual([]);
  expect(check("| source | lookalikes | Net-new (Clay Search) | 200 |")[0]).toContain("needs a stated reason");
  expect(check("| source | `audseg_real1` | saved in Research | 40 |")[0]).toContain("must start with existing, new, net-new");
  // An escaped pipe stays inside its cell.
  expect(check("| source | `audseg_real1` | existing | 40 |\n| suppression | Discovery \\| Watchlist `audseg_real1` | existing | 17 |")).toEqual([]);
});
