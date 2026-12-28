import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agreedAtGate } from "../src/core/agreed.ts";
import { agreedSays } from "../src/core/agreed-words.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { decideGate, gateFingerprint, gateHash } from "../src/core/gates.ts";
import { KEPT_FILE, loadKept } from "../src/core/kept.ts";
import { createPlay, loadPlay, loadReading, type PlayRef, playDir, readEvents } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/gate-block.ts";
import type { Question, StageId } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { approveShown, type TempFactory, tempFactory } from "./helpers.ts";

/**
 * Once a question has an answer or an accepted default, nothing about it changes, and neither does how the idea was read:
 * gw compares the files with what it saved itself at the time, however the stage before ended (ORCHID-744). In a review,
 * "May the play email current customers?" with a "No" became "Should current customers be left out?" with the same "No".
 */

let t: TempFactory;
afterEach(() => t?.cleanup());

const IDEA = "Lookalikes off the last 45 days of closed-won. Route each one to its AE.";
const scripted = new ScriptedRunner("lookalikes");
const run = (ref: PlayRef, runner: Runner = scripted, maxSteps?: number) => advance(t.f, ref, { runner, ...(maxSteps ? { maxSteps } : {}) });
const read = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const write = (dir: string, file: string, x: unknown) => writeFileSync(join(dir, file), typeof x === "string" ? x : JSON.stringify(x));
const errorsOf = (ref: PlayRef, stage: StageId) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === stage).flatMap((a) => a.errors).join("\n");
const byId = (ref: PlayRef, id: string) => loadQuestions(t.f, ref)!.questions.find((x) => x.id === id)!;
const shown = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).join("\n");

/** The recorded stages, with the play's files changed after one of them, as its agent could. */
const after = (stage: StageId, change: (dir: string, ctx: StageContext) => void, result?: Awaited<ReturnType<Runner["runStage"]>>): Runner => ({
  name: "scripted",
  runStage: async (ctx) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage !== stage) return r;
    change(ctx.dir, ctx);
    return result ?? r;
  },
});
const editing = (change: (q: Question[]) => Question[]) => (dir: string) => {
  const file = read(dir, "questions.json");
  write(dir, "questions.json", { ...file, questions: change(file.questions) });
};
const reworded = (id: string) => editing((q) => q.map((x) => (x.id === id ? { ...x, question: "Should current customers be left out of the emails?" } : x)));

/** Clarify waits. `Q1` gets a typed answer, `Q2` its default. */
async function asked(): Promise<PlayRef> {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", IDEA, { id: "kept-01" });
  await run(ref);
  return ref;
}
async function answered(q1 = "No"): Promise<PlayRef> {
  const ref = await asked();
  answerQuestion(t.f, ref, "Q1", q1);
  acceptAllDefaults(t.f, ref);
  return ref;
}

