/**
 * The Clarify answer lifecycle (GREE-12 #7, #9, #15, #16 and GREE-17 #14, workstream S2): what a stopped play
 * waits on comes from questions.json, answers take the play's lease and only land where Clarify (or a stopped
 * play before Gate A) reads them, a person can change an answer while Clarify waits, "default" and "skip" mean
 * the default, and client-wide precedent is only what Verify stood behind plus answers marked standing.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { hostName, leasePath, PlayBusyError } from "../src/core/lease.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions, openQuestions } from "../src/core/questions.ts";
import type { QuestionsFile } from "../src/core/schemas.ts";
import { blockLines, gateBlock, marked } from "../src/core/gate-block.ts";
import { standingErrors } from "../src/core/standing-answers.ts";
import { currentAnswers, forgetPrecedent, recordPrecedent, standingKey } from "../src/core/requirements.ts";
import { SCRIPTED_DIR, ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
const children: Array<{ kill: () => void }> = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  t?.cleanup();
});

const runner = new ScriptedRunner("many-p0s");
const IDEA = "lookalikes off last 45 days of closed-won, routed to AEs";
const clarifyRuns = (ref: PlayRef) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "clarify").length;
const question = (ref: PlayRef, id: string) => loadQuestions(t.f, ref)!.questions.find((x) => x.id === id)!;

async function waiting(opts: { gold?: boolean } = {}) {
  t = tempFactory(opts);
  const ref = createPlay(t.f, "acme", IDEA, { id: "many-01" });
  const play = await advance(t.f, ref, { runner });
  expect({ stage: play.stage, status: play.status }).toEqual({ stage: "clarify", status: "waiting_human" });
  return ref;
}

function foreignLease(ref: PlayRef) {
  const child = Bun.spawn(["sleep", "120"]);
  children.push(child);
  const now = new Date().toISOString();
  mkdirSync(join(t.f.root, ".greenware", "locks"), { recursive: true });
  writeFileSync(leasePath(t.f, ref), JSON.stringify({ pid: child.pid, host: hostName(), runId: "run-other", startedAt: now, heartbeatAt: now }));
}

test("GREE-12 #7 / GREE-17 #14: a Clarify play stopped, answered and retried is ready, not waiting on questions that don't exist", async () => {
  const ref = await waiting();
  stopPlay(t.f, ref, { comment: "checking with the client" });
  expect(nextStep(t.f, loadPlay(t.f, ref)).reason).toContain("8 Clarify questions are still open");
  acceptAllDefaults(t.f, ref);
  expect(loadPlay(t.f, ref).status).toBe("stopped");
  expect(nextStep(t.f, loadPlay(t.f, ref)).reason).toContain("every Clarify question is answered");

  const resumed = resetForRetry(t.f, ref);
  expect({ status: resumed.status, message: resumed.statusMessage }).toEqual({ status: "ready", message: "All questions answered" });
  expect(nextStep(t.f, resumed)).toMatchObject({ action: "run", needsHuman: false });
  const play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_a");
});

test("GREE-12 #7: a stopped Clarify play with questions still open goes back to waiting on them", async () => {
  const ref = await waiting();
  stopPlay(t.f, ref, { comment: "later" });
  answerQuestion(t.f, ref, "Q1", "US only");
  const resumed = resetForRetry(t.f, ref);
  expect(resumed.status).toBe("waiting_human");
  expect(nextStep(t.f, resumed)).toMatchObject({ action: "answer" });
});

test("GREE-12 #7: a waiting play whose questions are all answered is released by advance and reported as runnable", async () => {
  const ref = await waiting();
  for (const x of openQuestions(loadQuestions(t.f, ref))) answerQuestion(t.f, ref, x.id, "-");
  setStatus(t.f, loadPlay(t.f, ref), "waiting_human", "2 questions waiting for you");
  expect(nextStep(t.f, loadPlay(t.f, ref))).toMatchObject({ action: "run", needsHuman: false });
  const play = await advance(t.f, ref, { runner });
  expect(play.stage).not.toBe("clarify");
});

test("GREE-12 #7: --defaults away from Clarify is refused, and doesn't release a play waiting on a list", async () => {
  const ref = await waiting();
  const play = loadPlay(t.f, ref);
  setStatus(t.f, savePlay(t.f, { ...play, stage: "plan" }), "waiting_human", "Plan needs the customers list");
  expect(() => acceptAllDefaults(t.f, ref)).toThrow(/is at plan · waiting_human/);
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow(/is at plan · waiting_human/);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", status: "waiting_human" });
  expect(question(ref, "Q1").status).toBe("open");
});

test("GREE-12 #15: an answer while another process runs the play is refused, not recorded and lost", async () => {
  const ref = await waiting();
  foreignLease(ref);
  expect(() => answerQuestion(t.f, ref, "Q1", "US only, 100-500 employees")).toThrow(PlayBusyError);
  expect(() => acceptAllDefaults(t.f, ref)).toThrow(PlayBusyError);
  expect(question(ref, "Q1").status).toBe("open");
  expect(readEvents(t.f, ref).filter((e) => e.type === "question.answered")).toHaveLength(0);
});

test("GREE-12 #15: a running Clarify attempt's questions can't be answered either", async () => {
  const ref = await waiting();
  setStatus(t.f, loadPlay(t.f, ref), "running", "Clarify");
  expect(() => answerQuestion(t.f, ref, "Q1", "US only")).toThrow(/is at clarify · running/);
  expect(question(ref, "Q1").status).toBe("open");
});

test("GREE-12 #16: a person can change an answer while Clarify waits, and the old one stays in the history", async () => {
  const ref = await waiting();
  answerQuestion(t.f, ref, "Q1", "US onyl");
  answerQuestion(t.f, ref, "Q1", "US only");
  expect(question(ref, "Q1")).toMatchObject({ status: "answered", answer: "US only", answeredBy: "human" });
  expect(question(ref, "Q1").history).toMatchObject([{ answer: "US onyl", answeredBy: "human", status: "answered" }]);
  expect(readFileSync(join(playDir(t.f, ref), "questions.md"), "utf8")).toContain("Earlier answer (human");
  answerQuestion(t.f, ref, "Q1", "-");
  expect(question(ref, "Q1")).toMatchObject({ status: "assumed", answeredBy: "default" });
  expect(question(ref, "Q1").history).toHaveLength(2);
  expect(JSON.stringify(readEvents(t.f, ref).filter((e) => e.type === "question.answered").at(-1))).toContain("US only");
});

test('GREE-12 #16: "default" and "skip" take the default like "-", and cost no follow-up round', async () => {
  const ref = await waiting();
  answerQuestion(t.f, ref, "Q1", "default");
  answerQuestion(t.f, ref, "Q2", "Skip");
  answerQuestion(t.f, ref, "Q3", "-");
  expect(question(ref, "Q1")).toMatchObject({ status: "assumed", answeredBy: "default", answer: question(ref, "Q1").default });
  expect(question(ref, "Q2")).toMatchObject({ status: "assumed", answeredBy: "default" });
  acceptAllDefaults(t.f, ref);
  const play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_a");
  expect(clarifyRuns(ref)).toBe(1);
  expect(() => answerQuestion(t.f, ref, "Q1", "x", { standing: true })).toThrow(/is already assumed/);
});

test("a standing answer is the person's own words", async () => {
  const ref = await waiting();
  expect(() => answerQuestion(t.f, ref, "Q1", "default", { standing: true })).toThrow(/standing answer is the person's own words/);
  answerQuestion(t.f, ref, "Q1", "US only, always", { standing: true });
  expect(question(ref, "Q1")).toMatchObject({ standing: true, answer: "US only, always" });
  answerQuestion(t.f, ref, "Q1", "US only, this once");
  expect(question(ref, "Q1").standing).toBeUndefined();
});

test("GREE-12 #9: precedent isn't recorded at Gate A; Gate B records verified rows and standing answers only", async () => {
  const ref = await waiting({ gold: true });
  answerQuestion(t.f, ref, "Q1", "US + Canada only, for every play", { standing: true });
  answerQuestion(t.f, ref, "Q2", "Last 45 days, this play only");
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  await advance(t.f, ref, { runner }); // Clarify's follow-up round on the typed answers
  expect(loadPlay(t.f, ref).stage).toBe("clarify");
  for (const x of openQuestions(loadQuestions(t.f, ref))) answerQuestion(t.f, ref, x.id, "-");
  let play = await advance(t.f, ref, { runner });
  expect({ stage: play.stage, status: play.status }).toEqual({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(currentAnswers(t.f, "acme")).toEqual([]);
  play = await advance(t.f, ref, { runner });
  expect({ stage: play.stage, status: play.status }).toEqual({ stage: "gate_b", status: "gate" });
  expect(currentAnswers(t.f, "acme")).toEqual([]);
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  const keys = currentAnswers(t.f, "acme").map((a) => a.key);
  expect(keys).toContain(standingKey(question(ref, "Q1").question));
  expect(keys).toContain("crm.customer.flag");
  expect(keys).not.toContain("seeds.closed_won");
  const standing = currentAnswers(t.f, "acme").find((a) => a.source === "standing")!;
  expect(standing).toMatchObject({ answer: "US + Canada only, for every play", play: "acme/many-01" });
  expect(currentAnswers(t.f, "acme").some((a) => a.answer.includes("this play only"))).toBe(false);
  expect(recordPrecedent(t.f, ref).recorded).toBe(0);
}, 30_000);

test("GREE-12 #9: guesses and inferred rows are never precedent, even when the client is the source", async () => {
  const ref = await waiting();
  const play = loadPlay(t.f, ref);
  const reqs = JSON.parse(readFileSync(join(SCRIPTED_DIR, "lookalikes", "research", "requirements.json"), "utf8"));
  reqs.requirements.push({ key: "routing.approver", decisions: ["D1"], need: "Who approves", status: "guess", answer: "Seed account owner AE", source: "client", evidence: "", recommendation: "yes" });
  writeFileSync(join(playDir(t.f, ref), "requirements.json"), JSON.stringify(reqs));
  expect(play.client).toBe("acme");
  recordPrecedent(t.f, ref);
  const keys = currentAnswers(t.f, "acme").map((a) => a.key);
  expect(keys).not.toContain("routing.approver");
  expect(keys).toContain("crm.customer.flag");
});

test("GREE-12 #9: gw client precedent lists entries and --forget removes one for good", async () => {
  const ref = await waiting();
  writeFileSync(join(playDir(t.f, ref), "requirements.json"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "research", "requirements.json")));
  recordPrecedent(t.f, ref);
  const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
  const gw = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", main, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const listed = gw("client", "precedent", "acme");
  expect(listed.code).toBe(0);
  expect(listed.out).toContain("crm.customer.flag");
  expect(JSON.parse(gw("client", "precedent", "acme", "--json").out).precedent.map((a: { key: string }) => a.key)).toContain("crm.customer.flag");
  const forgot = gw("client", "precedent", "acme", "--forget", "crm.customer.flag");
  expect(forgot.code).toBe(0);
  expect(forgot.out).toContain("Forgot crm.customer.flag");
  expect(forgot.out).not.toContain("\tAudience");
  expect(currentAnswers(t.f, "acme").map((a) => a.key)).not.toContain("crm.customer.flag");
  expect(readFileSync(join(clientDir(t.f, "acme"), "answers.md"), "utf8")).not.toContain("crm.customer.flag");
  expect(gw("client", "precedent", "acme", "--forget", "crm.customer.flag").err).toContain("has no precedent crm.customer.flag");
  expect(() => forgetPrecedent(t.f, "acme", "nope")).toThrow("has no precedent nope");
});

test("gw answer: --standing needs a typed answer; default words are accepted by the CLI", async () => {
  const ref = await waiting();
  const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
  const gw = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", main, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const refText = `${ref.client}/${ref.id}`;
  expect(gw("answer", refText, "Q1", "default", "--standing", "--no-run").code).toBe(2);
  const typed = gw("answer", refText, "Q1", "US only", "--standing", "--no-run");
  expect(typed.out).toContain("Answered Q1 for acme/many-01 (standing");
  expect(gw("answer", refText, "Q2", "skip", "--no-run").out).toContain(`Answered Q2 for ${refText} (its default)`);
  expect(gw("questions", refText).out).toContain("(standing)");
});

test("--defaults after Clarify says it only works while Clarify waits, and points at a command that does work", async () => {
  t = tempFactory({ gold: true });
  const lookalikes = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", IDEA, { id: "late-01" });
  await advance(t.f, ref, { runner: lookalikes });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: lookalikes });
  stopPlay(t.f, ref, { comment: "client call moved; rethinking the filters" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "stopped" });
  // It used to say "after gw stop … answer, then gw retry --from research", on a play already stopped, where --defaults is refused again.
  expect(() => acceptAllDefaults(t.f, ref)).toThrow(
    'acme/late-01 is at gate_a · stopped; the defaults are taken only while Clarify waits for answers, and no question is open. To change an assumed answer: gw answer acme/late-01 Qn "<your answer>" && gw retry acme/late-01 --from research',
  );
  // That route works: the assumed Q2 takes the person's words while the play is stopped before Gate A.
  answerQuestion(t.f, ref, "Q2", "Yes, add direct competitors");
  expect(question(ref, "Q2")).toMatchObject({ answer: "Yes, add direct competitors", answeredBy: "human" });
});

test("--defaults on a route without Clarify says it has no questions instead of a recovery that can't run", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "routine";
  try {
    const ref = createPlay(t.f, "acme", "normalize domains on demand", { id: "routine-01" });
    await advance(t.f, ref, { runner: new ScriptedRunner("routine") });
    stopPlay(t.f, ref, { comment: "client wants to rethink the inputs" });
    expect(loadPlay(t.f, ref)).toMatchObject({ deliverable: "routine", stage: "gate_a", status: "stopped" });
    // It used to suggest gw retry --from research, a stage a routine doesn't have.
    expect(() => acceptAllDefaults(t.f, ref)).toThrow("acme/routine-01 has no questions: a routine play has no Clarify stage.");
  } finally {
    delete process.env.GW_SCENARIO;
  }
});

describe("a question about a standing answer of the client's", () => {
  const KEY = "standing.which-countries";
  const SAID = "Only companies in the United States";
  const gwIn = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1", COLUMNS: "400" } });
    return { code: r.exitCode, out: r.stdout.toString().replace(/\u001b\[[0-9;]*m/g, ""), err: r.stderr.toString() };
  };
  const record = (key = KEY, answer = SAID) => appendFileSync(join(clientDir(t.f, "acme"), "answers.jsonl"), `${JSON.stringify({ key, answer, source: "standing", evidence: "acme/first-01 Q2: Which countries?", play: "acme/first-01", at: "2026-12-01T00:00:00Z" })}\n`);
  const change = (ref: PlayRef, id: string, by: object) => {
    const path = join(playDir(t.f, ref), "questions.json");
    const q = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...q, questions: q.questions.map((x: { id: string }) => (x.id === id ? { ...x, ...by } : x)) }));
  };

  test("--defaults leaves it to the person, with their answer beside it, and takes the others", async () => {
    const ref = await waiting();
    const name = `${ref.client}/${ref.id}`;
    record();
    change(ref, "Q2", { standingAnswers: [KEY] });
    const all = openQuestions(loadQuestions(t.f, ref)).map((x) => x.id);
    expect(gwIn("questions", name).out).toContain(`your standing answer:  "${SAID}" (acme/first-01)`.replace("  ", " "));
    expect(JSON.parse(gwIn("questions", name, "--json").out).questions.find((x: { id: string }) => x.id === "Q2").standingAnswers).toEqual([{ key: KEY, answer: SAID, play: "acme/first-01" }]);
    const r = gwIn("answer", name, "--defaults", "--no-run");
    expect(r.out).toContain(`Q2 is left to you, because you gave a standing answer about it: "${SAID}" (acme/first-01)`);
    expect(r.out).toContain(`its default: ${question(ref, "Q2").default}`);
    expect(r.out).toContain("Still open: Q2.");
    expect(all.length).toBeGreaterThan(1);
    expect(openQuestions(loadQuestions(t.f, ref)).map((x) => x.id)).toEqual(["Q2"]);
    expect(loadPlay(t.f, ref).status).toBe("waiting_human");
    // Nothing else is open, so the command isn't offered, and it still takes nothing.
    expect(gwIn("questions", name).out).not.toContain("--defaults");
    const again = JSON.parse(gwIn("answer", name, "--defaults", "--no-run", "--json").out);
    expect(again).toMatchObject({ recorded: [], open: ["Q2"], left: [{ id: "Q2", standingAnswers: [{ key: KEY, answer: SAID }] }] });
    // The person can still take the default of that one.
    expect(gwIn("answer", name, "Q2", "-", "--no-run").out).toContain("Answered Q2");
    expect(question(ref, "Q2")).toMatchObject({ status: "assumed", answeredBy: "default" });
  });

  test("the same question asked again is about it without a mark; a forgotten answer is about nothing", async () => {
    const ref = await waiting();
    const key = standingKey(question(ref, "Q1").question);
    record(key, "US only");
    acceptAllDefaults(t.f, ref);
    expect(openQuestions(loadQuestions(t.f, ref)).map((x) => x.id)).toEqual(["Q1"]);
    forgetPrecedent(t.f, "acme", key);
    acceptAllDefaults(t.f, ref);
    expect(openQuestions(loadQuestions(t.f, ref))).toEqual([]);
  });

  test("one that no question names is listed when defaults are taken, and Gate A lists every one", async () => {
    const ref = await waiting();
    const name = `${ref.client}/${ref.id}`;
    record();
    record("standing.tone", "Never say cheap");
    change(ref, "Q2", { standingAnswers: [KEY] });
    const r = gwIn("answer", name, "--defaults", "--no-run");
    expect(r.out).toContain(`No question names this standing answer, so gw can't tell whether a default goes against it: "Never say cheap" (acme/first-01)`);
    answerQuestion(t.f, ref, "Q2", "-");
    const play = await advance(t.f, ref, { runner });
    expect(play.stage).toBe("gate_a");
    const page = blockLines(gateBlock(t.f, play, "A")).map(marked).map((l) => l.text);
    expect(page).toContain("  Your standing answers for every play of this client, and what this play made of each:");
    expect(page.find((l) => l.includes(SAID))).toBe(`    ! "${SAID}" (acme/first-01): Q2: ${question(ref, "Q2").default.replace(/[.\s]+$/, "")} (the default)`);
    expect(page.find((l) => l.includes("Never say cheap"))).toBe('    "Never say cheap" (acme/first-01): no question of this play names it, so check that the plan keeps to it');
  });

  test("Clarify can't name one that isn't there, or assume a default on a question about one", async () => {
    t = tempFactory();
    record();
    const q = (over: object): QuestionsFile => ({ round: 1, questions: [{ id: "Q1", question: "Which accounts?", why: "x", default: "All", source: "auto", priority: "P2", status: "assumed", answer: "All", answeredBy: "default", standingAnswers: [KEY], ...over }] });
    expect(standingErrors(t.f, "acme", q({ standingAnswers: ["standing.nope"] }), null).join()).toContain("names standing.nope");
    expect(standingErrors(t.f, "acme", q({}), null).join()).toContain("takes a default instead");
    expect(standingErrors(t.f, "acme", q({ status: "answered", answeredBy: "agent" }), null)).toEqual([]);
    expect(standingErrors(t.f, "acme", q({ source: "human", status: "open" }), null)).toEqual([]);
    // What a person settled in an earlier round stays as it is.
    expect(standingErrors(t.f, "acme", q({}), q({}))).toEqual([]);
  });

  test("a Clarify that names one that isn't there runs once more, and is told why", async () => {
    t = tempFactory();
    const told: string[] = [];
    const wrong = new (class extends ScriptedRunner {
      override async runStage(ctx: StageContext) {
        if (ctx.stage === "clarify") told.push(ctx.prompt);
        const r = await super.runStage(ctx);
        if (ctx.stage === "clarify" && told.length === 1) change(ref, "Q2", { standingAnswers: ["standing.nope"] });
        return r;
      }
    })("many-p0s");
    const ref = createPlay(t.f, "acme", IDEA, { id: "many-01" });
    await advance(t.f, ref, { runner: wrong });
    expect(told).toHaveLength(2);
    expect(told[0]).not.toContain("names standing.nope");
    expect(told[1]).toContain("names standing.nope");
    expect(loadPlay(t.f, ref).status).toBe("waiting_human");
  });
});
