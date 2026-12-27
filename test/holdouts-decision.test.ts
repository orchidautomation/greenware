import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acceptFindings, advance } from "../src/core/engine.ts";
import { decide, holdoutsDecision } from "../src/core/decisions.ts";
import { gateBCoverage, loadApproval, missingGold } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { clientReadiness, holdoutsOffer } from "../src/core/readiness.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { clientDir } from "../src/core/factory.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, approveShown, decideShown, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

/**
 * ORCHID-281: a client's standing "no holdouts" decision (gw client decide <id> verify.holdouts "none: <reason>")
 * replaces the per-gate --waive-gold / --accept-unverified for the missing holdout alone, is shown at both gates,
 * can be revoked, and leaves every other Gate B guardrail as it was.
 */

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");
const REASON = "first quarter on Clay, no closed-won history yet";
const LINE = new RegExp(`^Proceeding without holdouts: client decision by pat on \\d{4}-\\d{2}-\\d{2}: ${REASON}$`);

/** The lookalikes play (holdout A2 names gold/closed_won.csv) at Gate A, with no gold data for the client. */
async function atGateA(): Promise<PlayRef> {
  t = tempFactory({ gold: false });
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  return ref;
}

const noHoldouts = () => decide(t.f, "acme", { key: "verify.holdouts", value: `none: ${REASON}`, by: "pat" });
const texts = (ref: PlayRef, gate: "A" | "B") => gateReviewLines(t.f, loadPlay(t.f, ref), gate).map((l) => l.text.trim());

describe("with the standing decision", () => {
  test("Gate A and Gate B approve a holdout-less play without the waiver flags, and both show the decision line", async () => {
    const ref = await atGateA();
    expect(texts(ref, "A").some((l) => l.startsWith("no gold data: A2"))).toBe(true);
    noHoldouts();
    expect(missingGold(t.f, ref)).toEqual([]);
    expect(texts(ref, "A").some((l) => LINE.test(l))).toBe(true);
    expect(texts(ref, "A").some((l) => l.startsWith("no gold data"))).toBe(false);
    expect(nextStep(t.f, loadPlay(t.f, ref)).command).not.toContain("--waive-gold");

    decideGate(t.f, ref, { gate: "A", decision: "approved", by: "sam" });
    expect(loadApproval(t.f, ref, "A")).toMatchObject({ by: "sam", holdoutsDecision: { by: "pat", reason: REASON } });
    expect(loadApproval(t.f, ref, "A")?.waiveGold).toBeUndefined();

    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    expect(gateBCoverage(t.f, ref)).toMatchObject({ unverifiedIds: ["A2"], waivedHoldoutIds: [], excusedHoldoutIds: ["A2"], requiresAcceptance: false });
    expect(play.statusMessage).not.toContain("--accept-unverified");
    expect(texts(ref, "B").some((l) => l.startsWith("Proceeding without holdouts: client decision by pat on ") && l.includes(REASON) && l.includes("A2"))).toBe(true);
    expect(nextStep(t.f, play).command).not.toContain("--accept-unverified");

    decideShown(t.f, ref, { gate: "B", decision: "approved", by: "sam", ackNoStandards: true });
    expect(loadApproval(t.f, ref, "B")).toMatchObject({ holdoutsDecision: { by: "pat", reason: REASON } });
    expect(loadApproval(t.f, ref, "B")?.acceptUnverified).toBeUndefined();
  }, 60_000);

  test("a failed assertion still needs --accept-failed, decision or not", async () => {
    const ref = await atGateA();
    noHoldouts();
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    let runs = 0;
    const failingA1: Runner = { name: "failing", runStage: async (ctx) => {
      const built = await scripted.runStage(ctx);
      if (ctx.stage === "verify" && runs++ === 0) {
        const p = join(ctx.dir, "verification.json");
        const v = JSON.parse(readFileSync(p, "utf8"));
        v.verdicts = v.verdicts.map((x: { id: string }) => (x.id === "A1" ? { ...x, status: "failed", needsHuman: true, fix: "Decide it", evidence: "suppression missed a customer" } : x));
        writeFileSync(p, JSON.stringify(v));
      }
      return built;
    } };
    let play = await advance(t.f, ref, { runner: failingA1, maxSteps: 30 });
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    acceptFindings(t.f, ref, { comment: "Pilot, we will watch A1 by hand", by: "sam" });
    play = await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    expect(gateBCoverage(t.f, ref)).toMatchObject({ failedIds: ["A1"], requiresFailedAcceptance: true });
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow("--accept-failed");
  }, 60_000);

  test("holdouts the decision covers still count toward maxUnverifiedShare", async () => {
    const ref = await atGateA();
    noHoldouts();
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    t.f.config.maxUnverifiedShare = 0;
    expect(gateBCoverage(t.f, ref)).toMatchObject({ excusedHoldoutIds: ["A2"], requiresAcceptance: true });
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow("--accept-unverified");
  }, 60_000);
});