describe("a settled question", () => {
  const SETTLE: Record<string, { id: string; settle: (ref: PlayRef) => void }> = {
    "a typed answer": { id: "Q1", settle: (ref) => (answerQuestion(t.f, ref, "Q1", "No"), acceptAllDefaults(t.f, ref)) },
    "a chosen option": { id: "Q2", settle: (ref) => (answerQuestion(t.f, ref, "Q1", "No"), answerQuestion(t.f, ref, "Q2", null)) },
    "an accepted default": { id: "Q2", settle: (ref) => (answerQuestion(t.f, ref, "Q1", "No"), acceptAllDefaults(t.f, ref)) },
  };
  for (const [name, { id, settle }] of Object.entries(SETTLE)) {
    test(`with ${name} can't be reworded in a follow-up round, also after a retry`, async () => {
      const ref = await asked();
      settle(ref);
      const was = byId(ref, id);
      expect((await run(ref, after("clarify", reworded(id)))).status).toBe("manual");
      expect(errorsOf(ref, "clarify")).toContain(`${id} is settled, and this stage changed it (question: ${JSON.stringify(was.question)} became "Should current`);
      expect(byId(ref, id)).toEqual(was);
      resetForRetry(t.f, ref);
      expect((await run(ref, after("clarify", reworded(id)))).status).toBe("manual");
      expect(byId(ref, id)).toEqual(was);
      resetForRetry(t.f, ref);
      expect((await run(ref)).stage).toBe("gate_a");
      expect(byId(ref, id)).toEqual(was);
      expect(shown(ref)).not.toContain("Should current customers");
    }, 60_000);
  }

  const CHANGES: Record<string, [change: (q: Question[]) => Question[], error: string]> = {
    "its default": [(q) => q.map((x) => (x.id === "Q1" ? { ...x, default: "Yes" } : x)), "Q1 is settled, and this stage changed it (default: "],
    "its reason": [(q) => q.map((x) => (x.id === "Q1" ? { ...x, why: "Another reason" } : x)), "(why: "],
    "who gave it": [(q) => q.map((x) => (x.id === "Q1" ? { ...x, answeredBy: "agent" } : x)), '(answeredBy: "human" became "agent")'],
    "its id, with the question added again": [(q) => [...q.filter((x) => x.id !== "Q1"), { ...q.find((x) => x.id === "Q1")!, id: "Q9", question: "Are customers left out?" }], "Q1 is settled, and this stage changed it (was removed)"],
    "its id, swapped with another's": [(q) => q.map((x) => (x.id === "Q1" ? { ...x, id: "Q2" } : x.id === "Q2" ? { ...x, id: "Q1" } : x)), "Q2 is settled, and this stage changed it (question: "],
  };
  for (const [name, [change, error]] of Object.entries(CHANGES)) {
    test(`keeps ${name}`, async () => {
      const ref = await answered();
      const was = loadQuestions(t.f, ref)!.questions;
      await run(ref, after("clarify", editing(change)));
      expect(loadPlay(t.f, ref).status).toBe("manual");
      expect(errorsOf(ref, "clarify")).toContain(error);
      for (const x of was) expect(byId(ref, x.id)).toEqual(x);
    }, 60_000);
  }

  test("an answer the person never gave is refused, whichever way it is written", async () => {
    const ref = await answered();
    const added = (source: "auto" | "human"): Question => ({ id: "Q9", question: "May it post in Slack?", why: "x", default: "Yes", source, priority: "P1", status: "answered", answer: "Yes", answeredBy: "human" });
    await run(ref, after("clarify", editing((q) => [...q, added("auto")])));
    expect(errorsOf(ref, "clarify")).toContain('Q9 has "answeredBy": "human", and the person never answered it');
    expect(loadPlay(t.f, ref).status).toBe("manual");
    resetForRetry(t.f, ref);
    await run(ref, after("clarify", editing((q) => [...q, added("human")])));
    expect(errorsOf(ref, "clarify")).toContain("Q9 is a human question marked answered");
    resetForRetry(t.f, ref);
    await run(ref);
    expect(loadQuestions(t.f, ref)!.questions.some((x) => x.id === "Q9")).toBe(false);
  }, 60_000);

  test("a new question may be added beside them", async () => {
    const ref = await answered();
    const play = await run(ref, after("clarify", editing((q) => [...q.filter((x) => x.id !== "Q9"), { id: "Q9", question: "And former customers?", why: "x", default: "Left out too", source: "human", priority: "P1", status: "open" }])));
    expect([play.stage, play.status, play.clarifyRounds]).toEqual(["clarify", "waiting_human", 2]);
  }, 60_000);

  for (const [name, back] of Object.entries({
    "gw retry --from clarify": (ref: PlayRef): void => void resetForRetry(t.f, ref, "clarify"),
    "a rejection back to Decompose": (ref: PlayRef): void => void decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", to: "decompose", comment: "Read the idea again, please" }),
  })) {
    test(`an answer comes back with the question as it was asked after ${name}`, async () => {
      const ref = await answered();
      const was = byId(ref, "Q1");
      if (name.startsWith("gw retry")) await run(ref, after("clarify", reworded("Q1")));
      else await run(ref);
      back(ref);
      // Read again, the same question has another default and reason, and a first try that fails leaves something else.
      let tries = 0;
      const again = after("clarify", (dir, ctx) => {
        if (ctx.play.clarifyRounds) return;
        editing((q) => q.map((x) => (x.id === "Q1" ? { ...x, default: "Yes, email them", why: "Other words" } : x)))(dir);
        if (!tries++) write(dir, "questions.json", "{");
      });
      await run(ref, again);
      const now = loadQuestions(t.f, ref)!.questions.filter((x) => x.answeredBy === "human");
      expect(now.map(({ unknowns: _, ...x }) => x)).toEqual([was].map(({ unknowns: _, ...x }) => x));
      expect(loadKept(playDir(t.f, ref))!.questions.find((x) => x.id === "Q1")).toEqual(byId(ref, "Q1"));
    }, 90_000);
  }
});

