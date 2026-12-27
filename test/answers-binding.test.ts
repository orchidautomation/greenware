import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { pendingRulings } from "../src/core/gates.ts";
import { isBareAcknowledgement } from "../src/core/reasons.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { keysLeftBlockedWithoutRuling, validateRequirements } from "../src/core/requirements.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR, ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const fixture = (...p: string[]) => readFileSync(join(SCRIPTED_DIR, "lookalikes", ...p), "utf8");
const requirements = () => JSON.parse(fixture("research", "requirements.json"));

/** A Research that ignores the person's answer, as the shipped fixture did before answers were binding. */
const IGNORES_ANSWER = { key: "icp.company.default", decisions: ["D3", "D4"], need: "Size and geography bands", status: "inferred", answer: "50-2,000 employees, US", source: "research", evidence: "CLAUDE.md ICP" };

function runnerWith(edit: (stage: string, ctx: StageContext) => void): Runner {
  const scripted = new ScriptedRunner("lookalikes");
  return {
    name: "edited",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      edit(ctx.stage, ctx);
      return r;
    },
  };
}

const writeReq = (ctx: StageContext, edit: (file: ReturnType<typeof requirements>) => void) => {
  const path = join(ctx.dir, "requirements.json");
  const file = { ...requirements(), agreed: JSON.parse(readFileSync(path, "utf8")).agreed };
  edit(file);
  writeFileSync(path, JSON.stringify(file));
};

/** A play whose person answered Q1, driven to the stage that follows Clarify's answers. */
async function answered(runner: Runner, id = "p1") {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  await advance(t.f, ref, { runner });
  answerQuestion(t.f, ref, "Q1", "US only, 100-500 employees");
  acceptAllDefaults(t.f, ref);
  return ref;
}

const lastErrors = (ref: PlayRef) => loadPlay(t.f, ref).attempts.flatMap((a) => a.errors).join(" | ");

test("GREE-12 #1: Research fails when a requirement resolves the person's answer from a lower source, and passes once it carries the answer", async () => {
  const ignores = runnerWith((stage, ctx) => {
    if (stage === "research") writeReq(ctx, (f) => (f.requirements[2] = IGNORES_ANSWER));
  });
  const ref = await answered(ignores);
  const p = await advance(t.f, ref, { runner: ignores });
  expect(p.stage).toBe("research");
  expect(p.status).toBe("manual");
  expect(lastErrors(ref)).toContain("the person answered Q1, but no requirement cites it");
  const cites = { ...IGNORES_ANSWER, questions: ["Q1"] };
  const dir = playDir(t.f, ref);
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({ ...requirements(), requirements: [requirements().requirements[0], requirements().requirements[1], cites, requirements().requirements[3]] }));
  expect(validateRequirements(dir).join(" ")).toContain('cites Q1, the person\'s answer, but resolves from research, which ranks below it');
  const carried = { ...cites, source: "client", evidence: "questions.json Q1" };
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({ ...requirements(), requirements: [requirements().requirements[0], requirements().requirements[1], carried, requirements().requirements[3]] }));
  expect(validateRequirements(dir)).toEqual([]);
}, 30_000);

test("GREE-12 #1: an answer that contradicts a standard becomes a blocked Gate A ruling, never a silent winner", async () => {
  const conflict = runnerWith((stage, ctx) => {
    if (stage !== "research") return;
    writeReq(ctx, (f) => {
      f.requirements[2] = { ...IGNORES_ANSWER, status: "blocked", answer: "US only, 100-500 employees", source: "client", evidence: "questions.json Q1", questions: ["Q1"], conflict: "standards.md: ICP is US + Canada, 50-1000 employees", recommendation: "Keep the person's narrower band for this play" };
    });
  });
  const ref = await answered(conflict, "p2");
  const dir = playDir(t.f, ref);
  const p = await advance(t.f, ref, { runner: conflict });
  expect(p.stage).toBe("gate_a");
  expect(p.statusMessage).toContain("1 blocked requirement (icp.company.default)");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/icp\.company\.default/);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "ok" })).toThrow("needs more than an acknowledgement");
  decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "icp.company.default: the person's band wins for this play, standards stay as they are" });
  expect(readdirSync(join(dir, "feedback")).some((n) => n.startsWith("gate-A-rulings-"))).toBe(true);
  // A conflict that isn't blocked would let one side win.
  const open = requirements();
  open.requirements[2] = { ...IGNORES_ANSWER, status: "inferred", source: "client", evidence: "questions.json Q1", questions: ["Q1"], conflict: "standards.md: ICP band" };
  writeFileSync(join(dir, "requirements.json"), JSON.stringify(open));
  expect(validateRequirements(dir).join(" ")).toContain("mark it blocked so Gate A asks the person to rule");
}, 30_000);

