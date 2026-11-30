import { copyFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeAtomic, writeJson } from "./fsutil.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { appendEvent, assertNotRetired, loadPlay, type PlayRef, playDir, refString, setStatus } from "./play.ts";
import { type PlayState, type Question, QuestionsFile } from "./schemas.ts";
import { nowIso } from "./fsutil.ts";
import { withPlayLease } from "./lease.ts";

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

/** The words that take a question's default, like `-`: a person who types "default" or "skip" means it. */
export function takesDefault(text: string): boolean {
  return ["-", "default", "skip"].includes(text.trim().toLowerCase());
}

/**
 * Where answers may be given or replaced, whoever wrote the answer there: while Clarify waits on the person or
 * is stopped (`clarify`), or once the play is stopped before Gate A is approved (`later`; then
 * `gw retry --from research` re-runs Research, Spec and Plan on the new answers). Null anywhere else: a play
 * that is running, at a gate or past it doesn't read questions.json again.
 */
function answerWindow(play: PlayState): "clarify" | "later" | null {
  if (play.stage === "clarify") return play.status === "waiting_human" || play.status === "stopped" ? "clarify" : null;
  return play.status === "stopped" && ["research", "spec", "plan", "gate_a"].includes(play.stage) ? "later" : null;
}

function refuseOutsideWindow(play: PlayState, what: string): never {
  const ref = refString(play);
  throw new FactoryError(
    `${ref} is at ${play.stage} · ${play.status}; ${what} while Clarify waits for answers, or after gw stop and before Gate A is approved (gw stop ${ref} --comment "…", answer, then gw retry ${ref} --from research).`,
  );
}

/** How the person changes an assumed answer where the play is now, or null once it no longer can. */
export function changeAssumed(play: PlayState, id = "Qn"): string | null {
  const ref = refString(play);
  const answer = `gw answer ${ref} ${id} "<your answer>"`;
  const window = answerWindow(play);
  if (window === "clarify") return play.status === "stopped" ? `${answer} && gw retry ${ref}` : answer;
  if (window === "later") return `${answer} && gw retry ${ref} --from research`;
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
    if (x.answer) lines.push(`- Answer: ${x.answer}${x.standing ? " (standing: holds for every later play of this client)" : ""}`);
    for (const h of x.history ?? []) lines.push(`- Earlier answer (${h.answeredBy}, replaced ${h.replacedAt.slice(0, 10)}): ${h.answer}`);
    lines.push("");
  }
  return lines.join("\n");
}

function save(f: Factory, ref: PlayRef, q: QuestionsFile): void {
  writeJson(questionsPath(f, ref), q);
  writeAtomic(join(playDir(f, ref), "questions.md"), renderQuestionsMd(q));
}

/**
 * Record a person's answer, or take the question's default (`answer` null, `-`, "default" or "skip").
 * Answers can be given and changed while Clarify waits for them or is stopped, and after `gw stop` before
 * Gate A is approved (see answerWindow); a replaced answer stays in the question's history. Marking an answer
 * `standing` says it holds for every later play of the client: Gate B records it as precedent. Runs under the
 * play's lease, so it can't race a stage that rewrites questions.json. When no open questions remain, a
 * waiting play becomes ready to continue.
 */
export function answerQuestion(f: Factory, ref: PlayRef, id: string, answer: string | null, opts: { standing?: boolean } = {}): QuestionsFile {
  return withPlayLease(f, ref, () => {
    const play = loadPlay(f, ref);
    assertNotRetired(play, "take answers");
    const q = loadQuestions(f, ref);
    if (!q) throw new FactoryError("This play has no questions.");
    const item = q.questions.find((x) => x.id === id);
    if (!item) throw new FactoryError(`No question ${id}`);
    const window = answerWindow(play);
    if (!window) {
      if (item.status === "open") refuseOutsideWindow(play, "questions are answered");
      const hint = item.answeredBy === "human" ? null : changeAssumed(play, id);
      throw new FactoryError(`${id} is already ${item.status}${hint ? `; change it with ${hint}` : ""}`);
    }
    const typed = answer !== null && !takesDefault(answer) ? answer.trim() : null;
    if (answer !== null && !answer.trim()) throw new FactoryError("Answer is empty");
    if (opts.standing && !typed) throw new FactoryError("A standing answer is the person's own words; the default can't be marked standing.");
    if (item.status !== "open") {
      item.history = [...(item.history ?? []), { status: item.status, answer: item.answer ?? "", answeredBy: item.answeredBy ?? "default", standing: item.standing || undefined, replacedAt: nowIso() }];
    }
    item.standing = opts.standing || undefined;
    if (typed === null) {
      item.status = "assumed";
      item.answer = item.default;
      item.answeredBy = "default";
    } else {
      item.status = "answered";
      item.answer = typed;
      item.answeredBy = "human";
    }
    save(f, ref, q);
    appendEvent(f, ref, "question.answered", { id, by: item.answeredBy, standing: item.standing, replaced: item.history?.at(-1)?.answer }, "clarify");
    resumeIfAnswered(f, ref, q);
    return q;
  });
}

export function acceptAllDefaults(f: Factory, ref: PlayRef): QuestionsFile {
  return withPlayLease(f, ref, () => {
    const play = loadPlay(f, ref);
    assertNotRetired(play, "take answers");
    if (answerWindow(play) !== "clarify") refuseOutsideWindow(play, "the defaults are taken");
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
  });
}

function resumeIfAnswered(f: Factory, ref: PlayRef, q: QuestionsFile): void {
  if (openQuestions(q).length > 0) return;
  const state = loadPlay(f, ref);
  if (state.stage === "clarify" && state.status === "waiting_human") setStatus(f, state, "ready", "All questions answered");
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
  return withPlayLease(f, ref, () => {
    const play = loadPlay(f, ref);
    assertNotRetired(play, "take answers");
    if (answerWindow(play) !== "clarify") {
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
  });
}
