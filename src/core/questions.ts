import { existsSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeAtomic, writeJson } from "./fsutil.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, setStatus } from "./play.ts";
import { type Question, QuestionsFile } from "./schemas.ts";

export function questionsPath(f: Factory, ref: PlayRef): string {
  return join(playDir(f, ref), "questions.json");
}

export function loadQuestions(f: Factory, ref: PlayRef): QuestionsFile | null {
  const p = questionsPath(f, ref);
  return existsSync(p) ? readJson(p, QuestionsFile) : null;
}

export function openQuestions(q: QuestionsFile | null): Question[] {
  return (q?.questions ?? []).filter((x) => x.status === "open");
}

/** Render questions.md so humans (and Herdr annotate) can read the round at a glance. */
export function renderQuestionsMd(q: QuestionsFile): string {
  const lines = [`# Questions (round ${q.round})`, ""];
  for (const x of q.questions) {
    const state = x.status === "open" ? "OPEN" : x.status === "answered" ? `answered by ${x.answeredBy ?? "?"}` : "assumed default";
    lines.push(`## ${x.id} · ${x.priority} · ${state}`, "", x.question, "", `- Why it matters: ${x.why}`, `- Default: ${x.default}`);
    if (x.answer) lines.push(`- Answer: ${x.answer}`);
    lines.push("");
  }
  return lines.join("\n");
}

function save(f: Factory, ref: PlayRef, q: QuestionsFile): void {
  writeJson(questionsPath(f, ref), q);
  writeAtomic(join(playDir(f, ref), "questions.md"), renderQuestionsMd(q));
}

/**
 * Record a human answer (or accept the default with `answer = null`).
 * When no open questions remain, the play becomes ready to continue.
 */
export function answerQuestion(f: Factory, ref: PlayRef, id: string, answer: string | null): QuestionsFile {
  const q = loadQuestions(f, ref);
  if (!q) throw new FactoryError("This play has no questions.");
  const item = q.questions.find((x) => x.id === id);
  if (!item) throw new FactoryError(`No question ${id}`);
  if (item.status !== "open") throw new FactoryError(`${id} is already ${item.status}`);
  if (answer === null) {
    item.status = "assumed";
    item.answer = item.default;
    item.answeredBy = "default";
  } else {
    if (!answer.trim()) throw new FactoryError("Answer is empty");
    item.status = "answered";
    item.answer = answer.trim();
    item.answeredBy = "human";
  }
  save(f, ref, q);
  appendEvent(f, ref, "question.answered", { id, by: item.answeredBy }, "clarify");
  resumeIfAnswered(f, ref, q);
  return q;
}

export function acceptAllDefaults(f: Factory, ref: PlayRef): QuestionsFile {
  const q = loadQuestions(f, ref);
  if (!q) throw new FactoryError("This play has no questions.");
  for (const x of openQuestions(q)) {
    x.status = "assumed";
    x.answer = x.default;
    x.answeredBy = "default";
    appendEvent(f, ref, "question.answered", { id: x.id, by: "default" }, "clarify");
  }
  save(f, ref, q);
  resumeIfAnswered(f, ref, q);
  return q;
}

function resumeIfAnswered(f: Factory, ref: PlayRef, q: QuestionsFile): void {
  if (openQuestions(q).length > 0) return;
  const state = loadPlay(f, ref);
  if (state.status === "waiting_human") setStatus(f, state, "ready", "All questions answered");
}

/** Re-render questions.md after an agent writes questions.json. */
export function syncQuestionsMd(f: Factory, ref: PlayRef): void {
  const q = loadQuestions(f, ref);
  if (q) save(f, ref, q);
}

export const READING_QUESTION = "Is this reading of your idea right (what it does, what starts it, where results go)?";

/**
 * The person corrects Decompose's reading of the idea while Clarify waits on them. Recorded as an answered
 * human P0 question, so Research, Spec and Plan treat it as binding like every other answer in questions.json.
 */
export function correctReading(f: Factory, ref: PlayRef, correction: string): QuestionsFile {
  const play = loadPlay(f, ref);
  if (play.stage !== "clarify" || play.status !== "waiting_human") {
    throw new FactoryError(
      `${ref.client}/${ref.id} is ${play.stage} · ${play.status}; the reading can be corrected while Clarify waits for your answers. Later, reject at Gate A with the correction.`,
    );
  }
  if (!correction.trim()) throw new FactoryError("The correction is empty");
  const q = loadQuestions(f, ref);
  if (!q) throw new FactoryError("This play has no questions.");
  const next = Math.max(0, ...q.questions.map((x) => Number(x.id.slice(1)))) + 1;
  q.questions.push({
    id: `Q${next}`,
    question: READING_QUESTION,
    why: "Decompose's reading of the idea decides what Research looks for and what the plan builds.",
    default: "Yes, as written in breakdown.md",
    source: "human",
    priority: "P0",
    status: "answered",
    answer: correction.trim(),
    answeredBy: "human",
  });
  save(f, ref, q);
  appendEvent(f, ref, "question.answered", { id: `Q${next}`, by: "human", reading: true }, "clarify");
  resumeIfAnswered(f, ref, q);
  return q;
}