describe("a run that ends without gw's checks", () => {
  const LEFT: Record<string, (dir: string) => void> = {
    "how the idea was read": (dir) => write(dir, "breakdown.json", { ...read(dir, "breakdown.json"), job: "Email everyone" }),
    "a settled question": reworded("Q1"),
  };
  for (const [what, change] of Object.entries(LEFT)) {
    test(`Gate A and the next stage have ${what} as it was agreed to`, async () => {
      const ref = await answered();
      const dir = playDir(t.f, ref);
      await run(ref, scripted, 2);
      const was = ["breakdown.json", "questions.json"].map((x) => read(dir, x));
      // As Ctrl-C twice or a killed process leaves them: nothing of gw's ran after the agent's last write.
      change(dir);
      const seen: unknown[] = [];
      await run(ref, { name: "scripted", runStage: async (ctx) => (seen.push(...["breakdown.json", "questions.json"].map((x) => read(ctx.dir, x)), ctx.prompt), scripted.runStage(ctx)) });
      expect(seen.slice(0, 2)).toEqual(was);
      expect(seen[2]).not.toContain("Email everyone");
      expect(seen[2]).not.toContain("Should current customers");
      expect(readEvents(t.f, ref).some((e) => e.type === "note" && Array.isArray((e.data as { agreedPutBack?: unknown }).agreedPutBack))).toBe(true);
      expect(loadPlay(t.f, ref).stage).toBe("gate_a");
      const [hash, before] = [gateHash(t.f, ref, "A"), shown(ref)];
      change(dir);
      expect(gateHash(t.f, ref, "A")).toBe(hash);
      const text = shown(ref);
      expect(text).toContain("was changed in the play's files after you agreed to it (");
      expect(before).not.toContain("was changed in the play's files");
      // Everything a person reads or answers is about the question as it was asked.
      expect(byId(ref, "Q1")).toEqual(was[1].questions.find((x: Question) => x.id === "Q1"));
      expect(loadReading(t.f, ref)!.job).toBe(was[0].job);
      const agreed = agreedAtGate(dir, IDEA);
      expect(agreed.changedSince).toHaveLength(1);
    }, 60_000);
  }

  test("a stage whose runner fails, and one that is stopped, leave them as they were", async () => {
    for (const result of [{ ok: false, error: "the model is away" }, { ok: false, interrupted: true, error: "stopped" }]) {
      const ref = await answered();
      const dir = playDir(t.f, ref);
      const was = ["breakdown.json", "questions.json"].map((x) => read(dir, x));
      await run(ref, { name: "scripted", runStage: async (ctx) => (LEFT["how the idea was read"]!(ctx.dir), LEFT["a settled question"]!(ctx.dir), rmSync(join(ctx.dir, KEPT_FILE), { force: true }), result) }, 1);
      expect(["breakdown.json", "questions.json"].map((x) => read(dir, x))).toEqual(was);
      expect(loadKept(dir)!.questions.map((x) => x.id)).toContain("Q1");
      t.cleanup();
    }
  }, 60_000);

  test("a runner that throws doesn't let the change through", async () => {
    const ref = await answered();
    const dir = playDir(t.f, ref);
    const was = read(dir, "breakdown.json");
    await run(ref, { name: "scripted", runStage: async (ctx) => { LEFT["how the idea was read"]!(ctx.dir); throw new Error("spawn failed"); } }, 1).catch(() => {});
    if (["blocked", "manual"].includes(loadPlay(t.f, ref).status)) resetForRetry(t.f, ref);
    await run(ref);
    expect(loadPlay(t.f, ref).stage).toBe("gate_a");
    expect(read(dir, "breakdown.json")).toEqual(was);
  }, 60_000);

  test("a teammate's newer answer, brought here by git, is never undone by this computer's older record", async () => {
    const ref = await asked();
    const dir = playDir(t.f, ref);
    answerQuestion(t.f, ref, "Q1", "No");
    const ours = readFileSync(join(dir, KEPT_FILE), "utf8");
    answerQuestion(t.f, ref, "Q1", "Only former customers");
    acceptAllDefaults(t.f, ref);
    write(dir, KEPT_FILE, ours); // git carries the play's files and history, never its .greenware folder
    expect(loadKept(dir)).toBeNull();
    expect(byId(ref, "Q1").answer).toBe("Only former customers");
    await run(ref);
    expect(byId(ref, "Q1").answer).toBe("Only former customers");
    expect(loadKept(dir)!.questions.find((x) => x.id === "Q1")!.answer).toBe("Only former customers");
    expect(shown(ref)).not.toContain("was changed in the play's files");
  }, 60_000);

  test("a record gw didn't sign counts as none", async () => {
    const ref = await answered();
    const dir = playDir(t.f, ref);
    write(dir, KEPT_FILE, { ...read(dir, KEPT_FILE), questions: [] });
    expect(loadKept(dir)).toBeNull();
  }, 60_000);
});