test("revoking the decision makes the gates ask again", async () => {
  const ref = await atGateA();
  noHoldouts();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
  decide(t.f, "acme", { key: "verify.holdouts", value: "required", by: "pat" });
  expect(holdoutsDecision(t.f, "acme")).toBeNull();
  expect(gateBCoverage(t.f, ref)).toMatchObject({ waivedHoldoutIds: ["A2"], excusedHoldoutIds: [], requiresAcceptance: true });
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow(/A2 is a holdout/);
  expect(missingGold(t.f, ref)).toHaveLength(1);
}, 60_000);

test("without the decision, an approval of the list as shown goes ahead, on record as not the person's words, and Gate B asks for a reason", async () => {
  const ref = await atGateA();
  expect(missingGold(t.f, ref)).toHaveLength(1);
  expect(texts(ref, "A").some((l) => l.startsWith("Proceeding without holdouts"))).toBe(false);
  const next = nextStep(t.f, loadPlay(t.f, ref));
  expect(next.command).not.toContain("--waive-gold");
  expect(next.gate!.accepts.map((x) => x.kind)).toEqual(["gold"]);
  expect(next.gate!.accepts[0]!.what).toStartWith("no gold data: A2");
  expect(texts(ref, "A")).toContain(next.gate!.accepts[0]!.what);
  // A standing --approve was given for a plan nobody had seen, so it goes ahead without nothing.
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", byRuling: true })).toThrow("Gate A needs gold data");
  approveShown(t.f, ref);
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ acceptedByYes: next.gate!.accepts });
  expect(loadApproval(t.f, ref, "A")?.waiveGold).toBeUndefined();
  await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
  expect(nextStep(t.f, loadPlay(t.f, ref)).command).toContain('--accept-unverified "Accepted without confirmation on real records: A2"');
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow(/A2 is a holdout whose gold data was missing at Gate A, so it didn't pass/);
}, 60_000);

describe("recording the decision", () => {
  test("refuses a value that isn't none: <reason> or required, and a bare reason", () => {
    t = tempFactory();
    expect(() => decide(t.f, "acme", { key: "verify.holdouts", value: "none" })).toThrow(/none: <why/);
    expect(() => decide(t.f, "acme", { key: "verify.holdouts", value: "none: ok" })).toThrow("needs more than an acknowledgement");
    expect(() => decide(t.f, "acme", { key: "verify.holdouts", value: "skip them" })).toThrow(/none: <why/);
    expect(holdoutsDecision(t.f, "acme")).toBeNull();
  });

  test("refuses an agent inside a play stage", () => {
    t = tempFactory();
    process.env.GW_STAGE = "verify";
    try {
      expect(() => decide(t.f, "acme", { key: "verify.holdouts", value: `none: ${REASON}` })).toThrow("needs a person at the terminal");
    } finally {
      delete process.env.GW_STAGE;
    }
    expect(holdoutsDecision(t.f, "acme")).toBeNull();
  });
});

describe("onboarding offers holdouts with the exact command", () => {
  test("an Audiences client gets --audience, a no-Audiences client --csv, and the decision marks it done", () => {
    t = tempFactory();
    let gold = clientReadiness(t.f, "acme").items.find((i) => i.key === "gold")!;
    expect(gold).toMatchObject({ state: "missing", next: "gw client gold acme <name> --audience <audience-id>" });
    expect(gold.detail).toContain("verify.holdouts");
    expect(holdoutsOffer(t.f, "acme").join("\n")).toContain("gw client gold acme <name> --audience <audience-id>");

    writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
    gold = clientReadiness(t.f, "acme").items.find((i) => i.key === "gold")!;
    expect(gold.next).toBe("gw client gold acme <name> --csv <crm-export.csv>");
    expect(holdoutsOffer(t.f, "acme").join("\n")).toContain("--csv <crm-export.csv>");

    noHoldouts();
    gold = clientReadiness(t.f, "acme").items.find((i) => i.key === "gold")!;
    expect(gold.state).toBe("done");
    expect(gold.detail).toContain(REASON);
    expect(holdoutsOffer(t.f, "acme")).toEqual([]);
  });
});
