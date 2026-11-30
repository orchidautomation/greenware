import { copyFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeAtomic, writeJson } from "./fsutil.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, refString, setStatus } from "./play.ts";
import { type PlayState, type Question, QuestionsFile } from "./schemas.ts";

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

/** Answers no person wrote: Clarify's assumed defaults, defaults a person took, and what the agent answered itself. */
export function assumedAnswers(q: QuestionsFile | null): Question[] {
  return (q?.questions ?? []).filter((x) => x.status === "assumed" || x.answeredBy === "agent");
}

export function assumedLine(x: Question): string {
  return `${x.id} [${x.priority}] ${x.question} assumed: ${x.answer} (${x.answeredBy === "agent" ? "agent" : "default"})`;
}

/**
 * Where the person may replace an answer they didn't type with `gw answer`: while Clarify waits on them, or once
 * the play is stopped before Gate A is approved (then `gw retry --from research` re-runs Research, Spec and Plan
 * on it). At Gate A the way is a rejection back to Research.
 */
function canReplaceAnswers(play: PlayState): boolean {
  if (play.stage === "clarify") return play.status === "waiting_human";
  return play.status === "stopped" && ["research", "spec", "plan", "gate_a"].includes(play.stage);
}

/** How the person changes an assumed answer where the play is now, or null once it no longer can. */
export function changeAssumed(play: PlayState, id = "Qn"): string | null {
  const ref = refString(play);
  const answer = `gw answer ${ref} ${id} "<your answer>"`;
  if (play.stage === "clarify" && canReplaceAnswers(play)) return answer;
  if (canReplaceAnswers(play)) return `${answer} && gw retry ${ref} --from research`;
  if (play.stage === "gate_a" && play.status === "gate") return `gw reject ${ref} --gate A --to research --comment "${id}: <your answer>"`;
  return null;
}

const ROUND_FILE = /^questions-round-(\d+)\.json$/;

/** questions.json as the person left it when Clarify's latest follow-up round started (questions-round-<n>.json). */
export function lastRound(dir: string): QuestionsFile | null {
  const rounds = existsSync(dir) ? readdirSync(dir).flatMap((n) => ROUND_FILE.exec(n)?.[1] ?? []).map(Number) : [];
  if (!rounds.length) return null;
  const round = Math.max(...rounds);
  return { ...readJson(join(dir, `questions-round-${round}.json`), QuestionsFile), round };
}

export function clearRounds(dir: string): void {
  if (!existsSync(dir)) return;
  for (const n of readdirSync(dir)) if (ROUND_FILE.test(n)) rmSync(join(dir, n), { force: true });
}

/** Questions the person answered in their own words since Clarify last ran. */
export function newPersonAnswers(dir: string, q: QuestionsFile | null): Question[] {
  const before = lastRound(dir);
  return (q?.questions ?? []).filter((x) => x.answeredBy === "human" && before?.questions.find((b) => b.id === x.id)?.answeredBy !== "human");
}

/**
 * Every attempt of a follow-up round starts from the answers the person gave, and a failed attempt leaves them
 * in place: questions.json goes back to the round's snapshot.
 */
export function restoreFollowUpRound(f: Factory, play: PlayState): void {
  const dir = playDir(f, play);
  const snapshot = join(dir, `questions-round-${play.clarifyRounds}.json`);
  if (play.clarifyRounds > 0 && existsSync(snapshot)) copyFileSync(snapshot, questionsPath(f, play));
}

/** Keep the answered round before Clarify follows up on it; the next round must carry every answer in it forward. */
export function startFollowUpRound(f: Factory, play: PlayState): void {
  const dir = playDir(f, play);
  copyFileSync(questionsPath(f, play), join(dir, `questions-round-${play.clarifyRounds}.json`));
  appendEvent(f, play, "note", { clarifyRound: play.clarifyRounds + 1, of: f.config.maxClarifyRounds, reason: "following up on your answers" }, "clarify");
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
 * Record a human answer (or accept the default with `answer = null`). Where canReplaceAnswers allows, the
 * person may also replace an answer they didn't write (an assumed default or the agent's own answer).
 * When no open questions remain, the play becomes ready to continue.
 */
