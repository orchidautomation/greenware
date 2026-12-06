import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acceptFindings, advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { gateBLines, gateBReport, gateReviewLines } from "../src/core/review.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");
const ANSWER = "US + UK, 100-500 employees";

type Assertion = { id: string; statement: string; answers?: string[] };
type ContractFile = { assertions: Assertion[] };

/** The scripted Spec binds each answer to an assertion (fixtures/scripted/cite-answers.ts); `rewrite` changes what Spec leaves, the way an agent might. */
function runner(over: Partial<Record<string, (ctx: StageContext) => void>>): Runner {
  return {
    name: "contract-answers",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      over[ctx.stage]?.(ctx);
      return r;
    },
  };
}

function editContract(ctx: StageContext, edit: (c: ContractFile) => void): void {
  const p = join(ctx.dir, "contract.json");
  const c = JSON.parse(readFileSync(p, "utf8")) as ContractFile;
  edit(c);
  writeFileSync(p, JSON.stringify(c, null, 2));
}

const unbind = (c: ContractFile) => c.assertions.forEach((a) => delete a.answers);
const appendSpec = (ctx: StageContext, text: string) => writeFileSync(join(ctx.dir, "spec.md"), `${readFileSync(join(ctx.dir, "spec.md"), "utf8").trimEnd()}\n\n${text}\n`);

async function answered(): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "answers-01" });
  await advance(t.f, ref, { runner: scripted });
  answerQuestion(t.f, ref, "Q1", ANSWER);
  acceptAllDefaults(t.f, ref);
  return ref;
}

const specErrors = (ref: PlayRef) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "spec").flatMap((a) => a.errors).join(" ");
const gateA = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "A");

