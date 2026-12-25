import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");
const ANSWER = "US + UK, 100-500 employees";

/** The scripted planner cites each answer (fixtures/scripted/cite-answers.ts); `rewrite` changes plan.md the way a planner might instead. */
function planner(rewrite: (plan: string, ctx: StageContext) => string): Runner {
  return {
    name: "plan-answers",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "plan") {
        const p = join(ctx.dir, "plan.md");
        writeFileSync(p, rewrite(readFileSync(p, "utf8"), ctx));
      }
      return r;
    },
  };
}

const uncited = (plan: string) => plan.replace(/\n## Your answers\n[\s\S]*$/, "\n");
const deviating = (plan: string) => `${uncited(plan).trimEnd()}\n\n## Deviations from your answers\n- Q1: you said ${ANSWER}; the plan seeds from US + Canada, because the closed-won seeds are all North American.\n`;

async function toPlan(): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "answers-01" });
  await advance(t.f, ref, { runner: scripted });
  answerQuestion(t.f, ref, "Q1", ANSWER);
  acceptAllDefaults(t.f, ref);
  return ref;
}

const planErrors = (ref: PlayRef) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "plan").flatMap((a) => a.errors).join(" ");
const gateA = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).join("\n");

describe("a person's Clarify answers bind Plan (ORCHID-297)", () => {
  test("a plan that never cites an answered question fails Plan, naming it", async () => {
    t = tempFactory();
    const ref = await toPlan();
    const play = await advance(t.f, ref, { runner: planner(uncited), maxSteps: 10 });
    expect(play.stage).toBe("plan");
    expect(play.status).toBe("manual");
    expect(planErrors(ref)).toContain(`plan.md must cite Q1, which the person answered ("${ANSWER}")`);
  }, 120_000);

  test("a plan that cites the answer passes, and Gate A shows the answer beside the plan line", async () => {
    t = tempFactory();
    const ref = await toPlan();
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 10 });
    expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
    const text = gateA(ref);
    expect(text).toContain("Your answers, and how spec.md and plan.md say they apply them:");
    expect(text).toContain(`  Q1 you: ${ANSWER}`);
    expect(text).toContain(`     plan.md: Q1, the person's answer, applied as given: ${ANSWER}`);
    expect(text).not.toContain("plan.md: doesn't cite it");
  }, 120_000);

  test("a deviation the plan lists without asking for a ruling fails Plan", async () => {
    t = tempFactory();
    const ref = await toPlan();
    await advance(t.f, ref, { runner: planner(deviating), maxSteps: 10 });
    expect(planErrors(ref)).toContain(`plan.md lists Q1 under "## Deviations from your answers", so a question in prereqs.json "decisions" must name Q1 and ask for the person's ruling (they answered "${ANSWER}")`);
  }, 120_000);

  for (const [name, plan, error] of [
    ["never cites the answer", uncited, "plan.md must cite Q1"],
    ["deviates from the answer without asking", deviating, 'plan.md lists Q1 under "## Deviations from your answers"'],
  ] as const) {
    test(`the planner naming Q1 in a needs-ruling.md of its own isn't asking the person: a plan that ${name} fails`, async () => {
      t = tempFactory();
      const ref = await toPlan();
      let attempts = 0;
      await advance(t.f, ref, { maxSteps: 10, runner: planner((text, ctx) => {
        if (attempts++) return plan(text);
        writeFileSync(join(ctx.dir, "needs-ruling.md"), "Q1 is fine as it is.\n");
        return text;
      }) });
      expect(loadPlay(t.f, ref).stage).toBe("plan");
      expect(loadPlay(t.f, ref).attempts.filter((a) => a.stage === "plan").at(-1)!.errors.join(" ")).toContain(error);
    }, 120_000);
  }

  test("a declared deviation stops Gate A for the person's ruling; once they rule on it, a replan needs no new ruling", async () => {
    t = tempFactory();
    const ref = await toPlan();
    const asking = planner((plan, ctx) => {
      const file = join(ctx.dir, "prereqs.json");
      const decision = { id: "seeds", question: `Q1: keep your ${ANSWER} seeds, or seed from US + Canada as planned?`, recommended: "north-america", options: [{ id: "north-america", action: "approve", what: "US + Canada: every closed-won seed is North American" }, { id: "yours", action: "later", what: `${ANSWER}, once there are closed-won seeds there` }] };
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), decisions: [decision] }));
      return deviating(plan);
    });
    let play = await advance(t.f, ref, { runner: asking, maxSteps: 10 });
    expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
    expect(play.statusMessage).toContain("the planner needs a ruling (needs-ruling.md)");
    const text = gateA(ref);
    expect(text).toContain(`  Q1 you: ${ANSWER}`);
    expect(text).toMatch(/plan\.md deviates: Q1: you said US \+ UK, 100-500 employees; the plan seeds from US \+ Canada.*your ruling decides/);
    // The existing ruling rule: approving without the person's words is refused.
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" })).toThrow();

    // The person rules (here by sending it back), naming Q1. The replan keeps the deviation, now ruled on.
    decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Q1: seed from US + Canada as you planned." });
    play = await advance(t.f, ref, { runner: planner(deviating), maxSteps: 10 });
    expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
    expect(play.statusMessage).not.toContain("needs a ruling");
  }, 240_000);
});