export function answerQuestion(f: Factory, ref: PlayRef, id: string, answer: string | null): QuestionsFile {
  const q = loadQuestions(f, ref);
  if (!q) throw new FactoryError("This play has no questions.");
  const item = q.questions.find((x) => x.id === id);
  if (!item) throw new FactoryError(`No question ${id}`);
  if (item.status !== "open") {
    const play = loadPlay(f, ref);
    if (answer === null || item.answeredBy === "human" || !canReplaceAnswers(play)) {
      const hint = item.answeredBy === "human" ? null : changeAssumed(play, id);
      throw new FactoryError(`${id} is already ${item.status}${hint ? `; change it with ${hint}` : ""}`);
    }
  }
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
 * Record the person's correction of Decompose's reading as an answered human P0 question, so Research, Spec and
 * Plan treat it as binding like every other answer in questions.json. A route without Clarify has no questions
 * file: its correction travels as gate feedback only.
 */
export function addReadingQuestion(f: Factory, ref: PlayRef, correction: string): void {
  const q = loadQuestions(f, ref);
  if (!q) return;
  const next = Math.max(0, ...q.questions.map((x) => Number(x.id.slice(1)))) + 1;
  q.questions.push({
    id: `Q${next}`,
    question: READING_QUESTION,
    why: "Decompose's reading of the idea decides what Research looks for and what the plan builds.",
    default: "Yes, as written in breakdown.md",
    source: "human",
    priority: "P0",
    status: "answered",
    answer: correction,
    answeredBy: "human",
  });
  save(f, ref, q);
  appendEvent(f, ref, "question.answered", { id: `Q${next}`, by: "human", reading: true }, "clarify");
}

/**
 * A Gate A rejection back at Decompose, Research or Spec may carry answers as lines like `Q3: EMEA only`. Each one
 * replaces the assumed default or agent answer it changes, as the person's own answer; a question the person
 * already answered keeps its answer (the rejection comment is still binding feedback). Returns the ids it replaced.
 */
export function applyRulingAnswers(f: Factory, ref: PlayRef, comment: string, by: string): string[] {
  const q = loadQuestions(f, ref);
  if (!q) return [];
  const replaced: string[] = [];
  for (const line of comment.split("\n")) {
    const m = /^\s*(Q\d+)\s*[:=]\s*(\S.*)$/i.exec(line);
    const item = m && q.questions.find((x) => x.id === m[1]!.toUpperCase());
    if (!m || !item || item.status === "open" || item.answeredBy === "human") continue;
    item.status = "answered";
    item.answer = m[2]!.trim();
    item.answeredBy = "human";
    replaced.push(item.id);
    appendEvent(f, ref, "question.answered", { id: item.id, by: "human", ruling: by }, "clarify");
  }
  if (replaced.length) save(f, ref, q);
  return replaced;
}

/**
 * Clarify runs again from scratch when Decompose re-reads the idea. What the person already said stays: a question
 * the new round asks again takes their answer, and one it no longer asks is kept as an answered question of its own
 * (a person's words are never dropped silently). Returns how many answers it carried over.
 */
export function carryAnswersForward(f: Factory, ref: PlayRef, prior: QuestionsFile): number {
  const q = loadQuestions(f, ref);
  if (!q) return 0;
  let carried = 0;
  for (const old of prior.questions) {
    if (old.answeredBy !== "human" || old.status !== "answered") continue;
    const same = q.questions.find((x) => x.question === old.question);
    if (same?.answeredBy === "human") continue;
    if (same) {
      same.status = "answered";
      same.answer = old.answer;
      same.answeredBy = "human";
    } else {
      const next = Math.max(0, ...q.questions.map((x) => Number(x.id.slice(1)))) + 1;
      q.questions.push({ ...old, id: `Q${next}`, unknowns: undefined });
    }
    carried++;
  }
  if (carried) save(f, ref, q);
  return carried;
}
