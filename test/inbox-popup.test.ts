import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { advance } from "../src/core/engine.ts";
import { correctReading } from "../src/core/gates.ts";
import { createPlay, loadPlay } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions, markShown, questionsPath } from "../src/core/questions.ts";
import { inboxPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

async function waiting() {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won, routed to AEs by territory", { id: "lookalikes" });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref).status).toBe("waiting_human");
  return ref;
}

/** The inbox popup (prefix+a); `meanwhile` runs after the person sees the first question, before they answer it. */
async function inbox(keys: string[], meanwhile: () => Promise<void> | void): Promise<string> {
  let n = 0;
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await inboxPopup(t.f, {
      asker: {
        question: async () => {
          if (++n === 2) await meanwhile(); // 1: "is the reading right?", 2: the first question
          return keys.shift() ?? null;
        },
        close() {},
      },
    });
  } finally {
    console.log = log;
  }
  return lines.join("\n");
}

test("Enter in a popup left open never replaces an answer the person gave elsewhere (maestro, gw answer) with the default", async () => {
  const ref = await waiting();
  const ids = loadQuestions(t.f, ref)!.questions.map((q) => q.id);
  const out = await inbox(Array(ids.length + 1).fill(""), () => {
    markShown(t.f, ref, loadQuestions(t.f, ref)!.questions); // the maestro read them out with gw questions
    answerQuestion(t.f, ref, "Q2", "Yes: add each seed's direct competitors too");
  });
  const q2 = loadQuestions(t.f, ref)!.questions.find((q) => q.id === "Q2")!;
  expect(q2.answer).toBe("Yes: add each seed's direct competitors too");
  expect(q2.answeredBy).toBe("human");
  expect(out).toContain("Q2 was answered meanwhile");
}, 30_000);

test("Enter never records a default that was not on screen (ORCHID-757)", async () => {
  const ref = await waiting();
  const out = await inbox(["", ""], () => {
    const path = questionsPath(t.f, ref);
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.questions[0].default = "Nobody was shown this";
    writeFileSync(path, JSON.stringify(file));
  });
  expect(out).toContain("Q1's default changed while this popup was open");
  expect(loadQuestions(t.f, ref)!.questions[0]).toMatchObject({ id: "Q1", status: "open" });
}, 30_000);

test("a skip says the question was answered meanwhile when it was, and that it stays open when it does (ORCHID-757)", async () => {
  const ref = await waiting();
  const out = await inbox(["", "s", "s"], () => void answerQuestion(t.f, ref, "Q1", "EMEA only"));
  expect(out).toContain("Q1 was answered meanwhile (EMEA only)");
  expect(out).not.toContain("Skipped Q1");
  expect(out).toContain("Skipped Q2: it stays open.");
}, 30_000);

test("a play that moved on while the popup was open is reported, not a crash", async () => {
  const ref = await waiting();
  const out = await inbox(Array(10).fill(""), async () => {
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner: scripted });
  });
  expect(loadPlay(t.f, ref).stage).not.toBe("clarify");
  expect(out).toContain("Q1 was answered meanwhile");
}, 30_000);

test("a correction of a reading that was corrected elsewhere meanwhile is not recorded over it, and stays on screen", async () => {
  const ref = await waiting();
  const said: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void said.push(a.join(" "));
  try {
    const keys = ["It is a report, not a workflow"];
    const question = async () => {
      if (keys.length) {
        correctReading(t.f, ref, "Only for EMEA");
        await advance(t.f, ref, { runner: scripted });
        expect(loadPlay(t.f, ref).status).toBe("waiting_human");
      }
      return keys.shift() ?? null;
    };
    await inboxPopup(t.f, { asker: { question, close() {} } });
  } finally {
    console.log = log;
  }
  const out = said.join(" ").replace(/\s+/g, " ");
  expect(out).toContain("changed while this popup was open");
  expect(out).toContain('"It is a report, not a workflow"');
  expect([loadPlay(t.f, ref).stage, loadPlay(t.f, ref).status]).toEqual(["clarify", "waiting_human"]);
  expect(JSON.stringify(loadQuestions(t.f, ref))).not.toContain("It is a report");
}, 30_000);