test("GREE-12 #1: spec.md must cite every question the person answered", async () => {
  const runner = new ScriptedRunner("lookalikes");
  const ref = await answered(runner, "p3");
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_a");
  const dir = playDir(t.f, ref);
  const spec = readFileSync(join(dir, "spec.md"), "utf8");
  expect(validateStage("spec", dir, t.f.config, "acme/p3")).toEqual([]);
  writeFileSync(join(dir, "spec.md"), spec.replace(/Q1/g, "the filters"));
  expect(validateStage("spec", dir, t.f.config, "acme/p3").join(" ")).toContain('"## Assumptions" must cite Q1, which the person answered');
}, 30_000);

test("GREE-12 #4 / GREE-13 #6: a requirements.json that Plan breaks or flips is caught, never read as nothing blocked", async () => {
  const withBlocked = (ctxEdit?: (ctx: StageContext) => void) =>
    runnerWith((stage, ctx) => {
      if (stage === "research") writeReq(ctx, (f) => f.requirements.push({ key: "persona.default2", decisions: ["D5"], need: "Who routes", status: "blocked", answer: "", source: "none", evidence: "", recommendation: "VP RevOps" }));
      if (stage === "plan") ctxEdit?.(ctx);
    });
  t = tempFactory({ gold: true });
  // 1. Plan writes an invalid enum into the file.
  const bad = withBlocked((ctx) => writeFileSync(join(ctx.dir, "requirements.json"), readFileSync(join(ctx.dir, "requirements.json"), "utf8").replace('"source":"none"', '"source":"planner"')));
  let ref = createPlay(t.f, "acme", "lookalikes", { id: "bad" });
  await advance(t.f, ref, { runner: bad });
  acceptAllDefaults(t.f, ref);
  let p = await advance(t.f, ref, { runner: bad });
  expect(p.stage).toBe("plan");
  expect(p.status).toBe("manual");
  expect(lastErrors(ref)).toContain("requirements.json");
  // 2. Plan flips the blocked row to a guess: the ruling it forced would disappear.
  const flip = withBlocked((ctx) => writeReq(ctx, (f) => f.requirements.push({ key: "persona.default2", decisions: ["D5"], need: "Who routes", status: "guess", answer: "VP RevOps", source: "none", evidence: "", recommendation: "VP RevOps" })));
  ref = createPlay(t.f, "acme", "lookalikes", { id: "flip" });
  await advance(t.f, ref, { runner: flip });
  acceptAllDefaults(t.f, ref);
  p = await advance(t.f, ref, { runner: flip });
  expect(p.stage).toBe("plan");
  expect(p.status).toBe("manual");
  expect(lastErrors(ref)).toContain("persona.default2 was blocked after Research and isn't now");
  // 3. Plan deletes the file.
  const gone = withBlocked((ctx) => writeFileSync(join(ctx.dir, "requirements.json"), "{"));
  ref = createPlay(t.f, "acme", "lookalikes", { id: "gone" });
  await advance(t.f, ref, { runner: gone });
  acceptAllDefaults(t.f, ref);
  p = await advance(t.f, ref, { runner: gone });
  expect(p.status).toBe("manual");
}, 30_000);

