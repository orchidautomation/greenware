import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gateCreditWarning, noteCreditFindings, readAudit, withoutCreditWarning } from "../src/core/checks.ts";
import { costCap, measuredLine, planVolume } from "../src/core/credits.ts";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, readEvents } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

/** ORCHID-740: cost is shown to a person and never stops a play: Audit's findings about it, and a cap someone set. */

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

/** The scripted play, with a stage's artifact edited after the recorded agent wrote it. */
function editing(edits: Record<string, (dir: string) => void>): Runner {
  return {
    name: "scripted+",
    async runStage(ctx: StageContext) {
      const r = await scripted.runStage(ctx);
      edits[ctx.stage]?.(ctx.dir);
      return r;
    },
  };
}

const edit = (dir: string, file: string, change: (value: any) => void) => {
  const path = join(dir, file);
  const value = JSON.parse(readFileSync(path, "utf8"));
  change(value);
  writeFileSync(path, JSON.stringify(value));
};

async function toGateB(runner: Runner) {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "cost" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  const atA = await advance(t.f, ref, { runner });
  expect(atA).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "No holdout in this fixture" });
  return { ref, play: await advance(t.f, ref, { runner, maxSteps: 20 }) };
}

test("an Audit finding about credits can't stop the play or send it back to Build, whatever severity it was given", async () => {
  const findings = [
    { area: "credits", severity: "blocker", finding: "enrichment runs before the filter", fix: "move it" },
    { area: "credits", severity: "needs_human", finding: "attach a credit budget" },
  ];
  const { ref, play } = await toGateB(editing({ audit: (dir) => writeFileSync(join(dir, "audit.json"), JSON.stringify({ verdict: "changes_requested", findings })) }));
  expect(play).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 0 });
  expect(play.attempts.filter((a) => a.stage === "audit").map((a) => a.outcome)).toEqual(["success"]); // the stage didn't fail either
  expect(readAudit(t.f, play)).toMatchObject({ verdict: "pass", findings: [{ severity: "suggestion" }, { severity: "suggestion" }] });

  noteCreditFindings(t.f, play);
  const notes = readEvents(t.f, ref).filter((e) => e.type === "note").map((e) => JSON.stringify(e));
  expect(notes.some((n) => n.includes("kept as a suggestion") && n.includes("enrichment runs before the filter"))).toBe(true);
  expect(notes.some((n) => n.includes("kept as a suggestion") && n.includes("attach a credit budget"))).toBe(true);
});

test("a blocker in another area still goes back to Build beside a credits one, which is not in the fix list", async () => {
  let audits = 0;
  const runner = editing({
    audit: (dir) => {
      if (audits++) return;
      writeFileSync(join(dir, "audit.json"), JSON.stringify({ verdict: "changes_requested", findings: [
        { area: "credits", severity: "blocker", finding: "costs a lot", fix: "spend less" },
        { area: "safety", severity: "blocker", finding: "writes without approval", fix: "add the approval branch" },
      ] }));
    },
  });
  const { ref, play } = await toGateB(runner);
  expect(play).toMatchObject({ stage: "gate_b", buildLoops: 1 });
  const feedback = join(playDir(t.f, ref), "feedback");
  const looped = readFileSync(join(feedback, readdirSync(feedback).find((x) => x.startsWith("audit-"))!), "utf8");
  expect(looped).toContain("add the approval branch");
  expect(looped).not.toContain("spend less");
});

test("a cost cap a person set is compared with the measured cost at Gate B: over it, or failed by Verify, nothing stops, loops or needs --accept-failed", async () => {
  const runner = editing({
    spec: (dir) => edit(dir, "contract.json", (c) => c.assertions.push({ id: "A9", statement: "cost:1/run", kind: "deterministic", evidence: "client standard budget.play", tool: "none", status: "pending" })),
    verify: (dir) => edit(dir, "verification.json", (v) => {
      v.verdicts = v.verdicts.filter((x: { id: string }) => x.id !== "A9");
      v.verdicts.push({ id: "A9", status: "failed", needsHuman: true, evidence: "over the cap", fix: "raise the cap" });
    }),
  });
  const { ref, play } = await toGateB(runner);
  expect(play).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 0 });
  expect(gateCreditWarning(t.f, ref, "B")).toMatch(/^Warning: Over a cost limit a person set: A9: .* credits a run, above the 1 a person set\. It doesn't stop the play/);
  expect(play.statusMessage).toContain("Over a cost limit a person set: A9");
  // The review has it already, so its own details leave it out, and nothing else with it.
  expect(withoutCreditWarning(play.statusMessage!)).not.toContain("cost limit");
  expect(withoutCreditWarning(`Gate B · Warning: no gold · ${gateCreditWarning(t.f, ref, "B")} · more`)).toBe("Gate B · Warning: no gold ·  · more");
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "No holdout in this fixture", ackNoStandards: true });
  expect((await advance(t.f, ref, { runner })).status).toBe("done");
});

test("the monthly figure uses the plan's volume, and is absent when the plan gives none; nothing run is 'not measured', never zero", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "volume", { id: "volume" });
  const plan = join(playDir(t.f, ref), "plan.md");
  expect(planVolume(t.f, ref)).toBeNull();
  writeFileSync(plan, "## Cost estimate\n- Find contacts: once per account\n");
  expect(planVolume(t.f, ref)).toBeNull();
  appendFileSync(plan, "- Volume: 1,250 runs/month\n\n## Risks\nVolume: 9 runs/month\n");
  expect(planVolume(t.f, ref)).toBe(1250);
  expect(measuredLine(t.f, loadPlay(t.f, ref))).toStartWith("not measured");
});

test("only the exact form is a cost cap", () => {
  expect(costCap("cost:12.5/run")).toEqual({ credits: 12.5, per: "run" });
  expect(costCap("cost: 600/month")).toEqual({ credits: 600, per: "month" });
  for (const s of ["A run costs under 12 credits", "cost:12/run and nothing is written before approval", "cost:-1/run", "cost:x/run"]) expect(costCap(s)).toBeNull();
});

test("the stage prompts ask for no budget, estimate or invented cap", () => {
  const prompt = (name: string) => readFileSync(join(import.meta.dir, "..", "prompts", "stages", `${name}.md`), "utf8");
  expect(prompt("clarify")).toContain("Never ask for a credit budget");
  expect(prompt("clarify")).not.toContain("budget band");
  expect(prompt("spec")).toContain("only when a person set a cap");
  expect(prompt("plan")).toContain("do no arithmetic, look up no estimate or price");
  expect(prompt("plan")).not.toMatch(/estimate-credits|Estimate:/);
  expect(prompt("audit")).toContain("always a `suggestion`");
  for (const name of ["_common", "verify", "plan", "build"]) expect(prompt(name)).not.toContain("max-fanout");
  const bank = readFileSync(join(import.meta.dir, "..", "knowledge", "synthesis", "04-factory-method.md"), "utf8");
  expect(bank).not.toMatch(/\|[^|]*(credit ceiling|test budget)[^|]*\| P[012] \|/i);
});