describe("a person's Clarify answers bind the contract (ORCHID-241)", () => {
  test("a contract that tests no answered question fails Spec, naming the question and the answer", async () => {
    t = tempFactory();
    const ref = await answered();
    const play = await advance(t.f, ref, { runner: runner({ spec: (ctx) => editContract(ctx, unbind) }), maxSteps: 10 });
    expect(play).toMatchObject({ stage: "spec", status: "manual" });
    expect(specErrors(ref)).toContain(`contract.json: no assertion tests Q1, which the person answered ("${ANSWER}"): add "Q1" to the \`answers\` of the assertion that tests it, or, if no assertion can, list Q1 under "## Answers not tested" in spec.md with the reason`);
  }, 120_000);

  test("an answer an assertion tests passes, and Gate A shows the assertion beside the answer", async () => {
    t = tempFactory();
    const ref = await answered();
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 10 });
    expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
    const contract = JSON.parse(readFileSync(join(playDir(t.f, ref), "contract.json"), "utf8")) as ContractFile;
    expect(contract.assertions.find((a) => a.id === "A1")?.answers).toEqual(["Q1"]);
    const text = gateA(ref).map((l) => l.text).join("\n");
    expect(text).toContain("Your answers, and how spec.md and plan.md say they apply them, and the contract assertions that test them:");
    expect(text).toContain(`  Q1 you: ${ANSWER}\n`);
    expect(text).toContain("     contract: A1 [deterministic] Suppression runs before any paid enrichment node");
  }, 120_000);

  test("an answer listed under \"Answers not tested\" with a reason passes, and Gate A warns about it", async () => {
    t = tempFactory();
    const ref = await answered();
    const reason = "- Q1: the geography and size band are the seed audience's filter, set at Gate A; no test row can show it";
    const play = await advance(t.f, ref, { runner: runner({ spec: (ctx) => (editContract(ctx, unbind), appendSpec(ctx, `## Answers not tested\n${reason}`)) }), maxSteps: 10 });
    expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
    const line = gateA(ref).find((l) => l.text.includes("contract: not tested"));
    expect(line).toEqual({ text: `     contract: not tested: ${reason.slice(2)}  (Verify won't check this answer: accept that, or reject to have it tested)`, tone: "warn" });
  }, 120_000);

  test("an untested answer listed without a reason fails Spec", async () => {
    t = tempFactory();
    const ref = await answered();
    await advance(t.f, ref, { runner: runner({ spec: (ctx) => (editContract(ctx, unbind), appendSpec(ctx, "## Answers not tested\n- Q1")) }), maxSteps: 10 });
    expect(specErrors(ref)).toContain(`spec.md: "## Answers not tested" lists Q1 without a reason`);
  }, 120_000);

  test("answers naming an unknown question, or one the person didn't answer, fail Spec", async () => {
    t = tempFactory();
    const ref = await answered();
    const q = JSON.parse(readFileSync(join(playDir(t.f, ref), "questions.json"), "utf8")) as { questions: { id: string; answeredBy?: string }[] };
    const byDefault = q.questions.find((x) => x.id !== "Q1" && x.answeredBy !== "human")!.id;
    await advance(t.f, ref, {
      runner: runner({ spec: (ctx) => editContract(ctx, (c) => { c.assertions[1]!.answers = ["Q99"]; c.assertions[2]!.answers = [byDefault]; }) }),
      maxSteps: 10,
    });
    const errors = specErrors(ref);
    expect(errors).toContain("contract.json: A2 answers Q99, but questions.json has no Q99");
    expect(errors).toContain(`contract.json: A3 answers ${byDefault}, but the person didn't answer ${byDefault}`);
  }, 120_000);

  /** Verify fails A1, the assertion carrying Q1; `needsHuman` is a failure only the person can rule on. */
  const failA1 = (needsHuman: boolean) => (ctx: StageContext) => {
    const p = join(ctx.dir, "verification.json");
    const v = JSON.parse(readFileSync(p, "utf8")) as { verdicts: { id: string; status: string; evidence: string; fix?: string; needsHuman?: boolean }[] };
    v.verdicts = v.verdicts.map((x) => (x.id === "A1" ? { ...x, status: "failed", evidence: "rows from Canada reached paid enrichment", fix: "filter to US + UK", ...(needsHuman ? { needsHuman } : {}) } : x));
    writeFileSync(p, JSON.stringify(v, null, 2));
    writeFileSync(join(ctx.dir, "verification.md"), readFileSync(join(ctx.dir, "verification.md"), "utf8").replace("| A1 | passed |", "| A1 | failed |"));
  };

  async function approvedGateA(): Promise<PlayRef> {
    const ref = await answered();
    await advance(t.f, ref, { runner: scripted, maxSteps: 10 });
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
    return ref;
  }

  test("a build that keeps failing an answer-bound assertion never reaches Gate B: the fix loop stops it, naming the fix", async () => {
    t = tempFactory();
    const ref = await approvedGateA();
    const play = await advance(t.f, ref, { runner: runner({ verify: failA1(false) }), maxSteps: 40 });
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    expect(play.statusMessage).toBe("3 build loops without passing verify: A1: filter to US + UK");
  }, 180_000);

  test("a failed answer-bound assertion the person let through shows at Gate B with their answer, and approving needs --accept-failed", async () => {
    t = tempFactory();
    const ref = await approvedGateA();
    const held = await advance(t.f, ref, { runner: runner({ verify: failA1(true) }), maxSteps: 40 });
    expect(held).toMatchObject({ stage: "verify", status: "manual", statusMessage: "Needs a human: A1: filter to US + UK" });
    acceptFindings(t.f, ref, { comment: "Canada is fine for this pilot, I'll rule on it at Gate B" });
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 20 });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    const report = gateBReport(t.f, play);
    expect(report.assertions.find((a) => a.id === "A1")).toMatchObject({ status: "failed", answers: ["Q1"] });
    expect(gateBLines(report).map((l) => l.text)).toContain("  ✗ A1 [deterministic] Suppression runs before any paid enrichment node: FAILED (tests your answer Q1) (ruled on by a person)");
    expect(() => decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data" })).toThrow(/--accept-failed/);
  }, 180_000);
});