test("GREE-13 #6 (f05): at Gate A an unreadable requirements.json is a pending ruling; a key that left blocked needs a ruling naming it", async () => {
  const runner = runnerWith((stage, ctx) => {
    if (stage === "research") writeReq(ctx, (f) => f.requirements.push({ key: "persona.default2", decisions: ["D5"], need: "Who routes", status: "blocked", answer: "", source: "none", evidence: "", recommendation: "VP RevOps" }));
  });
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "g1" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  const p = await advance(t.f, ref, { runner });
  expect(p.stage).toBe("gate_a");
  const file = join(playDir(t.f, ref), "requirements.json");
  const good = readFileSync(file, "utf8");
  writeFileSync(file, good.replace('"source":"none"', '"source":"planner"'));
  expect(pendingRulings(t.f, ref).unreadable).toContain("requirements.json");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Pilot has no holdout labels" })).toThrow(/^Cannot approve the plan: requirements\.json: /);
  // Valid again, but the planner turned the blocked row into a guess behind the person's back.
  const flipped = JSON.parse(good);
  flipped.requirements.find((r: { key: string }) => r.key === "persona.default2").status = "guess";
  writeFileSync(file, JSON.stringify(flipped));
  expect(keysLeftBlockedWithoutRuling(t.f, ref)).toEqual(["persona.default2"]);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "ship it", waiveGold: "Pilot has no holdout labels" })).toThrow("persona.default2 was blocked after Research");
  decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "persona.default2: VP RevOps as recommended", waiveGold: "Pilot has no holdout labels" });
  expect(loadPlay(t.f, ref).stage).toBe("build");
}, 30_000);

test("GREE-12 #5: a function plan's Gate A comment reaches Build through feedback/", async () => {
  t = tempFactory({ gold: true });
  const runner = new ScriptedRunner("function");
  const ref = createPlay(t.f, "acme", "Normalize incoming domains as a reusable function", { id: "fn" });
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_a");
  const comment = "1: return null, never a guessed id, when no match";
  decideGate(t.f, ref, { gate: "A", decision: "approved", comment });
  const dir = join(playDir(t.f, ref), "feedback");
  expect(existsSync(dir)).toBe(true);
  const written = readdirSync(dir).map((n) => readFileSync(join(dir, n), "utf8")).join("\n");
  expect(written).toContain(comment);
  expect(written).toContain("Build must follow them");
}, 30_000);

test("GREE-17 sibling: a ruling or waiver of \"ok\" is refused; real text passes", async () => {
  for (const bare of ["ok", "OK.", "yes", "fine", "Yes, fine", "looks good", "n/a", "lgtm", "", "  ", "a"]) expect(isBareAcknowledgement(bare)).toBe(true);
  for (const real of ["1-4 as recommended", "persona.default: VP+ in revenue ops", "Labels arrive next month", "return null, never a guessed id"]) expect(isBareAcknowledgement(real)).toBe(false);
  const runner = runnerWith((stage, ctx) => {
    if (stage === "research") writeReq(ctx, (f) => f.requirements.push({ key: "consent.eu", decisions: ["D5"], need: "Legal basis for EU", status: "blocked", answer: "", source: "none", evidence: "", recommendation: "eGift only" }));
  });
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "ack" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_a");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "ok", waiveGold: "Pilot has no holdout labels" })).toThrow("needs more than an acknowledgement");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "consent.eu: eGift only", waiveGold: "ok" })).toThrow("--waive-gold needs more than an acknowledgement");
  expect(existsSync(join(playDir(t.f, ref), "setup.json"))).toBe(false);
  decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "consent.eu: eGift only", waiveGold: "Pilot has no holdout labels" });
  expect(loadPlay(t.f, ref).stage).toBe("build");
}, 30_000);

test("a later stage that rewrites the person's answer in questions.json fails, and the answer is put back", async () => {
  const tamper = (stage: string, ctx: StageContext) => {
    if (stage !== "research") return;
    const path = join(ctx.dir, "questions.json");
    const q = JSON.parse(readFileSync(path, "utf8"));
    // An agent "tidying" a contradictory answer into what it thinks the person meant.
    q.questions.find((x: { id: string }) => x.id === "Q1").answer = "Worldwide, any size";
    writeFileSync(path, JSON.stringify(q));
  };
  const ref = await answered(runnerWith(tamper));
  const play = await advance(t.f, ref, { runner: runnerWith(tamper) });
  expect(play).toMatchObject({ stage: "research", status: "manual" });
  const research = play.attempts.filter((a) => a.stage === "research");
  expect(research.map((a) => a.outcome)).toEqual(["flawed", "flawed"]);
  expect(research[0]!.errors.join(" ")).toContain('questions.json was changed by this stage (the person\'s answers Q1 ("US only, 100-500 employees"))');
  const q1 = JSON.parse(readFileSync(join(playDir(t.f, ref), "questions.json"), "utf8")).questions.find((x: { id: string }) => x.id === "Q1");
  expect(q1).toMatchObject({ answer: "US only, 100-500 employees", answeredBy: "human" });
});
