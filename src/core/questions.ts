import { copyFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeAtomic, writeJson } from "./fsutil.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { appendEvent, assertNotRetired, loadPlay, type PlayRef, playDir, refString, setStatus } from "./play.ts";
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
 * Where the person may replace an answer they didn't type: while Clarify waits on them, or once the play is
 * stopped before Gate A is approved (then `gw retry --from research` re-runs Research, Spec and Plan on it).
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
  if (play.stage === "gate_a" && play.status === "gate") return `gw stop ${ref} --comment "change ${id}" && ${answer} && gw retry ${ref} --from research`;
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
  assertNotRetired(loadPlay(f, ref), "take answers");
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
  assertNotRetired(loadPlay(f, ref), "take answers");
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
  assertNotRetired(play, "take answers");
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
