import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { decideGate, isGateApproved } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const IDEA = "lookalikes off last 45 days of closed-won, routed to AEs";

describe("AC1/AC2: idea to Gate A (scripted runner, twin Clay)", () => {
  test("runs Decompose→Clarify, waits on humans, resumes after answers, stops at Gate A with every artifact", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "lookalikes-01" });
    const runner = new ScriptedRunner("lookalikes");

    let play = await advance(t.f, ref, { runner });
    expect(play.stage).toBe("clarify");
    expect(play.status).toBe("waiting_human");
    expect(play.blueprint).toBe("lookalikes");
    expect(existsSync(join(playDir(t.f, ref), "questions.md"))).toBe(true);

    answerQuestion(t.f, ref, "Q1", "US only, 100-500 employees");
    expect(loadPlay(t.f, ref).status).toBe("waiting_human"); // Q2 still open
    answerQuestion(t.f, ref, "Q2", null); // accept default
    expect(loadPlay(t.f, ref).status).toBe("ready");
    const q = loadQuestions(t.f, ref)!;
    expect(q.questions.find((x) => x.id === "Q1")!.answeredBy).toBe("human");
    expect(q.questions.find((x) => x.id === "Q2")!.answeredBy).toBe("default");

    play = await advance(t.f, ref, { runner });
    expect(play.stage).toBe("gate_a");
    expect(play.status).toBe("gate");
    for (const file of ["breakdown.md", "breakdown.json", "questions.json", "research.md", "spec.md", "contract.json", "plan.md", "workflow.mmd"]) {
      expect(existsSync(join(playDir(t.f, ref), file))).toBe(true);
    }
    // Clarify ran exactly once: answering resumes without re-asking.
    expect(play.attempts.filter((a) => a.stage === "clarify")).toHaveLength(1);
  });

  test("approving Gate A moves the play to a ready Build stage", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "lookalikes-01" });
    const runner = new ScriptedRunner("lookalikes");
    await advance(t.f, ref, { runner });
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner });
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    const play = loadPlay(t.f, ref);
    expect(play.stage).toBe("build");
    expect(play.status).toBe("ready");
    expect(isGateApproved(t.f, ref, "A")).toBe(true);
  });

  test("rejecting Gate A requires a comment and sends the play back to Plan with feedback on disk", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA, { id: "lookalikes-01" });
    const runner = new ScriptedRunner("lookalikes");
    await advance(t.f, ref, { runner });
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner });
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected" })).toThrow(/comment/);
    decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Cap candidates at 10 per seed" });
    expect(loadPlay(t.f, ref).stage).toBe("plan");
    const play = await advance(t.f, ref, { runner });
    expect(play.stage).toBe("gate_a");
    expect(play.attempts.filter((a) => a.stage === "plan")).toHaveLength(2);
  });
});

describe("AC1-neg: invalid stage output never advances", () => {
  class BrokenDecompose implements Runner {
    readonly name = "broken";
    calls = 0;
    async runStage(ctx: StageContext) {
      this.calls++;
      writeFileSync(join(ctx.dir, "breakdown.md"), "# Breakdown\n\n## Job\nsomething\n");
      return { ok: true };
    }
  }

  test("flawed output retries once with the validation errors, then stops as manual", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA);
    const runner = new BrokenDecompose();
    const play = await advance(t.f, ref, { runner });
    expect(runner.calls).toBe(2);
    expect(play.stage).toBe("decompose");
    expect(play.status).toBe("manual");
    const attempts = play.attempts.filter((a) => a.stage === "decompose");
    expect(attempts.map((a) => a.outcome)).toEqual(["flawed", "flawed"]);
    expect(attempts[0]!.errors.some((e) => e.includes("## Trigger"))).toBe(true);
    expect(attempts[0]!.errors.some((e) => e.includes("breakdown.json is missing"))).toBe(true);
  });

  test("the retry prompt carries the previous validation errors", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA);
    const prompts: string[] = [];
    const runner: Runner = {
      name: "spy",
      async runStage(ctx) {
        prompts.push(ctx.prompt);
        return { ok: true };
      },
    };
    await advance(t.f, ref, { runner });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("previous attempt failed");
    expect(prompts[1]).toContain("previous attempt failed validation");
    expect(prompts[1]).toContain("breakdown.md is missing");
  });

  test("a runner failure (e.g. claude missing) blocks instead of retrying", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", IDEA);
    const runner: Runner = { name: "down", runStage: async () => ({ ok: false, error: "could not start claude" }) };
    const play = await advance(t.f, ref, { runner });
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain("could not start claude");
  });
});

test("a non-workflow request (one-off search) stops as manual after Decompose", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "find me 20 series B fintechs in NYC");
  const runner: Runner = {
    name: "search",
    async runStage(ctx) {
      await new ScriptedRunner("lookalikes").runStage(ctx);
      const p = join(ctx.dir, "breakdown.json");
      const b = JSON.parse(await Bun.file(p).text());
      writeFileSync(p, JSON.stringify({ ...b, requestType: "one_off_search", blueprint: null }));
      return { ok: true };
    },
  };
  const play = await advance(t.f, ref, { runner });
  expect(play.status).toBe("manual");
  expect(play.statusMessage).toContain("one off search");
});
