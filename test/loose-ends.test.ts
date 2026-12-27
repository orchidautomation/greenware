/**
 * Two loose ends from the v0.11.0 notes. Precedent: Gate B records a verified requirement for the client only
 * when its key is a client-level fact (or the person marked an answer standing); an older play-scoped entry is
 * kept but marked, for `gw client precedent` and `gw doctor`. Reasons: a bare acknowledgement is refused for
 * every flag that records a person's justification, through one shared check.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { playScopedPrecedentChecks } from "../src/cli/doctor.ts";
import { acceptFindings, advance, stopPlay } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { reopenGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { isBareAcknowledgement, requireSubstance } from "../src/core/reasons.ts";
import { currentAnswers, isClientLevelKey, isPlayScopedEntry, readAnswers, recordPrecedent, renderAnswers } from "../src/core/requirements.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");

async function toGateB(): Promise<PlayRef> {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "No holdout labels exist for this client" });
  const play = await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
  expect({ stage: play.stage, status: play.status }).toEqual({ stage: "gate_b", status: "gate" });
  return ref;
}

const gw = (...args: string[]) => {
  const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
  const r = Bun.spawnSync(["bun", main, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

test("precedent: the key families a person would call client facts are client-level, play choices are not", () => {
  for (const key of ["crm.customer.flag", "crm.customer.definition", "reach.company.exclude", "geo.region.emea", "persona.default", "consent.eu"]) expect(isClientLevelKey(key)).toBe(true);
  for (const key of ["seeds.closed_won", "audience.source.lookalikes", "holdout.gold", "persona.lookalikes", "routing.owner", "schedule.cadence", "budget.play", "enrollment.sequencer", "something.research.invented"]) expect(isClientLevelKey(key)).toBe(false);
  expect(isPlayScopedEntry({ key: "seeds.closed_won", source: "workspace" })).toBe(true);
  expect(isPlayScopedEntry({ key: "standing.us-and-canada-only", source: "standing" })).toBe(false);
});

test("Gate B records the client-level verified key, not the play's seed audience", async () => {
  const ref = await toGateB();
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  const keys = currentAnswers(t.f, "acme").map((a) => a.key);
  expect(keys).toContain("crm.customer.flag");
  expect(keys).not.toContain("seeds.closed_won");
  expect(recordPrecedent(t.f, ref).recorded).toBe(0);
});

test("legacy play-scoped entries are kept, marked in gw client precedent, answers.md and gw doctor, and can be forgotten", async () => {
  t = tempFactory();
  const file = join(clientDir(t.f, "acme"), "answers.jsonl");
  const line = (key: string, source: string) => JSON.stringify({ key, answer: "Audience audseg_closedwon", source, evidence: "gw clay audiences get", play: "acme/old-01", at: "2026-11-01T00:00:00.000Z" }) + "\n";
  appendFileSync(file, line("seeds.closed_won", "workspace") + line("crm.customer.flag", "workspace") + line("standing.us-only", "standing"));
  const before = readFileSync(file, "utf8");

  const json = JSON.parse(gw("client", "precedent", "acme", "--json").out);
  expect(json.precedent.map((a: { key: string; playScoped: boolean }) => [a.key, a.playScoped])).toEqual([["crm.customer.flag", false], ["seeds.closed_won", true], ["standing.us-only", false]]);
  const text = gw("client", "precedent", "acme");
  expect(text.out).toMatch(/seeds\.closed_won.*\[play-scoped\]/);
  expect(text.out).not.toMatch(/crm\.customer\.flag.*\[play-scoped\]/);
  expect(text.out).toContain("--forget <key>");
  expect(readFileSync(file, "utf8")).toBe(before);

  const checks = playScopedPrecedentChecks(t.f);
  expect(checks).toHaveLength(1);
  expect(checks[0]).toMatchObject({ name: "precedent acme", ok: null });
  expect(checks[0]!.detail).toContain("seeds.closed_won");
  expect(checks[0]!.detail).not.toContain("crm.customer.flag");

  renderAnswers(t.f, "acme");
  expect(readFileSync(join(clientDir(t.f, "acme"), "answers.md"), "utf8")).toMatch(/seeds\.closed_won[^\n]*\[play-scoped/);

  expect(gw("client", "precedent", "acme", "--forget", "seeds.closed_won").code).toBe(0);
  expect(playScopedPrecedentChecks(t.f)).toEqual([]);
  expect(readAnswers(t.f, "acme").answers.map((a) => a.key)).toEqual(["crm.customer.flag", "standing.us-only"]);
});

test("one helper decides what a bare acknowledgement is", () => {
  for (const bare of ["ok", "OK.", "yes", "fine", "looks good", "n/a", "lgtm", "", "a"]) {
    expect(isBareAcknowledgement(bare)).toBe(true);
    expect(() => requireSubstance(bare, "--accept-unverified")).toThrow(/--accept-unverified needs more than an acknowledgement/);
  }
  expect(() => requireSubstance("no holdout labels exist for this client yet", "--accept-unverified")).not.toThrow();
});

test("--accept-unverified refuses a bare acknowledgement and publishes with a reason", async () => {
  const ref = await toGateB();
  for (const bare of ["ok", "yes", "fine", "Looks good"]) {
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: bare, ackNoStandards: true })).toThrow(/--accept-unverified needs more than an acknowledgement/);
  }
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow(/pass --accept-unverified/);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "No holdout labels exist for this client", ackNoStandards: true });
  expect(loadPlay(t.f, ref).stage).not.toBe("gate_b");
});

test("--accept-failed refuses a bare acknowledgement", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  const failing: Runner = { name: "failing", runStage: async (ctx) => {
    const built = await scripted.runStage(ctx);
    if (ctx.stage === "verify") {
      const p = join(ctx.dir, "verification.json");
      const v = JSON.parse(readFileSync(p, "utf8"));
      v.verdicts = v.verdicts.map((x: { id: string }, i: number) => (i === 0 ? { ...x, status: "failed", needsHuman: true, fix: "Decide it", evidence: "no gold rows" } : x));
      writeFileSync(p, JSON.stringify(v));
    }
    return built;
  } };
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  let play = await advance(t.f, ref, { runner: failing, maxSteps: 30 });
  expect(play).toMatchObject({ stage: "verify", status: "manual" });
  expect(() => acceptFindings(t.f, ref, { comment: "ok", by: "sam" })).toThrow(/Accepting findings needs more than an acknowledgement/);
  expect(() => acceptFindings(t.f, ref, { comment: "fine", fix: "all", by: "sam" })).toThrow(/Your ruling needs more than an acknowledgement/);
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: "fine" })).toThrow(/A reopen comment needs more than an acknowledgement/);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "verify", status: "manual" });
  acceptFindings(t.f, ref, { comment: "No gold yet, so this one can't be tested", by: "sam" });
  play = await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
  expect(play.stage).toBe("gate_b");
  for (const bare of ["ok", "fine", "yes"]) {
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptFailed: bare, acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true })).toThrow(/--accept-failed needs more than an acknowledgement/);
  }
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
});

test("a rejection and a stop comment refuse (accept and reopen are covered with the failed-assertion play) a bare acknowledgement", async () => {
  const ref = await toGateB();
  expect(() => decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "ok" })).toThrow(/A rejection comment needs more than an acknowledgement/);
  expect(loadPlay(t.f, ref).status).toBe("gate");
  expect(() => stopPlay(t.f, ref, { comment: "yes" })).toThrow(/A stop comment needs more than an acknowledgement/);
  expect(loadPlay(t.f, ref).status).toBe("gate");
  decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Rebuild the seed filter to use the last 30 days", to: "build" });
  expect(loadPlay(t.f, ref).stage).toBe("build");
});

test("the Herdr gates popup shows the refusal of a bare reason and leaves the play at its gate", async () => {
  const ref = await toGateB();
  const answers = ["approve", "ok", "y"];
  const asker = { question: async () => answers.shift() ?? null, close: () => {} };
  const logged: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    expect(await gatesPopup(t.f, { asker })).toBe(0);
  } finally {
    console.log = log;
  }
  expect(logged.join("\n")).toContain("Your reason needs more than an acknowledgement");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
});