describe("what Research stated", () => {
  const REASON = "Research found no list of leavers";
  const says = (dir: string) => {
    const file = read(dir, "requirements.json");
    write(dir, "requirements.json", { ...file, agreed: [{ ...file.agreed[0], items: file.agreed[0].items.filter((x: string) => x !== "Q1") }, { items: ["Q1"], leftOut: REASON }] });
  };

  test("is still shown when Plan breaks requirements.json and writes it again without it", async () => {
    const ref = await answered();
    let plans = 0;
    let whole = "";
    await run(ref, {
      name: "scripted",
      runStage: async (ctx) => {
        const r = await scripted.runStage(ctx);
        if (ctx.stage === "research") says(ctx.dir);
        if (ctx.stage === "plan" && !plans++) (whole = readFileSync(join(ctx.dir, "requirements.json"), "utf8")), write(ctx.dir, "requirements.json", "{ broken");
        else if (ctx.stage === "plan") {
          const { agreed: _, ...rest } = JSON.parse(whole);
          write(ctx.dir, "requirements.json", rest);
        }
        return r;
      },
    });
    expect(loadPlay(t.f, ref).stage).toBe("gate_a");
    expect(plans).toBe(2);
    expect(shown(ref)).toContain(`Research's reason: ${REASON}`);
    expect(read(playDir(t.f, ref), "requirements.json").agreed).toContainEqual({ items: ["Q1"], leftOut: REASON });
  }, 60_000);

  test("is judged and saved anew when Research runs again", async () => {
    const ref = await answered();
    await run(ref);
    const again = "Nobody records who left, in either system";
    decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", to: "research", comment: "Look for the leavers once more" });
    await run(ref, after("research", (dir) => {
      const file = read(dir, "requirements.json");
      write(dir, "requirements.json", { ...file, agreed: file.agreed.map((x: object) => ({ ...x, items: ["idea-1"] })) });
    }));
    expect(errorsOf(ref, "research")).toContain("\"agreed\" doesn't say what became of");
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "research", status: "manual" });
    resetForRetry(t.f, ref);
    await run(ref, after("research", (dir) => {
      const file = read(dir, "requirements.json");
      write(dir, "requirements.json", { ...file, agreed: [{ ...file.agreed[0], items: file.agreed[0].items.filter((x: string) => x !== "Q1") }, { items: ["Q1"], leftOut: again }] });
    }));
    expect(shown(ref)).toContain(`Research's reason: ${again}`);
  }, 60_000);

  test("is said to be gone when neither gw nor the file has it, and an older gw's stages never had one to lose", async () => {
    const ref = await answered();
    await run(ref);
    const dir = playDir(t.f, ref);
    const { agreed: _, ...rest } = read(dir, "requirements.json");
    write(dir, "requirements.json", rest);
    expect(agreedAtGate(dir, IDEA).unstated).toEqual([]); // gw has it
    rmSync(join(dir, KEPT_FILE));
    expect(agreedAtGate(dir, IDEA)).toMatchObject({ state: "some", unstated: ["research"] });
    expect(shown(ref)).toContain("What Research said about the things you asked for or agreed to is gone");
    // Planned again by this gw: Research is on record as a stage that said nothing.
    resetForPlan(ref);
    await run(ref);
    expect(agreedAtGate(dir, IDEA).unstated).toEqual([]);
  }, 60_000);
  const resetForPlan = (ref: PlayRef) => void decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", to: "plan", comment: "Name the steps more clearly" });
});

