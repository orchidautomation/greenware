import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, type Factory, loadClient } from "../src/core/factory.ts";
import { previewAudienceChanges } from "../src/core/gate-asks.ts";
import { renderDecisions } from "../src/core/gate-decisions.ts";
import { reviewGate } from "../src/core/gates.ts";
import { WITHOUT_RESULTS } from "../src/core/no-data.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { reportHash } from "../src/core/verify-evidence.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { withClientFields } from "./field-facts.ts";
import { decideShown } from "./helpers.ts";

/** Plays that wait at a gate with one of everything an approval can take on (gate-once, printed-hash). */

/** A play driven from its idea to Gate A, with every question left at its default. */
async function toGateA(f: Factory, runner: Runner, id: string, idea = "an idea"): Promise<PlayRef> {
  const ref = createPlay(f, "acme", idea, { id });
  await advance(f, ref, { runner });
  acceptAllDefaults(f, ref);
  await advance(f, ref, { runner });
  return ref;
}

export const TABLE = "source:t_demo123";
export const TODO = "Connect Attio in Clay, so Build can write to it";
export const REASON = "AEs must not overwrite the CRM tier with a play's guess";
export const employees = (operator: string, value: number) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["account", "field", "employees"], key: "employees", operator, value, entityType: "ACCOUNT" }] });

/** At Gate A with a decision, a blocked requirement, a to-do Build needs, a table, a duplicate field, a saved audience to change, more fields than the limit and no gold data. */
export async function everythingAtA(f: Factory): Promise<{ ref: PlayRef; audience: string }> {
  await withClientFields(f);
  decide(f, "acme", { key: "fields.tier", value: "f_tier", by: "sam" });
  // Research finds a requirement only a person can settle; everything else is the shipped sample.
  const sample = new ScriptedRunner("lookalikes");
  const ref = await toGateA(f, {
    name: "blocked",
    runStage: async (ctx) => {
      const r = await sample.runStage(ctx);
      const file = join(ctx.dir, "requirements.json");
      if (ctx.stage === "research") {
        const found = JSON.parse(readFileSync(file, "utf8"));
        found.requirements.push({ key: "consent.eu", decisions: ["D5"], need: "Legal basis for EU contacts", status: "blocked", answer: "", source: "none", evidence: "", recommendation: "Leave EU contacts out" });
        writeFileSync(file, JSON.stringify(found));
      }
      return r;
    },
  }, "all-01");
  if (loadPlay(f, ref).stage !== "gate_a") throw new Error("the play is not at Gate A");
  process.env.GW_SCENARIO = "table-handoff";
  const dir = playDir(f, ref);
  const c = loadClient(f, "acme");
  const made = new ClayTwin(f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(f, c) }).exec(["audiences", "create", "--entity-type", "companies", "--name", "Big accounts", "--description", "the client's own", "--filter", JSON.stringify(employees("GreaterThan", 200))], f.root, "lookalikes")!;
  const audience = JSON.parse(made.stdout).id as string;
  const plan = join(dir, "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/^\| source .*$/m, "| source | Accounts CSV | audience.source.accounts-csv | table: t_demo123 | 10 | no candidate fits: the accounts arrive in a table |"));
  const p = JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8"));
  const field = (name: string) => ({ entityType: "companies", name, dataType: "text", purpose: "Shown to AEs" });
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({
    ...p,
    fields: [...p.fields, field("[GREENWARE] Account Tier"), ...[1, 2, 3, 4, 5].map((i) => field(`[GREENWARE] Key ${i}`))],
    fieldMapRequest: [{ field: "[GREENWARE] Account Tier", concept: "tier", reason: REASON }],
    fieldBudgetRequest: "Each key routes one team",
    existingTables: [TABLE],
    external: [{ key: "crm.attio", what: TODO, neededBy: "build", reason: "connection_missing", connection: "attio" }],
    audiences: [...p.audiences, { id: audience, entityType: "companies", name: "Big accounts", description: "the client's own", query: "count from companies where employees >= 100", filter: employees("GreaterThanOrEqual", 100) }],
    decisions: [{ id: "cap", question: "Keep the cap of 25 per seed?", recommended: "keep", options: [{ id: "keep", action: "approve", what: "Keep 25" }, { id: "no-cap", action: "replan", what: "No cap" }] }],
  }));
  renderDecisions(dir, "workflow");
  previewAudienceChanges(f, loadPlay(f, ref));
  return { ref, audience };
}

/** At Gate B beside a live workflow of the same client: a check that failed, one nobody confirmed, no client rules, and a to-do that holds the publish. */
export async function everythingAtB(f: Factory): Promise<{ ref: PlayRef; live: string }> {
  const runner = new ScriptedRunner("lookalikes");
  const toB = async (id: string, todo?: object) => {
    const ref = await toGateA(f, runner, id, "lookalikes off last 45 days of closed-won");
    const path = join(playDir(f, ref), "prereqs.json");
    if (todo) writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), external: [todo] }));
    decideShown(f, ref, { gate: "A", decision: "approved", waiveGold: WITHOUT_RESULTS, expectedArtifactHash: reviewGate(f, ref, "A").hash });
    await advance(f, ref, { runner, maxSteps: 30 });
    return ref;
  };
  const v1 = await toB("v1");
  decideShown(f, v1, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true });
  await advance(f, v1, { runner });
  const live = JSON.parse(readFileSync(join(playDir(f, v1), "published.json"), "utf8")).workflowId as string;
  const ref = await toB("all-01", { key: "crm.owner", what: "Name the owner in the CRM", neededBy: "launch" });
  const path = join(playDir(f, ref), "verification.json");
  const report = JSON.parse(readFileSync(path, "utf8"));
  report.verdicts = report.verdicts.map((v: { id: string }) => (v.id === "A1" ? { ...v, status: "failed", evidence: "0 of 40 matched" } : v));
  writeFileSync(path, JSON.stringify(report));
  savePlay(f, { ...loadPlay(f, ref), verifiedReportHash: reportHash(f, ref) });
  return { ref, live };
}
