import { writeArtifact } from "./artifacts.ts";
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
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

const askingPath = (f: Factory, ref: PlayRef) => join(playDir(f, ref), ".greenware", "asking.json");

/**
 * Which open question the person is being asked right now (the maestro says so before it asks), for the play's
 * view to mark. A display hint only: answering still goes through gw answer, and nothing else reads it.
 */
export function markAsking(f: Factory, ref: PlayRef, id: string): void {
  const q = openQuestions(loadQuestions(f, ref)).find((x) => x.id === id);
  if (!q) throw new FactoryError(`${id} isn't an open question for ${refString(ref)} (gw questions ${refString(ref)})`);
  writeJson(askingPath(f, ref), { id, at: nowIso() });
}

/** The open question being asked now, or null (none marked, or already answered). */
export function askingNow(f: Factory, ref: PlayRef, q: QuestionsFile | null): string | null {
  const p = askingPath(f, ref);
  if (!existsSync(p)) return null;
  try {
    const id = String((JSON.parse(readFileSync(p, "utf8")) as { id?: unknown }).id ?? "");
    return openQuestions(q).some((x) => x.id === id) ? id : null;
  } catch {
    return null;
  }
}

/** The questions the person answered themselves, in this play. */
export function personAnswers(q: QuestionsFile | null): Question[] {
  return (q?.questions ?? []).filter((x) => x.status === "answered" && x.answeredBy === "human");
}

export function openQuestions(q: QuestionsFile | null): Question[] {
  return (q?.questions ?? []).filter((x) => x.status === "open");
}

/** Answers no person wrote: Clarify's assumed defaults, defaults a person took, and what the agent answered itself. */
export function assumedAnswers(q: QuestionsFile | null): Question[] {
  return (q?.questions ?? []).filter((x) => x.status === "assumed" || x.answeredBy === "agent");
}

/**
 * The person's own answers in `before` that `after` no longer holds exactly (answer, status, author, standing).
 * Only the person changes them, through gw answer or a gate; an agent that rewrites one has overruled them.
 */
export function changedPersonAnswers(before: QuestionsFile | null, after: QuestionsFile | null): string[] {
  return (before?.questions ?? [])
    .filter((b) => b.answeredBy === "human" && b.status === "answered")
    .flatMap((b) => {
      const now = after?.questions.find((x) => x.id === b.id);
      const same = now && now.status === b.status && now.answer === b.answer && now.answeredBy === b.answeredBy && Boolean(now.standing) === Boolean(b.standing);
      return same ? [] : [`${b.id} ("${b.answer}")`];
    });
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
    if (x.answer) lines.push(`- Answer: ${x.answer}${x.standing ? " (standing: holds for every later play of this client)" : ""}`);
    for (const h of x.history ?? []) lines.push(`- Earlier answer (${h.answeredBy}, replaced ${h.replacedAt.slice(0, 10)}): ${h.answer}`);
    lines.push("");
  }
  return lines.join("\n");
}

function save(f: Factory, ref: PlayRef, q: QuestionsFile): void {
  writeArtifact(playDir(f, ref), "questions.json", q);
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
    const q = loadQuestions(f, ref);
    // A segment, function, routine or search play has no Clarify stage, so it never has questions to default.
    if (!q) throw new FactoryError(play.deliverable === "workflow" ? "This play has no questions." : `${refString(play)} has no questions: a ${play.deliverable.replace(/_/g, " ")} play has no Clarify stage.`);
    // Only Clarify asks open questions, so defaults are taken only while it waits. The shared refusal's "gw stop,
    // answer, then retry" route changes one assumed answer; it never reopens questions for --defaults.
    if (answerWindow(play) !== "clarify") {
      const change = changeAssumed(play);
      throw new FactoryError(
        `${refString(play)} is at ${play.stage} · ${play.status}; the defaults are taken only while Clarify waits for answers, and ${openQuestions(q).length ? "it isn't waiting" : "no question is open"}.${change ? ` To change an assumed answer: ${change}` : ""}`,
      );
    }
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
 * replaces the answer it changes, as the person's own answer: an assumed default, the agent's answer, or what the
 * person said earlier (people change their minds after a call; their latest words bind, the old ones stay in
 * history). Only a person rejects a gate, so these are always their words. Returns the ids it replaced.
 */
export function applyRulingAnswers(f: Factory, ref: PlayRef, comment: string, by: string): string[] {
  const q = loadQuestions(f, ref);
  if (!q) return [];
  const replaced: string[] = [];
  for (const line of comment.split("\n")) {
    const m = /^\s*(Q\d+)\s*[:=]\s*(\S.*)$/i.exec(line);
    const item = m && q.questions.find((x) => x.id === m[1]!.toUpperCase());
    if (!m || !item || item.status === "open") continue;
    if (item.answeredBy === "human" && item.answer?.trim() === m[2]!.trim()) continue;
    item.history = [...(item.history ?? []), { status: item.status, answer: item.answer ?? "", answeredBy: item.answeredBy ?? "default", standing: item.standing || undefined, replacedAt: nowIso() }];
    item.status = "answered";
    item.answer = m[2]!.trim();
    item.answeredBy = "human";
    item.standing = undefined;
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
      same.standing = old.standing;
    } else {
      const next = Math.max(0, ...q.questions.map((x) => Number(x.id.slice(1)))) + 1;
      q.questions.push({ ...old, id: `Q${next}`, unknowns: undefined });
    }
    carried++;
  }
  if (carried) save(f, ref, q);
  return carried;
}