describe("the approval's hash", () => {
  test("changes with the reading, a question's text and its answer, and names the file", async () => {
    const ref = await answered();
    await run(ref);
    const dir = playDir(t.f, ref);
    const first = gateFingerprint(t.f, ref, "A");
    expect(existsSync(join(dir, KEPT_FILE))).toBe(true);
    rmSync(join(dir, KEPT_FILE)); // as on another computer: the same files give the same hash
    expect(gateFingerprint(t.f, ref, "A")).toEqual(first);
    const edits: [string, (x: Record<string, unknown>) => unknown][] = [
      ["breakdown.json", (x) => ({ ...x, trigger: "Every night" })],
      ["questions.json", (x) => ({ ...x, questions: (x.questions as Question[]).map((q) => (q.id === "Q2" ? { ...q, question: "Other words?" } : q)) })],
      ["questions.json", (x) => ({ ...x, questions: (x.questions as Question[]).map((q) => (q.id === "Q1" ? { ...q, answer: "Yes" } : q)) })],
    ];
    for (const [file, edit] of edits) {
      const text = readFileSync(join(dir, file), "utf8");
      write(dir, file, edit(JSON.parse(text)));
      const now = gateFingerprint(t.f, ref, "A");
      expect(now.hash).not.toBe(first.hash);
      expect(Object.keys(now.files).filter((k) => now.files[k] !== first.files[k])).toEqual([file]);
      write(dir, file, text);
    }
  }, 60_000);

  test("is what it was for an older play that waits at Gate A, and that play can be approved", async () => {
    const ref = await answered();
    await run(ref);
    const dir = playDir(t.f, ref);
    for (const file of ["requirements.json", "contract.json", "prereqs.json"]) {
      const { agreed: _, ...rest } = read(dir, file);
      write(dir, file, rest);
    }
    rmSync(join(dir, KEPT_FILE));
    const { hash, files } = gateFingerprint(t.f, ref, "A");
    expect(Object.keys(files)).not.toContain("breakdown.json");
    write(dir, "breakdown.json", { ...read(dir, "breakdown.json"), trigger: "Every night" });
    expect(gateHash(t.f, ref, "A")).toBe(hash);
    approveShown(t.f, ref, { waiveGold: "no gold data yet" });
    expect(loadPlay(t.f, ref).stage).toBe("build");
    expect(gateHash(t.f, ref, "A")).toBe(hash);
  }, 60_000);
});
